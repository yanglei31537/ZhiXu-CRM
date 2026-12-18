[CmdletBinding()]
param(
    [switch]$DoNotOpen,
    [string]$ExpectedCaSha256,
    [string]$ExpectedServerAddress,
    [switch]$AllowInternalPackage,
    [switch]$ApplyHostMappingOnly,
    [switch]$RemoveHostMappingOnly,
    [switch]$RestoreHostMappingOnly
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$rootCertificate = Join-Path $PSScriptRoot 'root.crt'
$hashFile = Join-Path $PSScriptRoot 'root.crt.sha256'
$urlFile = Join-Path $PSScriptRoot 'server-address.txt'
$policyFile = Join-Path $PSScriptRoot 'signature-policy.txt'
$hostsMappingHelper = Join-Path $PSScriptRoot 'HostsMapping.ps1'
$hostsMappingMetadata = Join-Path $PSScriptRoot 'hostname-mapping.json'
foreach ($file in @($rootCertificate, $hashFile, $urlFile, $policyFile, $hostsMappingHelper, $hostsMappingMetadata)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "员工访问包不完整，缺少：$file" }
}
$signaturePolicy = (Get-Content -LiteralPath $policyFile -Raw).Trim()
$launcherPolicyFile = Join-Path $PSScriptRoot 'launcher-policy.txt'
if ($signaturePolicy -eq 'authenticode-required') {
    if (-not (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) -or (Get-Content -LiteralPath $launcherPolicyFile -Raw).Trim() -ne 'authenticode-required') {
        throw '正式员工访问包缺少由签名启动器绑定的不可降级策略。请重新取得完整访问包并运行 Install-Client.exe。'
    }
} elseif ($signaturePolicy -eq 'hash-pinned-unsigned-internal') {
    if (-not $AllowInternalPackage) { throw '家庭公司内部访问包必须双击 Install-Client.exe，不能直接运行 PowerShell 脚本。' }
    if ($env:ZHIXU_LAUNCHER_POLICY -ne 'hash-pinned-unsigned-internal') { throw '内部员工访问包的 EXE 固定策略不匹配，拒绝继续。' }
    if (-not (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) -or (Get-Content -LiteralPath $launcherPolicyFile -Raw).Trim() -ne 'hash-pinned-unsigned-internal') {
        throw '内部员工访问包缺少由 EXE 哈希绑定的固定策略。请重新取得完整访问包。'
    }
    if ([string]::IsNullOrWhiteSpace($env:ZHIXU_TRUSTED_SOURCE_ROOT) -or
        -not ([IO.Path]::GetFullPath($env:ZHIXU_TRUSTED_SOURCE_ROOT).TrimEnd('\')).Equals([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
        throw '内部员工访问包未通过受信 EXE 启动，拒绝继续。'
    }
} elseif (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) {
    throw '员工访问包动态策略与启动器绑定策略不一致，拒绝降级。'
}

$expectedHash = (Get-Content -LiteralPath $hashFile -Raw).Trim().ToLowerInvariant()
$rootCertificateBytes = [IO.File]::ReadAllBytes($rootCertificate)
$rootSha = [Security.Cryptography.SHA256]::Create()
try { $actualHash = ([BitConverter]::ToString($rootSha.ComputeHash($rootCertificateBytes))).Replace('-', '').ToLowerInvariant() }
finally { $rootSha.Dispose() }
if ($expectedHash -notmatch '^[0-9a-f]{64}$' -or $actualHash -ne $expectedHash) {
    throw '根证书完整性校验失败。请停止操作，向系统管理员重新取得员工访问包。'
}
$url = (Get-Content -LiteralPath $urlFile -Raw).Trim()
$parsedUrl = $null
if (-not [Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$parsedUrl) -or $parsedUrl.Scheme -ne 'https' -or $parsedUrl.Port -ne 443 -or
    -not [string]::IsNullOrWhiteSpace($parsedUrl.UserInfo) -or -not [string]::IsNullOrWhiteSpace($parsedUrl.Query) -or
    -not [string]::IsNullOrWhiteSpace($parsedUrl.Fragment) -or $parsedUrl.AbsolutePath -ne '/') { throw "访问地址格式异常：$url" }
$url = $parsedUrl.AbsoluteUri

function Assert-ZhiXuDesktopAppUrl([string]$Candidate) {
    # Desktop shortcuts are executable launch surfaces. Accept only the same
    # canonical, root-only HTTPS shape that server-address.txt was validated as;
    # this keeps Edge arguments free of whitespace, quotes and option injection.
    $candidateUri = $null
    if (-not [Uri]::TryCreate($Candidate, [UriKind]::Absolute, [ref]$candidateUri) -or
        $candidateUri.Scheme -ne 'https' -or $candidateUri.Port -ne 443 -or
        -not [string]::IsNullOrWhiteSpace($candidateUri.UserInfo) -or
        -not [string]::IsNullOrWhiteSpace($candidateUri.Query) -or
        -not [string]::IsNullOrWhiteSpace($candidateUri.Fragment) -or
        $candidateUri.AbsolutePath -ne '/') {
        throw '智序桌面版只接受不含账号、参数或片段的根路径 HTTPS 地址。'
    }
    $canonical = $candidateUri.AbsoluteUri
    if ($canonical -match '[\s"]') { throw '智序桌面版访问地址含不安全字符。' }
    return $canonical
}

function Get-ZhiXuEdgeAppArguments([string]$ValidatedUrl) {
    $safeUrl = Assert-ZhiXuDesktopAppUrl $ValidatedUrl
    # No command shell is involved. The tightly validated URL contains neither
    # whitespace nor quotes, so it is safe as one direct msedge.exe argument.
    return "--app=$safeUrl"
}

function Get-ZhiXuFileSha256([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "无法计算不存在文件的 SHA-256：$Path" }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-ZhiXuManagedEntrySnapshot([string]$Path) {
    $fullPath = [IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $fullPath)) {
        return [pscustomobject]@{ Path = $fullPath; Existed = $false; Bytes = $null; Attributes = 0; Sha256 = $null }
    }
    $item = Get-Item -LiteralPath $fullPath -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "受管智序入口不是普通文件，拒绝替换：$fullPath"
    }
    if ($item.Length -gt 1MB) { throw "受管智序入口异常大，拒绝载入事务快照：$fullPath" }
    return [pscustomobject]@{
        Path = $fullPath
        Existed = $true
        Bytes = [IO.File]::ReadAllBytes($fullPath)
        Attributes = [int]$item.Attributes
        Sha256 = Get-ZhiXuFileSha256 $fullPath
    }
}

function New-ZhiXuManagedEntryMutation($Snapshot, [ValidateSet('Write', 'Delete')][string]$Kind, [string]$ExpectedSha256) {
    if ($null -eq $Snapshot -or [string]::IsNullOrWhiteSpace([string]$Snapshot.Path)) { throw '智序入口事务缺少安装前快照。' }
    if ($Kind -eq 'Write' -and $ExpectedSha256 -notmatch '^[0-9a-f]{64}$') { throw '智序入口事务缺少写入后的固定 SHA-256。' }
    if ($Kind -eq 'Delete' -and -not [bool]$Snapshot.Existed) { throw '智序入口事务不能登记未发生的删除。' }
    return [pscustomobject]@{ Snapshot = $Snapshot; Kind = $Kind; ExpectedSha256 = $ExpectedSha256 }
}

function Restore-ZhiXuManagedEntryMutations([object[]]$Mutations) {
    $allRestored = $true
    for ($index = @($Mutations).Count - 1; $index -ge 0; $index--) {
        $mutation = $Mutations[$index]
        $snapshot = $mutation.Snapshot
        $path = [string]$snapshot.Path
        try {
            if ([string]$mutation.Kind -eq 'Write') {
                if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
                    (((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
                    throw '入口已被其他进程删除或替换，拒绝覆盖并发状态。'
                }
                if ((Get-ZhiXuFileSha256 $path) -cne [string]$mutation.ExpectedSha256) {
                    throw '入口内容在本次写入后再次变化，拒绝覆盖并发状态。'
                }
                if ([bool]$snapshot.Existed) {
                    $parent = Split-Path -Parent $path
                    $temporary = Join-Path $parent ('.zhixu-restore-' + [Guid]::NewGuid().ToString('N') + [IO.Path]::GetExtension($path))
                    try {
                        [IO.File]::WriteAllBytes($temporary, [byte[]]$snapshot.Bytes)
                        Move-Item -LiteralPath $temporary -Destination $path -Force
                        [IO.File]::SetAttributes($path, [IO.FileAttributes][int]$snapshot.Attributes)
                    } finally {
                        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
                    }
                } else {
                    Remove-Item -LiteralPath $path -Force
                }
            } elseif ([string]$mutation.Kind -eq 'Delete') {
                if (Test-Path -LiteralPath $path) { throw '已删除入口的位置出现新对象，拒绝覆盖并发状态。' }
                $parent = Split-Path -Parent $path
                if (-not (Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
                $temporary = Join-Path $parent ('.zhixu-restore-' + [Guid]::NewGuid().ToString('N') + [IO.Path]::GetExtension($path))
                try {
                    [IO.File]::WriteAllBytes($temporary, [byte[]]$snapshot.Bytes)
                    Move-Item -LiteralPath $temporary -Destination $path
                    [IO.File]::SetAttributes($path, [IO.FileAttributes][int]$snapshot.Attributes)
                } finally {
                    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
                }
            }
        } catch {
            $allRestored = $false
            Write-Warning "智序入口事务回滚未改动 $path：$($_.Exception.Message)"
        }
    }
    return $allRestored
}

function Resolve-ZhiXuMicrosoftEdgePath {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($registryLocation in @(
        [pscustomobject]@{ Hive = [Microsoft.Win32.RegistryHive]::CurrentUser; View = [Microsoft.Win32.RegistryView]::Registry64 },
        [pscustomobject]@{ Hive = [Microsoft.Win32.RegistryHive]::CurrentUser; View = [Microsoft.Win32.RegistryView]::Registry32 },
        [pscustomobject]@{ Hive = [Microsoft.Win32.RegistryHive]::LocalMachine; View = [Microsoft.Win32.RegistryView]::Registry64 },
        [pscustomobject]@{ Hive = [Microsoft.Win32.RegistryHive]::LocalMachine; View = [Microsoft.Win32.RegistryView]::Registry32 }
    )) {
        $baseKey = $null
        $appPathKey = $null
        try {
            $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($registryLocation.Hive, $registryLocation.View)
            $appPathKey = $baseKey.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe', $false)
            if ($appPathKey) {
                $registeredPath = [string]$appPathKey.GetValue('', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if (-not [string]::IsNullOrWhiteSpace($registeredPath)) { $candidates.Add([Environment]::ExpandEnvironmentVariables($registeredPath.Trim('"'))) }
            }
        } catch { }
        finally {
            if ($appPathKey) { $appPathKey.Dispose() }
            if ($baseKey) { $baseKey.Dispose() }
        }
    }
    foreach ($root in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if (-not [string]::IsNullOrWhiteSpace($root)) { $candidates.Add((Join-Path $root 'Microsoft\Edge\Application\msedge.exe')) }
    }
    $command = Get-Command 'msedge.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command -and -not [string]::IsNullOrWhiteSpace([string]$command.Source)) { $candidates.Add([string]$command.Source) }

    $seen = @{}
    foreach ($candidate in $candidates) {
        try { $resolved = [IO.Path]::GetFullPath($candidate) } catch { continue }
        if ($seen.ContainsKey($resolved)) { continue }
        $seen[$resolved] = $true
        if (-not (Test-Path -LiteralPath $resolved -PathType Leaf) -or [IO.Path]::GetFileName($resolved) -ine 'msedge.exe') { continue }
        try { $signature = Get-AuthenticodeSignature -LiteralPath $resolved } catch { continue }
        if ($signature.Status -eq 'Valid' -and $signature.SignerCertificate -and
            $signature.SignerCertificate.Subject -match '(?:^|,\s*)O=Microsoft Corporation(?:,|$)') {
            return $resolved
        }
    }
    return $null
}

function New-ZhiXuEdgeAppShortcut([string]$Path, [string]$EdgePath, [string]$ValidatedUrl) {
    if (-not (Test-Path -LiteralPath $EdgePath -PathType Leaf) -or [IO.Path]::GetFileName($EdgePath) -ine 'msedge.exe') {
        throw '智序桌面版快捷方式没有可用的 Microsoft Edge 目标。'
    }
    $arguments = Get-ZhiXuEdgeAppArguments $ValidatedUrl
    $parent = Split-Path -Parent $Path
    if ([string]::IsNullOrWhiteSpace($parent)) { throw '智序桌面版快捷方式目录无效。' }
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $temporary = Join-Path $parent ('.zhixu-desktop-' + [Guid]::NewGuid().ToString('N') + '.lnk')
    $shell = $null
    $link = $null
    $readBack = $null
    try {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($temporary)
        $link.TargetPath = $EdgePath
        $link.Arguments = $arguments
        $link.WorkingDirectory = Split-Path -Parent $EdgePath
        $link.Description = '智序企业管理系统桌面版（连接公司服务器）'
        $link.IconLocation = "$EdgePath,0"
        $link.WindowStyle = 1
        $link.Save()
        $readBack = $shell.CreateShortcut($temporary)
        if (-not ([IO.Path]::GetFullPath([string]$readBack.TargetPath)).Equals([IO.Path]::GetFullPath($EdgePath), [StringComparison]::OrdinalIgnoreCase) -or
            [string]$readBack.Arguments -cne $arguments) {
            throw '智序桌面版快捷方式写入后校验失败。'
        }
        $writtenSha256 = Get-ZhiXuFileSha256 $temporary
        foreach ($comObject in @($readBack, $link, $shell)) {
            if ($comObject) { try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($comObject) } catch { } }
        }
        $readBack = $null
        $link = $null
        $shell = $null
        Move-Item -LiteralPath $temporary -Destination $Path -Force
        return $writtenSha256
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
        foreach ($comObject in @($readBack, $link, $shell)) {
            if ($comObject) { try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($comObject) } catch { } }
        }
    }
}

function New-ZhiXuBrowserFallbackShortcut([string]$Path, [string]$ValidatedUrl) {
    $safeUrl = Assert-ZhiXuDesktopAppUrl $ValidatedUrl
    $parent = Split-Path -Parent $Path
    if ([string]::IsNullOrWhiteSpace($parent)) { throw '智序浏览器快捷方式目录无效。' }
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $temporary = Join-Path $parent ('.zhixu-browser-' + [Guid]::NewGuid().ToString('N') + '.url')
    try {
        [IO.File]::WriteAllText($temporary, "[InternetShortcut]`r`nURL=$safeUrl`r`nIconIndex=0`r`n", (New-Object Text.UTF8Encoding($false)))
        $writtenSha256 = Get-ZhiXuFileSha256 $temporary
        Move-Item -LiteralPath $temporary -Destination $Path -Force
        return $writtenSha256
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
    }
}

$certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (,$rootCertificateBytes)
$now = Get-Date
if ($certificate.HasPrivateKey) { throw '员工访问包不应包含 CA 私钥，拒绝安装。' }
if ($certificate.Subject -ne $certificate.Issuer) { throw '根证书不是自签名 CA，拒绝安装。' }
if ($certificate.NotBefore -gt $now.AddMinutes(5) -or $certificate.NotAfter -le $now.AddDays(30)) { throw '根证书尚未生效或剩余有效期不足 30 天。' }
$basicExtension = $certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' } | Select-Object -First 1
if (-not $basicExtension) { throw '根证书缺少 BasicConstraints。' }
$basicConstraints = New-Object Security.Cryptography.X509Certificates.X509BasicConstraintsExtension($basicExtension, $basicExtension.Critical)
if (-not $basicConstraints.CertificateAuthority) { throw '根证书 BasicConstraints 未标记 CA=true。' }
$usageExtension = $certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.15' } | Select-Object -First 1
if (-not $usageExtension) { throw '根证书缺少 KeyUsage。' }
$keyUsage = New-Object Security.Cryptography.X509Certificates.X509KeyUsageExtension($usageExtension, $usageExtension.Critical)
$requiredUsage = [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign
if (($keyUsage.KeyUsages -band $requiredUsage) -ne $requiredUsage) { throw '根证书 KeyUsage 不允许签发证书。' }

if ($signaturePolicy -in @('authenticode-required', 'signed-test-only', 'authenticode-present')) {
    $publisherPath = Join-Path $PSScriptRoot 'publisher.cer'
    $publisherHashPath = Join-Path $PSScriptRoot 'publisher.cer.sha256'
    foreach ($file in @($publisherPath, $publisherHashPath)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "签名访问包缺少：$file" } }
    $publisher = New-Object Security.Cryptography.X509Certificates.X509Certificate2($publisherPath)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $publisherSha256 = ([BitConverter]::ToString($sha.ComputeHash($publisher.RawData))).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        $declaredPublisher = (Get-Content -LiteralPath $publisherHashPath -Raw).Trim().ToLowerInvariant()
        if ($declaredPublisher -notmatch '^[0-9a-f]{64}$' -or $publisherSha256 -ne $declaredPublisher) { throw '发布证书指纹校验失败。' }
        foreach ($scriptPath in @($MyInvocation.MyCommand.Path, (Join-Path $PSScriptRoot 'Remove-Client.ps1'), $hostsMappingHelper)) {
            $signature = Get-AuthenticodeSignature -LiteralPath $scriptPath
            if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) { throw "员工脚本 Authenticode 签名无效：$scriptPath（$($signature.Status)）" }
            $scriptSha = [Security.Cryptography.SHA256]::Create()
            try { $signerHash = ([BitConverter]::ToString($scriptSha.ComputeHash($signature.SignerCertificate.RawData))).Replace('-', '').ToLowerInvariant() }
            finally { $scriptSha.Dispose() }
            if ($signerHash -ne $publisherSha256) { throw "员工脚本签名者与公司固定发布证书不一致：$scriptPath" }
        }
        Write-Host "发布证书 SHA-256：$publisherSha256" -ForegroundColor Yellow
    } finally { $publisher.Dispose() }
} elseif ($signaturePolicy -eq 'unsigned-test-only') {
    Write-Warning '这是未签名测试访问包，不得用于正式生产环境。'
} elseif ($signaturePolicy -eq 'hash-pinned-unsigned-internal') {
    Write-Warning '这是个人开发者内部访问包：EXE 会校验随包脚本，但 Windows 可能显示“未知发布者”。'
} else { throw "未知的访问包签名策略：$signaturePolicy" }

. $hostsMappingHelper
$hostsMapping = Read-ZhiXuHostsMappingMetadata -Path $hostsMappingMetadata
if ($hostsMapping -and -not $parsedUrl.Host.Equals($hostsMapping.Hostname, [StringComparison]::OrdinalIgnoreCase)) {
    throw '员工访问包的 HTTPS 地址与受控本地名称映射不一致，拒绝修改 hosts 文件。'
}
if (($ApplyHostMappingOnly -and $RemoveHostMappingOnly) -or ($ApplyHostMappingOnly -and $RestoreHostMappingOnly) -or ($RemoveHostMappingOnly -and $RestoreHostMappingOnly)) {
    throw '本地名称映射操作参数冲突。'
}

function Test-ZhiXuClientHostnameEndpoint {
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (-not (Test-Path -LiteralPath $curl -PathType Leaf)) { throw '当前 Windows 缺少 System32\\curl.exe，无法在写入 hosts 后验证 HTTPS 证书链；已拒绝保留映射。' }
    $readyUrl = (New-Object Uri($parsedUrl, 'api/ready')).AbsoluteUri
    $raw = (& $curl '--fail' '--silent' '--show-error' '--noproxy' '*' '--max-time' '20' '--cacert' $rootCertificate $readyUrl 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "通过 zhixu 的 HTTPS 预检失败：$raw" }
    try { $ready = $raw | ConvertFrom-Json } catch { throw '通过 zhixu 的 HTTPS 预检未返回有效 JSON。' }
    if ([string]$ready.status -ne 'ready' -or [string]$ready.database -ne 'ok') { throw '通过 zhixu 的 HTTPS 预检未返回系统就绪状态。' }
}

function Invoke-ZhiXuClientHostsMappingOperation($Mapping, [ValidateSet('Set', 'Remove', 'Restore')][string]$Operation) {
    if (Test-ZhiXuAdministrator) {
        if ($Operation -eq 'Set') {
            $previousMapping = Get-ZhiXuManagedHostsMappingAddress
            Set-ZhiXuManagedHostsMapping -Hostname $Mapping.Hostname -Address $Mapping.Address | Out-Null
            Save-ZhiXuClientHostsMappingRollback -ExpectedCurrentAddress $Mapping.Address -PreviousAddress $previousMapping
            try { Test-ZhiXuClientHostnameEndpoint }
            catch {
                try { Restore-ZhiXuManagedHostsMapping -ExpectedCurrentAddress $Mapping.Address -PreviousAddress $previousMapping | Out-Null } finally { Clear-ZhiXuClientHostsMappingRollback }
                throw
            }
        } elseif ($Operation -eq 'Remove') {
            Remove-ZhiXuManagedHostsMapping -ExpectedAddress $Mapping.Address | Out-Null
        } else {
            Restore-ZhiXuClientHostsMappingRollback | Out-Null
        }
        return
    }
    $launcher = Join-Path $PSScriptRoot 'Install-Client.exe'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
        throw '此访问包启用了本地名称映射，必须通过 Install-Client.exe 接受一次 Windows 管理员授权。'
    }
    if ($Operation -eq 'Set') {
        $argument = @('-ApplyHostMappingOnly')
        if ($signaturePolicy -eq 'authenticode-required') {
            $argument += @('-ExpectedCaSha256', $ExpectedCaSha256, '-ExpectedServerAddress', $ExpectedServerAddress)
        }
    } elseif ($Operation -eq 'Remove') { $argument = '-RemoveHostMappingOnly' }
    else { $argument = '-RestoreHostMappingOnly' }
    try {
        $process = Start-Process -FilePath $launcher -ArgumentList $argument -Verb RunAs -Wait -PassThru
    } catch {
        throw "未获得 Windows 管理员授权，未修改 hosts 映射：$($_.Exception.Message)"
    }
    if ($null -eq $process -or $process.ExitCode -ne 0) { throw "本地名称映射操作未完成（退出码 $($process.ExitCode)）。" }
}

# Formal access packs must complete the independent handover verification before
# either the normal process or its UAC helper can alter a machine-wide hosts map.
if ($signaturePolicy -eq 'authenticode-required' -and -not ($RemoveHostMappingOnly -or $RestoreHostMappingOnly)) {
    if ([string]::IsNullOrWhiteSpace($ExpectedCaSha256)) { $ExpectedCaSha256 = Read-Host '请输入管理员通过电话/纸质交接单提供的内部 CA SHA-256（64位）' }
    if ([string]::IsNullOrWhiteSpace($ExpectedServerAddress)) { $ExpectedServerAddress = Read-Host '请输入管理员通过独立交接单提供的完整 HTTPS 地址（含 https:// 和末尾 /）' }
    if ($ExpectedCaSha256 -notmatch '^[0-9a-fA-F]{64}$' -or [string]::IsNullOrWhiteSpace($ExpectedServerAddress)) { throw '正式访问包必须输入独立交接的 CA SHA-256 和完整 HTTPS 地址。' }
}
if (-not [string]::IsNullOrWhiteSpace($ExpectedCaSha256) -and $ExpectedCaSha256.ToLowerInvariant() -ne $actualHash) {
    throw '内部 CA 指纹与管理员通过独立渠道提供的指纹不一致。'
}
if (-not [string]::IsNullOrWhiteSpace($ExpectedServerAddress)) {
    $expectedUri = $null
    if (-not [Uri]::TryCreate($ExpectedServerAddress.Trim(), [UriKind]::Absolute, [ref]$expectedUri) -or $expectedUri.AbsoluteUri -cne $url) {
        throw '访问地址与管理员通过独立渠道提供的地址不一致。'
    }
}

if ($ApplyHostMappingOnly -or $RemoveHostMappingOnly -or $RestoreHostMappingOnly) {
    try {
        Assert-ZhiXuAdministrator
        if ($RestoreHostMappingOnly) {
            Restore-ZhiXuClientHostsMappingRollback | Out-Null
            Write-Host '已回滚本机智序受控 hosts 映射。' -ForegroundColor Green
        } elseif (-not $hostsMapping) {
            throw '此员工访问包未启用本地名称映射，拒绝执行受限 hosts 操作。'
        } elseif ($ApplyHostMappingOnly) {
            $previousMapping = Get-ZhiXuManagedHostsMappingAddress
            Set-ZhiXuManagedHostsMapping -Hostname $hostsMapping.Hostname -Address $hostsMapping.Address | Out-Null
            Save-ZhiXuClientHostsMappingRollback -ExpectedCurrentAddress $hostsMapping.Address -PreviousAddress $previousMapping
            try { Test-ZhiXuClientHostnameEndpoint }
            catch {
                try { Restore-ZhiXuManagedHostsMapping -ExpectedCurrentAddress $hostsMapping.Address -PreviousAddress $previousMapping | Out-Null } finally { Clear-ZhiXuClientHostsMappingRollback }
                throw
            }
            Write-Host "已验证并更新本机受控 hosts 映射：$($hostsMapping.Hostname) → $($hostsMapping.Address)" -ForegroundColor Green
        } else {
            Remove-ZhiXuManagedHostsMapping -ExpectedAddress $hostsMapping.Address | Out-Null
            Write-Host '已移除本机智序受控 hosts 映射。' -ForegroundColor Green
        }
    } finally {
        $certificate.Dispose()
    }
    return
}

$mappingApplied = $false
$proxyBypassRollback = $null
if ($hostsMapping) {
    Invoke-ZhiXuClientHostsMappingOperation -Mapping $hostsMapping -Operation Set
    $mappingApplied = $true
    try {
        $proxyBypassRollback = Ensure-ZhiXuCurrentUserProxyBypass -Hostname $hostsMapping.Hostname
    } catch {
        Write-Warning "无法为当前用户添加 zhixu 代理直连例外；如浏览器启用了 HTTP 代理，请重启浏览器后确认它不会代理 zhixu：$($_.Exception.Message)"
    }
}

Write-Host '即将只为当前 Windows 用户信任公司管理系统的内部 HTTPS 根证书。' -ForegroundColor Cyan
Write-Host "证书主题：$($certificate.Subject)"
Write-Host "证书指纹：$($certificate.Thumbprint)"
Write-Host "SHA-256：$actualHash"
Write-Host '正式交接时，请与管理员通过电话/纸质交接单提供的 CA SHA-256 指纹核对。' -ForegroundColor Yellow

$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
$certificateAdded = $false
$certificateThumbprint = $certificate.Thumbprint
try {
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    $existing = $store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint } | Select-Object -First 1
    if (-not $existing) { $store.Add($certificate); $certificateAdded = $true }
} catch {
    $storeError = $_.Exception.Message
    $mappingRollbackMessage = ''
    if ($hostsMapping -and $mappingApplied) {
        try {
            Invoke-ZhiXuClientHostsMappingOperation -Mapping $hostsMapping -Operation Restore
            $mappingRollbackMessage = '；已回滚本次更新的 zhixu hosts 映射'
        } catch {
            $mappingRollbackMessage = "；本次更新的 zhixu hosts 映射未能自动回滚：$($_.Exception.Message)"
        }
    }
    if ($proxyBypassRollback -and [bool]$proxyBypassRollback.Changed) {
        try { Restore-ZhiXuCurrentUserProxyBypass -ExpectedCurrentOverride ([string]$proxyBypassRollback.UpdatedOverride) -PreviousOverride ([string]$proxyBypassRollback.PreviousOverride) | Out-Null } catch { }
    }
    throw "无法为当前 Windows 用户安装内部 HTTPS 根证书$mappingRollbackMessage：$storeError"
} finally {
    $store.Close()
    $certificate.Dispose()
}

try {
    $readyUri = New-Object Uri($parsedUrl, 'api/ready')
    $ready = Invoke-RestMethod -Uri $readyUri.AbsoluteUri -TimeoutSec 20
    if ([string]$ready.status -ne 'ready' -or [string]$ready.database -ne 'ok') { throw '服务器未返回可用状态。' }
} catch {
    $readyError = $_.Exception.Message
    if ($certificateAdded) {
        $rollbackStore = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
        try {
            $rollbackStore.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
            @($rollbackStore.Certificates | Where-Object { $_.Thumbprint -eq $certificateThumbprint }) | ForEach-Object { $rollbackStore.Remove($_) }
        } finally { $rollbackStore.Close() }
    }
    $mappingRollbackMessage = ''
    if ($hostsMapping -and $mappingApplied) {
        try {
            Invoke-ZhiXuClientHostsMappingOperation -Mapping $hostsMapping -Operation Restore
            $mappingRollbackMessage = '；已回滚本次更新的 zhixu hosts 映射'
        } catch {
            $mappingRollbackMessage = "；本次更新的 zhixu hosts 映射未能自动回滚，请由管理员重新运行 Install-Client.exe：$($_.Exception.Message)"
        }
    }
    if ($proxyBypassRollback -and [bool]$proxyBypassRollback.Changed) {
        try { Restore-ZhiXuCurrentUserProxyBypass -ExpectedCurrentOverride ([string]$proxyBypassRollback.UpdatedOverride) -PreviousOverride ([string]$proxyBypassRollback.PreviousOverride) | Out-Null } catch { }
    }
    throw "HTTPS 地址、证书 SAN/链或就绪检查失败，已撤销本次新增的根证书$mappingRollbackMessage：$readyError"
}
$shortcutMutations = New-Object System.Collections.Generic.List[object]
$shortcutSnapshots = @{}
$startMenuDirectory = $null
$startMenuDirectoryExisted = $true
$shortcut = $null
$edgePath = $null
$launchMode = $null
try {
    # Shell-folder resolution is part of the same transaction: certificate,
    # hosts and proxy changes have already happened by this point.
    $desktop = [Environment]::GetFolderPath('Desktop')
    $programs = [Environment]::GetFolderPath('Programs')
    if ([string]::IsNullOrWhiteSpace($desktop) -or [string]::IsNullOrWhiteSpace($programs)) { throw '无法定位当前用户的桌面或开始菜单。' }
    $startMenuDirectory = Join-Path $programs '智序企业管理系统'
    $startMenuDirectoryExisted = Test-Path -LiteralPath $startMenuDirectory
    if ($startMenuDirectoryExisted) {
        $startMenuItem = Get-Item -LiteralPath $startMenuDirectory -Force
        if (-not $startMenuItem.PSIsContainer -or ($startMenuItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "智序开始菜单目录不是普通目录，拒绝写入：$startMenuDirectory"
        }
    }
    $desktopAppShortcut = Join-Path $desktop '智序桌面版.lnk'
    $startMenuAppShortcut = Join-Path $startMenuDirectory '智序桌面版.lnk'
    $legacyDesktopShortcut = Join-Path $desktop '智序企业管理系统.url'
    $legacyStartMenuShortcut = Join-Path $startMenuDirectory '智序企业管理系统.url'
    foreach ($managedEntry in @($desktopAppShortcut, $startMenuAppShortcut, $legacyDesktopShortcut, $legacyStartMenuShortcut)) {
        $shortcutSnapshots[$managedEntry] = Get-ZhiXuManagedEntrySnapshot $managedEntry
    }

    $shortcut = $desktopAppShortcut
    $edgePath = Resolve-ZhiXuMicrosoftEdgePath
    $launchMode = 'EdgeApp'
    if ($edgePath) {
        $desktopAppSha256 = New-ZhiXuEdgeAppShortcut -Path $desktopAppShortcut -EdgePath $edgePath -ValidatedUrl $url
        $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$desktopAppShortcut] -Kind Write -ExpectedSha256 $desktopAppSha256))
        $startMenuAppSha256 = New-ZhiXuEdgeAppShortcut -Path $startMenuAppShortcut -EdgePath $edgePath -ValidatedUrl $url
        $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$startMenuAppShortcut] -Kind Write -ExpectedSha256 $startMenuAppSha256))
        foreach ($legacy in @($legacyDesktopShortcut, $legacyStartMenuShortcut)) {
            if ([bool]($shortcutSnapshots[$legacy].Existed)) {
                Remove-Item -LiteralPath $legacy -Force
                $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$legacy] -Kind Delete))
            }
        }
    } else {
        $launchMode = 'BrowserFallback'
        $shortcut = $legacyDesktopShortcut
        $desktopFallbackSha256 = New-ZhiXuBrowserFallbackShortcut -Path $shortcut -ValidatedUrl $url
        $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$legacyDesktopShortcut] -Kind Write -ExpectedSha256 $desktopFallbackSha256))
        $startMenuFallbackSha256 = New-ZhiXuBrowserFallbackShortcut -Path $legacyStartMenuShortcut -ValidatedUrl $url
        $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$legacyStartMenuShortcut] -Kind Write -ExpectedSha256 $startMenuFallbackSha256))
        foreach ($appShortcut in @($desktopAppShortcut, $startMenuAppShortcut)) {
            if ([bool]($shortcutSnapshots[$appShortcut].Existed)) {
                Remove-Item -LiteralPath $appShortcut -Force
                $shortcutMutations.Add((New-ZhiXuManagedEntryMutation -Snapshot $shortcutSnapshots[$appShortcut] -Kind Delete))
            }
        }
        Write-Warning '未检测到由 Microsoft 签名的 Edge。已创建普通浏览器入口；请安装或修复 Microsoft Edge 后重新运行员工访问包，即可自动升级为无地址栏、无标签页的智序桌面版。'
    }
    if ($hostsMapping -and $proxyBypassRollback) {
        # Ownership is durable only after the certificate, ready probe, and
        # shortcut have all succeeded. Until this point the exact in-memory
        # compare-and-swap rollback remains authoritative.
        Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client -EnsureResult $proxyBypassRollback | Out-Null
        $proxyBypassRollback = $null
    }
} catch {
    $shortcutError = $_.Exception.Message
    $rollbackIssues = New-Object System.Collections.Generic.List[string]
    try {
        if ($shortcutMutations.Count -gt 0 -and -not (Restore-ZhiXuManagedEntryMutations -Mutations $shortcutMutations.ToArray())) {
            $rollbackIssues.Add('部分桌面/开始菜单入口因并发变化未自动恢复')
        }
    } catch { $rollbackIssues.Add("桌面/开始菜单入口回滚失败：$($_.Exception.Message)") }
    if (-not $startMenuDirectoryExisted -and -not [string]::IsNullOrWhiteSpace($startMenuDirectory) -and
        (Test-Path -LiteralPath $startMenuDirectory -PathType Container)) {
        try {
            if (@(Get-ChildItem -LiteralPath $startMenuDirectory -Force).Count -eq 0) { Remove-Item -LiteralPath $startMenuDirectory -Force }
        } catch { $rollbackIssues.Add("开始菜单空目录清理失败：$($_.Exception.Message)") }
    }
    if ($certificateAdded) {
        $shortcutRollbackStore = $null
        try {
            $shortcutRollbackStore = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
            $shortcutRollbackStore.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
            @($shortcutRollbackStore.Certificates | Where-Object { $_.Thumbprint -eq $certificateThumbprint }) | ForEach-Object { $shortcutRollbackStore.Remove($_) }
        } catch { $rollbackIssues.Add("本次新增根证书回滚失败：$($_.Exception.Message)") }
        finally { if ($shortcutRollbackStore) { $shortcutRollbackStore.Close() } }
    }
    if ($hostsMapping -and $mappingApplied) {
        try { Invoke-ZhiXuClientHostsMappingOperation -Mapping $hostsMapping -Operation Restore }
        catch { $rollbackIssues.Add("本次 hosts 映射回滚失败：$($_.Exception.Message)") }
    }
    if ($proxyBypassRollback -and [bool]$proxyBypassRollback.Changed) {
        try {
            Restore-ZhiXuCurrentUserProxyBypass -ExpectedCurrentOverride ([string]$proxyBypassRollback.UpdatedOverride) -PreviousOverride ([string]$proxyBypassRollback.PreviousOverride) | Out-Null
        } catch { $rollbackIssues.Add("本次代理直连例外回滚失败：$($_.Exception.Message)") }
    }
    $rollbackSummary = if ($rollbackIssues.Count -eq 0) { '已完整恢复安装前状态' } else { '回滚需要管理员复核：' + ($rollbackIssues -join '；') }
    throw "智序桌面入口安装失败，$rollbackSummary。原始错误：$shortcutError"
}

if ($launchMode -eq 'EdgeApp') {
    Write-Host "`n员工访问配置完成，智序桌面版已添加到桌面和开始菜单：$shortcut" -ForegroundColor Green
    if (-not $DoNotOpen) { Start-Process -FilePath $edgePath -ArgumentList (Get-ZhiXuEdgeAppArguments $url) }
} else {
    Write-Host "`n员工访问配置完成，普通浏览器入口已添加到桌面和开始菜单：$shortcut" -ForegroundColor Green
    if (-not $DoNotOpen) { Start-Process $url }
}
