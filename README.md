# FreakLauncher (ветка с оформлением Helios)

Лаунчер сборки сервера **FreakBanana** (Minecraft 1.21.1, NeoForge 21.1.268).
Оформление взято у [Helios Launcher](https://github.com/dscalzi/HeliosLauncher) (MIT),
а вся логика — своя: офлайн-ник, синхронизация модов с GitHub Releases, установка
NeoForge, запуск игры и локальные клиентские моды.

## Что умеет

- **Вход по нику** (3–16 символов: латиница, цифры, `_`). Никаких Microsoft/Mojang-аккаунтов.
- **Автосинхронизация сборки**: при нажатии «ИГРАТЬ» лаунчер берёт
  `manifest.json` последнего релиза `mcbananchik42/omni-pack`, докачивает новые и
  изменившиеся файлы, удаляет только те, что были в сборке раньше и исчезли из неё.
- **Локальные моды**: всё, что игрок сам положил в `mods/` и чего нет в манифесте,
  лаунчер не удаляет, не переносит и никуда не отправляет. Список и кнопка
  «Открыть папку mods» — в Настройках → Моды.
- **NeoForge 21.1.268**: установка установщика, библиотеки, нативы, ресурсы, аргументы.
  Нужна установленная **Java 21** (лаунчер сам находит её в системе).
- **Настройки**: память (2–12 ГБ), локальные моды, журнал, информация о сборке/папках.
- Никаких новостей, статуса сервера и лент — только сборка и запуск.

## Запуск из исходников

```powershell
npm install          # если node_modules ещё нет
npm start
```

> В `node_modules` этого репозитория electron уже установлен вручную; при чистой
> установке `npm install` скачает Electron и `ejs-electron`.

## Сборка portable exe

```powershell
npm run dist:win -- --config.win.signAndEditExecutable=false   # dist/FreakLauncher-<версия>-portable.exe
```

## Где лежат файлы

| Что | Где |
|---|---|
| Настройки (ник, память) | `%APPDATA%\omni-launcher\settings.json` |
| Папка игры | `%APPDATA%\omni-launcher\instance` |
| Моды сборки и локальные моды | `...\instance\mods` |
| Логи игры | `...\instance\logs` |
| Служебное (последний манифест) | `...\instance\.omni` |

## Переменные окружения (для тестов)

| Переменная | Назначение |
|---|---|
| `OMNI_INSTANCE_DIR` | другая папка игры |
| `OMNI_MANIFEST_URL` | другой URL манифеста |
| `OMNI_SERVER_ADDRESS` | подпись/адрес под кнопкой ИГРАТЬ |
| `OMNI_DEV_VIEW` | `login` / `landing` / `settings` / `mods` — открыть экран для скриншота |
| `OMNI_BG` | номер фона 0–7 |
| `OMNI_AUTOSTART=1` | автоматически нажать «ИГРАТЬ» после загрузки |
| `OMNI_HIDE=1` | скрытое окно (для скриншотов без показа окна) |
| `OMNI_SHOT` + `OMNI_SHOT_DELAY` | сохранить скриншот окна в файл |

## Структура

```
index.js                 главный процесс: окно, IPC, сценарий запуска
lib/config.js            настройки (имя сервера, URL манифеста, память)
lib/manifest.js          загрузка/чтение манифеста
lib/download.js          скачивание с проверкой sha256 и докачкой
lib/sync.js              синхронизация сборки, локальные моды не трогает
lib/mc.js                Java, NeoForge, библиотеки, ресурсы, аргументы, запуск
app/app.ejs              страница (подключает frame/login/landing/settings/overlay)
app/*.ejs                разметка экранов в стиле Helios
app/assets/css/launcher.css   стили Helios (без изменений)
app/assets/css/omni.css       небольшие наши дополнения
app/assets/js/omni.js    вся логика интерфейса
app/assets/{fonts,images}     шрифты Avenir/Ringbearer, фоны, печать
```

## Как обновлять сборку

1. Добавить/убрать `.jar` или конфиги в `omni-pack/mods` / `omni-pack/config`.
2. Запустить `publish.bat` в папке `omni-pack`.
3. Игроки при следующем нажатии «ИГРАТЬ» получат новую сборку.

## Лицензия

Код FreakLauncher — MIT. Стили, шрифты, фоны и разметка экранов основаны на
Helios Launcher © Daniel Scalzi (MIT, см. `LICENSE.txt`).
