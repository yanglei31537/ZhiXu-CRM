param([ValidateSet('Development', 'Server', 'Employee')][string]$Mode = 'Development')

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$electronPath = Join-Path $projectRoot 'node_modules\electron\dist\electron.exe'
$entry = switch ($Mode) { 'Server' { 'server.mjs' } 'Employee' { 'employee.mjs' } default { 'main.mjs' } }
$mainPath = Join-Path (Join-Path $projectRoot 'desktop') $entry

try {
    if (-not (Test-Path -LiteralPath $electronPath -PathType Leaf)) {
        throw 'The local Electron runtime is missing. Ask the maintainer to restore project dependencies. This launcher does not download or install anything.'
    }
    if (-not (Test-Path -LiteralPath $mainPath -PathType Leaf)) {
        throw 'The desktop application files are missing. Restore desktop\main.mjs before trying again.'
    }
    # Other Electron-based hosts may export this variable. It must not
    # turn the application executable into a headless Node.js process.
    $previousRunAsNode = $env:ELECTRON_RUN_AS_NODE
    $previousNodeOptions = $env:NODE_OPTIONS
    try {
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
        Start-Process -FilePath $electronPath -ArgumentList ('"{0}"' -f $mainPath) -WorkingDirectory $projectRoot -WindowStyle Hidden | Out-Null
    }
    finally {
        if ($null -eq $previousRunAsNode) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        else { $env:ELECTRON_RUN_AS_NODE = $previousRunAsNode }
        if ($null -eq $previousNodeOptions) { Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue }
        else { $env:NODE_OPTIONS = $previousNodeOptions }
    }
    exit 0
}
catch {
    $message = $_.Exception.Message
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show($message, 'ZhiXu Desktop - Startup failed', 'OK', 'Error') | Out-Null
    }
    catch { Write-Host $message -ForegroundColor Red }
    exit 1
}
