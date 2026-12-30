"use strict";

// Установка и запуск Minecraft + NeoForge без сторонних "магических" библиотек.
// Всё делается по официальным манифестам Mojang и установщику NeoForge.

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { EventEmitter } = require("events");
const AdmZip = require("adm-zip");

const { download, verify, fileSize, pool, checkAbort, isAborted, abortError, hashFile } = require("./download");
const { wmiCreateProcess } = require("./wmi");

const MOJANG_MANIFEST = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const RESOURCES = "https://resources.download.minecraft.net";
const NEOFORGE_MAVEN = "https://maven.neoforged.net/releases/net/neoforged/neoforge";

function osInfo() {
  let name = "windows";
  if (process.platform === "linux") name = "linux";
  else if (process.platform === "darwin") name = "osx";
  const arch = process.arch === "ia32" ? "x86" : process.arch; // x64 | arm64 | x86
  return { name, arch, version: os.release() };
}

function ruleAllows(rules, features = {}) {
  if (!rules || !rules.length) return true;
  let allowed = false;
  for (const rule of rules) {
    let match = true;
    if (rule.os) {
      if (rule.os.name && rule.os.name !== osInfo().name) match = false;
      if (rule.os.arch && rule.os.arch !== osInfo().arch) match = false;
    }
    if (rule.features) {
      for (const key of Object.keys(rule.features)) {
        if (!features[key]) match = false;
      }
    }
    if (match) allowed = rule.action === "allow";
  }
  return allowed;
}

function processArgs(list, features = {}) {
  const out = [];
  for (const arg of list || []) {
    if (typeof arg === "string") {
      out.push(arg);
    } else if (arg && typeof arg === "object" && ruleAllows(arg.rules, features)) {
      if (Array.isArray(arg.value)) out.push(...arg.value);
      else if (typeof arg.value === "string") out.push(arg.value);
    }
  }
  return out;
}

function nativeClassifier(osName, arch) {
  if (osName === "windows") {
    if (arch === "arm64") return "natives-windows-arm64";
    if (arch === "x86") return "natives-windows-x86";
    return "natives-windows";
  }
  if (osName === "osx") return arch === "arm64" ? "natives-macos-arm64" : "natives-macos";
  return arch === "arm64" ? "natives-linux-arm64" : "natives-linux";
}

function offlineUuid(name) {
  const md5 = crypto.createHash("md5").update("OfflinePlayer:" + name, "utf8").digest();
  md5[6] = (md5[6] & 0x0f) | 0x30; // version 3
  md5[8] = (md5[8] & 0x3f) | 0x80; // variant
  const hex = md5.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------- Java ----------

let cachedJava = null;

async function javaVersion(exe) {
  return new Promise((resolve) => {
    const p = spawn(exe, ["-version"], { windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", () => resolve(null));
    p.on("close", (code) => {
      const m = out.match(/version "(\d+)(?:\.(\d+))?/);
      if (!m) return resolve(null);
      let major = parseInt(m[1], 10);
      if (major === 1 && m[2]) major = parseInt(m[2], 10); // 1.8.x
      resolve({ major, raw: out.trim() });
    });
  });
}

async function detectJava(requiredMajor = 21, javaRoot = "") {
  if (cachedJava && cachedJava.major === requiredMajor) return cachedJava;
  const candidates = new Set();
  if (process.env.JAVA_HOME) candidates.add(path.join(process.env.JAVA_HOME, "bin", "java.exe"));
  const roots = [
    "C:\\Program Files\\Eclipse Adoptium",
    "C:\\Program Files\\Java",
    "C:\\Program Files\\Microsoft",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Eclipse Adoptium"),
  ];
  if (javaRoot) roots.push(javaRoot);
  for (const root of roots) {
    candidates.add(path.join(root, "bin", "java.exe"));
    try {
      for (const dir of await fsp.readdir(root)) {
        candidates.add(path.join(root, dir, "bin", "java.exe"));
      }
    } catch {}
  }
  candidates.add("java");

  let best = null;
  for (const exe of candidates) {
    const v = await javaVersion(exe);
    if (!v) continue;
    if (!best || v.major > best.major) best = { exe, ...v };
    // Нужна именно Java 21: более новые версии (22/23/24/25) NeoForge и Minecraft 1.21.1
    // официально не поддерживают, поэтому их лучше не брать, а поставить свою Temurin 21.
    if (v.major === requiredMajor) {
      cachedJava = { exe, ...v };
      return cachedJava;
    }
  }
  if (best) return best;
  throw new Error("Java не найдена. Установи Java 21 (Adoptium Temurin).");
}

function adoptiumPlatform() {
  const { name, arch } = osInfo();
  const osMap = { windows: "windows", linux: "linux", osx: "mac" };
  const archMap = { x64: "x64", arm64: "aarch64", x86: "x86" };
  return { os: osMap[name] || "windows", arch: archMap[arch] || "x64" };
}

async function findJavaExe(dir, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === "java.exe") return path.join(dir, e.name);
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findJavaExe(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Скачивает и распаковывает портативную Java (Temurin JRE) нужной версии. */
async function installJava({ javaRoot, major = 21, log = () => {}, progress = () => {}, signal }) {
  checkAbort(signal);
  const { os, arch } = adoptiumPlatform();
  progress({ phase: "java", message: `Ищу Java ${major} для загрузки...` });
  const api =
    `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${arch}` +
    `&image_type=jre&os=${os}&vendor=eclipse`;
  const res = await fetch(api, { redirect: "follow", signal });
  if (!res.ok) throw new Error(`Не удалось получить список Java (HTTP ${res.status})`);
  const list = await res.json();
  const item = Array.isArray(list)
    ? list.find((x) => x && x.binary && x.binary.package && x.binary.package.link)
    : null;
  if (!item) throw new Error("Не удалось найти подходящую Java 21 для этой системы");
  const pkg = item.binary.package;

  const dir = path.join(javaRoot, "downloads");
  await fsp.mkdir(dir, { recursive: true });
  const zipPath = path.join(dir, pkg.name || `temurin-${major}.zip`);

  log(`Скачиваю Java ${major}: ${pkg.name || "Temurin JRE"} (${Math.round((pkg.size || 0) / 1048576)} МБ)...`);
  let lastReport = 0;
  await download(pkg.link, zipPath, {
    sha256: pkg.checksum || undefined,
    size: pkg.size || undefined,
    retries: 4,
    signal,
    onBytes: (n, received, total) => {
      const now = Date.now();
      if (now - lastReport < 350) return;
      lastReport = now;
      const pct = total ? Math.round((received / total) * 100) : null;
      progress({
        phase: "java",
        message:
          `Скачиваю Java ${major}... ` +
          (pct != null ? `${pct}% ` : "") +
          `(${(received / 1048576).toFixed(1)} / ${((total || pkg.size || 0) / 1048576).toFixed(1)} МБ)`,
        bytes: received,
        totalBytes: total || pkg.size || 0,
      });
    },
  });
  checkAbort(signal);

  progress({ phase: "java", message: `Распаковываю Java ${major}...` });
  const tmp = path.join(javaRoot, `.tmp-jre-${Date.now()}`);
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  try {
    new AdmZip(zipPath).extractAllTo(tmp, true);
  } catch (e) {
    throw new Error("Не удалось распаковать Java: " + e.message);
  }
  checkAbort(signal);
  const exe = await findJavaExe(tmp);
  if (!exe) throw new Error("В архиве Java не найден java.exe");
  const home = path.dirname(path.dirname(exe));
  const target = path.join(javaRoot, `temurin-${major}`);
  await fsp.rm(target, { recursive: true, force: true });
  if (path.resolve(home) === path.resolve(tmp)) {
    await fsp.rename(tmp, target);
  } else {
    await fsp.rename(home, target);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
  try {
    await fsp.unlink(zipPath);
  } catch {}
  return path.join(target, "bin", "java.exe");
}

// ---------- Установка ----------

async function ensureFile(url, dest, opts = {}) {
  const sz = await fileSize(dest);
  if (sz >= 0) {
    if (!opts.sha1 && !opts.sha256) return false;
    if (await verify(dest, opts)) return false;
  }
  await download(url, dest, opts);
  return true;
}

async function ensureVanillaJson(root, mc, signal) {
  checkAbort(signal);
  const dir = path.join(root, "versions", mc);
  const jsonPath = path.join(dir, mc + ".json");
  if ((await fileSize(jsonPath)) < 0) {
    // скачать манифест версий и найти нужную
    const res = await fetch(MOJANG_MANIFEST, { signal });
    const data = await res.json();
    const entry = data.versions.find((v) => v.id === mc);
    if (!entry) throw new Error("Minecraft " + mc + " не найден у Mojang");
    await download(entry.url, jsonPath, { signal });
  }
  const json = JSON.parse(await fsp.readFile(jsonPath, "utf8"));
  const jarPath = path.join(dir, mc + ".jar");
  if ((await fileSize(jarPath)) < 0 && json.downloads && json.downloads.client) {
    await download(json.downloads.client.url, jarPath, {
      sha1: json.downloads.client.sha1,
      size: json.downloads.client.size,
      signal,
    });
  }
  return json;
}

function installerUrl(neoVersion) {
  return `${NEOFORGE_MAVEN}/${neoVersion}/neoforge-${neoVersion}-installer.jar`;
}

/** Контрольная сумма установщика с maven (если сервер её отдал). */
async function installerSha1(neoVersion, signal) {
  try {
    const res = await fetch(installerUrl(neoVersion) + ".sha1", { redirect: "follow", signal });
    if (!res.ok) return "";
    const txt = (await res.text()).trim();
    const m = /^[0-9a-f]{40}$/i.exec(txt);
    return m ? m[0].toLowerCase() : "";
  } catch {
    return "";
  }
}

async function isZipFile(file) {
  try {
    const zip = new AdmZip(file);
    return zip.getEntries().length > 0;
  } catch {
    return false;
  }
}

async function ensureInstaller(root, neoVersion, signal, log = () => {}) {
  checkAbort(signal);
  const dir = path.join(root, ".omni");
  await fsp.mkdir(dir, { recursive: true });
  const installer = path.join(dir, `neoforge-${neoVersion}-installer.jar`);
  const sha1 = await installerSha1(neoVersion, signal);
  if ((await fileSize(installer)) >= 0) {
    // Проверяем ранее скачанный установщик: обрезанный/битый jar даёт код 1 без пояснений
    const zipOk = await isZipFile(installer);
    const hashOk = !sha1 || (await hashFile(installer, "sha1")) === sha1;
    if (zipOk && hashOk) return installer;
    log("Файл установщика NeoForge повреждён — скачиваю заново.");
    await fsp.rm(installer, { force: true });
  }
  await download(installerUrl(neoVersion), installer, { sha1: sha1 || undefined, signal });
  return installer;
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Проверяет, что установщик NeoForge сможет безопасно прочитать файл профилей:
 * это JSON-объект, "profiles" — объект, и все профили внутри — тоже объекты.
 * Иначе injectProfile() бросает ClassCastException/JsonSyntaxException, и установщик
 * выходит с общим «A problem installing was detected, install cannot continue».
 */
function profilesFileState(raw) {
  let data = null;
  try {
    data = JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, data: null };
  }
  if (!isPlainObject(data) || !isPlainObject(data.profiles)) return { ok: false, data };
  for (const v of Object.values(data.profiles)) {
    if (!isPlainObject(v)) return { ok: false, data };
  }
  return { ok: true, data };
}

function cleanProfilesData(data) {
  const base = isPlainObject(data) ? data : {};
  const profiles = {};
  if (isPlainObject(base.profiles)) {
    for (const [k, v] of Object.entries(base.profiles)) {
      if (isPlainObject(v)) profiles[k] = v;
    }
  }
  return { ...base, profiles };
}

async function repairProfilesFile(file, label, log) {
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return "missing";
    throw e;
  }
  const state = profilesFileState(raw);
  if (state.ok) return "valid";
  // Оставляем резервную копию на случай, если в файле были нужные игроку профили.
  try {
    await fsp.copyFile(file, file + ".fl-backup");
  } catch {}
  await fsp.writeFile(file, JSON.stringify(cleanProfilesData(state.data), null, 2) + "\n", "utf8");
  log(`${label} повреждён — исправляю.`);
  return "repaired";
}

/**
 * Установщик NeoForge в конце установки дописывает профиль в launcher_profiles.json
 * и (если существует) в launcher_profiles_microsoft_store.json. Готовим первый файл
 * и чиним/убираем битые данные, не трогая корректные профили игрока.
 */
async function ensureLauncherProfiles(root, log = () => {}) {
  const profiles = path.join(root, "launcher_profiles.json");
  const state = await repairProfilesFile(profiles, "launcher_profiles.json", log);
  if (state === "missing") {
    await fsp.writeFile(profiles, '{\n  "profiles": {}\n}\n', "utf8");
    return true;
  }
  return state === "repaired";
}

/** Временно убирает битый launcher_profiles_microsoft_store.json; возвращает функцию восстановления. */
async function isolateBrokenMsProfiles(root, log = () => {}) {
  const file = path.join(root, "launcher_profiles_microsoft_store.json");
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    return async () => {};
  }
  if (profilesFileState(raw).ok) return async () => {};
  log("Файл launcher_profiles_microsoft_store.json повреждён — временно убираю на время установки.");
  try {
    await fsp.unlink(file);
  } catch {
    return async () => {};
  }
  return async () => {
    try {
      await fsp.writeFile(file, raw, "utf8");
    } catch {}
  };
}

/**
 * На время установки подкладываем установщику заведомо чистый launcher_profiles.json,
 * а оригинальные файлы профилей (в любом состоянии) возвращаем после установки.
 * Наш лаунчер не использует профили официального лаунчера, поэтому это безопасно
 * и полностью исключает падение установщика на этапе "Injecting profile".
 */
async function withCleanLauncherProfiles(root, log = () => {}) {
  const main = path.join(root, "launcher_profiles.json");
  const ms = path.join(root, "launcher_profiles_microsoft_store.json");
  let mainRaw = null;
  let msRaw = null;
  try {
    mainRaw = await fsp.readFile(main, "utf8");
  } catch {}
  try {
    msRaw = await fsp.readFile(ms, "utf8");
  } catch {}
  try {
    await fsp.writeFile(main, '{\n  "profiles": {}\n}\n', "utf8");
    if (msRaw != null) await fsp.rm(ms, { force: true });
  } catch (e) {
    throw new Error(
      "Не удалось подготовить launcher_profiles.json (файл защищён от записи или открыт?). " +
        ((e && e.message) || e),
    );
  }
  return async () => {
    try {
      if (mainRaw != null) await fsp.writeFile(main, mainRaw, "utf8");
      else await fsp.rm(main, { force: true });
    } catch {}
    try {
      if (msRaw != null) await fsp.writeFile(ms, msRaw, "utf8");
    } catch {}
  };
}

function installerFailureDetail(lines) {
  // Общую строку установщика не показываем — ищем конкретную причину выше неё.
  const tail = lines.filter((l) => !/^A problem installing was detected/i.test(l));
  const specific = tail.filter((l) =>
    /failed|error|exception|cannot|unable|not found|no minecraft|invalid|corrupt|denied|unsupported|problem/i.test(l),
  );
  let pick = specific.length ? specific[specific.length - 1] : tail[tail.length - 1];
  if (!pick) pick = lines[lines.length - 1];
  if (pick && /^Injecting profile$/i.test(pick)) {
    pick = "не удалось записать профиль NeoForge в launcher_profiles.json";
  }
  return pick ? String(pick).slice(0, 300) : "";
}

async function installNeoForge({ root, mc, neoVersion, javaExe, log = () => {}, progress = () => {}, signal }) {
  checkAbort(signal);
  const versionJson = path.join(root, "versions", `neoforge-${neoVersion}`, `neoforge-${neoVersion}.json`);
  const vanillaJson = path.join(root, "versions", mc, mc + ".json");
  if ((await fileSize(versionJson)) >= 0 && (await fileSize(vanillaJson)) >= 0) {
    let neoOk = false;
    try {
      const nj = JSON.parse(await fsp.readFile(versionJson, "utf8"));
      neoOk = !!(nj && typeof nj.mainClass === "string" && nj.mainClass);
    } catch {}
    if (neoOk) return false; // уже установлено
    log("Установка NeoForge повреждена — переустанавливаю.");
    await fsp.rm(path.join(root, "versions", `neoforge-${neoVersion}`), { recursive: true, force: true }).catch(() => {});
  }
  progress({ phase: "install", message: "Скачиваю установщик NeoForge..." });
  const installer = await ensureInstaller(root, neoVersion, signal, log);

  const workDir = path.join(root, ".omni", "installer-work");
  await fsp.mkdir(workDir, { recursive: true });

  progress({ phase: "install", message: "Устанавливаю NeoForge (это может занять пару минут)..." });

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    checkAbort(signal);
    const restoreProfiles = await withCleanLauncherProfiles(root, log);
    const tail = [];
    const pushTail = (text) => {
      for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        tail.push(t);
        if (tail.length > 40) tail.shift();
      }
    };
    try {
      await new Promise((resolve, reject) => {
        const p = spawn(
          javaExe,
          [
            "-Djava.net.useSystemProxies=true",
            "-Djava.net.preferIPv4Stack=true",
            "-jar",
            installer,
            "--install-client",
            root,
          ],
          { cwd: workDir, windowsHide: true },
        );
        const onAbort = () => {
          try {
            p.kill();
          } catch {}
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        p.stdout.on("data", (d) => {
          const s = d.toString();
          pushTail(s);
          log(s);
        });
        p.stderr.on("data", (d) => {
          const s = d.toString();
          pushTail(s);
          log(s);
        });
        p.on("error", (e) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(e);
        });
        p.on("close", (code) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          if (isAborted(signal)) return reject(abortError());
          if (code === 0) return resolve();
          const detail = installerFailureDetail(tail);
          const err = new Error(
            "Установщик NeoForge завершился с кодом " + code + (detail ? ": " + detail : ""),
          );
          err.installerCode = code;
          err.installerOutputTail = tail.slice(-10);
          reject(err);
        });
      });
      lastError = null;
      break;
    } catch (e) {
      if (isAborted(signal) || (e && e.code === "ABORTED")) throw e;
      lastError = e;
      log("Ошибка установки NeoForge: " + ((e && e.message) || e));
      if (attempt < 3) {
        log(`Повторяю установку NeoForge (попытка ${attempt + 1} из 3)...`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    } finally {
      await restoreProfiles();
    }
  }
  if (lastError) throw lastError;

  if ((await fileSize(versionJson)) < 0) throw new Error("NeoForge не установился (нет version json)");
  return true;
}

async function ensureLibraries({ root, vanillaJson, neoJson, progress = () => {}, signal }) {
  checkAbort(signal);
  const libDir = path.join(root, "libraries");
  const classifier = nativeClassifier(osInfo().name, osInfo().arch);

  const all = [];
  const seenPaths = new Set();
  for (const lib of [...(vanillaJson.libraries || []), ...(neoJson.libraries || [])]) {
    if (!ruleAllows(lib.rules)) continue;
    const name = lib.name || "";
    const isNative = name.includes(":natives-");
    if (isNative && !name.endsWith(":" + classifier)) continue; // чужие платформы/архитектуры
    const art = lib.downloads && lib.downloads.artifact;
    if (!art || !art.path) continue;
    // пересекающиеся библиотеки (gson, guava, log4j...) есть и в ванильном, и в neo json —
    // в classpath каждый jar должен быть ровно один раз, иначе BootstrapLauncher падает
    if (seenPaths.has(art.path)) continue;
    seenPaths.add(art.path);
    all.push({ lib, art, isNative });
  }

  let done = 0;
  let bytes = 0;
  const total = all.length;
  const totalBytes = all.reduce((s, x) => s + (x.art.size || 0), 0);
  await pool(all, 8, async ({ art }) => {
    checkAbort(signal);
    const dest = path.join(libDir, art.path);
    await ensureFile(art.url, dest, { sha1: art.sha1, size: art.size, signal });
    done++;
    bytes += art.size || 0;
    progress({ phase: "libs", done, total, bytes, totalBytes });
  });

  // classpath: обычные библиотеки + ванильный jar
  const classpath = all
    .filter((x) => !x.isNative)
    .map((x) => path.join(libDir, x.art.path));
  const vanillaJar = path.join(root, "versions", vanillaJson.id, vanillaJson.id + ".jar");
  classpath.push(vanillaJar);

  return { classpath, nativeEntries: all.filter((x) => x.isNative) };
}

async function extractNatives({ root, nativeEntries, mc, neoVersion }) {
  const nativesDir = path.join(root, "versions", `neoforge-${neoVersion}`, "natives");
  await fsp.rm(nativesDir, { recursive: true, force: true });
  await fsp.mkdir(nativesDir, { recursive: true });
  for (const { art } of nativeEntries) {
    const jar = path.join(root, "libraries", art.path);
    try {
      const zip = new AdmZip(jar);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const ext = path.extname(entry.entryName).toLowerCase();
        if (ext === ".dll" || ext === ".so" || ext === ".dylib") {
          await fsp.writeFile(path.join(nativesDir, path.basename(entry.entryName)), entry.getData());
        }
      }
    } catch (e) {
      // некоторые natives-архивы могут быть не нужны
    }
  }
  return nativesDir;
}

async function ensureAssets({ root, vanillaJson, progress = () => {}, signal }) {
  checkAbort(signal);
  const assetsDir = path.join(root, "assets");
  const index = vanillaJson.assetIndex;
  if (!index) return null;

  const indexPath = path.join(assetsDir, "indexes", index.id + ".json");
  if ((await fileSize(indexPath)) < 0) {
    await download(index.url, indexPath, { sha1: index.sha1, size: index.size, signal });
  }
  const indexData = JSON.parse(await fsp.readFile(indexPath, "utf8"));
  const objects = Object.entries(indexData.objects || {});

  const tasks = [];
  for (const [, obj] of objects) {
    checkAbort(signal);
    const sub = obj.hash.substring(0, 2);
    const dest = path.join(assetsDir, "objects", sub, obj.hash);
    const sz = await fileSize(dest);
    if (sz === obj.size) continue; // оптимистично: совпал размер
    tasks.push({ dest, obj });
  }

  let done = objects.length - tasks.length;
  let bytes = 0;
  const totalBytes = tasks.reduce((s, t) => s + (t.obj.size || 0), 0);
  progress({ phase: "assets", done, total: objects.length, bytes, totalBytes });

  // 6 потоков вместо 12: через прокси/нестабильную сеть так надёжнее (меньше обрывов и битых файлов)
  await pool(tasks, 6, async ({ dest, obj }) => {
    checkAbort(signal);
    const url = `${RESOURCES}/${obj.hash.substring(0, 2)}/${obj.hash}`;
    await download(url, dest, {
      sha1: obj.hash,
      size: obj.size,
      signal,
      onBytes: (n) => {
        bytes += n;
        progress({ phase: "assets", done, total: objects.length, bytes, totalBytes });
      },
    });
    done++;
    progress({ phase: "assets", done, total: objects.length, bytes, totalBytes });
  });

  checkAbort(signal);
  // log4j конфиг
  let logConfig = null;
  if (vanillaJson.logging && vanillaJson.logging.client && vanillaJson.logging.client.file) {
    const lf = vanillaJson.logging.client.file;
    const dest = path.join(assetsDir, "log_configs", lf.id);
    if ((await fileSize(dest)) < 0) await download(lf.url, dest, { sha1: lf.sha1, size: lf.size, signal });
    logConfig = { path: dest, argument: vanillaJson.logging.client.argument };
  }
  return logConfig;
}

// ---------- Сборка аргументов ----------

function buildLaunchArgs({ root, vanillaJson, neoJson, nativesDir, classpath, logConfig, username, maxMemory, minMemory }) {
  const assetsDir = path.join(root, "assets");
  const libDir = path.join(root, "libraries");
  const sep = path.delimiter; // ';' на Windows

  const fields = {
    "${natives_directory}": nativesDir,
    "${launcher_name}": "freaklauncher",
    "${launcher_version}": "0.1.0",
    "${classpath}": classpath.join(sep),
    "${classpath_separator}": sep,
    "${library_directory}": libDir,
    "${version_name}": vanillaJson.id,
    "${game_directory}": root,
    "${assets_root}": assetsDir,
    "${game_assets}": assetsDir,
    "${assets_index_name}": vanillaJson.assetIndex ? vanillaJson.assetIndex.id : vanillaJson.id,
    "${auth_player_name}": username,
    "${auth_uuid}": offlineUuid(username),
    "${auth_access_token}": "0",
    "${auth_session}": "0",
    "${user_type}": "legacy",
    "${version_type}": "release",
    "${clientid}": "",
    "${auth_xuid}": "",
    "${user_properties}": "{}",
    "${resolution_width}": "925",
    "${resolution_height}": "530",
  };

  const subst = (arg) => {
    let s = arg;
    for (const [k, v] of Object.entries(fields)) s = s.split(k).join(v);
    return s;
  };

  const jvm = [];
  jvm.push(`-Xmx${maxMemory}M`, `-Xms${minMemory}M`);
  if (logConfig) {
    // log4j ждёт URI, а не windows-путь C:\...
    const uri = "file:///" + logConfig.path.replace(/\\/g, "/");
    jvm.push(logConfig.argument.replace("${path}", uri));
  }

  const vanillaJvm = processArgs(vanillaJson.arguments && vanillaJson.arguments.jvm);
  const neoJvm = processArgs(neoJson.arguments && neoJson.arguments.jvm);
  for (const a of vanillaJvm) jvm.push(subst(a));
  for (const a of neoJvm) jvm.push(subst(a));

  const game = [];
  const vanillaGame = processArgs(vanillaJson.arguments && vanillaJson.arguments.game);
  const neoGame = processArgs(neoJson.arguments && neoJson.arguments.game);
  for (const a of vanillaGame) game.push(subst(a));
  for (const a of neoGame) game.push(subst(a));

  const mainClass = neoJson.mainClass;
  return [...jvm, mainClass, ...game];
}

// ---------- Главный вход ----------

async function prepare({ root, manifest, username, maxMemory, minMemory, javaRoot = "", log = () => {}, progress = () => {}, signal }) {
  checkAbort(signal);
  await fsp.mkdir(root, { recursive: true });
  const mc = manifest.minecraft;
  const neoVersion = manifest.neoForge;
  const requiredJava = manifest.java || 21;

  progress({ phase: "java", message: "Проверяю Java..." });
  let java = null;
  try {
    java = await detectJava(requiredJava, javaRoot);
  } catch {}
  checkAbort(signal);
  if (!java || java.major !== requiredJava) {
    if (java) log(`Найдена Java ${java.major}, но нужна именно Java ${requiredJava}. Ставлю свою.`);
    else log("Java не найдена — скачиваю Java " + requiredJava + " автоматически.");
    const exe = await installJava({ javaRoot: javaRoot || path.join(root, ".omni", "java"), major: requiredJava, log, progress, signal });
    const v = await javaVersion(exe);
    if (!v || v.major !== requiredJava) throw new Error(`Не удалось установить Java ${requiredJava}`);
    java = { exe, ...v };
    cachedJava = java;
    log(`Java установлена: ${exe} (${v.major})`);
  } else {
    log(`Java: ${java.exe} (${java.major})`);
  }
  checkAbort(signal);

  // 1. NeoForge (заодно создаёт ванильный version json)
  const installed = await installNeoForge({ root, mc, neoVersion, javaExe: java.exe, log, progress, signal });
  if (installed) log("NeoForge установлен.");
  checkAbort(signal);

  // 2. читаем json-ы
  const vanillaJson = JSON.parse(await fsp.readFile(path.join(root, "versions", mc, mc + ".json"), "utf8"));
  const neoJson = JSON.parse(
    await fsp.readFile(path.join(root, "versions", `neoforge-${neoVersion}`, `neoforge-${neoVersion}.json`), "utf8"),
  );

  // если ванильного jar нет — докачать
  const vanillaJar = path.join(root, "versions", mc, mc + ".jar");
  if ((await fileSize(vanillaJar)) < 0 && vanillaJson.downloads && vanillaJson.downloads.client) {
    await download(vanillaJson.downloads.client.url, vanillaJar, {
      sha1: vanillaJson.downloads.client.sha1,
      size: vanillaJson.downloads.client.size,
      signal,
    });
  }

  // 3. библиотеки
  progress({ phase: "libs", message: "Проверяю библиотеки..." });
  const { classpath, nativeEntries } = await ensureLibraries({ root, vanillaJson, neoJson, progress, signal });
  checkAbort(signal);

  // 4. нативки
  const nativesDir = await extractNatives({ root, nativeEntries, mc, neoVersion });

  // 5. ассеты
  progress({ phase: "assets", message: "Проверяю ресурсы игры (первый запуск — долго)..." });
  const logConfig = await ensureAssets({ root, vanillaJson, progress, signal });
  checkAbort(signal);

  const args = buildLaunchArgs({
    root,
    vanillaJson,
    neoJson,
    nativesDir,
    classpath,
    logConfig,
    username,
    maxMemory: maxMemory || 4096,
    minMemory: minMemory || 1024,
  });

  return { javaExe: java.exe, args, mainClass: neoJson.mainClass };
}

/** Экранирование аргумента для командной строки Windows (как в CommandLineToArgvW). */
function quoteWinArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"]/.test(s)) return s;
  let out = '"';
  let bs = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      bs++;
      continue;
    }
    if (c === '"') {
      out += "\\".repeat(bs * 2 + 1) + '"';
      bs = 0;
      continue;
    }
    if (bs) {
      out += "\\".repeat(bs);
      bs = 0;
    }
    out += c;
  }
  if (bs) out += "\\".repeat(bs * 2);
  out += '"';
  return out;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

function killTree(pid) {
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
  } catch {}
  try {
    process.kill(pid);
  } catch {}
}

/**
 * Запускает игру через отдельный WMI-помощник (lib/game-host.ps1).
 * Игра не привязана к job-объекту Electron: закрытие лаунчера её не завершает.
 * Возвращает EventEmitter-совместимый объект (события "close"/"error", метод stop()).
 */
async function spawnGame({ root, javaExe, args, log = () => {}, signal }) {
  checkAbort(signal);
  const omniDir = path.join(root, ".omni");
  await fsp.mkdir(omniDir, { recursive: true });
  const hostPath = path.join(omniDir, "game-host.ps1");
  const hostSrc = await fsp.readFile(path.join(__dirname, "game-host.ps1"), "utf8");
  await fsp.writeFile(hostPath, hostSrc, "utf8");

  const cfg = {
    javaExe,
    argsLine: args.map(quoteWinArg).join(" "),
    workDir: root,
    outLog: path.join(omniDir, "game-out.log"),
    errLog: path.join(omniDir, "game-err.log"),
    sessionFile: path.join(omniDir, "game-session.json"),
    exitFile: path.join(omniDir, "game-exit.txt"),
  };
  const cfgPath = path.join(omniDir, "game-launch.json");
  for (const f of [cfg.sessionFile, cfg.exitFile, cfg.outLog, cfg.errLog]) {
    await fsp.rm(f, { force: true }).catch(() => {});
  }
  await fsp.writeFile(cfgPath, JSON.stringify(cfg), "utf8");

  const psCmd =
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden ` +
    `-File "${hostPath}" -Config "${cfgPath}"`;
  const hostPid = wmiCreateProcess(psCmd, omniDir);

  const readSession = async () => {
    const raw = await fsp.readFile(cfg.sessionFile, "utf8").catch(() => null);
    if (!raw) return null;
    try {
      const s = JSON.parse(raw);
      return s && Number(s.javaPid) > 0 ? s : null;
    } catch {
      return null;
    }
  };
  const exitErrorText = async () => {
    const rawExit = await fsp.readFile(cfg.exitFile, "utf8").catch(() => null);
    if (rawExit == null) return null;
    const t = rawExit.trim();
    const msg = t.startsWith("error:")
      ? t.slice(6).trim()
      : `процесс игры завершился сразу (код ${t || "?"})`;
    return "Не удалось запустить игру: " + msg;
  };

  // Ждём, пока помощник запустит игру и сообщит её PID
  let session = null;
  try {
    const startDeadline = Date.now() + 20000;
    while (Date.now() < startDeadline) {
      checkAbort(signal);
      session = await readSession();
      if (session) break;
      const errText = await exitErrorText();
      if (errText) throw new Error(errText);
      if (!pidAlive(hostPid)) {
        await new Promise((r) => setTimeout(r, 300));
        session = await readSession();
        if (session) break;
        const errText2 = await exitErrorText();
        throw new Error(errText2 || "Не удалось запустить игру: помощник запуска завершился аварийно");
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!session) throw new Error("Не удалось запустить игру: истекло время ожидания запуска");
  } catch (e) {
    killTree(hostPid);
    throw e;
  }

  const handle = new EventEmitter();
  handle.pid = session.javaPid;
  handle.hostPid = hostPid;
  handle.__omniCancelled = false;
  handle.stop = () => {
    handle.__omniCancelled = true;
    killTree(session.javaPid);
  };

  const offsets = { out: 0, err: 0 };
  let finished = false;
  let timer = null;
  let polls = 0;

  const readNew = async (file, key) => {
    try {
      const st = await fsp.stat(file);
      if (st.size < offsets[key]) offsets[key] = 0; // файл пересоздан
      if (st.size === offsets[key]) return;
      const len = st.size - offsets[key];
      const fh = await fsp.open(file, "r");
      try {
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, offsets[key]);
        offsets[key] += bytesRead;
        const text = buf.subarray(0, bytesRead).toString("utf8");
        if (text) log(text);
      } finally {
        await fh.close();
      }
    } catch {}
  };

  const finish = async (code) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    await readNew(cfg.outLog, "out");
    await readNew(cfg.errLog, "err");
    handle.emit("close", code);
  };

  const poll = async () => {
    if (finished) return;
    try {
      await readNew(cfg.outLog, "out");
      await readNew(cfg.errLog, "err");
      const rawExit = await fsp.readFile(cfg.exitFile, "utf8").catch(() => null);
      if (rawExit != null) {
        const t = rawExit.trim();
        if (t.startsWith("error:")) log("Ошибка запуска игры: " + t.slice(6).trim());
        const code = /^-?\d+$/.test(t) ? parseInt(t, 10) : null;
        await finish(code);
        return;
      }
      polls++;
      // Страховка: игра и помощник исчезли, но файл кода выхода так и не появился
      if (polls % 4 === 0 && !pidAlive(session.javaPid) && !pidAlive(hostPid)) {
        await new Promise((r) => setTimeout(r, 500));
        const rawExit2 = await fsp.readFile(cfg.exitFile, "utf8").catch(() => null);
        if (rawExit2 != null) {
          const t = rawExit2.trim();
          const code = /^-?\d+$/.test(t) ? parseInt(t, 10) : null;
          await finish(code);
          return;
        }
        if (!pidAlive(session.javaPid) && !pidAlive(hostPid)) {
          await finish(null);
          return;
        }
      }
      timer = setTimeout(poll, 300);
    } catch (e) {
      log("Ошибка отслеживания процесса игры: " + ((e && e.message) || e));
      timer = setTimeout(poll, 1000);
    }
  };
  timer = setTimeout(poll, 250);
  return handle;
}

module.exports = {
  prepare,
  spawnGame,
  detectJava,
  installJava,
  offlineUuid,
  osInfo,
  buildLaunchArgs,
  ensureAssets,
  ensureLibraries,
  extractNatives,
  installNeoForge,
  ensureVanillaJson,
  ensureLauncherProfiles,
  quoteWinArg,
};
