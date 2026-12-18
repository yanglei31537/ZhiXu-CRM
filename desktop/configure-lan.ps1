param([Parameter(Mandatory = $true)][string]$ManagerPath)

# Server edition only. Fixed operation; no command text, credentials or output paths.
# ASCII source deliberately remains compatible with Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$result = @{ protocol = 'zhixu-lan-v1'; status = 'failed'; exitCode = -1 }
try {
    if (-not [IO.Path]::IsPathRooted($ManagerPath) -or
        [IO.Path]::GetFileName($ManagerPath) -ne 'Manage-System.exe' -or
        -not (Test-Path -LiteralPath $ManagerPath -PathType Leaf)) {
        throw 'Missing fixed server management executable.'
    }
    # Manage-System.exe already pins its scripts and carries AllowInternalPackage.
    # Do not add that switch again. Only Windows may grant this UAC request.
    $operation = Start-Process -FilePath $ManagerPath -Verb RunAs `
        -ArgumentList @('-Action', 'ConfigureMobileAccess', '-NonInteractive') `
        -WindowStyle Hidden -Wait -PassThru
    $result.exitCode = $operation.ExitCode
    if ($operation.ExitCode -eq 0) { $result.status = 'configured' }
} catch {
    $exception = $_.Exception
    while ($null -ne $exception) {
        if ($exception -is [ComponentModel.Win32Exception] -and $exception.NativeErrorCode -eq 1223) {
            $result.status = 'cancelled'
            $result.exitCode = 1223
            break
        }
        $exception = $exception.InnerException
    }
}
$result | ConvertTo-Json -Compress
if ($result.status -eq 'configured' -or $result.status -eq 'cancelled') { exit 0 }
exit 1
