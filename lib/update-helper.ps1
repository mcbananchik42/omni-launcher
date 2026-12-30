param(
  [Parameter(Mandatory = $true)][int]$OldPid,
  [Parameter(Mandatory = $true)][string]$NewExe,
  [Parameter(Mandatory = $true)][string]$Target,
  [Parameter(Mandatory = $true)][string]$Log
)
# FreakLauncher self-update helper. ASCII only.
# Started by the launcher via WMI Win32_Process.Create, so it is not tied to
# the launcher's job object and survives the old process exit.
$ErrorActionPreference = 'Continue'

function Write-Log([string]$msg) {
  try {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -LiteralPath $Log -Value $line -Encoding UTF8
  } catch {}
}

function Get-Sha256([string]$path) {
  try {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
  } catch {
    return ""
  }
}

Write-Log ("update helper started (pid={0}, oldPid={1})" -f $PID, $OldPid)
Write-Log ("target: {0}" -f $Target)
Write-Log ("new exe: {0}" -f $NewExe)

try {
  if (-not (Test-Path -LiteralPath $NewExe)) {
    Write-Log "FAILED: downloaded update file not found"
    exit 2
  }
  $newHash = Get-Sha256 $NewExe
  if (-not $newHash) {
    Write-Log "FAILED: cannot hash downloaded update file"
    exit 2
  }
  Write-Log ("downloaded sha256: {0}" -f $newHash)

  $deadline = (Get-Date).AddSeconds(75)
  $copied = $false
  $lastNote = ""
  while ((Get-Date) -lt $deadline) {
    $busy = $false
    if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {
      $busy = $true
    }
    if (-not $busy) {
      # The portable NSIS stub (and its Electron children) hold the target exe
      # locked until they finish exiting. Wait until nothing runs from $Target.
      try {
        $holders = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq $Target }
        foreach ($hp in $holders) {
          if ($hp.ProcessId -ne $PID) { $busy = $true; break }
        }
      } catch {}
    }
    if (-not $busy) {
      try {
        Copy-Item -LiteralPath $NewExe -Destination $Target -Force -ErrorAction Stop
        $gotHash = Get-Sha256 $Target
        if ($gotHash -eq $newHash) {
          $copied = $true
          Write-Log ("replaced target ok, sha256: {0}" -f $gotHash)
          break
        } else {
          $note = "hash mismatch after copy: {0}" -f $gotHash
          if ($note -ne $lastNote) { Write-Log $note; $lastNote = $note }
        }
      } catch {
        $note = "copy attempt failed: " + $_.Exception.Message
        if ($note -ne $lastNote) { Write-Log $note; $lastNote = $note }
      }
    }
    Start-Sleep -Milliseconds 500
  }

  if (-not $copied) {
    Write-Log "FAILED: could not replace target within timeout; downloaded update file kept for next attempt"
    exit 1
  }

  # Delete the downloaded update file only after the replacement was verified.
  try {
    Remove-Item -LiteralPath $NewExe -Force -ErrorAction Stop
    Write-Log "removed downloaded update file"
  } catch {
    Write-Log ("warning: could not remove downloaded update file: {0}" -f $_.Exception.Message)
  }

  Start-Sleep -Milliseconds 400
  try {
    Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target) -ErrorAction Stop
    Write-Log "new launcher started"
  } catch {
    Write-Log ("FAILED: could not start updated launcher: {0}" -f $_.Exception.Message)
    exit 3
  }
  Write-Log "done"
  exit 0
} catch {
  Write-Log ("FAILED: unexpected error: {0}" -f $_.Exception.Message)
  exit 1
}
