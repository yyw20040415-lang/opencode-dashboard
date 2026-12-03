$port = if ($env:PORT) { [int]$env:PORT } else { 8790 }
$conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $conns) { Write-Host "Dashboard not running on port $port"; return }
$procs = $conns | Select-Object -ExpandProperty OwningProcess -Unique
foreach ($procId in $procs) {
  try { Stop-Process -Id $procId -Force -ErrorAction Stop; Write-Host "Stopped dashboard (PID $procId) on port $port" }
  catch { Write-Host "Could not stop PID $procId : $($_.Exception.Message)" }
}
