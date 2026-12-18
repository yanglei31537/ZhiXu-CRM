param(
    [int]$Port = 55432,
    [string]$PostgresRuntimeSource = $env:ZHIXU_DEV_POSTGRES_RUNTIME
)

$ErrorActionPreference = 'Stop'

function Read-LocalEnvironment([string]$Path) {
    $values = @{}
    Get-Content -LiteralPath $Path -Encoding UTF8 | ForEach-Object {
        if ($_ -match '^\s*([^#=]+)=(.*)$') {
            $key = $matches[1].Trim()
            $value = $matches[2].Trim().Trim('"').Trim("'")
            $values[$key] = $value
        }
    }
    return $values
}

$projectRoot = Split-Path $PSScriptRoot -Parent
$localEnvironmentPath = Join-Path $projectRoot '.env.local'
$environmentPath = if (Test-Path -LiteralPath $localEnvironmentPath -PathType Leaf) {
    $localEnvironmentPath
}
else {
    Join-Path $projectRoot '.env'
}
$configuration = Read-LocalEnvironment $environmentPath
$databaseUri = [Uri]$configuration['DATABASE_URL']
if (-not $databaseUri.IsAbsoluteUri -or $databaseUri.Scheme -notin @('postgres', 'postgresql') -or
    $databaseUri.Host -notin @('127.0.0.1', 'localhost') -or $databaseUri.Port -ne $Port -or
    $databaseUri.Query -or $databaseUri.Fragment) {
    throw 'Use a loopback PostgreSQL development URL with the requested port and no connection overrides.'
}
$separator = $databaseUri.UserInfo.IndexOf(':')
if ($separator -le 0) { throw 'DATABASE_URL does not contain a database username and password.' }

$databaseUser = [Uri]::UnescapeDataString($databaseUri.UserInfo.Substring(0, $separator))
$databasePassword = [Uri]::UnescapeDataString($databaseUri.UserInfo.Substring($separator + 1))
$databaseName = $databaseUri.AbsolutePath.TrimStart('/')
if ($databaseName -notmatch '^[A-Za-z0-9_-]{1,63}$' -or -not $databasePassword) { throw 'Invalid local database name or missing password.' }
$developmentRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'ZhiXuDev'))
$runtimeDirectory = Join-Path $developmentRoot 'PostgreSQLRuntime'
$PostgresBin = Join-Path $runtimeDirectory 'bin'
$dataDirectory = [IO.Path]::GetFullPath((Join-Path $developmentRoot "PostgreSQL-$Port"))
if (-not $dataDirectory.StartsWith($developmentRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Unsafe development database path.'
}

New-Item -ItemType Directory -Path $developmentRoot -Force | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $PostgresBin 'initdb.exe') -PathType Leaf)) {
    if ([string]::IsNullOrWhiteSpace($PostgresRuntimeSource) -or -not (Test-Path -LiteralPath (Join-Path $PostgresRuntimeSource 'bin\initdb.exe') -PathType Leaf)) {
        throw 'Supply a trusted PostgreSQL runtime directory (without data) via -PostgresRuntimeSource or ZHIXU_DEV_POSTGRES_RUNTIME.'
    }
    if (Test-Path -LiteralPath (Join-Path $PostgresRuntimeSource 'data\PG_VERSION')) { throw 'Do not copy an installed database into the development runtime.' }
    Copy-Item -LiteralPath $PostgresRuntimeSource -Destination $runtimeDirectory -Recurse -Force
}
if (-not (Test-Path -LiteralPath (Join-Path $dataDirectory 'PG_VERSION') -PathType Leaf)) {
    if (Test-Path -LiteralPath $dataDirectory) {
        throw 'Existing development data directory is missing PG_VERSION. Inspect it manually before continuing.'
    }
    $passwordFile = Join-Path $env:TEMP ('.zhixu-initdb-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($passwordFile, $databasePassword, [Text.UTF8Encoding]::new($false))
        & (Join-Path $PostgresBin 'initdb.exe') -D $dataDirectory -U $databaseUser -A scram-sha-256 "--pwfile=$passwordFile" --encoding=UTF8 --locale=C
        if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE." }
    }
    finally {
        if (Test-Path -LiteralPath $passwordFile) { Remove-Item -LiteralPath $passwordFile -Force }
    }
}

& (Join-Path $PostgresBin 'pg_ctl.exe') status -D $dataDirectory | Out-Null
if ($LASTEXITCODE -ne 0) {
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
        throw 'The selected development port is in use by another service.'
    }
    $logPath = Join-Path $developmentRoot "postgresql-$Port.log"
    # Avoid a PowerShell output pipeline: the persistent PostgreSQL process can
    # inherit its handles and prevent the caller from reaching the web startup.
    $startArguments = 'start -D "{0}" -l "{1}" -o "-p {2} -h 127.0.0.1" -w -t 40' -f $dataDirectory, $logPath, $Port
    $starter = Start-Process -FilePath (Join-Path $PostgresBin 'pg_ctl.exe') -ArgumentList $startArguments -WindowStyle Hidden -PassThru
    try {
        if (-not $starter.WaitForExit(45000)) { throw "PostgreSQL startup timed out. See $logPath" }
        if ($starter.ExitCode -ne 0) { throw "PostgreSQL startup failed. See $logPath" }
    }
    finally { $starter.Dispose() }
}

$env:PGPASSWORD = $databasePassword
$previousConnectTimeout = $env:PGCONNECT_TIMEOUT
$env:PGCONNECT_TIMEOUT = '5'
try {
    $exists = & (Join-Path $PostgresBin 'psql.exe') -w -h 127.0.0.1 -p $Port -U $databaseUser -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$databaseName'"
    if ($LASTEXITCODE -ne 0) { throw "Database readiness query failed with exit code $LASTEXITCODE." }
    if (($exists | Out-String).Trim() -ne '1') {
        & (Join-Path $PostgresBin 'createdb.exe') -w -h 127.0.0.1 -p $Port -U $databaseUser $databaseName
        if ($LASTEXITCODE -ne 0) { throw "createdb failed with exit code $LASTEXITCODE." }
    }
}
finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    if ($null -eq $previousConnectTimeout) { Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue }
    else { $env:PGCONNECT_TIMEOUT = $previousConnectTimeout }
}

[pscustomobject]@{
    Status = 'ready'
    Host = '127.0.0.1'
    Port = $Port
    Database = $databaseName
    User = $databaseUser
    DataDirectory = $dataDirectory
}
