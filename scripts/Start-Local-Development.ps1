param([int]$Port = 3001, [int]$DatabasePort = 55432, [string]$PostgresRuntimeSource = $env:ZHIXU_DEV_POSTGRES_RUNTIME)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent

$next = Join-Path $projectRoot 'node_modules\.bin\next.cmd'
if (-not (Test-Path -LiteralPath $next -PathType Leaf)) { throw 'Install project dependencies before starting local development.' }
& (Join-Path $PSScriptRoot 'Initialize-Local-DevDatabase.ps1') -Port $DatabasePort -PostgresRuntimeSource $PostgresRuntimeSource | Out-Host

$localEnvironmentPath = Join-Path $projectRoot '.env.local'
if (Test-Path -LiteralPath $localEnvironmentPath -PathType Leaf) {
    Get-Content -LiteralPath $localEnvironmentPath -Encoding UTF8 | ForEach-Object {
        if ($_ -match '^\s*([^#=]+)=(.*)$') {
            $key = $matches[1].Trim()
            $value = $matches[2].Trim().Trim('"').Trim("'")
            Set-Item -LiteralPath "Env:$key" -Value $value
        }
    }
}

$listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
    Write-Host "ZhiXu development server is already available at http://localhost:$Port/"
    exit 0
}

Set-Location -LiteralPath $projectRoot
Write-Host "Starting ZhiXu development server at http://localhost:$Port/"
& $next dev --hostname 127.0.0.1 --port $Port
