param([switch]$Background)
$ErrorActionPreference = 'Stop'
if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }
if (-not $env:PORT) { $env:PORT = '8790' }
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$port = [int]$env:PORT
$url = "http://127.0.0.1:$port"

$existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Dashboard already running: $url"
  try { Start-Process $url } catch {}
  return
}

try { Start-Process $url } catch { Write-Host "Open $url in your browser." }

if ($Background) {
  $out = Join-Path $root 'dashboard.log'
  $err = Join-Path $root 'dashboard.err.log'
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err
  Write-Host "Dashboard started in background: $url"
  Write-Host "Logs: dashboard.log / dashboard.err.log    Stop with stop-dashboard.cmd"
} else {
  Write-Host ""
  Write-Host "  OpenCode dashboard: $url"
  Write-Host "  Close this window to stop the server."
  Write-Host ""
  node server.js
}
