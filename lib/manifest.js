"use strict";

const fs = require("fs/promises");
const path = require("path");

async function fetchManifest(url) {
  const res = await fetch(url, { redirect: "follow", headers: { "cache-control": "no-cache" } });
  if (!res.ok) throw new Error(`Не удалось получить манифест (HTTP ${res.status})`);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Манифест повреждён (не JSON)");
  }
  if (!data || !Array.isArray(data.files)) throw new Error("Манифест неверного формата");
  return data;
}

async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8");
}

module.exports = { fetchManifest, readJson, writeJson };
