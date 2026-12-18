[CmdletBinding()]
param(
    [switch]$AllowInternalPackage,
    [switch]$RemoveHostMapping,
    [switch]$RemoveHostMappingOnly
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ExpectedCaSha256 = $null
$hostsMappingHelper = Join-Path $PSScriptRoot 'HostsMapping.ps1'
$hostsMappingMetadata = Join-Path $PSScriptRoot 'hostname-mapping.json'
foreach ($file in @($hostsMappingHelper, $hostsMappingMetadata)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "访问包缺少本地名称映射文件：$file" } }

$policyFile = Join-Path $PSScriptRoot 'signature-policy.txt'
if (-not (Test-Path -LiteralPath $policyFile -PathType Leaf)) { throw '访问包缺少签名策略，拒绝操作。' }
$policy = (Get-Content -LiteralPath $policyFile -Raw).Trim()
$launcherPolicyFile = Join-Path $PSScriptRoot 'launcher-policy.txt'
if ($policy -eq 'authenticode-required') {
    if (-not (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) -or (Get-Content -LiteralPath $launcherPolicyFile -Raw).Trim() -ne 'authenticode-required') { throw '正式访问包缺少签名启动器绑定策略，拒绝操作。' }
} elseif ($policy -eq 'hash-pinned-unsigned-internal') {
    if (-not $AllowInternalPackage) { throw '家庭公司内部访问包必须双击 Remove-Client.exe，不能直接运行 PowerShell 脚本。' }
    if ($env:ZHIXU_LAUNCHER_POLICY -ne 'hash-pinned-unsigned-internal') { throw '内部访问包的 EXE 固定策略不匹配，拒绝操作。' }
    if (-not (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) -or (Get-Content -LiteralPath $launcherPolicyFile -Raw).Trim() -ne 'hash-pinned-unsigned-internal') { throw '内部访问包缺少由 EXE 哈希绑定的固定策略，拒绝操作。' }
    if ([string]::IsNullOrWhiteSpace($env:ZHIXU_TRUSTED_SOURCE_ROOT) -or
        -not ([IO.Path]::GetFullPath($env:ZHIXU_TRUSTED_SOURCE_ROOT).TrimEnd('\')).Equals([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { throw '内部访问包未通过受信 EXE 启动，拒绝操作。' }
} elseif (Test-Path -LiteralPath $launcherPolicyFile -PathType Leaf) { throw '动态签名策略与启动器绑定策略不一致，拒绝降级。' }
if ($policy -in @('authenticode-required', 'signed-test-only', 'authenticode-present')) {
    $publisherPath = Join-Path $PSScriptRoot 'publisher.cer'
    $publisherHashPath = Join-Path $PSScriptRoot 'publisher.cer.sha256'
    foreach ($file in @($publisherPath, $publisherHashPath)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "签名访问包缺少：$file" } }
    $publisher = New-Object Security.Cryptography.X509Certificates.X509Certificate2($publisherPath)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $expectedSigner = ([BitConverter]::ToString($sha.ComputeHash($publisher.RawData))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
        if ($expectedSigner -ne (Get-Content -LiteralPath $publisherHashPath -Raw).Trim().ToLowerInvariant()) { throw '发布证书指纹校验失败。' }
        foreach ($scriptPath in @($MyInvocation.MyCommand.Path, $hostsMappingHelper)) {
            $signature = Get-AuthenticodeSignature -LiteralPath $scriptPath
            if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) { throw "员工脚本 Authenticode 签名无效：$scriptPath（$($signature.Status)）。" }
            $signerSha = [Security.Cryptography.SHA256]::Create()
            try { $actualSigner = ([BitConverter]::ToString($signerSha.ComputeHash($signature.SignerCertificate.RawData))).Replace('-', '').ToLowerInvariant() } finally { $signerSha.Dispose() }
            if ($actualSigner -ne $expectedSigner) { throw "员工脚本签名者与固定发布证书不一致：$scriptPath" }
        }
    } finally { $publisher.Dispose() }
} elseif ($policy -eq 'hash-pinned-unsigned-internal') {
    Write-Warning '这是个人开发者内部访问包：EXE 会校验随包脚本，但 Windows 可能显示“未知发布者”。'
} elseif ($policy -ne 'unsigned-test-only') { throw "未知的访问包签名策略：$policy" }

. $hostsMappingHelper
$hostsMapping = Read-ZhiXuHostsMappingMetadata -Path $hostsMappingMetadata
if ($RemoveHostMappingOnly -and -not $RemoveHostMapping) { $RemoveHostMapping = $true }

function Invoke-ZhiXuClientHostsMappingRemoval($Mapping) {
    if (Test-ZhiXuAdministrator) {
        Remove-ZhiXuManagedHostsMapping -ExpectedAddress $Mapping.Address | Out-Null
        Clear-ZhiXuClientHostsMappingRollback
        return
    }
    $launcher = Join-Path $PSScriptRoot 'Remove-Client.exe'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
        throw '移除本机 zhixu 映射必须通过 Remove-Client.exe 接受一次 Windows 管理员授权。'
    }
    try {
        $process = Start-Process -FilePath $launcher -ArgumentList '-RemoveHostMappingOnly' -Verb RunAs -Wait -PassThru
    } catch {
        throw "未获得 Windows 管理员授权，未移除 hosts 映射：$($_.Exception.Message)"
    }
    if ($null -eq $process -or $process.ExitCode -ne 0) { throw "本地名称映射移除未完成（退出码 $($process.ExitCode)）。" }
}

if ($RemoveHostMappingOnly) {
    if (-not $hostsMapping) { throw '此员工访问包未启用本地名称映射，拒绝修改 hosts 文件。' }
    Assert-ZhiXuAdministrator
    Remove-ZhiXuManagedHostsMapping -ExpectedAddress $hostsMapping.Address | Out-Null
    Clear-ZhiXuClientHostsMappingRollback
    Write-Host '已移除本机智序受控 hosts 映射。' -ForegroundColor Green
    return
}
if ($RemoveHostMapping) {
    if (-not $hostsMapping) { throw '此员工访问包未启用本地名称映射，无需移除 hosts 映射。' }
    Invoke-ZhiXuClientHostsMappingRemoval $hostsMapping
}

$rootCertificate = Join-Path $PSScriptRoot 'root.crt'
$rootHashFile = Join-Path $PSScriptRoot 'root.crt.sha256'
foreach ($file in @($rootCertificate, $rootHashFile)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "访问包缺少：$file" } }
$declaredCaSha256 = (Get-Content -LiteralPath $rootHashFile -Raw).Trim().ToLowerInvariant()
$rootCertificateBytes = [IO.File]::ReadAllBytes($rootCertificate)
$rootSha = [Security.Cryptography.SHA256]::Create()
try { $actualCaSha256 = ([BitConverter]::ToString($rootSha.ComputeHash($rootCertificateBytes))).Replace('-', '').ToLowerInvariant() }
finally { $rootSha.Dispose() }
if ($declaredCaSha256 -notmatch '^[0-9a-f]{64}$' -or $actualCaSha256 -ne $declaredCaSha256) { throw '待移除根证书与访问包哈希不一致。' }
if ($policy -eq 'authenticode-required') { $ExpectedCaSha256 = Read-Host '请输入管理员通过独立交接单提供的内部 CA SHA-256（64位）' }
if ($policy -eq 'authenticode-required' -and ($ExpectedCaSha256 -notmatch '^[0-9a-fA-F]{64}$' -or $ExpectedCaSha256.ToLowerInvariant() -ne $actualCaSha256)) { throw '独立交接的内部 CA SHA-256 不匹配，拒绝移除任何根证书。' }
$certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (,$rootCertificateBytes)
$basicExtension = $certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' } | Select-Object -First 1
if (-not $basicExtension) { $certificate.Dispose(); throw 'root.crt 不是带 BasicConstraints 的 CA。' }
$basicConstraints = New-Object Security.Cryptography.X509Certificates.X509BasicConstraintsExtension($basicExtension, $basicExtension.Critical)
if (-not $basicConstraints.CertificateAuthority -or $certificate.Subject -ne $certificate.Issuer -or $certificate.HasPrivateKey) { $certificate.Dispose(); throw 'root.crt 不是预期的无私钥自签名 CA。' }
$thumbprint = $certificate.Thumbprint
$certificate.Dispose()

$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
try {
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    @($store.Certificates | Where-Object { $_.Thumbprint -eq $thumbprint }) | ForEach-Object { $store.Remove($_) }
} finally { $store.Close() }

$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
$startMenuDirectory = if ([string]::IsNullOrWhiteSpace($programs)) { $null } else { Join-Path $programs '智序企业管理系统' }
$shortcutPaths = @(
    $(if ([string]::IsNullOrWhiteSpace($desktop)) { $null } else { Join-Path $desktop '智序桌面版.lnk' }),
    $(if ([string]::IsNullOrWhiteSpace($desktop)) { $null } else { Join-Path $desktop '智序企业管理系统.url' }),
    $(if ($startMenuDirectory) { Join-Path $startMenuDirectory '智序桌面版.lnk' } else { $null }),
    $(if ($startMenuDirectory) { Join-Path $startMenuDirectory '智序企业管理系统.url' } else { $null })
) | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }
foreach ($shortcutPath in $shortcutPaths) {
    if (Test-Path -LiteralPath $shortcutPath -PathType Leaf) { Remove-Item -LiteralPath $shortcutPath -Force }
}
if ($startMenuDirectory -and (Test-Path -LiteralPath $startMenuDirectory -PathType Container) -and
    @(Get-ChildItem -LiteralPath $startMenuDirectory -Force).Count -eq 0) {
    Remove-Item -LiteralPath $startMenuDirectory -Force
}
$proxyBypassRelease = Remove-ZhiXuCurrentUserProxyBypassOwner -Owner Client
if (-not [string]::IsNullOrWhiteSpace([string]$proxyBypassRelease.Warning)) {
    # Fail safe: never discard the ownership record when a token-level registry
    # update cannot be proven successful. A later uninstall can retry safely.
    Write-Warning ([string]$proxyBypassRelease.Warning)
}
Write-Host '当前 Windows 用户的智序系统根证书、桌面入口和开始菜单入口已移除。' -ForegroundColor Green
if ($hostsMapping -and -not $RemoveHostMapping) {
    Write-Host '为避免影响同一电脑上的其他员工，受控 zhixu hosts 映射已保留。仅在设备退役时才使用 Remove-Client.exe -RemoveHostMapping。' -ForegroundColor Yellow
}
