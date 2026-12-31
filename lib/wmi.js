"use strict";

// Запуск процесса через WMI (Win32_Process.Create).
// Обычный child_process.spawn из Electron попадает в job-объект лаунчера и
// убивается при его выходе. Процессы, созданные через WMI, живут отдельно:
// это нужно и для помощника обновления лаунчера, и для самой игры.

const { spawnSync } = require("child_process");

function psSingleQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/**
 * Создаёт процесс через Win32_Process.Create и возвращает его PID.
 * Бросает Error, если WMI не смог создать процесс.
 */
function wmiCreateProcess(commandLine, cwd = "") {
  const wmi = [
    "$ErrorActionPreference = 'Stop'",
    // ShowWindow = 0 (SW_HIDE): без этого WMI-процесс (powershell.exe помощника
    // обновления или хоста игры) на миг открывает видимое окно консоли.
    // CreateFlags WMI здесь не принимает (ReturnValue 21), поэтому только ShowWindow.
    "$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
    "$startup.ShowWindow = 0",
    `$r = ([wmiclass]'Win32_Process').Create(${psSingleQuote(commandLine)}, ${psSingleQuote(cwd || "")}, $startup)`,
    "if ($r.ReturnValue -ne 0) { Write-Output ('ERR ' + $r.ReturnValue); exit 1 }",
    "Write-Output $r.ProcessId",
  ].join("; ");
  const encoded = Buffer.from(wmi, "utf16le").toString("base64");
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
  });
  if (res.error) throw new Error("Не удалось запустить WMI-помощник: " + res.error.message);
  const out = String(res.stdout || "").trim();
  const lastLine = out ? out.split(/\r?\n/)[out.split(/\r?\n/).length - 1].trim() : "";
  const m = /^(\d+)$/.exec(lastLine);
  if (res.status !== 0 || !m) {
    const detail = (out || String(res.stderr || "").trim()).replace(/\s+/g, " ").slice(0, 200);
    throw new Error("WMI Win32_Process.Create не сработал" + (detail ? ": " + detail : ""));
  }
  return Number(m[1]);
}

module.exports = { wmiCreateProcess, psSingleQuote };
