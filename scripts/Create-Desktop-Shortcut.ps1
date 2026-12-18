param([string]$Destination = '', [ValidateSet('Development', 'Server', 'Employee')][string]$Mode = 'Development')

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Destination)) {
    # Resolve the actual Windows desktop, including redirected/localized folders.
    # Keep this launcher ASCII-compatible with Windows PowerShell 5.1.
    $desktop = [Environment]::GetFolderPath('Desktop')
    $suffix = switch ($Mode) {
        'Server' { -join @([char]0x670D, [char]0x52A1, [char]0x5668, [char]0x7AEF) }
        'Employee' { -join @([char]0x5458, [char]0x5DE5, [char]0x7AEF) }
        default { '' }
    }
    $Destination = Join-Path $desktop ('{0}{1}{2}.lnk' -f [char]0x667A, [char]0x5E8F, $suffix)
}
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$launcher = Join-Path $PSScriptRoot 'Start-Desktop.ps1'
$electron = Join-Path $projectRoot 'node_modules\electron\dist\electron.exe'
$brandIcon = Join-Path $projectRoot 'desktop\assets\zhixu.ico'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf) -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) {
    throw 'Desktop application runtime or launcher is missing.'
}
$target = [IO.Path]::GetFullPath($Destination)
if ([IO.Path]::GetExtension($target) -ne '.lnk') { throw 'Destination must be a Windows shortcut.' }
if (Test-Path -LiteralPath $target) { throw 'The destination already exists; it has not been overwritten.' }
if (-not (Test-Path -LiteralPath (Split-Path -Parent $target) -PathType Container)) { throw 'The destination directory does not exist.' }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($target)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = '-NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Mode {1}' -f $launcher, $Mode
$shortcut.WorkingDirectory = $projectRoot
$shortcut.WindowStyle = 7
$shortcut.IconLocation = '{0},0' -f $(if (Test-Path -LiteralPath $brandIcon -PathType Leaf) { $brandIcon } else { $electron })
$shortcut.Description = 'ZhiXu desktop application - {0}' -f $Mode
$shortcut.Save()
Write-Output $target
