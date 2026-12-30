"use strict";

// FreakLauncher — форк оформления Helios Launcher (MIT, dscalzi/HeliosLauncher)
// с собственным движком синхронизации сборки и запуска NeoForge.
//
// Главный процесс: окно в стиле Helios (безрамочное, с frame.ejs), IPC и
// сценарий «проверить обновления сборки → синхронизировать моды → запустить игру».

const { app, BrowserWindow, ipcMain, Menu, shell, net, dialog } = require("electron");

// Важно: в главном процессе Electron глобальный fetch — это Node/undici, который
// не умеет системный прокси (а он часто включён, например 127.0.0.1:10808).
// Подменяем его на net.fetch — он ходит через сетевой стек Chromium с системными
// настройками прокси. И скачивание модов, и манифест работают через него.
globalThis.fetch = (...args) => net.fetch(...args);
const ejse = require("ejs-electron");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const { pathToFileURL } = require("url");

const config = require("./lib/config");
const { fetchManifest, readJson, writeJson } = require("./lib/manifest");
const { sync } = require("./lib/sync");
const { download } = require("./lib/download");
const mc = require("./lib/mc");
const { wmiCreateProcess } = require("./lib/wmi");

let win = null;
let gameRunning = false;
let gameChild = null; // процесс игры (чтобы можно было остановить из лаунчера)
let launchAbort = null; // AbortController текущего запуска (для кнопки «Отмена»)

app.setName("freaklauncher");

const userData = app.getPath("userData");
// Раньше лаунчер назывался Omni Launcher, и папка данных была
// %APPDATA%\omni-launcher. При первом запуске переносим оттуда настройки и
// папку игры, чтобы не скачивать всё заново. Сама папка freaklauncher могла
// уже создаться при старте Electron (кэши Chromium), поэтому переносим по частям.
{
  const legacy = path.join(app.getPath("appData"), "omni-launcher");
  if (fs.existsSync(legacy)) {
    for (const name of ["settings.json", "instance"]) {
      const from = path.join(legacy, name);
      const to = path.join(userData, name);
      try {
        if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
      } catch (e) {
        console.error("не удалось перенести старые данные:", e && e.message);
      }
    }
  }
}
const settingsPath = path.join(userData, "settings.json");
const defaultInstanceRoot = path.join(userData, "instance");
const GAME_FOLDER_NAME = "FreakBanana";

/** Папка игры: либо выбранная игроком (внутри неё — FreakBanana), либо по умолчанию. */
function resolveInstanceRoot(s) {
  if (process.env.OMNI_INSTANCE_DIR) return process.env.OMNI_INSTANCE_DIR;
  return s && s.gameDir ? path.join(s.gameDir, GAME_FOLDER_NAME) : defaultInstanceRoot;
}

// ---------- Настройки ----------

async function loadSettings() {
  const s = (await readJson(settingsPath, null)) || {};
  return {
    nickname: typeof s.nickname === "string" ? s.nickname : "",
    maxMemory: Number(s.maxMemory) || config.defaultMaxMemory,
    minMemory: Number(s.minMemory) || config.defaultMinMemory,
    gameDir: typeof s.gameDir === "string" ? s.gameDir : "",
    gameDirChosen: !!s.gameDirChosen,
    lastSeenPack: typeof s.lastSeenPack === "string" ? s.lastSeenPack : "",
  };
}

async function saveSettings(patch) {
  const cur = await loadSettings();
  const next = {
    nickname: typeof patch.nickname === "string" ? patch.nickname.trim() : cur.nickname,
    maxMemory: Number(patch.maxMemory) || cur.maxMemory,
    minMemory: Number(patch.minMemory) || cur.minMemory,
    gameDir: typeof patch.gameDir === "string" ? patch.gameDir.trim() : cur.gameDir,
    gameDirChosen: typeof patch.gameDirChosen === "boolean" ? patch.gameDirChosen : cur.gameDirChosen,
    lastSeenPack: typeof patch.lastSeenPack === "string" ? patch.lastSeenPack : cur.lastSeenPack,
  };
  await writeJson(settingsPath, next);
  return next;
}

// ---------- Манифест: кэш последнего известного ----------

function lastManifestPath(root) {
  return path.join(root, ".omni", "last-manifest.json");
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("таймаут")), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

// ---------- Автообновление лаунчера ----------

function isNewerVersion(remote, local) {
  const p = (v) =>
    String(v || "")
      .replace(/^v/i, "")
      .split(/[.\-+]/)
      .map((x) => parseInt(x, 10) || 0);
  const a = p(remote);
  const b = p(local);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/** Проверяет последний релиз лаунчера на GitHub. В обычном (не portable) запуске не используется. */
async function getLauncherUpdate() {
  if (process.env.OMNI_FAKE_LAUNCHER_UPDATE === "1") {
    return { version: "9.9.9", url: "", size: 0, name: "FreakLauncher-9.9.9-portable.exe", sha256: "" };
  }
  if (!app.isPackaged || !process.env.PORTABLE_EXECUTABLE_FILE) return null;
  try {
    const api = `https://api.github.com/repos/${config.launcherRepo}/releases/latest`;
    const res = await withTimeout(
      fetch(api, {
        redirect: "follow",
        headers: { Accept: "application/vnd.github+json", "User-Agent": "FreakLauncher" },
      }),
      6000,
    );
    if (!res.ok) return null;
    const rel = await res.json();
    const version = String(rel.tag_name || "").replace(/^v/i, "");
    if (!version || !isNewerVersion(version, config.launcherVersion)) return null;
    const asset = (rel.assets || []).find((a) => /\.exe$/i.test(a.name));
    if (!asset || !asset.browser_download_url) return null;
    const digest = typeof asset.digest === "string" && asset.digest.startsWith("sha256:") ? asset.digest.slice(7) : "";
    return { version, url: asset.browser_download_url, size: asset.size || 0, name: asset.name, sha256: digest };
  } catch (e) {
    console.error("launcher update check failed:", e && e.message);
    return null;
  }
}

/** Пытается получить свежий манифест, при неудаче — последний сохранённый. */
async function getManifestCached(root, timeoutMs = 8000) {
  try {
    const m = await withTimeout(fetchManifest(config.manifestUrl), timeoutMs);
    return { manifest: m, offline: false };
  } catch (e) {
    console.error("manifest fetch failed:", e && e.message, e && e.cause && e.cause.message);
    const last = await readJson(lastManifestPath(root), null);
    return { manifest: last, offline: true, error: e.message };
  }
}

// ---------- События в окно ----------

function send(channel, data) {
  if (channel === "omni:log") console.log("[omni]", String(data).replace(/\s+$/, ""));
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// ---------- IPC ----------

ipcMain.on("omni:window", (e, action) => {
  if (!win) return;
  if (action === "minimize") win.minimize();
  else if (action === "maximize") (win.isMaximized() ? win.unmaximize() : win.maximize());
  else if (action === "close") win.close();
  else if (action === "devtools") win.webContents.toggleDevTools();
});

ipcMain.handle("omni:state", async () => {
  const s = await loadSettings();
  const root = resolveInstanceRoot(s);
  const [{ manifest, offline }, launcherUpdate] = await Promise.all([
    getManifestCached(root),
    getLauncherUpdate(),
  ]);
  let update = null;
  if (!offline && manifest) {
    const lastApplied = await readJson(lastManifestPath(root), null);
    const baseline = s.lastSeenPack || (lastApplied && lastApplied.packVersion) || "";
    if (!s.lastSeenPack && baseline) await saveSettings({ lastSeenPack: baseline });
    if (baseline && baseline !== manifest.packVersion) {
      update = { from: baseline, to: manifest.packVersion };
      // запоминаем показанную версию, чтобы окно не всплывало при каждом запуске
      await saveSettings({ lastSeenPack: manifest.packVersion });
    }
  }
  return {
    ...s,
    launcherName: config.launcherName,
    launcherVersion: config.launcherVersion,
    packTitle: config.packTitle,
    serverName: config.serverName,
    manifestUrl: config.manifestUrl,
    serverAddress: config.serverAddress,
    instanceDir: root,
    defaultInstanceDir: defaultInstanceRoot,
    packVersion: manifest ? manifest.packVersion : null,
    minecraft: manifest ? manifest.minecraft : "1.21.1",
    neoForge: manifest ? manifest.neoForge : "21.1.268",
    offline,
    update,
    launcherUpdate,
    devView: process.env.OMNI_DEV_VIEW || "",
    platform: process.platform,
  };
});

ipcMain.handle("omni:save-settings", async (_e, patch) => {
  const next = await saveSettings(patch || {});
  return next;
});

ipcMain.handle("omni:choose-dir", async () => {
  const s = await loadSettings();
  const res = await dialog.showOpenDialog(win, {
    title: "Выберите папку для Minecraft",
    defaultPath: s.gameDir || app.getPath("documents"),
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: "Выбрать эту папку",
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false };
  return { ok: true, gameDir: res.filePaths[0] };
});

ipcMain.handle("omni:set-game-dir", async (_e, payload) => {
  const gameDir = payload && typeof payload.gameDir === "string" ? payload.gameDir.trim() : "";
  const s = await saveSettings({ gameDir, gameDirChosen: true });
  return { gameDir: s.gameDir, gameDirChosen: s.gameDirChosen, instanceDir: resolveInstanceRoot(s) };
});

/** Скачивает новый exe лаунчера и заменяет им текущий после выхода приложения. */
ipcMain.handle("omni:install-launcher-update", async (_e, info) => {
  try {
    const url = info && typeof info.url === "string" ? info.url : "";
    const allowed = new RegExp(`^https://github\\.com/${config.launcherRepo}/releases/download/`);
    if (!allowed.test(url)) return { ok: false, error: "Некорректная ссылка на обновление" };
    const target = process.env.PORTABLE_EXECUTABLE_FILE;
    if (!app.isPackaged || !target) return { ok: false, error: "Обновление возможно только в portable-версии" };

    const dir = path.join(userData, "update");
    await fsp.mkdir(dir, { recursive: true });
    const safeName = String(info.name || `FreakLauncher-${info.version}-portable.exe`).replace(/[^\w.\-]+/g, "_");
    const newExe = path.join(dir, safeName);
    try {
      await fsp.unlink(newExe);
    } catch {}
    await download(url, newExe, {
      size: info.size || undefined,
      sha256: info.sha256 || undefined,
      retries: 4,
      onBytes: (n, received, total) => send("omni:launcher-update-progress", { received, total }),
    });

    // Помощник обновления запускается через WMI (Win32_Process.Create), а не через
    // child_process.spawn: дочерние процессы Electron попадают в его job-объект и
    // убиваются при выходе приложения, из-за чего замена exe раньше не происходила.
    // Подробный ход обновления пишется в update\update.log.
    const scriptPath = path.join(dir, "install-update.ps1");
    const scriptSrc = await fsp.readFile(path.join(__dirname, "lib", "update-helper.ps1"), "utf8");
    await fsp.writeFile(scriptPath, scriptSrc, "utf8");
    const logPath = path.join(dir, "update.log");
    try {
      const st = await fsp.stat(logPath);
      if (st.size > 200 * 1024) await fsp.rename(logPath, logPath + ".old");
    } catch {}
    const cmd =
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden ` +
      `-File "${scriptPath}" -OldPid ${process.pid} -NewExe "${newExe}" -Target "${target}" -Log "${logPath}"`;
    wmiCreateProcess(cmd, dir);
    setTimeout(() => app.quit(), 600);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

ipcMain.handle("omni:open", async (_e, target) => {
  const s = await loadSettings();
  const root = resolveInstanceRoot(s);
  let p = root;
  if (target === "mods") p = path.join(root, "mods");
  else if (target === "logs") p = path.join(root, "logs");
  else if (target === "game") p = root;
  await fsp.mkdir(p, { recursive: true });
  const err = await shell.openPath(p);
  return { ok: !err, error: err || undefined };
});

ipcMain.handle("omni:open-external", async (_e, url) => {
  if (typeof url === "string" && /^https?:\/\//i.test(url)) await shell.openExternal(url);
  return { ok: true };
});

// ---------- Запуск ----------

function overallPercent(p) {
  // Сводим прогресс всех этапов в одну шкалу 0..100
  switch (p.phase) {
    case "manifest":
      return { pct: 1, text: "Проверяю обновления сборки..." };
    case "check":
      return { pct: 2 + 6 * (p.total ? p.checked / p.total : 0), text: `Проверяю файлы сборки: ${p.checked}/${p.total}` };
    case "sync":
      return {
        pct: 8 + 27 * (p.total ? p.done / p.total : 1),
        text: `Скачиваю моды: ${p.done}/${p.total}` + (p.file ? " · " + p.file.split("/").pop() : ""),
      };
    case "sync-done":
      return { pct: 35, text: p.message || "Моды синхронизированы" };
    case "java":
      return {
        pct: p.totalBytes ? 35 + 1 * (p.bytes / p.totalBytes) : 35,
        text: p.message || "Проверяю Java...",
      };
    case "install":
      return { pct: null, text: p.message || "Устанавливаю NeoForge..." };
    case "libs":
      if (p.done == null) return { pct: 36, text: p.message || "Проверяю библиотеки..." };
      return { pct: 36 + 16 * (p.total ? p.done / p.total : 0), text: `Библиотеки: ${p.done}/${p.total}` };
    case "assets":
      if (p.total == null) return { pct: 52, text: p.message || "Проверяю ресурсы игры..." };
      return {
        pct: 52 + 44 * (p.totalBytes ? p.bytes / p.totalBytes : p.total ? p.done / p.total : 0),
        text: `Ресурсы игры: ${p.done}/${p.total}`,
      };
    case "launch":
      return { pct: 98, text: p.message || "Запускаю игру..." };
    case "running":
      return { pct: 100, text: p.message || "Игра запущена" };
    default:
      return { pct: null, text: p.message || "" };
  }
}

ipcMain.handle("omni:cancel", async () => {
  if (!launchAbort && !gameChild) return { ok: false };
  if (launchAbort) launchAbort.abort();
  if (gameChild) {
    try {
      gameChild.__omniCancelled = true;
      if (typeof gameChild.stop === "function") gameChild.stop();
      else gameChild.kill();
    } catch {}
  }
  return { ok: true };
});

ipcMain.handle("omni:play", async () => {
  const log = (s) => send("omni:log", String(s));
  const emit = (p) => send("omni:progress", { ...p, ...overallPercent(p) });

  if (gameRunning) return { ok: false, error: "Игра уже запущена" };
  if (launchAbort) return { ok: false, error: "Запуск уже идёт" };

  const ac = new AbortController();
  const signal = ac.signal;
  launchAbort = ac;
  const abortErr = () => {
    const e = new Error("Отменено");
    e.code = "ABORTED";
    return e;
  };

  try {
    const settings = await loadSettings();
    const root = resolveInstanceRoot(settings);
    const nickname = (settings.nickname || "").trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(nickname)) {
      throw new Error("Ник: 3–16 символов, только латиница, цифры и _");
    }

    send("omni:status", { state: "manifest" });
    emit({ phase: "manifest" });
    const manifest = await fetchManifest(config.manifestUrl);
    if (signal.aborted) throw abortErr();
    log(`Сборка: ${manifest.packVersion} | Minecraft ${manifest.minecraft} | NeoForge ${manifest.neoForge}`);
    send("omni:manifest", manifest);

    send("omni:status", { state: "sync" });
    emit({ phase: "check", checked: 0, total: manifest.files.length });
    const syncRes = await sync({
      root,
      manifest,
      concurrency: config.downloadConcurrency,
      onProgress: (p) => emit(p),
      signal,
    });
    if (signal.aborted) throw abortErr();
    await saveSettings({ lastSeenPack: manifest.packVersion });
    const syncMsg = `Моды: скачано ${syncRes.downloaded}, удалено ${syncRes.deleted}`;
    log(syncMsg);
    emit({ phase: "sync-done", message: syncMsg });

    send("omni:status", { state: "prepare" });
    const prep = await mc.prepare({
      root,
      manifest,
      username: nickname,
      maxMemory: settings.maxMemory,
      minMemory: settings.minMemory,
      log,
      progress: (p) => emit(p),
      signal,
      javaRoot: path.join(userData, "java"),
    });
    if (signal.aborted) throw abortErr();

    send("omni:status", { state: "launch" });
    emit({ phase: "launch" });
    const child = await mc.spawnGame({ root, javaExe: prep.javaExe, args: prep.args, log, signal });
    gameChild = child;
    gameRunning = true;

    send("omni:status", { state: "running" });
    emit({ phase: "running" });

    child.on("close", (code) => {
      if (gameChild === child) gameChild = null;
      gameRunning = false;
      if (child.__omniCancelled) {
        log("Игра остановлена из лаунчера.");
        send("omni:status", { state: "cancelled" });
        return;
      }
      log(`Игра закрылась (код ${code}).`);
      send("omni:status", { state: "stopped", code });
    });
    child.on("error", (err) => {
      if (gameChild === child) gameChild = null;
      gameRunning = false;
      log("Ошибка процесса игры: " + err.message);
      send("omni:status", { state: "stopped", code: null });
    });

    return { ok: true };
  } catch (err) {
    const cancelled = signal.aborted || (err && err.code === "ABORTED");
    if (cancelled) {
      log("Запуск отменён.");
      send("omni:status", { state: "cancelled" });
      return { ok: false, cancelled: true, error: "Отменено" };
    }
    gameRunning = false;
    log("ОШИБКА: " + (err && err.stack ? err.stack : String(err)));
    send("omni:status", { state: "error", message: (err && err.message) || String(err) });
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    if (launchAbort === ac) launchAbort = null;
  }
});

// ---------- Окно ----------

function getPlatformIcon(filename) {
  const ext = process.platform === "win32" ? "ico" : "png";
  return path.join(__dirname, "app", "assets", "images", `${filename}.${ext}`);
}

function createMenu() {
  if (process.platform === "darwin") {
    const template = [
      {
        label: "Application",
        submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }],
      },
      {
        label: "Edit",
        submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: Number(process.env.OMNI_WIDTH) || 980,
    height: Number(process.env.OMNI_HEIGHT) || 552,
    minWidth: 900,
    minHeight: 500,
    icon: getPlatformIcon("freak-icon"),
    show: process.env.OMNI_HIDE !== "1",
    frame: false,
    backgroundColor: "#171614",
    webPreferences: {
      // Как в Helios: локальный интерфейс имеет доступ к require('electron')
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  win.loadURL(pathToFileURL(path.join(__dirname, "app", "app.ejs")).toString());
  win.removeMenu();
  win.resizable = true;

  win.on("closed", () => {
    win = null;
  });

  win.webContents.on("did-finish-load", () => {
    // Dev-режим: автостарт игры (для end-to-end теста без кликов)
    if (process.env.OMNI_AUTOSTART === "1") {
      setTimeout(() => send("omni:autostart"), 1200);
    }
    // Dev-режим: скриншот окна (OMNI_SHOT=path.png) через OMNI_SHOT_DELAY мс
    if (process.env.OMNI_SHOT) {
      const delay = Number(process.env.OMNI_SHOT_DELAY || 2500);
      setTimeout(async () => {
        try {
          if (process.env.OMNI_DUMP === "1") {
            const r = await win.webContents.executeJavaScript(`(() => {
              const out = {};
              for (const sel of ['body','#frameBar','#main','#landingContainer','#upper','#lower']) {
                const el = document.querySelector(sel); if (!el) { out[sel] = null; continue; }
                const cs = getComputedStyle(el); const b = el.getBoundingClientRect();
                out[sel] = { bg: cs.backgroundImage.slice(0,80), color: cs.backgroundColor, size: cs.backgroundSize, pos: cs.backgroundPosition, rect: [b.x,b.y,b.width,b.height].map(Math.round) };
              }
              out.errors = window.__omniErrors || [];
              return out;
            })()`);
            console.log("DUMP:", JSON.stringify(r, null, 1));
          }
          const img = await win.webContents.capturePage();
          console.log("SHOT SIZE:", JSON.stringify(img.getSize()), "visible:", win.isVisible());
          await fsp.writeFile(process.env.OMNI_SHOT, img.toPNG());
          console.log("SHOT SAVED:", process.env.OMNI_SHOT);
        } catch (e) {
          console.error("SHOT FAILED:", e);
        }
        if (process.env.OMNI_SHOT_KEEP !== "1") app.quit();
      }, delay);
    }
  });
}

// (Helios отключает аппаратное ускорение; здесь не отключаем — иначе capturePage пустой.)

app.on("ready", () => {
  createWindow();
  createMenu();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
