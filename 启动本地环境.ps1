param([switch] $NoBrowser)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $projectRoot

function Test-LocalPort([int] $Port) {
  try {
    $client = [System.Net.Sockets.TcpClient]::new()
    $task = $client.ConnectAsync("127.0.0.1", $Port)
    if (-not $task.Wait(500)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    if ($client) { $client.Dispose() }
  }
}

function Wait-LocalPort([int] $Port, [int] $Seconds = 30) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-LocalPort $Port) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

$dockerReady = $false
if (Get-Command docker -ErrorAction SilentlyContinue) {
  docker info *> $null
  $dockerReady = $LASTEXITCODE -eq 0
}

if ($dockerReady) {
  Write-Host "正在通过 Docker 启动应用和 PostgreSQL..." -ForegroundColor Cyan
  if (-not $NoBrowser) {
    Start-Process powershell -WindowStyle Hidden -ArgumentList @(
      "-NoProfile",
      "-Command",
      "Start-Sleep -Seconds 8; Start-Process 'http://localhost:3000'"
    )
  }
  docker compose up --build
  exit $LASTEXITCODE
}

if (-not (Test-LocalPort 5432) -and (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
  wsl.exe -d Ubuntu -u root -- bash -lc "command -v pg_ctlcluster >/dev/null 2>&1"
  if ($LASTEXITCODE -eq 0) {
    $keeper = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq "wsl.exe" -and
      $_.CommandLine -like "*pg_ctlcluster 16 main start*" -and
      $_.CommandLine -like "*sleep infinity*"
    }
    if (-not $keeper) {
      Start-Process wsl.exe -WindowStyle Hidden -ArgumentList '-d Ubuntu -u root -- bash -lc "pg_ctlcluster 16 main start >/dev/null 2>&1 || true; exec sleep infinity"'
    }
  }
}

if (-not (Wait-LocalPort 5432 30)) {
  throw "PostgreSQL 未启动。请安装 Docker Desktop，或在 WSL Ubuntu 中安装 PostgreSQL。"
}

Write-Host "PostgreSQL 已就绪。" -ForegroundColor Green
if (-not (Test-Path "node_modules")) {
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

npm run db:migrate
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not $NoBrowser) {
  Start-Process powershell -WindowStyle Hidden -ArgumentList @(
    "-NoProfile",
    "-Command",
    "Start-Sleep -Seconds 3; Start-Process 'http://localhost:3000'"
  )
}

Write-Host "正在启动系统：http://localhost:3000" -ForegroundColor Cyan
npm run dev
exit $LASTEXITCODE
