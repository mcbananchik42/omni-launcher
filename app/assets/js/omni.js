"use strict";

// Рендерер FreakLauncher (оформление Helios, логика наша).
// nodeIntegration включён (как в Helios), поэтому require('electron') доступен напрямую.

const { ipcRenderer } = require("electron");

const $ = (id) => document.getElementById(id);

const ui = {
  loading: $("loadingContainer"),
  loadText: $("omniLoadText"),
  login: $("loginContainer"),
  loginForm: $("loginForm"),
  loginNick: $("loginUsername"),
  loginBtn: $("loginButton"),
  loginError: $("loginNickError"),
  landing: $("landingContainer"),
  userText: $("user_text"),
  avatarLetter: $("omniAvatarLetter"),
  avatarImg: $("omniAvatarImg"),
  avatarOverlay: $("avatarOverlay"),
  settingsBtn: $("settingsMediaButton"),
  packTitle: $("omniPackTitle"),
  packMeta: $("omniPackMeta"),
  packVersion: $("player_count"),
  launchBtn: $("launch_button"),
  launchLabel: $("server_selection_button"),
  launchContent: $("launch_content"),
  launchDetails: $("launch_details"),
  progressLabel: $("launch_progress_label"),
  progressBar: $("launch_progress"),
  progressText: $("launch_details_text"),
  cancelBtn: $("omniCancelBtn"),
  closeBtn: $("omniCloseBtn"),
  settings: $("settingsContainer"),
  settingsDone: $("settingsNavDone"),
  memSlider: $("omniMemSlider"),
  memValue: $("omniMemValue"),
  gameDirPath: $("omniGameDirPath"),
  log: $("omniLog"),
  overlay: $("overlayContainer"),
  ovTitle: $("overlayTitle"),
  ovDesc: $("overlayDesc"),
  ovOk: $("overlayAcknowledge"),
  ovCancel: $("overlayDismiss"),
};

const NICK_RE = /^[A-Za-z0-9_]{3,16}$/;
const VIEWS = { login: ui.login, landing: ui.landing, settings: ui.settings, loading: ui.loading };

let state = null;
let busy = false; // идёт синхронизация/подготовка/запуск
let running = false; // игра запущена
let lastPct = 0;
let saveTimer = null;
let overlayHandlers = { ok: null, cancel: null };
const logLines = [];

// ---------- Утилиты ----------

/** Название сборки для показа игроку: дата и время вместо служебного тега. */
function fmtPack(v) {
  if (!v) return "—";
  let m = /^(\d{2}\.\d{2}\.\d{4})_(\d{2})-(\d{2})$/.exec(v);
  if (m) return `${m[1]} ${m[2]}:${m[3]}`;
  m = /^pack-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(v);
  if (m) return `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}`;
  return v;
}

// ---------- Масштаб под размер окна ----------

const CANVAS_W = 980;
const CANVAS_H = 552;
function fitCanvas() {
  const canvas = $("appCanvas");
  if (!canvas) return;
  const sx = window.innerWidth / CANVAS_W;
  const sy = window.innerHeight / CANVAS_H;
  canvas.style.transform = `scale(${sx}, ${sy})`;
}
window.addEventListener("resize", fitCanvas);
fitCanvas();

function showView(name) {
  for (const key of Object.keys(VIEWS)) {
    VIEWS[key].style.display = key === name ? (key === "login" || key === "settings" ? "flex" : "block") : "none";
  }
}

function addLog(line) {
  if (line == null) return;
  const text = String(line);
  for (const part of text.split(/\r?\n/)) {
    if (!part.trim()) continue;
    logLines.push(part);
  }
  if (logLines.length > 1000) logLines.splice(0, logLines.length - 1000);
  if (ui.log) {
    ui.log.textContent = logLines.join("\n");
    ui.log.scrollTop = ui.log.scrollHeight;
  }
  // дублируем в консоль devtools — удобно для отладки
  console.log("[omni]", text.replace(/\s+$/, ""));
}

// ---------- Оверлей (в стиле Helios) ----------

function showOverlay({ title, desc, okText, cancelText, onOk, onCancel }) {
  ui.ovTitle.textContent = title || "";
  ui.ovDesc.textContent = desc || "";
  ui.ovOk.textContent = okText || "ОК";
  ui.ovOk.style.display = "";
  if (cancelText) {
    ui.ovCancel.textContent = cancelText;
    ui.ovCancel.style.display = "inline-block";
  } else {
    ui.ovCancel.style.display = "none";
  }
  overlayHandlers = { ok: onOk || hideOverlay, cancel: onCancel || hideOverlay };
  ui.overlay.style.display = "flex";
  ui.ovOk.focus();
}

function hideOverlay() {
  ui.overlay.style.display = "none";
  overlayHandlers = { ok: null, cancel: null };
}

/** Оверлей без кнопок — пока идёт скачивание обновления. */
function showBusyOverlay(title, desc) {
  showOverlay({ title, desc });
  ui.ovOk.style.display = "none";
  ui.ovCancel.style.display = "none";
}

ui.ovOk.addEventListener("click", () => {
  const h = overlayHandlers.ok;
  hideOverlay();
  if (h) h();
});
ui.ovCancel.addEventListener("click", () => {
  const h = overlayHandlers.cancel;
  hideOverlay();
  if (h) h();
});
document.addEventListener("keydown", (e) => {
  if (ui.overlay.style.display === "flex") {
    if (e.key === "Enter") {
      e.preventDefault();
      if (ui.ovOk.style.display !== "none") ui.ovOk.click();
    } else if (e.key === "Escape" && ui.ovCancel.style.display !== "none") {
      e.preventDefault();
      ui.ovCancel.click();
    }
    return;
  }
  if ((e.key === "I" || e.key === "i") && e.ctrlKey && e.shiftKey) {
    ipcRenderer.send("omni:window", "devtools");
  }
});

// ---------- Окно (кнопки рамки Helios) ----------

document.querySelectorAll(".fCb").forEach((b) => b.addEventListener("click", () => ipcRenderer.send("omni:window", "close")));
document.querySelectorAll(".fRb").forEach((b) =>
  b.addEventListener("click", () => {
    ipcRenderer.send("omni:window", "maximize");
    if (document.activeElement) document.activeElement.blur();
  }),
);
document.querySelectorAll(".fMb").forEach((b) =>
  b.addEventListener("click", () => {
    ipcRenderer.send("omni:window", "minimize");
    if (document.activeElement) document.activeElement.blur();
  }),
);

// ---------- Экран ника ----------

let loginFrom = "landing";

function setLoginError(show) {
  ui.loginError.style.opacity = show ? "1" : "0";
}

function openLogin(from) {
  loginFrom = from || "landing";
  if (busy || running) return;
  if (state && state.nickname) ui.loginNick.value = state.nickname;
  ui.loginBtn.disabled = !NICK_RE.test(ui.loginNick.value.trim());
  setLoginError(false);
  showView("login");
  setTimeout(() => {
    ui.loginNick.focus();
    ui.loginNick.select();
  }, 50);
}

ui.loginNick.addEventListener("input", () => {
  const v = ui.loginNick.value.trim();
  ui.loginBtn.disabled = !NICK_RE.test(v);
  if (NICK_RE.test(v)) setLoginError(false);
});
ui.loginNick.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    ui.loginForm.requestSubmit ? ui.loginForm.requestSubmit() : ui.loginBtn.click();
  }
});

ui.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const nick = ui.loginNick.value.trim();
  if (!NICK_RE.test(nick)) {
    setLoginError(true);
    ui.loginForm.classList.remove("shake");
    void ui.loginForm.offsetWidth;
    ui.loginForm.classList.add("shake");
    return;
  }
  setLoginError(false);
  try {
    const saved = await ipcRenderer.invoke("omni:save-settings", { nickname: nick });
    state.nickname = saved.nickname;
    refreshUser();
    showView("landing");
    addLog(`Ник: ${state.nickname}`);
    afterLoginReady();
  } catch (err) {
    showOverlay({ title: "Не удалось сохранить ник", desc: String(err && err.message ? err.message : err) });
  }
});

ui.avatarOverlay.addEventListener("click", () => openLogin("landing"));

// ---------- Лендинг ----------

const AVATAR_URLS = (nick) => [
  `https://mc-heads.net/avatar/${encodeURIComponent(nick)}/64`,
  `https://minotar.net/helm/${encodeURIComponent(nick)}/64.png`,
];

let avatarNick = "";

// Аватарка — лицо скина Minecraft по нику. Если сервис недоступен
// (или ника нет в базе) — остаётся буква-заглушка.
function refreshAvatar(nick) {
  if (!ui.avatarImg || !ui.avatarLetter) return;
  if (nick === avatarNick) return;
  avatarNick = nick;
  ui.avatarImg.style.display = "none";
  ui.avatarImg.removeAttribute("src");
  ui.avatarLetter.style.display = "flex";
  if (!NICK_RE.test(nick)) return;
  const urls = AVATAR_URLS(nick);
  const tryLoad = (i) => {
    if (avatarNick !== nick || i >= urls.length) return;
    const probe = new Image();
    probe.onload = () => {
      if (avatarNick !== nick) return;
      ui.avatarImg.src = urls[i];
      ui.avatarImg.style.display = "block";
      ui.avatarLetter.style.display = "none";
    };
    probe.onerror = () => {
      if (avatarNick === nick) tryLoad(i + 1);
    };
    probe.src = urls[i];
  };
  tryLoad(0);
}

function refreshUser() {
  const nick = (state && state.nickname) || "";
  ui.userText.textContent = nick || "Игрок";
  ui.avatarLetter.textContent = nick ? nick.charAt(0) : "?";
  ui.userText.style.minWidth = "";
  refreshAvatar(nick);
}

function fillDirUi() {
  if (!state) return;
  const path = state.instanceDir || (state.gameDir ? state.gameDir : state.defaultInstanceDir);
  if (ui.gameDirPath) ui.gameDirPath.textContent = path || "—";
}

function refreshLanding() {
  refreshUser();
  ui.packMeta.textContent = `Minecraft ${state.minecraft} · NeoForge ${state.neoForge}`;
  ui.packVersion.textContent = state.packVersion ? fmtPack(state.packVersion) : (state.offline ? "не в сети" : "—");
  ui.launchLabel.textContent = state.serverAddress
    ? state.serverAddress
    : `${state.serverName} · ${state.minecraft} · NeoForge`;
}

function setLaunching(on) {
  if (on) {
    ui.launchContent.style.display = "none";
    ui.launchDetails.style.display = "inline-flex";
    ui.cancelBtn.disabled = false;
    ui.cancelBtn.textContent = "ОТМЕНА";
    ui.cancelBtn.style.display = "";
  } else {
    ui.launchContent.style.display = "inline-flex";
    ui.launchDetails.style.display = "none";
  }
}

function setProgress(pct, text) {
  if (pct != null && isFinite(pct)) {
    lastPct = Math.max(0, Math.min(100, pct));
    ui.progressBar.value = lastPct;
    ui.progressLabel.textContent = Math.round(lastPct) + "%";
  } else {
    ui.progressLabel.textContent = lastPct > 0 ? Math.round(lastPct) + "%" : "...";
  }
  if (text != null) ui.progressText.textContent = text;
}

// ---------- Настройки ----------

function memText(mb) {
  const gb = mb / 1024;
  return (Number.isInteger(gb) ? String(gb) : gb.toFixed(1)) + " ГБ";
}

function setMemoryUi(mb) {
  const v = Math.min(12288, Math.max(2048, Number(mb) || 4096));
  ui.memSlider.value = String(v);
  ui.memValue.textContent = memText(v);
}

function switchTab(tab) {
  document.querySelectorAll(".settingsNavItem").forEach((b) => {
    if (b.dataset.tab === tab) b.setAttribute("selected", "");
    else b.removeAttribute("selected");
  });
  document.querySelectorAll(".settingsTab").forEach((t) => {
    t.style.display = t.dataset.tab === tab ? "block" : "none";
  });
  if (tab === "log") {
    ui.log.textContent = logLines.join("\n");
    ui.log.scrollTop = ui.log.scrollHeight;
  }
}

function openSettings(tab) {
  if (busy || running) return;
  if (state) setMemoryUi(state.maxMemory);
  fillAbout();
  switchTab(tab || "game");
  showView("settings");
}

function closeSettings() {
  showView("landing");
}

function fillAbout() {
  if (!state) return;
  $("omniAboutVersion").textContent = state.launcherVersion;
  $("omniAboutMc").textContent = state.minecraft;
  $("omniAboutNeo").textContent = state.neoForge;
  $("omniAboutPack").textContent = state.packVersion ? fmtPack(state.packVersion) : (state.offline ? "не в сети" : "—");
  $("omniAboutDir").textContent = state.instanceDir;
  $("omniAboutManifest").textContent = state.manifestUrl;
  fillDirUi();
}

// ---------- Папка Minecraft ----------

let pendingUpdate = null;
let pendingLauncherUpdate = null;

function showUpdateNotice() {
  if (!pendingUpdate) return;
  const u = pendingUpdate;
  pendingUpdate = null;
  showOverlay({
    title: "Доступно обновление",
    desc: fmtPack(u.to),
    okText: "ОК",
  });
}

function showLauncherUpdateNotice() {
  if (!pendingLauncherUpdate) {
    showUpdateNotice();
    return;
  }
  const u = pendingLauncherUpdate;
  pendingLauncherUpdate = null;
  showOverlay({
    title: "Доступно обновление лаунчера",
    desc: `Версия ${u.version}`,
    okText: "ОБНОВИТЬ",
    cancelText: "ПОЗЖЕ",
    onOk: async () => {
      showBusyOverlay("Обновление лаунчера", "Скачиваю новую версию...");
      let res;
      try {
        res = await ipcRenderer.invoke("omni:install-launcher-update", u);
      } catch (e) {
        res = { ok: false, error: String(e && e.message ? e.message : e) };
      }
      if (res && res.ok) {
        ui.ovDesc.textContent = "Перезапускаю лаунчер...";
      } else {
        showOverlay({
          title: "Не удалось обновить лаунчер",
          desc: (res && res.error) || "неизвестная ошибка",
          okText: "ОК",
          onOk: () => showUpdateNotice(),
        });
      }
    },
    onCancel: () => showUpdateNotice(),
  });
}

async function applyGameDir(dir) {
  const saved = await ipcRenderer.invoke("omni:set-game-dir", { gameDir: dir || "" });
  state.gameDir = saved.gameDir;
  state.gameDirChosen = true;
  state.instanceDir = saved.instanceDir;
  fillAbout();
  addLog(`Папка Minecraft: ${state.instanceDir}`);
}

/** Первый запуск: предлагаем выбрать папку для игры или оставить папку по умолчанию. */
function showDirPrompt() {
  const cur = state.gameDir ? state.instanceDir : state.defaultInstanceDir;
  showOverlay({
    title: "Папка Minecraft",
    desc: `Где хранить игру?\n${cur}\n\nВнутри будет создана папка FreakBanana.`,
    okText: "ВЫБРАТЬ ПАПКУ",
    cancelText: "ПО УМОЛЧАНИЮ",
    onOk: async () => {
      let res;
      try {
        res = await ipcRenderer.invoke("omni:choose-dir");
      } catch (e) {
        res = { ok: false, error: String(e && e.message ? e.message : e) };
      }
      if (!res || !res.ok) {
        showDirPrompt();
        return;
      }
      try {
        await applyGameDir(res.gameDir);
      } catch (e) {
        addLog("Не удалось сохранить папку: " + (e && e.message ? e.message : e));
      }
      showLauncherUpdateNotice();
    },
    onCancel: async () => {
      try {
        await applyGameDir("");
      } catch (e) {
        addLog("Не удалось сохранить папку: " + (e && e.message ? e.message : e));
      }
      showLauncherUpdateNotice();
    },
  });
}

function afterLoginReady() {
  if (!state.gameDirChosen) showDirPrompt();
  else showLauncherUpdateNotice();
}

ui.settingsBtn.addEventListener("click", () => openSettings("game"));
ui.settingsDone.addEventListener("click", async () => {
  clearTimeout(saveTimer);
  try {
    const saved = await ipcRenderer.invoke("omni:save-settings", { maxMemory: Number(ui.memSlider.value) });
    state.maxMemory = saved.maxMemory;
  } catch {}
  closeSettings();
});

document.querySelectorAll(".settingsNavItem").forEach((b) =>
  b.addEventListener("click", () => {
    if (b.dataset.tab) switchTab(b.dataset.tab);
  }),
);

ui.memSlider.addEventListener("input", () => {
  const mb = Number(ui.memSlider.value);
  ui.memValue.textContent = memText(mb);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const saved = await ipcRenderer.invoke("omni:save-settings", { maxMemory: mb });
      if (state) state.maxMemory = saved.maxMemory;
    } catch {}
  }, 300);
});

$("omniChooseDirBtn").addEventListener("click", async () => {
  try {
    const res = await ipcRenderer.invoke("omni:choose-dir");
    if (res && res.ok) await applyGameDir(res.gameDir);
  } catch (e) {
    addLog("Не удалось выбрать папку: " + (e && e.message ? e.message : e));
  }
});
$("omniDefaultDirBtn").addEventListener("click", async () => {
  try {
    await applyGameDir("");
  } catch (e) {
    addLog("Не удалось выбрать папку: " + (e && e.message ? e.message : e));
  }
});
$("omniOpenGameBtn").addEventListener("click", () => ipcRenderer.invoke("omni:open", "game"));
$("omniOpenLogsBtn").addEventListener("click", () => ipcRenderer.invoke("omni:open", "logs"));
$("omniClearLogBtn").addEventListener("click", () => {
  logLines.length = 0;
  ui.log.textContent = "";
});

// ---------- Запуск игры ----------

async function play() {
  if (busy || running) return;
  const nick = (state.nickname || "").trim();
  if (!NICK_RE.test(nick)) {
    openLogin("landing");
    return;
  }

  busy = true;
  lastPct = 0;
  setLaunching(true);
  setProgress(0, "Проверяю обновления сборки...");
  addLog("—".repeat(30));
  addLog(`Запуск: ${nick}`);

  let res;
  try {
    res = await ipcRenderer.invoke("omni:play");
  } catch (e) {
    res = { ok: false, error: String(e && e.message ? e.message : e) };
  }
  if (!res || !res.ok) {
    busy = false;
    running = false;
    setLaunching(false);
    if (!(res && res.cancelled)) addLog("Не удалось запустить: " + ((res && res.error) || "неизвестная ошибка"));
  }
}

ui.launchBtn.addEventListener("click", play);

// Отмена запуска (а если игра уже запущена — остановить её)
ui.cancelBtn.addEventListener("click", async () => {
  if (ui.cancelBtn.disabled) return;
  ui.cancelBtn.disabled = true;
  ui.cancelBtn.textContent = running ? "ОСТАНОВКА..." : "ОТМЕНА...";
  if (running) ui.progressText.textContent = "Останавливаю игру...";
  else ui.progressText.textContent = "Отменяю...";
  try {
    await ipcRenderer.invoke("omni:cancel");
  } catch {}
});

// Кнопка «Закрыть» в лаунчере: если идёт загрузка — сначала отменяем её
ui.closeBtn.addEventListener("click", async () => {
  if (busy && !running) {
    try {
      await ipcRenderer.invoke("omni:cancel");
    } catch {}
  }
  ipcRenderer.send("omni:window", "close");
});

// ---------- События из главного процесса ----------

ipcRenderer.on("omni:progress", (_e, p) => {
  if (!p) return;
  if (p.pct != null) setProgress(p.pct, p.text);
  else {
    ui.progressLabel.textContent = "...";
    if (p.text) ui.progressText.textContent = p.text;
  }
});

ipcRenderer.on("omni:log", (_e, line) => addLog(line));

ipcRenderer.on("omni:status", (_e, s) => {
  if (!s) return;
  if (s.state === "running") {
    busy = true;
    running = true;
    setLaunching(true);
    setProgress(100, "Игра запущена");
    ui.cancelBtn.disabled = false;
    ui.cancelBtn.textContent = "ОСТАНОВИТЬ";
  } else if (s.state === "cancelled") {
    busy = false;
    running = false;
    setLaunching(false);
  } else if (s.state === "stopped") {
    busy = false;
    running = false;
    setLaunching(false);
    if (s.code != null && s.code !== 0) {
      showOverlay({
        title: "Игра закрылась с ошибкой",
        desc: `Код выхода: ${s.code}. Подробности — в журнале (Настройки → Журнал).`,
      });
    }
  } else if (s.state === "error") {
    busy = false;
    running = false;
    setLaunching(false);
    const msg = s.message || "Неизвестная ошибка";
    showOverlay({
      title: "Не удалось запустить игру",
      desc: `${msg}\n\nПодробности — в журнале (Настройки → Журнал).`,
    });
  }
});

ipcRenderer.on("omni:launcher-update-progress", (_e, p) => {
  if (!p || ui.overlay.style.display !== "flex") return;
  const rec = Number(p.received) || 0;
  const tot = Number(p.total) || 0;
  ui.ovTitle.textContent = "Обновление лаунчера";
  if (tot > 0) {
    const pct = Math.min(100, Math.round((rec / tot) * 100));
    ui.ovDesc.textContent = `Скачиваю новую версию... ${pct}% (${(rec / 1048576).toFixed(1)} / ${(tot / 1048576).toFixed(1)} МБ)`;
  } else {
    ui.ovDesc.textContent = `Скачано ${(rec / 1048576).toFixed(1)} МБ`;
  }
});

ipcRenderer.on("omni:manifest", (_e, manifest) => {
  if (!manifest || !state) return;
  state.packVersion = manifest.packVersion;
  state.minecraft = manifest.minecraft;
  state.neoForge = manifest.neoForge;
  refreshLanding();
  fillAbout();
});

ipcRenderer.on("omni:autostart", () => {
  // dev-режим для end-to-end теста
  if (state && NICK_RE.test(state.nickname || "")) {
    showView("landing");
    play();
  }
});

// ---------- Старт ----------

(async function init() {
  // Пока грузится состояние — показываем спиннер Helios.
  showView("loading");
  try {
    state = await ipcRenderer.invoke("omni:state");
  } catch (e) {
    ui.loadText.textContent = "Ошибка запуска: " + (e && e.message ? e.message : e);
    return;
  }
  refreshLanding();
  setMemoryUi(state.maxMemory);
  fillAbout();
  pendingUpdate = state.update || null;
  pendingLauncherUpdate = state.launcherUpdate || null;
  addLog(`${state.launcherName} ${state.launcherVersion}`);
  if (state.offline) addLog("Нет связи с GitHub — показана последняя известная версия сборки.");

  // Dev-режим: принудительно показать нужный экран (для скриншотов/тестов)
  const dev = state.devView;
  if (dev === "login") {
    if (!state.nickname) state.nickname = "";
    showView("landing");
    openLogin("landing");
  } else if (dev === "settings") {
    if (!state.nickname) state.nickname = "Steve";
    showView("landing");
    showView("settings");
    setMemoryUi(state.maxMemory);
    fillAbout();
    switchTab("game");
  } else if (dev === "landing") {
    if (!state.nickname) state.nickname = "Steve";
    refreshLanding();
    showView("landing");
  } else if (NICK_RE.test((state.nickname || "").trim())) {
    showView("landing");
    afterLoginReady();
  } else {
    showView("landing");
    openLogin("landing");
  }
})();
