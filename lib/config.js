"use strict";

// Настройки лаунчера. Можно переопределить через переменные окружения
// (удобно для локального теста без GitHub).
const config = {
  launcherName: "FreakLauncher",
  launcherVersion: "0.5.4",
  // Репозиторий с релизами лаунчера: с него игроки автоматически получают новые версии.
  launcherRepo: "mcbananchik42/omni-launcher",
  // Название сервера/сборки
  serverName: "FreakBanana",
  packTitle: "FreakBanana",
  // Манифест сборки. Всегда отдаёт актуальный файл последнего релиза.
  manifestUrl:
    process.env.OMNI_MANIFEST_URL ||
    "https://github.com/mcbananchik42/omni-pack/releases/latest/download/manifest.json",
  // Адрес сервера (подпись под кнопкой ИГРАТЬ). Можно поменять в любой момент.
  serverAddress: process.env.OMNI_SERVER_ADDRESS || "",
  // Сколько потоков на скачивание
  downloadConcurrency: 6,
  // Память по умолчанию (МБ)
  defaultMaxMemory: 4096,
  defaultMinMemory: 1024,
};

module.exports = config;
