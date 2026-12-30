param(
  [Parameter(Mandatory = $true)][string]$Config
)
# FreakLauncher game host. ASCII only.
# Started via WMI Win32_Process.Create: launches the game process with
# redirected stdout/stderr, reports its PID and waits for it to exit.
# Because it lives outside the launcher's job object, the game keeps running
# when the launcher window is closed.
$ErrorActionPreference = 'Stop'

function Write-TextFile([string]$path, [string]$text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $text, $enc)
}

$cfg = $null
try {
  $raw = [System.IO.File]::ReadAllText($Config, [System.Text.Encoding]::UTF8)
  $cfg = $raw | ConvertFrom-Json
  foreach ($f in @($cfg.outLog, $cfg.errLog, $cfg.sessionFile, $cfg.exitFile)) {
    if ($f -and (Test-Path -LiteralPath $f)) {
      try { Remove-Item -LiteralPath $f -Force -ErrorAction Stop } catch {}
    }
  }
  $argList = [string]$cfg.argsLine
  $p = Start-Process -FilePath $cfg.javaExe -ArgumentList $argList -WorkingDirectory $cfg.workDir -RedirectStandardOutput $cfg.outLog -RedirectStandardError $cfg.errLog -WindowStyle Hidden -PassThru
  $null = $p.Handle
  $sess = '{"javaPid":' + $p.Id + ',"hostPid":' + $PID + ',"startedAt":"' + (Get-Date).ToString('o') + '"}'
  Write-TextFile $cfg.sessionFile $sess
  $p.WaitForExit()
  $code = $p.ExitCode
  if ($null -eq $code) { $code = "" }
  Write-TextFile $cfg.exitFile ([string]$code)
  exit 0
} catch {
  $msg = $_.Exception.Message
  if ($cfg -and $cfg.exitFile) {
    try { Write-TextFile $cfg.exitFile ("error:" + $msg) } catch {}
  }
  exit 1
}
