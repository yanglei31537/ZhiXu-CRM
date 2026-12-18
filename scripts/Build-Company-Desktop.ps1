param(
    [Parameter(Mandatory = $true)][ValidateSet('Server', 'Employee')][string]$Edition,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$ServerBundle = ''
)

# Deliberately manual. No download, Next build, service installation, DB access,
# firewall change or automatic packaging is performed by a desktop launch.
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$runtime = Join-Path $root 'node_modules\electron\dist'
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'OutputDirectory must not already exist. Existing packages are never overwritten.' }
if ($output.StartsWith($runtime.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Output must not be inside the Electron runtime.' }
if (-not (Test-Path -LiteralPath (Join-Path $runtime 'electron.exe') -PathType Leaf)) { throw 'The existing Electron runtime is missing. This build does not download dependencies.' }
if ($Edition -eq 'Employee' -and $ServerBundle) { throw 'Employee packages must not contain a server deployment bundle.' }
if ($Edition -eq 'Server') {
    if (-not $ServerBundle) { throw 'Server requires an explicitly supplied, separately validated offline server bundle.' }
    $bundle = [IO.Path]::GetFullPath($ServerBundle)
    foreach ($file in @('Install-System.exe', 'Manage-System.exe', 'release.json', 'payload\checksums.sha256')) {
        if (-not (Test-Path -LiteralPath (Join-Path $bundle $file) -PathType Leaf)) { throw "Incomplete server bundle: $file" }
    }
    $release = Get-Content -LiteralPath (Join-Path $bundle 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($release.buildEnvironment -ne 'production' -or $release.demoMode) { throw 'Only a production, non-demo server bundle is accepted.' }
    $sourceVersion = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($release.applicationVersion -ne $sourceVersion) { throw 'The server bundle version does not match the desktop source version. Build and validate the matching server bundle first.' }
    if ($output.Equals($bundle, [StringComparison]::OrdinalIgnoreCase) -or $output.StartsWith($bundle.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Output must be outside the source bundle.' }
}
$desktopFiles = @('company-app.mjs', 'company-connection.mjs', 'window-manager.mjs', 'preload.cjs', 'startup.html', 'connection.html', 'connection-preload.cjs', 'assets\zhixu.ico', 'assets\zhixu.png')
$entry = if ($Edition -eq 'Server') { 'server.mjs' } else { 'employee.mjs' }
$desktopFiles += $entry
if ($Edition -eq 'Server') { $desktopFiles += @('server-network.mjs', 'configure-lan.ps1') }
foreach ($file in $desktopFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $root 'desktop') $file) -PathType Leaf)) { throw "Desktop source missing: $file" }
}

New-Item -ItemType Directory -Path $output | Out-Null
foreach ($item in Get-ChildItem -LiteralPath $runtime -Force) {
    if ($item.Name -ne 'resources') { Copy-Item -LiteralPath $item.FullName -Destination $output -Recurse }
}
$appRoot = Join-Path $output 'resources\app'
New-Item -ItemType Directory -Path (Join-Path $appRoot 'desktop\assets') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $appRoot 'lib') | Out-Null
foreach ($file in $desktopFiles) { Copy-Item -LiteralPath (Join-Path (Join-Path $root 'desktop') $file) -Destination (Join-Path (Join-Path $appRoot 'desktop') $file) }
Copy-Item -LiteralPath (Join-Path $root 'lib\desktop-window-protocol.mjs') -Destination (Join-Path $appRoot 'lib\desktop-window-protocol.mjs')
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
@{ name = "zhixu-$($Edition.ToLowerInvariant())"; version = $version; type = 'module'; main = "desktop/$entry" } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $appRoot 'package.json') -Encoding UTF8
if ($Edition -eq 'Server') { Copy-Item -LiteralPath $bundle -Destination (Join-Path $output 'resources\server-deployment') -Recurse }
# Rename one executable only, wholly inside the newly created output directory.
Rename-Item -LiteralPath (Join-Path $output 'electron.exe') -NewName "ZhiXu-$Edition.exe"
$readme = @(
    "ZhiXu $Edition $version",
    "Start ZhiXu-$Edition.exe. Keep all files in this directory together.",
    'Employee edition only connects to a company server. It does not contain a database, .env, server secrets or migrations.',
    'Server edition includes the supplied server installer. Windows service installation needs administrator approval.',
    'HTTPS certificate validation remains enabled. Configure a trusted certificate before employee rollout.',
    'No installed server or development database was modified while building this directory.'
)
$readme | Set-Content -LiteralPath (Join-Path $output 'README.txt') -Encoding UTF8
Write-Output "Created: $output"
