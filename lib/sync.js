"use strict";

// Синхронизация файлов сборки (моды, конфиги и т.д.) с манифестом.
//
// Важно про локальные моды:
//   Игрок может кинуть свои клиентские моды в instance/mods/ — они не входят
//   в манифест, лаунчер их не скачивает, не удаляет и никому не передаёт.
//   Удаляются только те файлы, которые были в прошлом манифесте и исчезли из нового.

const fsp = require("fs/promises");
const path = require("path");
const { download, verify, fileSize, pool, checkAbort } = require("./download");
const { readJson, writeJson } = require("./manifest");

function safeJoin(root, rel) {
  const base = path.resolve(root);
  const p = path.resolve(base, rel);
  if (p !== base && !p.startsWith(base + path.sep)) {
    throw new Error("недопустимый путь в манифесте: " + rel);
  }
  return p;
}

function norm(p) {
  return p.split("\\").join("/").toLowerCase();
}

/**
 * Список локальных (неуправляемых) jar-ов в mods/: всё, что лежит в mods/,
 * но не входит в манифест сборки. Лаунчер их не трогает.
 * @param {string} root папка игры
 * @param {string[]} managedPaths пути из манифеста (например mods/foo.jar)
 */
async function listLocalMods(root, managedPaths) {
  const modsDir = path.join(root, "mods");
  const managed = new Set(
    (managedPaths || []).filter((p) => p.toLowerCase().startsWith("mods/")).map((p) => norm(p.slice(5))),
  );
  let entries = [];
  try {
    entries = await fsp.readdir(modsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const lower = ent.name.toLowerCase();
    if (!lower.endsWith(".jar")) continue;
    if (managed.has(lower)) continue;
    let size = 0;
    try {
      size = (await fsp.stat(path.join(modsDir, ent.name))).size;
    } catch {}
    out.push({ name: ent.name, size });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Приводит папку игры в соответствие с манифестом:
 *  - качает недостающее/изменённое (sha256 + size);
 *  - удаляет то, что было в прошлом манифесте, но пропало из нового;
 *  - локальные моды в mods/ (не из манифеста) не трогает вообще.
 */
async function sync({ root, manifest, concurrency = 6, onProgress = () => {}, signal }) {
  const omniDir = path.join(root, ".omni");
  const lastPath = path.join(omniDir, "last-manifest.json");
  const last = await readJson(lastPath, null);
  checkAbort(signal);

  const files = manifest.files || [];
  const totalFiles = files.length;

  // 1. Проверяем, что уже есть
  const toDownload = [];
  let checked = 0;
  for (const f of files) {
    checkAbort(signal);
    const target = safeJoin(root, f.path);
    let ok = false;
    const sz = await fileSize(target);
    if (sz === f.size) ok = await verify(target, { sha256: f.sha256, size: f.size });
    if (!ok) toDownload.push(f);
    checked++;
    onProgress({ phase: "check", checked, total: totalFiles });
  }

  // 2. Качаем недостающее
  let bytes = 0;
  let done = 0;
  const totalBytes = toDownload.reduce((s, f) => s + (f.size || 0), 0);
  await pool(toDownload, concurrency, async (f) => {
    checkAbort(signal);
    const target = safeJoin(root, f.path);
    await download(f.url, target, {
      sha256: f.sha256,
      size: f.size,
      signal,
      onBytes: (n) => {
        bytes += n;
        onProgress({ phase: "sync", file: f.path, done, total: toDownload.length, bytes, totalBytes });
      },
    });
    done++;
    onProgress({ phase: "sync", file: f.path, done, total: toDownload.length, bytes, totalBytes });
  });

  // 3. Удаляем устаревшее: было в прошлом манифесте, нет в новом
  checkAbort(signal);
  const newPaths = new Set(files.map((f) => norm(f.path)));
  let deleted = 0;
  if (last && Array.isArray(last.files)) {
    for (const f of last.files) {
      if (!newPaths.has(norm(f.path))) {
        try {
          await fsp.unlink(safeJoin(root, f.path));
          deleted++;
        } catch {}
      }
    }
  }

  // 4. Локальные моды игрока: просто считаем, ничего не двигаем и не удаляем
  const localMods = await listLocalMods(root, files.map((f) => f.path));

  // 5. Запоминаем актуальный манифест только после успешной синхронизации
  await writeJson(lastPath, manifest);

  return { downloaded: toDownload.length, checked, deleted, localMods };
}

module.exports = { sync, safeJoin, listLocalMods };
