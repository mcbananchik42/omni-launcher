"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");

function hashFile(file, algo = "sha256") {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (c) => h.update(c));
    stream.on("end", () => resolve(h.digest("hex")));
  });
}

async function fileSize(file) {
  try {
    const st = await fsp.stat(file);
    return st.size;
  } catch {
    return -1;
  }
}

async function verify(file, { sha256, sha1, size }) {
  const sz = await fileSize(file);
  if (sz < 0) return false;
  if (typeof size === "number" && sz !== size) return false;
  if (sha256) return (await hashFile(file, "sha256")) === sha256;
  if (sha1) return (await hashFile(file, "sha1")) === sha1;
  return sz >= 0;
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

/** Скачивает url в dest с проверкой хэша и ретраями. */
async function download(url, dest, opts = {}) {
  // 6 попыток с нарастающей паузой: через прокси большие файлы иногда приходят
  // битыми/обрезанными, и с 3 быстрыми попытками не всегда успевает скачаться заново.
  const { sha256, sha1, size, retries = 6, onBytes } = opts;
  await ensureDir(path.dirname(dest));
  const part = dest + ".part";

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get("content-length")) || size || 0;

      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part);
        let received = 0;
        out.on("error", reject);
        // Node fetch отдаёт WHATWG ReadableStream — у него нет .pipe()/.on()
        const body = typeof res.body.pipe === "function" ? res.body : Readable.fromWeb(res.body);
        body.on("error", reject);
        body.on("data", (chunk) => {
          received += chunk.length;
          if (onBytes) onBytes(chunk.length, received, total);
        });
        body.pipe(out);
        out.on("finish", resolve);
      });

      if (sha256 || sha1) {
        const ok = await verify(part, { sha256, sha1, size });
        if (!ok) throw new Error("не совпал хэш");
      }
      await fsp.rename(part, dest);
      return true;
    } catch (e) {
      try {
        await fsp.unlink(part);
      } catch {}
      if (attempt === retries) throw new Error(`не удалось скачать ${path.basename(dest)}: ${e.message}`);
      await new Promise((r) => setTimeout(r, Math.min(4000, 600 * 2 ** (attempt - 1))));
    }
  }
  return false;
}

/** Параллельный запуск задач с ограничением concurrency. */
async function pool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, items.length); i++) workers.push(run());
  await Promise.all(workers);
  return results;
}

module.exports = { hashFile, fileSize, verify, ensureDir, download, pool };
