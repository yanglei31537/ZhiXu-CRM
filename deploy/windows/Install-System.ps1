[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:ProgramData 'ZhiXuSystem'),
    [string]$ServerAddress,
    [switch]$UseLocalHostname,
    [switch]$UseDirectServerAddress,
    [string]$InitialAdminUsername = 'admin',
    [string]$AllowedNetworks = 'LocalSubnet',
    [switch]$AllowPublicNetwork,
    [switch]$AllowUnsupportedWindows,
    [switch]$Repair,
    [switch]$NonInteractive,
    [string]$RecoveryKeyPackage,
    [string]$BusinessBackup,
    [string]$ExpectedEncryptionKeyFingerprint,
    [string]$ExpectedRecoveryKeyPackageSha256,
    [string]$ExpectedBusinessBackupSha256,
    [switch]$AllowTestPackage,
    [switch]$AllowInternalPackage
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Common.ps1')
. (Join-Path $PSScriptRoot 'lib\HostsMapping.ps1')
$script:PackageSourceRoot = if ([string]::IsNullOrWhiteSpace($env:ZHIXU_TRUSTED_SOURCE_ROOT)) { $PSScriptRoot } else { [IO.Path]::GetFullPath($env:ZHIXU_TRUSTED_SOURCE_ROOT).TrimEnd('\') }

$script:InstallTransactionState = $null
$script:InstallTransactionStatePath = $null
$script:InstallOperationMutex = $null
$script:TrustedInputStage = $null
$script:TrustedPackageStage = $null
$script:BootstrapRootStage = $null
$script:ZhiXuHostsMappingRollbackExpected = $null
$script:ZhiXuHostsMappingRollbackPrevious = $null
$script:ZhiXuProxyBypassRollbackExpected = $null
$script:ZhiXuProxyBypassRollbackPrevious = $null
$script:ZhiXuProxyBypassEnsureResult = $null

function Set-StateProperty($Object, [string]$Name, $Value) {
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Set-InstallPhase([string]$Phase, [string]$Status = 'installing') {
    if ($null -eq $script:InstallTransactionState -or [string]::IsNullOrWhiteSpace($script:InstallTransactionStatePath)) { return }
    Set-StateProperty $script:InstallTransactionState 'status' $Status
    Set-StateProperty $script:InstallTransactionState 'phase' $Phase
    Set-StateProperty $script:InstallTransactionState 'updatedAt' ((Get-Date).ToUniversalTime().ToString('o'))
    if ($script:InstallTransactionState.PSObject.Properties['lastError']) { $script:InstallTransactionState.lastError = $null }
    Write-JsonAtomic -Path $script:InstallTransactionStatePath -Value $script:InstallTransactionState
}

function Get-InitialCredentialHandoverPath {
    # 这份交接单刻意不放进受保护的 ProgramData 安装目录。系统所有者无需
    # UAC 即可在服务器公共桌面查看；业务数据、服务配置和密钥目录仍保持最小权限。
    $commonDesktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonDesktopDirectory)
    if ([string]::IsNullOrWhiteSpace($commonDesktop)) { throw '无法定位 Windows 公共桌面，无法生成首次登录交接单。' }
    $commonDesktop = [IO.Path]::GetFullPath($commonDesktop)
    Assert-NoReparsePath -Path $commonDesktop -RequireContainer
    return Join-Path $commonDesktop '智序企业管理系统-首次登录信息.txt'
}

function Write-InitialCredentialFile([string]$Path, [string]$Address, [string]$Username, [string]$Password) {
    $credentialText = @"
智序企业管理系统（一次性登录信息）
访问地址：https://$Address/
用户名：$Username
临时密码：$Password

本文件位于服务器公共桌面，普通本机用户可直接查看。
临时密码仅在首次登录并修改密码前有效；修改成功后会立即失效。
请只交给系统所有者。完成首次登录后请立即删除本文件，不要复制到共享盘或发送给员工。
"@
    if (Test-Path -LiteralPath $Path) {
        # 公共桌面可被普通用户写入；绝不跟随预先放置的符号链接/联接点。
        Assert-NoReparsePath -Path $Path -RequireLeaf
        Remove-Item -LiteralPath $Path -Force
    }
    [IO.File]::WriteAllText($Path, $credentialText, (New-Object Text.UTF8Encoding($false)))
}

function Write-InstallDiagnosticProgress([string]$Message) {
    if ($env:ZHIXU_INSTALL_DIAGNOSTIC -ne '1') { return }
    $safeMessage = [string]$Message
    if ($safeMessage.Length -gt 300) { $safeMessage = $safeMessage.Substring(0, 300) }
    Write-Host ("[diagnostic] {0}" -f $safeMessage) -ForegroundColor DarkGray
    try {
        & (Join-Path $env:SystemRoot 'System32\eventcreate.exe') /T INFORMATION /ID 101 /L APPLICATION /SO ZhiXuSystemInstaller /D $safeMessage | Out-Null
    } catch { }
}

trap {
    $failure = $_
    if ($script:InstallTransactionState -and -not [string]::IsNullOrWhiteSpace($script:InstallTransactionStatePath)) {
        try {
            Stop-ServiceSafe $script:CaddyServiceName
            Stop-ServiceSafe $script:AppServiceName
            Stop-ServiceSafe $script:MaintenanceBrokerServiceName
            foreach ($serviceName in @($script:AppServiceName, $script:CaddyServiceName, $script:MaintenanceBrokerServiceName)) {
                if (Get-ServiceOrNull $serviceName) { & sc.exe config $serviceName start= demand | Out-Null }
            }
        } catch { }
        try {
            Set-StateProperty $script:InstallTransactionState 'status' 'failed'
            Set-StateProperty $script:InstallTransactionState 'updatedAt' ((Get-Date).ToUniversalTime().ToString('o'))
            $message = [string]$failure.Exception.Message
            if ($message.Length -gt 500) { $message = $message.Substring(0, 500) }
            Set-StateProperty $script:InstallTransactionState 'lastError' $message
            Write-JsonAtomic -Path $script:InstallTransactionStatePath -Value $script:InstallTransactionState
        } catch { }
    }
    # The local-name mapping is an installation side effect, not business data.
    # If later validation fails, atomically restore the exact previous managed
    # value (or remove a newly added block), but never overwrite a newer update.
    if (-not [string]::IsNullOrWhiteSpace($script:ZhiXuHostsMappingRollbackExpected)) {
        try { Restore-ZhiXuManagedHostsMapping -ExpectedCurrentAddress $script:ZhiXuHostsMappingRollbackExpected -PreviousAddress $script:ZhiXuHostsMappingRollbackPrevious | Out-Null } catch { }
        $script:ZhiXuHostsMappingRollbackExpected = $null
        $script:ZhiXuHostsMappingRollbackPrevious = $null
    }
    if (-not [string]::IsNullOrWhiteSpace($script:ZhiXuProxyBypassRollbackExpected)) {
        try { Restore-ZhiXuCurrentUserProxyBypass -ExpectedCurrentOverride $script:ZhiXuProxyBypassRollbackExpected -PreviousOverride $script:ZhiXuProxyBypassRollbackPrevious | Out-Null } catch { }
        $script:ZhiXuProxyBypassRollbackExpected = $null
        $script:ZhiXuProxyBypassRollbackPrevious = $null
    }
    $script:ZhiXuProxyBypassEnsureResult = $null
    if ($script:InstallOperationMutex) { Exit-SystemOperationLock $script:InstallOperationMutex; $script:InstallOperationMutex = $null }
    if ($script:TrustedInputStage -and (Test-Path -LiteralPath $script:TrustedInputStage)) { Remove-Item -LiteralPath $script:TrustedInputStage -Recurse -Force -ErrorAction SilentlyContinue }
    if ($script:TrustedPackageStage -and (Test-Path -LiteralPath $script:TrustedPackageStage)) { Remove-Item -LiteralPath $script:TrustedPackageStage -Recurse -Force -ErrorAction SilentlyContinue }
    if ($script:BootstrapRootStage -and (Test-Path -LiteralPath $script:BootstrapRootStage)) { Remove-Item -LiteralPath $script:BootstrapRootStage -Recurse -Force -ErrorAction SilentlyContinue }
    # Native launchers intentionally suppress a PowerShell console. Record the
    # bounded failure message in the Windows Application log so a failed
    # installation can be diagnosed without weakening protected product ACLs.
    try {
        $eventMessage = [string]$failure.Exception.Message
        if ($eventMessage.Length -gt 500) { $eventMessage = $eventMessage.Substring(0, 500) }
        $eventMessage = $eventMessage -replace '(?i)(password|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+', '$1=<redacted>'
        $phase = if ($script:InstallTransactionState -and $script:InstallTransactionState.PSObject.Properties['phase']) { [string]$script:InstallTransactionState.phase } else { 'preflight' }
        & (Join-Path $env:SystemRoot 'System32\eventcreate.exe') /T ERROR /ID 100 /L APPLICATION /SO ZhiXuSystemInstaller /D ("Install failed at {0}: {1}" -f $phase, $eventMessage) | Out-Null
    } catch { }
    [Console]::Error.WriteLine(('安装失败：{0}' -f $failure.Exception.Message))
    exit 1
}

function Assert-PayloadIntegrity([string]$PayloadRoot) {
    $manifest = Join-Path $PayloadRoot 'checksums.sha256'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw '离线 payload 缺少 checksums.sha256，拒绝安装未经校验的运行包。' }
    $count = 0
    $listed = @{}
    Write-InstallDiagnosticProgress 'payload-integrity:begin'
    foreach ($line in Get-Content -LiteralPath $manifest -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "完整性清单格式错误：$line" }
        $expected = $matches[1].ToLowerInvariant()
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative)) { throw "完整性清单包含危险路径：$relative" }
        $file = [IO.Path]::GetFullPath((Join-Path $PayloadRoot $relative))
        if (-not $file.StartsWith([IO.Path]::GetFullPath($PayloadRoot), [StringComparison]::OrdinalIgnoreCase)) { throw "完整性清单路径越界：$relative" }
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "离线文件缺失：$relative" }
        $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) { throw "离线文件校验失败：$relative" }
        $listed[$relative.Replace('\', '/')] = $true
        $count++
        if (($count -eq 1) -or (($count % 500) -eq 0)) { Write-InstallDiagnosticProgress ("payload-integrity:hashed:{0}" -f $count) }
    }
    if ($count -lt 5) { throw '完整性清单内容不足，拒绝安装。' }
    Write-InstallDiagnosticProgress ("payload-integrity:hashes-complete:{0}" -f $count)
    $actualPayloadFiles = @(Get-ChildItem -LiteralPath $PayloadRoot -Recurse -File | Where-Object { $_.FullName -ne $manifest })
    if ($actualPayloadFiles.Count -ne $count) { throw '离线 payload 存在未列入清单的额外文件或重复清单项，拒绝安装。' }
    foreach ($payloadFile in $actualPayloadFiles) {
        $relativeActual = $payloadFile.FullName.Substring($PayloadRoot.Length).TrimStart('\').Replace('\', '/')
        if (-not $listed.ContainsKey($relativeActual)) { throw "离线 payload 存在未授权文件：$relativeActual" }
    }
    Write-InstallDiagnosticProgress ("payload-integrity:complete:{0}" -f $count)
    Write-Ok "已校验 $count 个离线文件"
}

function Assert-ReleaseFilesIntegrity([string]$PackageRoot) {
    $manifest = Join-Path $PackageRoot 'release-files.sha256'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw '交付包缺少 release-files.sha256。' }
    $listed = @{}
    $count = 0
    foreach ($line in Get-Content -LiteralPath $manifest -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "发布文件清单格式错误：$line" }
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative.StartsWith('payload\', [StringComparison]::OrdinalIgnoreCase)) { throw "发布文件清单包含危险路径：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $PackageRoot $relative))
        $prefix = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\') + '\'
        if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "发布文件路径越界：$relative" }
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "发布文件缺失：$relative" }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $matches[1].ToLowerInvariant()) { throw "发布文件被修改：$relative" }
        if ($listed.ContainsKey($relative.ToLowerInvariant())) { throw "发布文件清单重复：$relative" }
        $listed[$relative.ToLowerInvariant()] = $true
        $count++
    }
    $actualFiles = @(Get-ChildItem -LiteralPath $PackageRoot -Recurse -Force -File | Where-Object {
        $_.FullName -ne $manifest -and $_.FullName -ne (Join-Path $PackageRoot 'release-catalog.psd1') -and -not $_.FullName.StartsWith((Join-Path $PackageRoot 'payload') + '\', [StringComparison]::OrdinalIgnoreCase)
    })
    if ($actualFiles.Count -ne $count) { throw '交付包存在未列入发布清单的文件或重复条目。' }
}

function Assert-ReleaseSignaturePolicy($Release, [string]$PackageRoot, [switch]$AllowTest, [switch]$AllowInternal) {
    $policy = [string]$Release.signaturePolicy
    $catalogPath = Join-Path $PackageRoot 'release-catalog.psd1'
    if (-not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) { throw '交付包缺少发布目录 release-catalog.psd1。' }
    $catalog = Import-PowerShellDataFile -LiteralPath $catalogPath
    if ([string]$catalog.Product -ne 'ZhiXuSystem' -or [int]$catalog.FormatVersion -ne 1) { throw '发布目录产品或格式无效。' }
    $catalogChecks = @{
        PayloadManifestSha256 = (Join-Path $PackageRoot 'payload\checksums.sha256')
        ReleaseJsonSha256 = (Join-Path $PackageRoot 'release.json')
        ReleaseFilesManifestSha256 = (Join-Path $PackageRoot 'release-files.sha256')
    }
    foreach ($name in $catalogChecks.Keys) {
        if ((Get-FileHash -LiteralPath $catalogChecks[$name] -Algorithm SHA256).Hash.ToLowerInvariant() -ne ([string]$catalog[$name]).ToLowerInvariant()) { throw "发布目录锨点校验失败：$name" }
    }
    $tier = ([string]$Release.releaseTier).ToLowerInvariant()
    $isFormal = $tier -eq 'formal' -and $policy -eq 'authenticode-required'
    $isInternal = $tier -eq 'internal' -and $policy -eq 'hash-pinned-unsigned-internal'
    $isTest = $tier -eq 'test' -and $policy -in @('unsigned-test-only', 'signed-test-only', 'authenticode-present')
    if (-not $isFormal -and -not $isInternal -and -not $isTest) { throw "发布层级与签名策略组合无效：$tier + $policy" }
    if ($isInternal -and -not $AllowInternal) { throw '家庭公司内部版必须由随包 Install-System.exe 明确放行；请勿直接运行 PowerShell 脚本。' }
    if ($isTest -and -not $AllowTest) { throw '隔离测试包必须明确使用 -AllowTestPackage。' }
    if ($isInternal) {
        if ($env:ZHIXU_LAUNCHER_POLICY -ne 'hash-pinned-unsigned-internal') { throw '家庭公司内部版未通过匹配策略的 EXE 启动器，拒绝继续。' }
        foreach ($relative in @('Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'launcher-policy.txt', 'client\Install-Client.exe', 'client\Remove-Client.exe', 'client\launcher-policy.txt')) {
            if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot $relative) -PathType Leaf)) { throw "内部版缺少受哈希绑定的 EXE 入口：$relative" }
        }
        foreach ($relative in @('Install-System.cmd', 'Manage-System.cmd', 'client\安装员工访问.cmd', 'client\移除员工访问.cmd', 'publisher.cer', 'publisher.cer.sha256', 'client\publisher.cer', 'client\publisher.cer.sha256')) {
            if (Test-Path -LiteralPath (Join-Path $PackageRoot $relative)) { throw "内部版包含不应出现的测试/签名文件：$relative" }
        }
        if ((Get-Content -LiteralPath (Join-Path $PackageRoot 'launcher-policy.txt') -Raw).Trim() -ne 'hash-pinned-unsigned-internal' -or
            (Get-Content -LiteralPath (Join-Path $PackageRoot 'client\launcher-policy.txt') -Raw).Trim() -ne 'hash-pinned-unsigned-internal') { throw '内部版的 EXE 固定策略不一致。' }
        Write-Warn '正在使用个人开发者内部版：文件会进行完整性校验，但未使用商业代码签名，Windows 可能显示“未知发布者”。'
        return
    }
    if ($isTest) { Write-Warn '已明确放行测试包：仅可在无生产数据、无业务用户的隔离验收机使用，严禁客户生产部署。' }
    if ($policy -eq 'unsigned-test-only') { return }
    if ($policy -notin @('authenticode-required', 'signed-test-only', 'authenticode-present')) { throw "不支持的发布签名策略：$policy" }
    $publisherPath = Join-Path $PackageRoot 'publisher.cer'
    $hashPath = Join-Path $PackageRoot 'publisher.cer.sha256'
    if (-not (Test-Path -LiteralPath $publisherPath) -or -not (Test-Path -LiteralPath $hashPath)) { throw '签名交付包缺少固定发布证书或其指纹。' }
    $certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2($publisherPath)
    try {
        Assert-ValidCodeSigningCertificate $certificate
        $actualPublisher = Get-CertificateSha256 $certificate
        $declared = (Get-Content -LiteralPath $hashPath -Raw).Trim().ToLowerInvariant()
        if ($declared -ne $actualPublisher -or [string]$Release.publisherCertificateSha256 -ne $actualPublisher) { throw '发布证书 SHA-256 与发布清单不一致。' }
        foreach ($relative in @('Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1')) {
            Assert-AuthenticodeFile -Path (Join-Path $PackageRoot $relative) -ExpectedPublisherSha256 $actualPublisher
        }
        if ($isFormal) {
            foreach ($relative in @('Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'client\Install-Client.exe', 'client\Remove-Client.exe')) {
                Assert-AuthenticodeFile -Path (Join-Path $PackageRoot $relative) -ExpectedPublisherSha256 $actualPublisher
            }
        }
        Assert-AuthenticodeFile -Path $catalogPath -ExpectedPublisherSha256 $actualPublisher
        Write-Host "发布证书 SHA-256（请与独立交接单核对）：$actualPublisher" -ForegroundColor Yellow
    } finally { $certificate.Dispose() }
}

function Copy-Tree([string]$Source, [string]$Destination) {
    if (-not (Test-Path -LiteralPath $Destination)) { New-Item -ItemType Directory -Path $Destination -Force | Out-Null }
    Get-ChildItem -LiteralPath $Source -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force
    }
}

function Assert-ZipSafeForInstall([string]$Archive, [string]$Destination) {
    return Get-SafeZipArchiveInfo -Archive $Archive -Destination $Destination
}

function Expand-VerifiedRecoveryPackage([string]$Archive, [string]$StageRoot) {
    $archivePath = [IO.Path]::GetFullPath($Archive)
    if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) { throw "灾难恢复密钥包不存在：$archivePath" }
    $zipInfo = Assert-ZipSafeForInstall -Archive $archivePath -Destination $StageRoot
    Assert-MinimumFreeSpace -Path $StageRoot -RequiredBytes ([Math]::Max([Int64](1GB), [Int64]($zipInfo.UncompressedBytes + 512MB))) -Operation '灾难恢复密钥包解包'
    New-RestrictedDirectory -Path $StageRoot | Out-Null
    Expand-Archive -LiteralPath $archivePath -DestinationPath $StageRoot -Force
    $manifestPath = Join-Path $StageRoot 'manifest.json'
    $envPath = Join-Path $StageRoot 'production.env'
    $caPath = Join-Path $StageRoot 'caddy-local-ca'
    if (-not (Test-Path -LiteralPath $manifestPath) -or -not (Test-Path -LiteralPath $envPath) -or -not (Test-Path -LiteralPath $caPath -PathType Container)) {
        throw '灾难恢复密钥包结构不完整。'
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$manifest.product -ne 'ZhiXuSystem-RecoveryKeys' -or [int]$manifest.formatVersion -ne 2 -or -not [bool]$manifest.containsSecrets) {
        throw '只接受当前格式（v2）的智序灾难恢复密钥包。旧包必须先在原服务器上重新导出。'
    }
    $listed = @{}
    foreach ($entry in @($manifest.files)) {
        $relative = ([string]$entry.path).Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative -ieq 'manifest.json') { throw "密钥包清单路径无效：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $StageRoot $relative))
        $prefix = [IO.Path]::GetFullPath($StageRoot).TrimEnd('\') + '\'
        if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "密钥包清单文件缺失：$relative" }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne ([string]$entry.sha256).ToLowerInvariant()) { throw "密钥包内容校验失败：$relative" }
        $listed[$relative.ToLowerInvariant()] = $true
    }
    $actualFiles = @(Get-ChildItem -LiteralPath $StageRoot -Recurse -Force -File | Where-Object { $_.FullName -ne $manifestPath })
    if ($actualFiles.Count -ne $listed.Count) { throw '密钥包包含未列入受保护清单的附加文件。' }
    foreach ($file in $actualFiles) {
        $relative = $file.FullName.Substring($StageRoot.Length).TrimStart('\').ToLowerInvariant()
        if (-not $listed.ContainsKey($relative)) { throw "密钥包包含未授权文件：$relative" }
    }
    $config = Read-KeyValueFile $envPath
    foreach ($required in @('DATABASE_URL', 'POSTGRES_APP_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'AUTH_IP_HASH_KEY', 'DATA_ENCRYPTION_KEY', 'BACKUP_INTEGRITY_KEY')) {
        if (-not $config.ContainsKey($required) -or [string]::IsNullOrWhiteSpace([string]$config[$required])) { throw "密钥包生产配置缺少：$required" }
    }
    $fingerprint = Get-KeyFingerprintForInstall ([string]$config['DATA_ENCRYPTION_KEY'])
    if ($fingerprint -ne ([string]$manifest.encryptionKeyFingerprint).ToLowerInvariant()) { throw '密钥包的数据加密密钥指纹不一致。' }
    $backupKeyFingerprint = Get-KeyFingerprintForInstall ([string]$config['BACKUP_INTEGRITY_KEY'])
    if (-not $manifest.PSObject.Properties['backupIntegrityKeyFingerprint'] -or $backupKeyFingerprint -ne ([string]$manifest.backupIntegrityKeyFingerprint).ToLowerInvariant()) { throw '密钥包的业务备份 HMAC 密钥指纹不一致。' }
    return [pscustomobject]@{ Stage = $StageRoot; Configuration = $config; CaPath = $caPath; Manifest = $manifest }
}

function Get-KeyFingerprintForInstall([string]$Key) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash((New-Object Text.UTF8Encoding($false)).GetBytes($Key)))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Reset-BusinessDatabaseForInstall($Paths, [System.Collections.IDictionary]$Configuration) {
    Stop-ServiceSafe $script:AppServiceName
    $psql = Join-Path (Join-Path (Join-Path $Paths.Runtime 'postgresql') 'bin') 'psql.exe'
    $previous = $env:PGPASSWORD
    try {
        $env:PGPASSWORD = [string]$Configuration['POSTGRES_ADMIN_PASSWORD']
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='zhixu' AND pid <> pg_backend_pid();") | Out-Null
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'DROP DATABASE IF EXISTS zhixu;') | Out-Null
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE DATABASE zhixu OWNER zhixu_app TEMPLATE template0 ENCODING ''UTF8'';') | Out-Null
    } finally { $env:PGPASSWORD = $previous }
}

function Import-BusinessBackupForRecovery($Paths, [string]$Archive, [System.Collections.IDictionary]$Configuration, [string]$ExpectedApplicationVersion, [string]$ExpectedPayloadManifestSha256, [int]$ExpectedPostgresMajor) {
    $archivePath = [IO.Path]::GetFullPath($Archive)
    if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) { throw "灾难恢复业务备份不存在：$archivePath" }
    $stage = Join-Path $Paths.Backups ('.dr-import-' + [Guid]::NewGuid().ToString('N'))
    $preparedStorage = Join-Path $Paths.Data ('.storage-dr-prepared-' + [Guid]::NewGuid().ToString('N'))
    $oldStorage = Join-Path $Paths.Data ('.storage-dr-old-' + [Guid]::NewGuid().ToString('N'))
    $safetyDump = Join-Path $Paths.Backups ('.dr-safety-' + [Guid]::NewGuid().ToString('N') + '.dump')
    $zipInfo = Assert-ZipSafeForInstall -Archive $archivePath -Destination $stage
    Assert-MinimumFreeSpace -Path $Paths.Backups -RequiredBytes ([Math]::Max([Int64](5GB), [Int64]($zipInfo.UncompressedBytes + (Get-DirectorySize $Paths.DbData) + 2GB))) -Operation '灾难恢复解包与回滚'
    New-Item -ItemType Directory -Path $stage, $preparedStorage | Out-Null
    Set-RestrictedAcl -Path $stage
    Set-RestrictedAcl -Path $preparedStorage
    $databaseChanged = $false
    $oldStorageMoved = $false
    $newStoragePlaced = $false
    try {
        Expand-Archive -LiteralPath $archivePath -DestinationPath $stage -Force
        $manifestPath = Join-Path $stage 'manifest.json'
        $dump = Join-Path $stage 'database.dump'
        if (-not (Test-Path -LiteralPath $manifestPath) -or -not (Test-Path -LiteralPath $dump)) { throw '业务备份结构不完整。' }
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]$manifest.product -ne 'ZhiXuSystem' -or [int]$manifest.formatVersion -ne 2) { throw '灾难导入只接受当前 v2 业务备份；请在原服务器上重新生成备份。' }
        if ([string]$manifest.applicationVersion -ne $ExpectedApplicationVersion) { throw "业务备份版本 $($manifest.applicationVersion) 与当前离线应用版本 $ExpectedApplicationVersion 不一致。请使用与备份完全相同的离线发布包执行灾备导入。" }
        if ([string]$manifest.payloadManifestSha256 -ne $ExpectedPayloadManifestSha256 -or [int]$manifest.postgresMajor -ne $ExpectedPostgresMajor) { throw '业务备份的 payload 指纹或 PostgreSQL 主版本与当前正式包不一致。跨主版本必须走单独受测迁移流程。' }
        if (-not $manifest.PSObject.Properties['manifestHmacSha256'] -or [string]$manifest.manifestHmacSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '灾难导入要求带服务器 BACKUP_INTEGRITY_KEY HMAC 的业务备份。' }
        $actualHmac = Get-BackupManifestHmac -Key ([string]$Configuration['BACKUP_INTEGRITY_KEY']) -Manifest $manifest
        if (-not (Test-FixedTimeHexEqual $actualHmac ([string]$manifest.manifestHmacSha256))) { throw '灾难导入业务备份 HMAC 验证失败。' }
        if ((Get-KeyFingerprintForInstall ([string]$Configuration['DATA_ENCRYPTION_KEY'])) -ne ([string]$manifest.encryptionKeyFingerprint).ToLowerInvariant()) {
            throw '业务备份与灾难密钥包的数据加密密钥指纹不一致。'
        }
        $listed = @{}
        foreach ($entry in @($manifest.files)) {
            $relative = ([string]$entry.path).Replace('/', '\')
            if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative -ieq 'manifest.json') { throw "业务备份清单路径无效：$relative" }
            $candidate = [IO.Path]::GetFullPath((Join-Path $stage $relative))
            $prefix = [IO.Path]::GetFullPath($stage).TrimEnd('\') + '\'
            if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "业务备份文件缺失：$relative" }
            if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant() -ne ([string]$entry.sha256).ToLowerInvariant()) { throw "业务备份文件校验失败：$relative" }
            $listed[$relative.ToLowerInvariant()] = $true
        }
        $actualFiles = @(Get-ChildItem -LiteralPath $stage -Recurse -Force -File | Where-Object { $_.FullName -ne $manifestPath })
        if ($actualFiles.Count -ne $listed.Count) { throw '业务备份包含未列入完整性清单的文件。' }
        foreach ($file in $actualFiles) {
            $relative = $file.FullName.Substring($stage.Length).TrimStart('\').ToLowerInvariant()
            if (-not $listed.ContainsKey($relative)) { throw "业务备份包含未授权文件：$relative" }
        }
        $backupStorage = Join-Path $stage 'storage'
        if (Test-Path -LiteralPath $backupStorage) {
            Get-ChildItem -LiteralPath $backupStorage -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $preparedStorage -Recurse -Force }
        }

        $pgBin = Join-Path (Join-Path $Paths.Runtime 'postgresql') 'bin'
        $previous = $env:PGPASSWORD
        try {
            $env:PGPASSWORD = [string]$Configuration['POSTGRES_APP_PASSWORD']
            Stop-ServiceSafe $script:AppServiceName
            Invoke-Native -FilePath (Join-Path $pgBin 'pg_dump.exe') -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--format=custom', '--no-owner', '--no-privileges', '--file', $safetyDump) | Out-Null
            # DROP DATABASE 是 Reset 内第一项不可逆动作；进入前即视为“可能已改库”。
            $databaseChanged = $true
            Reset-BusinessDatabaseForInstall -Paths $Paths -Configuration $Configuration
            Invoke-Native -FilePath (Join-Path $pgBin 'pg_restore.exe') -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', $dump) | Out-Null
            Move-Item -LiteralPath $Paths.Storage -Destination $oldStorage
            $oldStorageMoved = $true
            Move-Item -LiteralPath $preparedStorage -Destination $Paths.Storage
            $newStoragePlaced = $true
            Set-RestrictedAcl -Path $Paths.Storage -ServiceModify @($script:AppServiceName)
            Start-ServiceSafe $script:AppServiceName
            Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
            if (Test-Path -LiteralPath $oldStorage) { Remove-Item -LiteralPath $oldStorage -Recurse -Force }
        } catch {
            $primary = $_
            Stop-ServiceSafe $script:AppServiceName
            $rollbackOk = $true
            if ($oldStorageMoved -and (Test-Path -LiteralPath $oldStorage)) {
                try {
                    if ($newStoragePlaced -and (Test-Path -LiteralPath $Paths.Storage)) { Remove-Item -LiteralPath $Paths.Storage -Recurse -Force }
                    Move-Item -LiteralPath $oldStorage -Destination $Paths.Storage
                } catch { $rollbackOk = $false }
            }
            if ($databaseChanged) {
                try {
                    Reset-BusinessDatabaseForInstall -Paths $Paths -Configuration $Configuration
                    Invoke-Native -FilePath (Join-Path $pgBin 'pg_restore.exe') -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', $safetyDump) | Out-Null
                }
                catch { $rollbackOk = $false }
            }
            if ($rollbackOk) { try { Start-ServiceSafe $script:AppServiceName } catch { } }
            else { Write-Warn '灾难导入回滚失败，应用保持停止。请保留密钥包和业务备份并联系技术支持。' }
            throw $primary
        } finally { $env:PGPASSWORD = $previous }
    } finally {
        foreach ($temporary in @($stage, $preparedStorage, $safetyDump)) { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force } }
    }
}

function Assert-RequiredPayload([string]$PayloadRoot) {
    $required = @(
        'app\server.js',
        'app\drizzle-postgres\meta\_journal.json',
        'runtime\node\node.exe',
        'runtime\postgresql\bin\initdb.exe',
        'runtime\postgresql\bin\pg_ctl.exe',
        'runtime\postgresql\bin\psql.exe',
        'runtime\postgresql\bin\pg_dump.exe',
        'runtime\postgresql\bin\pg_restore.exe',
        'runtime\caddy\caddy.exe',
        'runtime\winsw\WinSW-x64.exe'
    )
    foreach ($relative in $required) {
        if (-not (Test-Path -LiteralPath (Join-Path $PayloadRoot $relative) -PathType Leaf)) { throw "离线交付包缺少：payload\$relative" }
    }
}

function Assert-AllowedNetworkList([string[]]$Networks, [bool]$PublicAllowed) {
    if ($Networks.Count -eq 0) { throw 'AllowedNetworks 不能为空。默认使用 LocalSubnet；企业 VPN 可显式增加 RFC1918 CIDR。' }
    foreach ($network in $Networks) {
        if ($network -eq 'LocalSubnet') { continue }
        if ($network -notmatch '^(\d{1,3}(?:\.\d{1,3}){3})(?:/(\d|[12]\d|3[0-2]))?$') { throw "AllowedNetworks 项格式无效：$network" }
        $networkIp = $matches[1]
        $prefixLength = if ([string]::IsNullOrWhiteSpace($matches[2])) { 32 } else { [int]$matches[2] }
        $parsedNetworkIp = $null
        if (-not [Net.IPAddress]::TryParse($networkIp, [ref]$parsedNetworkIp) -or $parsedNetworkIp.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { throw "AllowedNetworks IP 无效：$network" }
        $bytes = $parsedNetworkIp.GetAddressBytes()
        [uint64]$addressValue = ([uint64]$bytes[0] -shl 24) -bor ([uint64]$bytes[1] -shl 16) -bor ([uint64]$bytes[2] -shl 8) -bor [uint64]$bytes[3]
        [uint64]$hostCount = [uint64][Math]::Pow(2, (32 - $prefixLength))
        [uint64]$networkStart = [uint64]([Math]::Floor($addressValue / $hostCount) * $hostCount)
        [uint64]$networkEnd = $networkStart + $hostCount - 1
        if ($addressValue -ne $networkStart) { throw "AllowedNetworks CIDR 必须使用规范网络地址，不能包含主机位：$network" }

        if (-not $PublicAllowed) {
            $insideRfc1918 =
                ($networkStart -ge 167772160 -and $networkEnd -le 184549375) -or      # 10.0.0.0/8
                ($networkStart -ge 2886729728 -and $networkEnd -le 2887778303) -or   # 172.16.0.0/12
                ($networkStart -ge 3232235520 -and $networkEnd -le 3232301055)       # 192.168.0.0/16
            if (-not $insideRfc1918) { throw "AllowedNetworks 网段没有完整落在同一个 RFC1918 私网块内：$network。禁止用过宽前缀覆盖公网。" }
        }
    }
}

function ConvertTo-AllowedNetworkList([string]$Csv) {
    if ([string]::IsNullOrWhiteSpace($Csv)) { throw 'AllowedNetworks 不能为空。请使用逗号分隔，例如 LocalSubnet,10.20.0.0/16。' }
    $result = New-Object System.Collections.Generic.List[string]
    $seen = @{}
    foreach ($raw in $Csv.Split(',')) {
        $value = $raw.Trim()
        if ([string]::IsNullOrWhiteSpace($value)) { throw 'AllowedNetworks 含空项；请检查多余的逗号。' }
        if ($value -ieq 'LocalSubnet') { $value = 'LocalSubnet' }
        $key = $value.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { throw "AllowedNetworks 含重复项：$value" }
        $seen[$key] = $true
        $result.Add($value)
    }
    if ($result.Count -gt 128) { throw 'AllowedNetworks 项数超过 128，拒绝创建过大的防火墙规则。' }
    return @($result)
}

function Write-WinSwConfiguration {
    param([string]$Path, [string]$Id, [string]$DisplayName, [string]$Executable, [string]$Arguments, [string]$WorkingDirectory, [hashtable]$Environment, [string]$LogDirectory)
    $envLines = New-Object System.Collections.Generic.List[string]
    foreach ($key in ($Environment.Keys | Sort-Object)) {
        $name = ConvertTo-XmlText ([string]$key)
        $value = ConvertTo-XmlText ([string]$Environment[$key])
        $envLines.Add("  <env name=`"$name`" value=`"$value`" />")
    }
    $xml = @"
<service>
  <id>$(ConvertTo-XmlText $Id)</id>
  <name>$(ConvertTo-XmlText $DisplayName)</name>
  <description>$(ConvertTo-XmlText $DisplayName)，由本机离线交付包维护。</description>
  <executable>$(ConvertTo-XmlText $Executable)</executable>
  <arguments>$(ConvertTo-XmlText $Arguments)</arguments>
  <workingdirectory>$(ConvertTo-XmlText $WorkingDirectory)</workingdirectory>
  <!-- 安装事务完成前服务必须是 Manual；最终 complete 原子提交后才切普通 Automatic。 -->
  <startmode>Manual</startmode>
  <stoptimeout>30sec</stoptimeout>
  <onfailure action="restart" delay="10 sec" />
  <onfailure action="restart" delay="30 sec" />
  <resetfailure>1 hour</resetfailure>
  <logpath>$(ConvertTo-XmlText $LogDirectory)</logpath>
  <log mode="roll-by-size">
    <!-- WinSW 的 sizeThreshold 单位是 KB；10240 约为 10 MB。 -->
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>14</keepFiles>
  </log>
$($envLines -join "`r`n")
</service>
"@
    [IO.File]::WriteAllText($Path, $xml, (New-Object Text.UTF8Encoding($false)))
}

function Install-WinSwService([string]$WrapperPath, [string]$ServiceName) {
    $existing = Get-ServiceOrNull $ServiceName
    if ($existing) {
        $service = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'"
        $pathName = [Environment]::ExpandEnvironmentVariables([string]$service.PathName).Trim()
        $actual = if ($pathName -match '^\s*"([^"]+)"') { $matches[1] } elseif ($pathName -match '^\s*([^\s]+)') { $matches[1] } else { '' }
        if ([string]::IsNullOrWhiteSpace($actual) -or -not ([IO.Path]::GetFullPath($actual)).Equals([IO.Path]::GetFullPath($WrapperPath), [StringComparison]::OrdinalIgnoreCase)) {
            Stop-ServiceSafe $ServiceName
            & sc.exe delete $ServiceName | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "无法迁移旧版服务入口：$ServiceName" }
            $deadline = (Get-Date).AddSeconds(30)
            do { Start-Sleep -Milliseconds 300 } while ((Get-ServiceOrNull $ServiceName) -and (Get-Date) -lt $deadline)
            if (Get-ServiceOrNull $ServiceName) { throw "等待旧服务删除超时：$ServiceName" }
            $existing = $null
        }
    }
    if ($null -eq $existing) {
        Invoke-Native -FilePath $WrapperPath -ArgumentList @('install') | Out-Null
    }
    Set-ServiceVirtualAccount $ServiceName
    & sc.exe config $ServiceName start= demand | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "配置 Windows 服务启动类型失败：$ServiceName" }
}

function Set-InstallBrokerStartup([bool]$Automatic) {
    if ($Automatic) {
        Configure-OperationalServiceResilience -Name $script:MaintenanceBrokerServiceName
        return
    }
    if (Get-ServiceOrNull $script:MaintenanceBrokerServiceName) {
        & sc.exe config $script:MaintenanceBrokerServiceName start= demand | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '配置本机维护 Broker 启动策略失败。' }
    }
}

function Initialize-MaintenanceBrokerStorage($Paths) {
    foreach ($directory in @($Paths.Maintenance, $Paths.MaintenanceInbox, $Paths.MaintenanceProcessing, $Paths.MaintenanceResponses, $Paths.MaintenanceDiagnostics, $Paths.MaintenanceBrokerLogs)) {
        if (-not (Test-Path -LiteralPath $directory -PathType Container)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
        Assert-NoReparsePath -Path $directory -RequireContainer
    }
    # App 只能读取根部 heartbeat/密钥文件；所有子目录立即使用受保护 ACL 覆盖继承。
    Set-RestrictedAcl -Path $Paths.Maintenance -ServiceRead @($script:AppServiceName)
    Set-RestrictedAcl -Path $Paths.MaintenanceInbox -ServiceModify @($script:AppServiceName)
    Set-RestrictedAcl -Path $Paths.MaintenanceProcessing
    Set-RestrictedAcl -Path $Paths.MaintenanceResponses -ServiceRead @($script:AppServiceName)
    Set-RestrictedAcl -Path $Paths.MaintenanceDiagnostics
    Set-RestrictedAcl -Path $Paths.MaintenanceBrokerLogs
    if (-not (Test-Path -LiteralPath $Paths.MaintenanceBrokerKey -PathType Leaf)) {
        $keyBytes = New-Object byte[] 48
        $rng = New-Object Security.Cryptography.RNGCryptoServiceProvider
        try { $rng.GetBytes($keyBytes) } finally { $rng.Dispose() }
        [IO.File]::WriteAllText($Paths.MaintenanceBrokerKey, [Convert]::ToBase64String($keyBytes), (New-Object Text.UTF8Encoding($false)))
        [Array]::Clear($keyBytes, 0, $keyBytes.Length)
    } else { Assert-NoReparsePath -Path $Paths.MaintenanceBrokerKey -RequireLeaf }
    $encoded = (Get-Content -LiteralPath $Paths.MaintenanceBrokerKey -Raw -Encoding UTF8).Trim()
    try { $decoded = [Convert]::FromBase64String($encoded) } catch { throw '现有维护 Broker HMAC 密钥格式无效，拒绝静默覆盖。' }
    try { if ($decoded.Length -lt 32 -or $decoded.Length -gt 128) { throw '现有维护 Broker HMAC 密钥长度无效，拒绝静默覆盖。' } }
    finally { [Array]::Clear($decoded, 0, $decoded.Length) }
    Set-RestrictedAcl -Path $Paths.MaintenanceBrokerKey -ServiceRead @($script:AppServiceName)
}

function Install-MaintenanceBrokerService($Paths, [bool]$NativeLauncherPackage, [string]$Root) {
    $wrapper = Join-Path $Paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.exe'
    Copy-Item -LiteralPath (Join-Path (Join-Path $Paths.Runtime 'winsw') 'WinSW-x64.exe') -Destination $wrapper -Force
    $entry = if ($NativeLauncherPackage) { Join-Path $Paths.Tools 'Maintenance-Broker.exe' } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    $arguments = if ($NativeLauncherPackage) {
        "-InstallRoot `"$Root`""
    } else {
        "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $Paths.Tools 'Maintenance-Broker.ps1')`" -InstallRoot `"$Root`""
    }
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "维护 Broker 受信入口不存在：$entry" }
    Write-WinSwConfiguration -Path (Join-Path $Paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.xml') -Id $script:MaintenanceBrokerServiceName -DisplayName '智序企业管理系统（受限本机维护 Broker）' -Executable $entry -Arguments $arguments -WorkingDirectory $Paths.Tools -Environment @{} -LogDirectory $Paths.MaintenanceBrokerLogs
    Install-WinSwService -WrapperPath $wrapper -ServiceName $script:MaintenanceBrokerServiceName
    & sc.exe config $script:MaintenanceBrokerServiceName obj= LocalSystem | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置维护 Broker 为 LocalSystem 失败。' }
    & sc.exe sidtype $script:MaintenanceBrokerServiceName unrestricted | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '启用维护 Broker 服务 SID 失败。' }
    & sc.exe failure $script:MaintenanceBrokerServiceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置维护 Broker 失败恢复策略失败。' }
    & sc.exe failureflag $script:MaintenanceBrokerServiceName 1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置维护 Broker 非崩溃故障恢复标志失败。' }
    $service = Get-CimInstance Win32_Service -Filter "Name='$script:MaintenanceBrokerServiceName'"
    if (-not $service -or [string]$service.StartName -notin @('LocalSystem', 'NT AUTHORITY\SYSTEM')) { throw "维护 Broker 服务账户回读不一致：$($service.StartName)" }
    Set-RestrictedAcl -Path $Paths.MaintenanceBrokerTools
    Set-InstallBrokerStartup $false
}

function Set-InstallWebServiceStartup([bool]$Automatic) {
    if ($Automatic) {
        Configure-OperationalServiceResilience -Name $script:AppServiceName -DependencyName $script:PostgresServiceName
        Configure-OperationalServiceResilience -Name $script:CaddyServiceName -DependencyName $script:AppServiceName
        return
    }
    foreach ($name in @($script:AppServiceName, $script:CaddyServiceName)) {
        if (Get-ServiceOrNull $name) {
            & sc.exe config $name start= demand | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "配置安装事务 Web 服务启动策略失败：$name" }
        }
    }
}

function Register-ZhiXuDailyTask {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][datetime]$At,
        [Parameter(Mandatory = $true)][string]$Execute,
        [Parameter(Mandatory = $true)][string]$Arguments
    )
    if (-not (Test-Path -LiteralPath $Execute -PathType Leaf)) { throw "计划任务入口不存在：$Execute" }
    $action = New-ScheduledTaskAction -Execute $Execute -Argument $Arguments
    $trigger = New-ScheduledTaskTrigger -Daily -At $At
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 12) -MultipleInstances IgnoreNew -StartWhenAvailable
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

    $registered = Get-ScheduledTask -TaskName $Name -ErrorAction Stop
    if (@($registered.Actions).Count -ne 1) { throw "计划任务 Action 数量回读不一致：$Name" }
    $actualAction = @($registered.Actions)[0]
    $actualExecute = [Environment]::ExpandEnvironmentVariables([string]$actualAction.Execute)
    if (-not ([IO.Path]::GetFullPath($actualExecute)).Equals([IO.Path]::GetFullPath($Execute), [StringComparison]::OrdinalIgnoreCase) -or
        [string]$actualAction.Arguments -cne $Arguments) {
        throw "计划任务 Execute/Arguments 回读不一致：$Name"
    }
    if ([string]$registered.Principal.RunLevel -ne 'Highest' -or [string]$registered.Principal.UserId -notin @('SYSTEM', 'S-1-5-18')) {
        throw "计划任务主体回读不一致：$Name"
    }
}

function Set-InitialManagementShortcut([string]$Entry, [string]$WorkingDirectory) {
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    if ([string]::IsNullOrWhiteSpace($desktop) -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { return }
    $target = Join-Path $desktop '智序系统运维中心.lnk'
    $temporary = Join-Path $desktop ('.智序运维-' + [Guid]::NewGuid().ToString('N') + '.lnk')
    $replacementBackup = Join-Path $desktop ('.智序运维-' + [Guid]::NewGuid().ToString('N') + '.replace-backup')
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($temporary)
        $shortcut.TargetPath = $Entry
        $shortcut.WorkingDirectory = $WorkingDirectory
        $shortcut.Description = '智序企业管理系统运维中心'
        $shortcut.Save()
        if (Test-Path -LiteralPath $target -PathType Leaf) { [IO.File]::Replace($temporary, $target, $replacementBackup, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $target }
        $readBack = $shell.CreateShortcut($target)
        if (-not ([IO.Path]::GetFullPath([string]$readBack.TargetPath)).Equals([IO.Path]::GetFullPath($Entry), [StringComparison]::OrdinalIgnoreCase) -or
            -not ([IO.Path]::GetFullPath([string]$readBack.WorkingDirectory)).Equals([IO.Path]::GetFullPath($WorkingDirectory), [StringComparison]::OrdinalIgnoreCase)) {
            throw '公共桌面运维快捷方式回读不一致。'
        }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
        if (Test-Path -LiteralPath $replacementBackup) { Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue }
        if ($shell) { [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null }
    }
}

function Ensure-PostgresService($Paths, [string]$PostgresAdminPassword, [string]$DatabasePassword, [bool]$NewCluster, [bool]$ProvisionDatabase) {
    $pgBin = Join-Path (Join-Path $Paths.Runtime 'postgresql') 'bin'
    $pgCtl = Join-Path $pgBin 'pg_ctl.exe'
    if ($NewCluster) {
        Write-Step '使用低权限 NetworkService 账户初始化 PostgreSQL 数据目录'
        $pwFile = Join-Path $Paths.Logs ('.zhixu-pg-init-' + [Guid]::NewGuid().ToString('N') + '.txt')
        $taskName = 'ZhiXu-InitDb-' + [Guid]::NewGuid().ToString('N')
        try {
            [IO.File]::WriteAllText($pwFile, $PostgresAdminPassword, (New-Object Text.UTF8Encoding($false)))
            & icacls.exe $pwFile '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-20:R' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw '无法授予 PostgreSQL 服务账户读取临时口令文件的权限。' }
            $initDb = Join-Path $pgBin 'initdb.exe'
            $arguments = "-D `"$($Paths.DbData)`" --encoding=UTF8 --locale=C --username=postgres --pwfile=`"$pwFile`" --auth-local=scram-sha-256 --auth-host=scram-sha-256"
            $action = New-ScheduledTaskAction -Execute $initDb -Argument $arguments
            $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-20' -LogonType ServiceAccount -RunLevel Limited
            $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
            Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
            $startedAt = Get-Date
            Start-ScheduledTask -TaskName $taskName
            $deadline = (Get-Date).AddMinutes(10)
            do {
                Start-Sleep -Milliseconds 500
                $task = Get-ScheduledTask -TaskName $taskName
                $taskInfo = Get-ScheduledTaskInfo -TaskName $taskName
                $hasRun = $taskInfo.LastRunTime -ge $startedAt.AddSeconds(-2)
            } while ((-not $hasRun -or $task.State -eq 'Running') -and (Get-Date) -lt $deadline)
            if (-not $hasRun -or $task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; throw '低权限 PostgreSQL 初始化任务执行超时。' }
            $taskResult = $taskInfo.LastTaskResult
            if ([uint32]$taskResult -ne 0) { throw "低权限 PostgreSQL 初始化失败（退出码 $taskResult）。请查看 Windows 任务计划程序事件日志。" }
            if (-not (Test-Path -LiteralPath (Join-Path $Paths.DbData 'PG_VERSION'))) { throw 'PostgreSQL 初始化任务返回成功，但未生成 PG_VERSION。' }
        } finally {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $pwFile) { Remove-Item -LiteralPath $pwFile -Force }
        }
        Add-Content -LiteralPath (Join-Path $Paths.DbData 'postgresql.conf') -Encoding Ascii -Value @"

# 智序本地生产配置：数据库仅监听本机回环地址。
listen_addresses = '127.0.0.1'
port = 5432
password_encryption = 'scram-sha-256'
log_connections = on
log_disconnections = on
logging_collector = on
log_directory = 'log'
log_filename = 'postgresql-%Y-%m-%d.log'
log_rotation_age = 1d
log_truncate_on_rotation = on
"@
    }

    if ($null -eq (Get-ServiceOrNull $script:PostgresServiceName)) {
        Invoke-Native -FilePath $pgCtl -ArgumentList @('register', '-N', $script:PostgresServiceName, '-D', $Paths.DbData, '-S', 'auto') | Out-Null
    }
    Set-ServiceVirtualAccount $script:PostgresServiceName
    & sc.exe config $script:PostgresServiceName start= auto | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置 PostgreSQL Windows 服务启动类型失败。' }
    & sc.exe failure $script:PostgresServiceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置 PostgreSQL 服务故障自动恢复失败。' }
    & sc.exe failureflag $script:PostgresServiceName 1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '配置 PostgreSQL 非崩溃故障恢复标志失败。' }
    $serviceRegistry = Get-ItemProperty -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\{0}" -f $script:PostgresServiceName)
    if ($null -eq $serviceRegistry.FailureActions -or @($serviceRegistry.FailureActions).Count -lt 20 -or [int]$serviceRegistry.FailureActionsOnNonCrashFailures -ne 1) {
        throw 'PostgreSQL 服务故障恢复策略回读不一致。'
    }
    Set-RestrictedAcl -Path $Paths.DbData -ServiceModify @($script:PostgresServiceName)
    Set-RestrictedAcl -Path (Join-Path $Paths.Runtime 'postgresql') -ServiceRead @($script:PostgresServiceName)
    Start-ServiceSafe $script:PostgresServiceName

    $ready = Join-Path $pgBin 'pg_isready.exe'
    $deadline = (Get-Date).AddSeconds(60)
    do {
        & $ready '-h' '127.0.0.1' '-p' '5432' | Out-Null
        if ($LASTEXITCODE -eq 0) { break }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL 启动后未能通过就绪检查。' }

    if ($ProvisionDatabase) {
        if ([string]::IsNullOrWhiteSpace($PostgresAdminPassword)) { throw '续装需要 PostgreSQL 管理密钥，但受保护配置中缺失。请勿重置数据目录，联系技术支持。' }
        Write-Step '创建最小权限业务数据库账户'
        $previousPgPassword = $env:PGPASSWORD
        $sqlFile = Join-Path $Paths.Logs ('.zhixu-create-role-' + [Guid]::NewGuid().ToString('N') + '.sql')
        try {
            $env:PGPASSWORD = $PostgresAdminPassword
            $psql = Join-Path $pgBin 'psql.exe'
            $roleResult = (& $psql '-h' '127.0.0.1' '-U' 'postgres' '-d' 'postgres' '-tAc' "SELECT 1 FROM pg_roles WHERE rolname='zhixu_app'" 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) { throw "查询数据库角色失败：$roleResult" }
            $sqlPassword = $DatabasePassword.Replace("'", "''")
            $roleSql = if ($roleResult -eq '1') { "ALTER ROLE zhixu_app WITH LOGIN PASSWORD '$sqlPassword';" } else { "CREATE ROLE zhixu_app LOGIN PASSWORD '$sqlPassword';" }
            [IO.File]::WriteAllText($sqlFile, $roleSql, (New-Object Text.UTF8Encoding($false)))
            & icacls.exe $sqlFile '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw '无法保护临时数据库角色脚本。' }
            Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', $sqlFile) | Out-Null
            $databaseResult = (& $psql '-h' '127.0.0.1' '-U' 'postgres' '-d' 'postgres' '-tAc' "SELECT 1 FROM pg_database WHERE datname='zhixu'" 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) { throw "查询业务数据库失败：$databaseResult" }
            if ($databaseResult -ne '1') {
                Invoke-Native -FilePath (Join-Path $pgBin 'createdb.exe') -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-O', 'zhixu_app', 'zhixu') | Out-Null
            } else {
                Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'ALTER DATABASE zhixu OWNER TO zhixu_app;') | Out-Null
            }
        } finally {
            $env:PGPASSWORD = $previousPgPassword
            if (Test-Path -LiteralPath $sqlFile) { Remove-Item -LiteralPath $sqlFile -Force }
        }
    }
}

function Write-Caddyfile($Paths, [string[]]$Addresses) {
    if ($null -eq $Addresses -or $Addresses.Count -lt 1) { throw 'Caddy HTTPS 地址不能为空。' }
    $validatedAddresses = New-Object System.Collections.Generic.List[string]
    foreach ($candidate in $Addresses) {
        $address = ([string]$candidate).Trim().ToLowerInvariant()
        if (-not (Test-SafeServerAddress $address)) { throw "Caddy HTTPS 地址格式无效：$candidate" }
        if (-not $validatedAddresses.Contains($address)) { $validatedAddresses.Add($address) }
    }
    if ($validatedAddresses.Count -lt 1) { throw 'Caddy HTTPS 地址不能为空。' }
    # Keep DNS and IP endpoints in one Caddy site. Caddy will issue one
    # internal certificate containing the needed DNS/IP SANs without a second CA.
    $siteAddresses = (@($validatedAddresses | ForEach-Object { "https://$_" }) -join ', ')
    $logPath = (Join-Path $Paths.CaddyLogs 'access.log').Replace('\', '/')
    $content = @"
{
    admin off
    auto_https disable_redirects
    # Windows 内网交付仅放行 TCP 443；禁用 HTTP/3/QUIC，避免浏览器尝试
    # 访问未开放的 UDP 443 后出现 ERR_SSL_PROTOCOL_ERROR。
    servers {
        protocols h1 h2
        timeouts {
            read_header 15s
            read_body 5m
            idle 90s
        }
        max_header_size 64KiB
    }
}

$siteAddresses {
    tls internal
    request_body {
        max_size 22MB
    }
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
    header {
        -Server
        X-Content-Type-Options nosniff
        X-Frame-Options DENY
        Referrer-Policy strict-origin-when-cross-origin
    }
    log {
        output file "$logPath" {
            roll_size 10mb
            roll_keep 14
            roll_keep_for 336h
        }
        format json
    }
}
"@
    [IO.File]::WriteAllText((Join-Path $Paths.CaddyConfig 'Caddyfile'), $content, (New-Object Text.UTF8Encoding($false)))
}

function Install-ServerTrustedRootCertificate([string]$CertificatePath) {
    if (-not (Test-Path -LiteralPath $CertificatePath -PathType Leaf)) { throw "服务器内部 HTTPS 根证书不存在：$CertificatePath" }
    $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]([IO.File]::ReadAllBytes($CertificatePath)))
    $store = $null
    try {
        if ($certificate.HasPrivateKey -or $certificate.Subject -ne $certificate.Issuer) { throw '服务器内部 HTTPS 根证书格式异常，拒绝信任。' }
        $store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
        $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $existing = $store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint } | Select-Object -First 1
        if (-not $existing) {
            $store.Add($certificate)
            Write-Ok '已为本机所有 Windows 用户信任内部 HTTPS 根证书'
        }
    } finally {
        if ($store) { $store.Close() }
        $certificate.Dispose()
    }
}

function Invoke-LocalNodeHttpsProbe {
    param(
        [Parameter(Mandatory = $true)][string]$NodePath,
        [Parameter(Mandatory = $true)][string]$RootCertificatePath,
        [Parameter(Mandatory = $true)][string]$ServerAddress,
        [Parameter(Mandatory = $true)][ValidateSet('ready', 'oversize')][string]$Mode,
        [Parameter(Mandatory = $true)][string]$ScratchDirectory,
        [int]$BodyBytes = 0
    )
    if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "HTTPS 验收缺少受信 Node.js：$NodePath" }
    if (-not (Test-Path -LiteralPath $RootCertificatePath -PathType Leaf)) { throw "HTTPS 验收缺少内部 CA 根证书：$RootCertificatePath" }
    if (-not (Test-Path -LiteralPath $ScratchDirectory -PathType Container)) { throw "HTTPS 验收临时目录不存在：$ScratchDirectory" }
    if ($Mode -eq 'oversize' -and $BodyBytes -lt 1) { throw 'HTTPS 请求体上限验收必须提供正数字节数。' }

    $probeScript = Join-Path $ScratchDirectory ('.node-https-probe-' + [Guid]::NewGuid().ToString('N') + '.cjs')
    $source = @'
"use strict";
const fs = require("fs");
const https = require("https");
const tls = require("tls");

const [caPath, address, mode, bytesText] = process.argv.slice(2);
if (!caPath || !address || !mode) throw new Error("invalid probe arguments");
const ca = fs.readFileSync(caPath);
const bodyBytes = Number(bytesText || "0");
let settled = false;

function done(value) {
  if (settled) return;
  settled = true;
  process.stdout.write(JSON.stringify(value));
}
function fail(error) {
  if (settled) return;
  settled = true;
  const message = error && error.message ? error.message : String(error);
  process.stderr.write(`node HTTPS probe failed: ${message}`);
  process.exitCode = 1;
}

const options = {
  host: "127.0.0.1",
  hostname: "127.0.0.1",
  port: 443,
  ca,
  rejectUnauthorized: true,
  minVersion: "TLSv1.2",
  // Caddy selects an IP-literal site certificate by SNI too. Sending the
  // requested address here does not relax validation: checkServerIdentity
  // below still requires the exact DNS/IP SAN on the returned certificate.
  servername: address,
  headers: { Host: address },
  checkServerIdentity: (_host, certificate) => tls.checkServerIdentity(address, certificate),
};

if (mode === "ready") {
  options.method = "GET";
  options.path = "/api/ready";
} else if (mode === "oversize" && Number.isInteger(bodyBytes) && bodyBytes > 0) {
  options.method = "POST";
  options.path = "/api/auth/login";
  options.headers = {
    Host: address,
    Origin: `https://${address}`,
    "Content-Type": "application/octet-stream",
    "Content-Length": String(bodyBytes),
  };
} else {
  throw new Error("invalid probe mode");
}

const request = https.request(options, (response) => {
  const chunks = [];
  response.on("data", (chunk) => chunks.push(chunk));
  response.on("end", () => done({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
});
request.setTimeout(30000, () => request.destroy(new Error("HTTPS probe timeout")));
request.on("error", fail);
if (mode === "oversize") request.end(Buffer.alloc(bodyBytes));
else request.end();
'@
    try {
        [IO.File]::WriteAllText($probeScript, $source, (New-Object Text.UTF8Encoding($false)))
        Set-RestrictedAcl -Path $probeScript
        $raw = (& $NodePath '--no-warnings' $probeScript $RootCertificatePath $ServerAddress $Mode ([string]$BodyBytes) 2>&1 | Out-String).Trim()
        $exitCode = $LASTEXITCODE
    } finally {
        if (Test-Path -LiteralPath $probeScript) { Remove-Item -LiteralPath $probeScript -Force -ErrorAction SilentlyContinue }
    }
    if ($exitCode -ne 0) {
        if ($raw.Length -gt 500) { $raw = $raw.Substring(0, 500) }
        throw "Node.js HTTPS 探测失败：$raw"
    }
    try { return ($raw | ConvertFrom-Json) }
    catch { throw "Node.js HTTPS 探测未返回有效 JSON：$raw" }
}

function Wait-LocalNodeHttpsProbe {
    param(
        [Parameter(Mandatory = $true)][string]$NodePath,
        [Parameter(Mandatory = $true)][string]$RootCertificatePath,
        [Parameter(Mandatory = $true)][string]$ServerAddress,
        [Parameter(Mandatory = $true)][string]$ScratchDirectory,
        [int]$TimeoutSeconds = 45
    )
    # A WinSW service can report Running immediately before Caddy has bound 443.
    # Retry only the transport/probe startup phase; the caller still validates the
    # returned HTTP status and JSON body fail-closed.
    $deadline = (Get-Date).AddSeconds([Math]::Max(5, $TimeoutSeconds))
    $lastError = $null
    do {
        try {
            return Invoke-LocalNodeHttpsProbe -NodePath $NodePath -RootCertificatePath $RootCertificatePath -ServerAddress $ServerAddress -Mode 'ready' -ScratchDirectory $ScratchDirectory
        } catch {
            $lastError = $_.Exception.Message
            if ((Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
        }
    } while ((Get-Date) -lt $deadline)
    throw "HTTPS 服务在 $TimeoutSeconds 秒内未达到可探测状态：$lastError"
}

function Export-ClientAccessPack($Paths, [string]$Address, [string]$TemplateRoot, [string]$SignaturePolicy, [string]$HostnameMappingAddress) {
    Write-Step '生成员工电脑访问包'
    $deadline = (Get-Date).AddSeconds(60)
    $rootCertificate = $null
    do {
        $rootCertificate = Get-ChildItem -LiteralPath $Paths.CaddyData -Recurse -File -Filter 'root.crt' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($rootCertificate) { break }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    if (-not $rootCertificate) { throw 'Caddy 内部 CA 根证书尚未生成，无法制作客户端访问包。' }

    if (Test-Path -LiteralPath $Paths.Client) { Remove-Item -LiteralPath $Paths.Client -Recurse -Force }
    New-Item -ItemType Directory -Path $Paths.Client | Out-Null
    Copy-Item -LiteralPath $rootCertificate.FullName -Destination (Join-Path $Paths.Client 'root.crt') -Force
    $clientFiles = @('Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1')
    if ($SignaturePolicy -in @('authenticode-required', 'hash-pinned-unsigned-internal')) { $clientFiles += @('Install-Client.exe', 'Remove-Client.exe', 'launcher-policy.txt') }
    else { $clientFiles += @('安装员工访问.cmd', '移除员工访问.cmd') }
    foreach ($clientFile in $clientFiles) {
        Copy-Item -LiteralPath (Join-Path $TemplateRoot $clientFile) -Destination $Paths.Client -Force
    }
    foreach ($publisherFile in @('publisher.cer', 'publisher.cer.sha256')) {
        $publisherSource = Join-Path $TemplateRoot $publisherFile
        if (Test-Path -LiteralPath $publisherSource -PathType Leaf) {
            Copy-Item -LiteralPath $publisherSource -Destination $Paths.Client -Force
        }
    }
    $url = "https://$Address/"
    [IO.File]::WriteAllText((Join-Path $Paths.Client 'system.url'), "[InternetShortcut]`r`nURL=$url`r`nIconIndex=0`r`n", (New-Object Text.UTF8Encoding($false)))
    [IO.File]::WriteAllText((Join-Path $Paths.Client 'server-address.txt'), $url, (New-Object Text.UTF8Encoding($false)))
    $hash = (Get-FileHash -LiteralPath (Join-Path $Paths.Client 'root.crt') -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $Paths.Client 'root.crt.sha256'), $hash, (New-Object Text.UTF8Encoding($false)))
    [IO.File]::WriteAllText((Join-Path $Paths.Client 'signature-policy.txt'), $SignaturePolicy, (New-Object Text.UTF8Encoding($false)))
    $mappingMetadataPath = Join-Path $Paths.Client 'hostname-mapping.json'
    if ([string]::IsNullOrWhiteSpace($HostnameMappingAddress)) {
        Write-ZhiXuNoHostsMappingMetadata -Path $mappingMetadataPath
    } else {
        Write-ZhiXuHostsMappingMetadata -Path $mappingMetadataPath -Address $HostnameMappingAddress
    }
    $publisherFingerprint = $(if ($SignaturePolicy -eq 'hash-pinned-unsigned-internal') { '个人开发者内部版（未签名，EXE 哈希绑定）' } else { '未签名测试包' })
    if (Test-Path -LiteralPath (Join-Path $Paths.Client 'publisher.cer.sha256')) { $publisherFingerprint = (Get-Content -LiteralPath (Join-Path $Paths.Client 'publisher.cer.sha256') -Raw).Trim().ToLowerInvariant() }
    $hostnameHandoff = if ([string]::IsNullOrWhiteSpace($HostnameMappingAddress)) { '本地名称映射：未启用' } else { "本地名称映射：zhixu → $HostnameMappingAddress（员工安装时需一次 Windows 管理员授权）" }
    $handoff = "服务地址：$url`r`n$hostnameHandoff`r`n内部 CA SHA-256：$hash`r`n发布证书 SHA-256：$publisherFingerprint`r`n"
    [IO.File]::WriteAllText((Join-Path $Paths.Client '交接指纹.txt'), $handoff, (New-Object Text.UTF8Encoding($false)))
    Set-RestrictedAcl -Path $Paths.Client -UsersRead
}

Assert-Administrator
$script:InstallOperationMutex = Enter-SystemOperationLock -TimeoutSeconds 0
if (-not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess) { throw '本交付包必须由 64 位 PowerShell 在 64 位 Windows 上运行。' }
$windows = Assert-SupportedWindows -AllowUnsupported:$AllowUnsupportedWindows
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$driveRoot = [IO.Path]::GetPathRoot($InstallRoot).TrimEnd('\')
if ($InstallRoot.StartsWith('\\') -or $InstallRoot -eq $driveRoot -or $InstallRoot -ieq $env:windir -or
    $InstallRoot -ieq $env:ProgramData -or $InstallRoot -ieq $env:ProgramFiles -or $InstallRoot.Length -lt 8) {
    throw "拒绝使用危险或非本机的安装根目录：$InstallRoot"
}
Write-Host "检测到：$($windows.Caption)，内部版本 $($windows.Build)" -ForegroundColor White
Write-Host "部署配置：$($windows.Profile)" -ForegroundColor White
if ($windows.Profile -eq 'Workstation') {
    Write-Warn 'Windows 11 主机必须保持开机，并在“电源和电池”中关闭自动睡眠/休眠。本安装程序不会静默修改公司的电源策略。'
}
try {
    $installDrive = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($InstallRoot))
    $bitLocker = Get-BitLockerVolume -MountPoint $installDrive -ErrorAction Stop
    if ($bitLocker.ProtectionStatus -ne 'On') { Write-Warn "安装数据盘 $installDrive 未启用 BitLocker。订单原图可能包含税号、银行账号等敏感信息；正式交付前必须启用企业批准的磁盘加密。安装程序不会自动开启 BitLocker。" }
    else { Write-Ok "安装数据盘 $installDrive 已启用 BitLocker" }
} catch {
    Write-Warn '无法检测安装数据盘的 BitLocker 状态。请在正式交付前由管理员人工核验磁盘加密；安装程序不会自动开启。'
}

$payload = Join-Path $script:PackageSourceRoot 'payload'
Assert-RequiredPayload $payload
Write-Step '校验离线交付包完整性'
Assert-PayloadIntegrity $payload
$payloadManifestHash = (Get-FileHash -LiteralPath (Join-Path $payload 'checksums.sha256') -Algorithm SHA256).Hash.ToLowerInvariant()
$packageReleasePath = Join-Path $script:PackageSourceRoot 'release.json'
if (-not (Test-Path -LiteralPath $packageReleasePath -PathType Leaf)) { throw '离线交付包缺少 release.json。' }
$packageRelease = Get-Content -LiteralPath $packageReleasePath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([string]$packageRelease.product -ne 'ZhiXuSystem' -or [int]$packageRelease.formatVersion -ne 1 -or
    [string]$packageRelease.buildEnvironment -ne 'production' -or [bool]$packageRelease.demoMode) {
    throw 'release.json 产品、格式或 production/demo 标记无效，拒绝安装。'
}
if ([string]::IsNullOrWhiteSpace([string]$packageRelease.applicationVersion)) { throw 'release.json 缺少 applicationVersion。' }
Assert-ReleaseFilesIntegrity $script:PackageSourceRoot
Assert-ReleaseSignaturePolicy -Release $packageRelease -PackageRoot $script:PackageSourceRoot -AllowTest:$AllowTestPackage -AllowInternal:$AllowInternalPackage
if ([string]$packageRelease.releaseTier -in @('formal', 'internal')) {
    $approvedFormalRoot = [IO.Path]::GetFullPath($script:DefaultInstallRoot).TrimEnd('\')
    if (-not $InstallRoot.Equals($approvedFormalRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw "正式版和家庭公司内部版仅允许安装到受测的专用根目录 $approvedFormalRoot。自定义父目录可能拥有 DeleteChild/改权权限并可整体替换服务代码；只有隔离测试包允许自定义 InstallRoot。"
    }
}

$paths = Get-InstallPaths $InstallRoot
$preExistingState = $null
$preStatePath = $paths.StateFile
$preExistingRootItem = Get-Item -LiteralPath $paths.Root -Force -ErrorAction SilentlyContinue
$preExistingStateItem = Get-Item -LiteralPath $preStatePath -Force -ErrorAction SilentlyContinue
$bootstrapMarker = $null
try { $bootstrapMarker = Get-SystemBootstrapMarker }
catch {
    if ($preExistingRootItem) { throw }
    Write-Warn '检测到首次安装断电遗留的不完整 HKLM 引导标记；安装根尚不存在，将在验证 HKLM\SOFTWARE 权限后自动重建。'
    Reset-IncompleteSystemBootstrapMarker -InstallRoot $InstallRoot
}
if ($preExistingRootItem) {
    if (-not $bootstrapMarker -or -not ([string]$bootstrapMarker.InstallRoot).Equals($InstallRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw '发现没有匹配 HKLM 引导标记的预建安装根；该目录不能作为管理员续装信任根。'
    }
} else {
    # 提升进程先在 HKLM 固定路径与随机 InstallId。普通用户无法伪造此前置条件。
    $bootstrapMarker = Initialize-SystemBootstrapMarker -InstallRoot $InstallRoot
}
if ($preExistingRootItem -and $preExistingStateItem) {
    # 在读取或使用任何 existingState 字节之前先建立续装信任边界。绝不能先“修复”ACL，
    # 否则普通用户预置的伪 state/junction 会被管理员进程误认为历史安装。
    Assert-TrustedExistingInstallState -Root $paths.Root -Config $paths.Config -StateFile $preStatePath
    try { $preExistingState = Get-Content -LiteralPath $preStatePath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw "现有安装状态 JSON 无法解析，拒绝续装：$($_.Exception.Message)" }
} elseif ($preExistingRootItem) {
    Assert-NoReparsePath -Path $paths.Root -RequireContainer
    throw "安装根目录已由外部预先创建但没有受信产品状态，拒绝继承其所有者、显式 ACE 或 reparse 风险：$($paths.Root)。请选择尚不存在的专用目录。"
} elseif ($preExistingStateItem) {
    throw '发现脱离安装根目录的状态文件，拒绝继续。'
}
$localHostnameMode = if ($UseLocalHostname -and $UseDirectServerAddress) {
    throw '-UseLocalHostname 与 -UseDirectServerAddress 不能同时使用。'
} elseif ($UseDirectServerAddress) {
    $false
} elseif ($UseLocalHostname) {
    $true
} elseif ($preExistingState -and $preExistingState.PSObject.Properties['localHostnameMode']) {
    [bool]$preExistingState.localHostnameMode
} else {
    # Fresh delivery defaults to a memorable local name.  Legacy installations
    # without an explicit hostname-mode state keep their existing IP/DNS address.
    -not $preExistingState
}
$localHostnameMappingAddress = $null
$httpsEndpoints = @()
if ($localHostnameMode) {
    if (-not [string]::IsNullOrWhiteSpace($ServerAddress) -and -not (Test-ZhiXuLocalHostname $ServerAddress)) {
        throw '默认本地名称模式不接受自定义服务器地址；本地名称固定为 https://zhixu/。如确需旧式 IP/DNS 地址，必须显式使用 -UseDirectServerAddress。'
    }
    $ServerAddress = 'zhixu'
    $localHostnameMappingAddress = Assert-ZhiXuPrivateIPv4 (Get-PreferredIPv4Address)
    # Staff PCs may keep using https://zhixu/ while phones use the private IP.
    # Both names are provisioned into the same internal TLS certificate.
    $httpsEndpoints = @('zhixu', $localHostnameMappingAddress)
} else {
    if ([string]::IsNullOrWhiteSpace($ServerAddress) -and $preExistingState -and $preExistingState.PSObject.Properties['serverAddress']) {
        $ServerAddress = [string]$preExistingState.serverAddress
    }
    if ([string]::IsNullOrWhiteSpace($ServerAddress)) { $ServerAddress = Get-PreferredIPv4Address }
    $ServerAddress = $ServerAddress.Trim().ToLowerInvariant()
    if (-not (Test-SafeServerAddress $ServerAddress)) { throw "服务器地址格式无效：$ServerAddress" }
    $parsedAddress = $null
    if ([Net.IPAddress]::TryParse($ServerAddress, [ref]$parsedAddress) -and -not (Test-PrivateIPv4 $ServerAddress) -and -not $AllowPublicNetwork) {
        throw "服务器 IP $ServerAddress 不是 RFC1918 内网地址。若已完成公网暴露风险评估，必须明确使用 -AllowPublicNetwork；通常应改用 10.x、172.16-31.x 或 192.168.x。"
    }
    if (-not [Net.IPAddress]::TryParse($ServerAddress, [ref]$parsedAddress)) {
        Write-Warn '使用了 DNS 名称。请确认所有员工电脑都将它解析到 RFC1918 内网 IP；安装程序无法静态保证 DNS 未来不会被改到公网。'
    }
    $httpsEndpoints = @($ServerAddress)
}
$httpsEndpoints = @($httpsEndpoints | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() } | Select-Object -Unique)
if ($httpsEndpoints.Count -lt 1) { throw '未能确定可用的 HTTPS 访问地址。' }
foreach ($endpoint in $httpsEndpoints) {
    if (-not (Test-SafeServerAddress $endpoint)) { throw "HTTPS 访问地址格式无效：$endpoint" }
}
$trustedOrigins = (@($httpsEndpoints | ForEach-Object { "https://$_" }) -join ',')
if ($InitialAdminUsername -notmatch '^[a-zA-Z0-9_.-]{3,32}$') { throw '管理员用户名只能包含字母、数字、点、下划线和短横线，长度 3–32。' }

$existingState = Test-Path -LiteralPath $paths.StateFile -PathType Leaf
$existingRoot = Test-Path -LiteralPath $paths.Root -PathType Container
if (-not $existingState -and $existingRoot) {
    throw "安装根目录已由外部预先创建但没有有效产品状态，拒绝继承其所有者、显式 ACE 或 reparse 风险：$($paths.Root)。请选择尚不存在的专用目录。"
}
$existingStateObject = $null
$stateWasComplete = $false
$resumingRepair = $false
if ($existingState) {
    $existingStateObject = $preExistingState
    if ([string]$existingStateObject.product -ne 'ZhiXuSystem') { throw '现有安装状态不属于本产品，拒绝覆盖。' }
    if (-not $existingStateObject.PSObject.Properties['installId']) { throw '现有安装状态缺少 HKLM 绑定 InstallId，拒绝续装。' }
    Assert-SystemBootstrapMarker -InstallRoot $InstallRoot -InstallId ([string]$existingStateObject.installId)
    if ($existingStateObject.PSObject.Properties['signaturePolicy'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.signaturePolicy)) {
        $existingPolicy = [string]$existingStateObject.signaturePolicy
        if ([string]$packageRelease.signaturePolicy -ne $existingPolicy) { throw '续装/Repair 必须使用与当前安装完全相同的发布策略。版本或发布层级切换只能从运维中心升级。' }
        if ($existingStateObject.PSObject.Properties['releaseTier'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.releaseTier) -and
            [string]$packageRelease.releaseTier -ne [string]$existingStateObject.releaseTier) { throw '续装/Repair 包的发布层级与当前安装不一致。' }
        if ($existingPolicy -eq 'authenticode-required' -and
            ([string]::IsNullOrWhiteSpace([string]$existingStateObject.publisherCertificateSha256) -or
             ([string]$packageRelease.publisherCertificateSha256).ToLowerInvariant() -ne ([string]$existingStateObject.publisherCertificateSha256).ToLowerInvariant())) {
            throw '当前安装已固定公司发布证书，拒绝使用其他发布者续装/Repair。'
        }
    }
    $stateWasComplete = -not $existingStateObject.PSObject.Properties['status'] -or [string]$existingStateObject.status -eq 'complete'
    if ($stateWasComplete -and -not $Repair) {
        throw "系统已经安装在 $InstallRoot。重新执行安装请明确使用 -Repair；日常操作请使用公共桌面的已签名运维快捷方式。"
    }
    if (-not $stateWasComplete) { Write-Warn "发现上次未完成的安装（阶段：$($existingStateObject.phase)），将在校验后安全续装。" }
    if ($existingStateObject.PSObject.Properties['currentAppPath'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.currentAppPath)) {
        $candidateAppPath = [IO.Path]::GetFullPath([string]$existingStateObject.currentAppPath)
        $rootPrefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
        if (-not $candidateAppPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw '现有 currentAppPath 越出安装根目录，拒绝修复。' }
        $paths.App = $candidateAppPath
    }
    if (-not $stateWasComplete -and $existingStateObject.PSObject.Properties['installMode'] -and [string]$existingStateObject.installMode -eq 'repair' -and
        $existingStateObject.PSObject.Properties['pendingAppPath'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.pendingAppPath)) {
        $pendingAppPath = [IO.Path]::GetFullPath([string]$existingStateObject.pendingAppPath)
        $rootPrefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
        if (-not $pendingAppPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw '续装 repair 的 pendingAppPath 越出安装根目录。' }
        $paths.App = $pendingAppPath
        $resumingRepair = $true
    }
    if ($Repair -and $stateWasComplete) {
        $releasePath = Join-Path $script:PackageSourceRoot 'release.json'
        if (-not (Test-Path -LiteralPath $releasePath -PathType Leaf)) { throw '修复包缺少 release.json。' }
        $repairRelease = Get-Content -LiteralPath $releasePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]$repairRelease.applicationVersion -ne [string]$existingStateObject.applicationVersion) {
            throw ('Repair 只能重装当前版本 {0}。不同版本必须从运维中心执行一键离线升级。' -f $existingStateObject.applicationVersion)
        }
        if ($existingStateObject.PSObject.Properties['payloadManifestSha256'] -and
            -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.payloadManifestSha256) -and
            [string]$existingStateObject.payloadManifestSha256 -ne $payloadManifestHash) {
            throw 'Repair 包与当前版本的原始 payload 不完全一致。请使用原交付包修复，或从运维中心执行一键离线升级。'
        }
        # 修复也部署到新目录，旧应用始终保留，避免覆盖唯一可启动副本。
        $paths.App = Join-Path $paths.Versions ('repair-' + ([string]$repairRelease.applicationVersion -replace '[^a-zA-Z0-9._-]', '_') + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    }
}
$allowedNetworkList = if (-not $PSBoundParameters.ContainsKey('AllowedNetworks') -and $existingStateObject -and $existingStateObject.PSObject.Properties['allowedNetworks']) {
    ConvertTo-AllowedNetworkList -Csv ([string]::Join(',', @($existingStateObject.allowedNetworks)))
} else {
    ConvertTo-AllowedNetworkList -Csv $AllowedNetworks
}
$allowPublicNetworkEffective = if (-not $PSBoundParameters.ContainsKey('AllowPublicNetwork') -and $existingStateObject -and $existingStateObject.PSObject.Properties['allowPublicNetwork']) {
    [bool]$existingStateObject.allowPublicNetwork
} else {
    [bool]$AllowPublicNetwork
}
$transactionIsRepair = ($stateWasComplete -and [bool]$Repair) -or $resumingRepair
if ($existingState -and -not $stateWasComplete) {
    if ([string]$existingStateObject.applicationVersion -ne [string]$packageRelease.applicationVersion) { throw '续装必须使用与上次事务完全相同的应用版本。' }
    if ($existingStateObject.PSObject.Properties['payloadManifestSha256'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.payloadManifestSha256) -and [string]$existingStateObject.payloadManifestSha256 -ne $payloadManifestHash) {
        throw '续装包的 payload 与上次事务不一致，拒绝混用交付包。'
    }
}
if (([string]::IsNullOrWhiteSpace($RecoveryKeyPackage)) -xor ([string]::IsNullOrWhiteSpace($BusinessBackup))) {
    throw '灾难恢复必须同时提供 -RecoveryKeyPackage 和 -BusinessBackup。'
}
if (-not [string]::IsNullOrWhiteSpace($RecoveryKeyPackage) -and $ExpectedEncryptionKeyFingerprint -notmatch '^[0-9a-fA-F]{64}$') {
    throw '灾难恢复必须通过 -ExpectedEncryptionKeyFingerprint 提供受控交接单上的 64 位数据加密密钥 SHA-256。'
}
if (-not [string]::IsNullOrWhiteSpace($RecoveryKeyPackage)) {
    if ($ExpectedRecoveryKeyPackageSha256 -notmatch '^[0-9a-fA-F]{64}$' -or $ExpectedBusinessBackupSha256 -notmatch '^[0-9a-fA-F]{64}$') {
        throw '灾难恢复必须通过两个独立交接参数提供密钥包与业务备份完整 ZIP 的 64 位 SHA-256。'
    }
    $recoveryArchivePath = [IO.Path]::GetFullPath($RecoveryKeyPackage)
    $businessArchivePath = [IO.Path]::GetFullPath($BusinessBackup)
    foreach ($archivePath in @($recoveryArchivePath, $businessArchivePath)) {
        Assert-NoReparsePath -Path $archivePath -RequireLeaf
    }
    # 这里只规范化源路径；在安装根 ACL 建立后会先复制到受限本地快照，再对快照验整包哈希。
    $RecoveryKeyPackage = $recoveryArchivePath
    $BusinessBackup = $businessArchivePath
}
if (-not [string]::IsNullOrWhiteSpace($RecoveryKeyPackage) -and $stateWasComplete) { throw '灾难导入只能用于全新或未完成的安装，拒绝覆盖已完整的生产系统。' }
Assert-AllowedNetworkList -Networks $allowedNetworkList -PublicAllowed $allowPublicNetworkEffective

Write-Step '检查端口与创建受保护目录'
$payloadBytes = Get-DirectorySize $payload
$minimumInstallBytes = [Math]::Max([Int64](10GB), [Int64]($payloadBytes * 3 + 5GB))
Assert-MinimumFreeSpace -Path $InstallRoot -RequiredBytes $minimumInstallBytes -Operation '安装/续装'

$expectedAppWrappers = @((Join-Path $paths.AppServiceTools 'ZhiXuApp.exe'), (Join-Path $paths.Tools 'ZhiXuApp.exe'))
$expectedCaddyWrappers = @((Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.exe'), (Join-Path $paths.Tools 'ZhiXuCaddy.exe'))
$expectedBrokerWrappers = @((Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.exe'))
$expectedPgCtl = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_ctl.exe'
Assert-ServiceImagePath -Name $script:AppServiceName -AllowedExecutablePaths $expectedAppWrappers
Assert-ServiceImagePath -Name $script:CaddyServiceName -AllowedExecutablePaths $expectedCaddyWrappers
Assert-ServiceImagePath -Name $script:MaintenanceBrokerServiceName -AllowedExecutablePaths $expectedBrokerWrappers
Assert-ServiceImagePath -Name $script:PostgresServiceName -AllowedExecutablePaths @($expectedPgCtl)
if ($null -eq $existingStateObject) {
    $existingStateObject = [pscustomobject][ordered]@{
        product = 'ZhiXuSystem'; formatVersion = 1; status = 'installing'; phase = 'root-secured'; installMode = 'fresh'; pendingAppPath = $null
        installId = [string]$bootstrapMarker.InstallId
        serverAddress = $ServerAddress; localHostnameMode = $localHostnameMode; localHostname = $(if ($localHostnameMode) { 'zhixu' } else { $null }); localHostnameIPv4 = $localHostnameMappingAddress; httpsEndpoints = @($httpsEndpoints); allowPublicNetwork = $allowPublicNetworkEffective; installedAt = (Get-Date).ToUniversalTime().ToString('o')
        updatedAt = (Get-Date).ToUniversalTime().ToString('o'); os = $windows.Caption; osBuild = $windows.Build
        installRoot = $InstallRoot; applicationVersion = [string]$packageRelease.applicationVersion
        currentAppPath = $paths.App; currentNodePath = (Join-Path (Join-Path $paths.Runtime 'node') 'node.exe'); currentToolsPath = $paths.Tools
        allowedNetworks = @($allowedNetworkList); payloadManifestSha256 = $payloadManifestHash
        releaseTier = [string]$packageRelease.releaseTier; signaturePolicy = [string]$packageRelease.signaturePolicy; publisherCertificateSha256 = [string]$packageRelease.publisherCertificateSha256
        lastError = $null
    }
} else {
    Set-StateProperty $existingStateObject 'serverAddress' $ServerAddress
    Set-StateProperty $existingStateObject 'localHostnameMode' $localHostnameMode
    Set-StateProperty $existingStateObject 'localHostname' $(if ($localHostnameMode) { 'zhixu' } else { $null })
    Set-StateProperty $existingStateObject 'localHostnameIPv4' $localHostnameMappingAddress
    Set-StateProperty $existingStateObject 'httpsEndpoints' @($httpsEndpoints)
    Set-StateProperty $existingStateObject 'allowPublicNetwork' $allowPublicNetworkEffective
    Set-StateProperty $existingStateObject 'status' 'installing'
    Set-StateProperty $existingStateObject 'phase' 'root-secured'
    Set-StateProperty $existingStateObject 'lastError' $null
    # 旧版未完成状态首次由当前包续装时立即固定信任策略；已固定的正式状态已在上方先行比对。
    if (-not $existingStateObject.PSObject.Properties['signaturePolicy'] -or [string]::IsNullOrWhiteSpace([string]$existingStateObject.signaturePolicy)) {
        Set-StateProperty $existingStateObject 'releaseTier' ([string]$packageRelease.releaseTier)
        Set-StateProperty $existingStateObject 'signaturePolicy' ([string]$packageRelease.signaturePolicy)
        Set-StateProperty $existingStateObject 'publisherCertificateSha256' ([string]$packageRelease.publisherCertificateSha256)
    }
    if ($transactionIsRepair) {
        Set-StateProperty $existingStateObject 'installMode' 'repair'
        Set-StateProperty $existingStateObject 'pendingAppPath' $paths.App
    }
}

if (-not $existingState) {
    # 在最终 Root 出现前，先在同卷唯一临时目录内完成受保护 Root/Config/State。
    # 同卷 rename 后最终 Root 第一次可见时必然已经带有 installing 状态，断电不会留下
    # 一个“预建但无状态”的半成品而使下次无法安全续装。
    $rootParent = Split-Path -Parent $paths.Root
    if (-not (Test-Path -LiteralPath $rootParent -PathType Container)) { throw "安装根目录的父目录必须预先存在：$rootParent" }
    Assert-NoReparsePath -Path $rootParent -RequireContainer
    $script:BootstrapRootStage = Join-Path $rootParent ('.' + (Split-Path -Leaf $paths.Root) + '.bootstrap-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $script:BootstrapRootStage | Out-Null
    $bootstrapConfig = Join-Path $script:BootstrapRootStage 'config'
    New-RestrictedDirectory -Path $bootstrapConfig | Out-Null
    $bootstrapState = Join-Path $bootstrapConfig 'install-state.json'
    Write-JsonAtomic -Path $bootstrapState -Value $existingStateObject
    Assert-TrustedExistingInstallState -Root $script:BootstrapRootStage -Config $bootstrapConfig -StateFile $bootstrapState
    if (Get-Item -LiteralPath $paths.Root -Force -ErrorAction SilentlyContinue) { throw '最终安装根在原子提交前被外部创建，拒绝合并目录。请移除外部目录后重试。' }
    [IO.Directory]::Move($script:BootstrapRootStage, $paths.Root)
    Assert-TrustedExistingInstallState -Root $paths.Root -Config $paths.Config -StateFile $paths.StateFile
    $script:BootstrapRootStage = $null
} else {
    # existingState 已在任何字节读取前通过 owner/DACL/reparse 校验；不要先收紧攻击者 ACL。
    Write-JsonAtomic -Path $paths.StateFile -Value $existingStateObject
}
$script:InstallTransactionState = $existingStateObject
$script:InstallTransactionStatePath = $paths.StateFile
Set-InstallPhase 'root-secured'

# installing 状态已可靠落盘后才关闭 Web 自动启动。此后任何异常都会由 trap 留下 failed，
# 断电重启也不会让未完成事务自动对外服务。
Set-InstallWebServiceStartup $false
Set-InstallBrokerStartup $false
Stop-ServiceSafe $script:MaintenanceBrokerServiceName
Stop-ServiceSafe $script:CaddyServiceName
Stop-ServiceSafe $script:AppServiceName
$portOwner = Get-NetTCPConnection -LocalPort 443 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($portOwner) {
    $ownerProcess = Get-Process -Id $portOwner.OwningProcess -ErrorAction SilentlyContinue
    $expectedCaddyExe = [IO.Path]::GetFullPath((Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe'))
    $ownerExecutable = $null
    if ($ownerProcess) { try { $ownerExecutable = [IO.Path]::GetFullPath([string]$ownerProcess.Path) } catch { } }
    if (-not $ownerExecutable -or -not $ownerExecutable.Equals($expectedCaddyExe, [StringComparison]::OrdinalIgnoreCase)) {
        $ownerLabel = if ($ownerProcess) { "$($ownerProcess.ProcessName) (PID $($portOwner.OwningProcess))" } else { "PID $($portOwner.OwningProcess)" }
        throw "TCP 443 已被非本系统进程 $ownerLabel 占用，请先处理端口冲突。"
    }
}
if (-not $existingState) {
    foreach ($localPort in @(3000, 5432)) {
        $listener = Get-NetTCPConnection -LocalPort $localPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($listener) { throw "本机 TCP $localPort 已被进程 $($listener.OwningProcess) 占用，无法建立隔离的应用/数据库监听。" }
    }
}

    foreach ($directory in @($paths.Versions, $paths.App, $paths.Runtime, $paths.CaddyConfig, $paths.Data, $paths.DbData, $paths.Storage, $paths.CaddyData, $paths.CaddyRuntimeConfig, $paths.Logs, $paths.AppLogs, $paths.CaddyLogs, $paths.PostgresLogs, $paths.Backups, $paths.Recovery, $paths.Tools, $paths.ServiceTools, $paths.AppServiceTools, $paths.CaddyServiceTools, $paths.MaintenanceBrokerTools, $paths.Maintenance, $paths.MaintenanceInbox, $paths.MaintenanceProcessing, $paths.MaintenanceResponses, $paths.MaintenanceDiagnostics, $paths.MaintenanceBrokerLogs)) {
    if (-not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
}
Set-RestrictedAcl -Path $paths.Root
foreach ($adminOnly in @($paths.Config, $paths.Data, $paths.Logs, $paths.ServiceTools, $paths.Backups, $paths.Recovery)) { Set-RestrictedAcl -Path $adminOnly }
# Explorer 必须先能读取 requireAdministrator EXE 的清单，才能显示 UAC/凭据提示。
# 运维目录不含密钥，因此向 Authenticated Users 仅授予读取/执行；写入仍只属于 SYSTEM/Administrators。
Set-RestrictedAcl -Path $paths.Tools -UsersRead
Set-InstallPhase 'directories-secured'

# 外部 U 盘/共享目录只作为复制源。完整包先进入仅管理员/SYSTEM 可写的本地快照，
# 再在快照上重做签名、catalog 和逐文件哈希；之后所有部署读取都只使用该快照。
Assert-NoReparseTree -Path $script:PackageSourceRoot
Get-ChildItem -LiteralPath $paths.Tools -Directory -Filter '.trusted-package-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
$script:TrustedPackageStage = Join-Path $paths.Tools ('.trusted-package-' + [Guid]::NewGuid().ToString('N'))
New-RestrictedDirectory -Path $script:TrustedPackageStage | Out-Null
Get-ChildItem -LiteralPath $script:PackageSourceRoot -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $script:TrustedPackageStage -Recurse -Force }
# 源预扫与 Copy-Item 之间仍可能发生竞态；必须在本地受限副本上再次拒绝 link。
Assert-NoReparseTree -Path $script:TrustedPackageStage
$stagedPayload = Join-Path $script:TrustedPackageStage 'payload'
Assert-RequiredPayload $stagedPayload
Assert-PayloadIntegrity $stagedPayload
$stagedRelease = Get-Content -LiteralPath (Join-Path $script:TrustedPackageStage 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-ReleaseFilesIntegrity $script:TrustedPackageStage
Assert-ReleaseSignaturePolicy -Release $stagedRelease -PackageRoot $script:TrustedPackageStage -AllowTest:$AllowTestPackage -AllowInternal:$AllowInternalPackage
if ([string]$stagedRelease.applicationVersion -ne [string]$packageRelease.applicationVersion -or [string]$stagedRelease.releaseTier -ne [string]$packageRelease.releaseTier -or [string]$stagedRelease.signaturePolicy -ne [string]$packageRelease.signaturePolicy -or
    [string]$stagedRelease.publisherCertificateSha256 -ne [string]$packageRelease.publisherCertificateSha256) { throw '本地快照发布身份与启动时校验结果不一致。' }
$trustedPackageRoot = $script:TrustedPackageStage
$payload = $stagedPayload
$packageRelease = $stagedRelease
$payloadManifestHash = (Get-FileHash -LiteralPath (Join-Path $payload 'checksums.sha256') -Algorithm SHA256).Hash.ToLowerInvariant()
Set-InstallPhase 'package-snapshotted-and-verified'

if (-not [string]::IsNullOrWhiteSpace($RecoveryKeyPackage)) {
    Get-ChildItem -LiteralPath $paths.Recovery -Directory -Filter '.trusted-input-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    $script:TrustedInputStage = Join-Path $paths.Recovery ('.trusted-input-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $script:TrustedInputStage | Out-Null
    $trustedRecovery = Join-Path $script:TrustedInputStage 'recovery-keys.zip'
    $trustedBusiness = Join-Path $script:TrustedInputStage 'business-backup.zip'
    Copy-Item -LiteralPath $RecoveryKeyPackage -Destination $trustedRecovery
    Copy-Item -LiteralPath $BusinessBackup -Destination $trustedBusiness
    Assert-NoReparsePath -Path $trustedRecovery -RequireLeaf
    Assert-NoReparsePath -Path $trustedBusiness -RequireLeaf
    $actualRecoveryArchiveSha256 = (Get-FileHash -LiteralPath $trustedRecovery -Algorithm SHA256).Hash.ToLowerInvariant()
    $actualBusinessArchiveSha256 = (Get-FileHash -LiteralPath $trustedBusiness -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not (Test-FixedTimeHexEqual $actualRecoveryArchiveSha256 $ExpectedRecoveryKeyPackageSha256)) { throw '受限本地快照中的灾难恢复密钥包 SHA-256 与独立交接值不一致。' }
    if (-not (Test-FixedTimeHexEqual $actualBusinessArchiveSha256 $ExpectedBusinessBackupSha256)) { throw '受限本地快照中的业务备份 SHA-256 与独立交接值不一致。' }
    $RecoveryKeyPackage = $trustedRecovery
    $BusinessBackup = $trustedBusiness
    Set-InstallPhase 'disaster-archives-snapshotted'
}

Stop-ServiceSafe $script:CaddyServiceName
Stop-ServiceSafe $script:AppServiceName
Stop-ServiceSafe $script:PostgresServiceName
Set-InstallPhase 'services-stopped'

Write-Step '复制应用与离线运行时'
Copy-Tree -Source (Join-Path $payload 'app') -Destination $paths.App
if (-not $transactionIsRepair) {
    Copy-Tree -Source (Join-Path $payload 'runtime') -Destination $paths.Runtime
} else {
    # PostgreSQL 数据目录与其主版本强绑定。Repair 只修复无状态运行时，绝不静默替换数据库二进制。
    $repairNodeTarget = Join-Path $paths.Runtime 'node'
    if ($existingStateObject.PSObject.Properties['currentNodePath'] -and -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.currentNodePath)) {
        $repairNodeTarget = Split-Path -Parent ([string]$existingStateObject.currentNodePath)
    }
    Copy-Tree -Source (Join-Path (Join-Path $payload 'runtime') 'node') -Destination $repairNodeTarget
    Copy-Tree -Source (Join-Path (Join-Path $payload 'runtime') 'caddy') -Destination (Join-Path $paths.Runtime 'caddy')
    Copy-Tree -Source (Join-Path (Join-Path $payload 'runtime') 'winsw') -Destination (Join-Path $paths.Runtime 'winsw')
}
Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'Manage-System.ps1') -Destination $paths.Tools -Force
Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'Maintenance-Broker.ps1') -Destination $paths.Tools -Force
$formalPackage = [string]$packageRelease.signaturePolicy -eq 'authenticode-required' -and [string]$packageRelease.releaseTier -eq 'formal'
$internalPackage = [string]$packageRelease.signaturePolicy -eq 'hash-pinned-unsigned-internal' -and [string]$packageRelease.releaseTier -eq 'internal'
$nativeLauncherPackage = $formalPackage -or $internalPackage
if ($nativeLauncherPackage) {
    Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'Manage-System.exe') -Destination $paths.Tools -Force
    Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'Maintenance-Broker.exe') -Destination $paths.Tools -Force
    if ($internalPackage) { Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'launcher-policy.txt') -Destination $paths.Tools -Force }
    foreach ($legacyEntry in @('Manage-System.cmd', 'Maintenance-Broker.cmd')) {
        $legacyPath = Join-Path $paths.Tools $legacyEntry
        if (Test-Path -LiteralPath $legacyPath) { Remove-Item -LiteralPath $legacyPath -Force }
    }
} else {
    Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'Manage-System.cmd') -Destination $paths.Tools -Force
}
Copy-Item -LiteralPath (Join-Path $trustedPackageRoot 'lib') -Destination $paths.Tools -Recurse -Force
Set-InstallPhase 'payload-copied'

Write-Step '检查离线运行时在本机的兼容性'
Invoke-Native -FilePath (Join-Path (Join-Path $paths.Runtime 'node') 'node.exe') -ArgumentList @('--version') | Out-Null
Invoke-Native -FilePath (Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'postgres.exe') -ArgumentList @('--version') | Out-Null
Invoke-Native -FilePath (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') -ArgumentList @('version') | Out-Null
$postgresVersionOutput = (& (Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'postgres.exe') '--version' 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $postgresVersionOutput -notmatch 'PostgreSQL\)?\s+(\d+)\.') { throw "无法确认离线 PostgreSQL 主版本：$postgresVersionOutput" }
$packagePostgresMajor = [int]$matches[1]

$newCluster = -not (Test-Path -LiteralPath (Join-Path $paths.DbData 'PG_VERSION'))
$isRecoveryInstall = -not [string]::IsNullOrWhiteSpace($RecoveryKeyPackage)
$recoveryMaterial = $null
if ($isRecoveryInstall) {
    Write-Step '验证并导入灾难恢复密钥材料'
    $recoveryStage = Join-Path $paths.Recovery ('.import-staging-' + [Guid]::NewGuid().ToString('N'))
    $recoveryMaterial = Expand-VerifiedRecoveryPackage -Archive $RecoveryKeyPackage -StageRoot $recoveryStage
    if (([string]$recoveryMaterial.Manifest.encryptionKeyFingerprint).ToLowerInvariant() -ne $ExpectedEncryptionKeyFingerprint.ToLowerInvariant()) { throw '灾备密钥包的数据加密密钥指纹与受控交接单不一致。' }
    $configuration = $recoveryMaterial.Configuration
    $configuration.Remove('INITIAL_ADMIN_PASSWORD') | Out-Null
    $configuration.Remove('INITIAL_COMPANY_BANK_ACCOUNT') | Out-Null
} else {
    $configuration = Read-KeyValueFile $paths.EnvFile
}
$coreConfigurationKeys = @('POSTGRES_APP_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'DATABASE_URL', 'AUTH_IP_HASH_KEY', 'DATA_ENCRYPTION_KEY', 'BACKUP_INTEGRITY_KEY')
if (-not $newCluster) {
    $missingCore = @($coreConfigurationKeys | Where-Object { -not $configuration.ContainsKey($_) -or [string]::IsNullOrWhiteSpace([string]$configuration[$_]) })
    if ($missingCore.Count -gt 0) {
        $previousEnv = $paths.EnvFile + '.previous'
        $previousConfiguration = Read-KeyValueFile $previousEnv
        $previousMissing = @($coreConfigurationKeys | Where-Object { -not $previousConfiguration.ContainsKey($_) -or [string]::IsNullOrWhiteSpace([string]$previousConfiguration[$_]) })
        if ($previousMissing.Count -gt 0) { throw "已有 PostgreSQL 数据目录，但生产配置缺失关键密钥且 previous 副本也不可用：$($missingCore -join ', ')。禁止生成新加密密钥覆盖。" }
        $corruptEnv = $paths.EnvFile + '.corrupt-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        if (Test-Path -LiteralPath $paths.EnvFile) { Move-Item -LiteralPath $paths.EnvFile -Destination $corruptEnv }
        $configuration = $previousConfiguration
        Write-KeyValueFile -Path $paths.EnvFile -Values $configuration
        Write-Warn "检测到生产配置不完整，已从受限 previous 副本恢复；原文件保留为 $corruptEnv。"
    }
}
$configurationIsNew = -not $configuration.ContainsKey('POSTGRES_APP_PASSWORD')
if ($configurationIsNew) {
    $databasePassword = New-SecureRandomString 48
    $initialPassword = New-SecureRandomString 20
    $postgresAdminPassword = New-SecureRandomString 48
    $configuration = [ordered]@{
        APP_ENV = 'production'
        DEMO_MODE = 'false'
        HOSTNAME = '127.0.0.1'
        PORT = '3000'
        DATABASE_URL = "postgresql://zhixu_app:$(ConvertTo-UrlComponent $databasePassword)@127.0.0.1:5432/zhixu"
        POSTGRES_APP_PASSWORD = $databasePassword
        POSTGRES_ADMIN_PASSWORD = $postgresAdminPassword
        DB_SSL_MODE = 'disable'
        DB_POOL_MAX = '20'
        DB_CONNECTION_TIMEOUT_MS = '10000'
        DB_IDLE_TIMEOUT_MS = '30000'
        DB_STATEMENT_TIMEOUT_MS = '30000'
        STORAGE_DRIVER = 'local'
        LOCAL_STORAGE_PATH = $paths.Storage
        AUTH_COOKIE_SECURE = 'true'
        AUTH_SESSION_TTL_HOURS = '12'
        AUTH_REMEMBER_TTL_DAYS = '7'
        AUTH_IP_HASH_KEY = New-SecureRandomString 64
        AUTH_TRUSTED_ORIGINS = $trustedOrigins
        DATA_ENCRYPTION_KEY = New-SecureRandomString 64
        BACKUP_INTEGRITY_KEY = New-SecureRandomString 64
        AI_SERVICE_ALLOWED_HOSTS = ''
        INVOICE_PROVIDER_ALLOWED_HOSTS = ''
        EMAIL_SMTP_ALLOWED_HOSTS = ''
        EMAIL_SMTP_ALLOWED_PORTS = ''
        INITIAL_ADMIN_USERNAME = $InitialAdminUsername.ToLowerInvariant()
        INITIAL_ADMIN_PASSWORD = $initialPassword
    }
} else {
    foreach ($requiredKey in @('DATABASE_URL', 'POSTGRES_APP_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'AUTH_IP_HASH_KEY', 'DATA_ENCRYPTION_KEY', 'BACKUP_INTEGRITY_KEY')) {
        if (-not $configuration.ContainsKey($requiredKey) -or [string]::IsNullOrWhiteSpace([string]$configuration[$requiredKey])) { throw "现有安装缺少受保护配置：$requiredKey" }
    }
    $configuration['APP_ENV'] = 'production'
    $configuration['DEMO_MODE'] = 'false'
    $configuration['AUTH_COOKIE_SECURE'] = 'true'
    $configuration['AUTH_TRUSTED_ORIGINS'] = $trustedOrigins
    $configuration['HOSTNAME'] = '127.0.0.1'
    $configuration['PORT'] = '3000'
    $configuration['STORAGE_DRIVER'] = 'local'
    $configuration['LOCAL_STORAGE_PATH'] = $paths.Storage
    if (-not $configuration.ContainsKey('INVOICE_PROVIDER_ALLOWED_HOSTS')) { $configuration['INVOICE_PROVIDER_ALLOWED_HOSTS'] = '' }
    if (-not $configuration.ContainsKey('EMAIL_SMTP_ALLOWED_HOSTS')) { $configuration['EMAIL_SMTP_ALLOWED_HOSTS'] = '' }
    if (-not $configuration.ContainsKey('EMAIL_SMTP_ALLOWED_PORTS')) { $configuration['EMAIL_SMTP_ALLOWED_PORTS'] = '' }
    $databasePassword = [string]$configuration['POSTGRES_APP_PASSWORD']
    $initialPassword = if ($configuration.ContainsKey('INITIAL_ADMIN_PASSWORD')) { [string]$configuration['INITIAL_ADMIN_PASSWORD'] } else { $null }
    $postgresAdminPassword = if ($configuration.ContainsKey('POSTGRES_ADMIN_PASSWORD')) { [string]$configuration['POSTGRES_ADMIN_PASSWORD'] } else { $null }
    if ($newCluster -and [string]::IsNullOrWhiteSpace($postgresAdminPassword)) {
        $postgresAdminPassword = New-SecureRandomString 48
        $configuration['POSTGRES_ADMIN_PASSWORD'] = $postgresAdminPassword
    }
}

Write-KeyValueFile -Path $paths.EnvFile -Values $configuration
Set-RestrictedAcl -Path $paths.Config
$initialCredentialHandoverPath = $null
if (-not [string]::IsNullOrWhiteSpace($initialPassword)) {
    $initialCredentialHandoverPath = Get-InitialCredentialHandoverPath
    Write-InitialCredentialFile -Path $initialCredentialHandoverPath -Address $ServerAddress -Username ([string]$configuration['INITIAL_ADMIN_USERNAME']) -Password $initialPassword
}
Set-InstallPhase 'secrets-and-credentials-secured'

Write-Step '设置 Windows 文件权限'
Set-RestrictedAcl -Path $paths.Root
# initdb 在 PostgreSQL 服务尚未存在时以 NetworkService 执行；注册服务后会立即收紧为专用服务 SID。
Set-RestrictedAcl -Path (Join-Path $paths.Runtime 'postgresql') -NetworkServiceRead
Set-RestrictedAcl -Path $paths.DbData -NetworkServiceModify
Set-RestrictedAcl -Path $paths.Backups
Set-RestrictedAcl -Path $paths.Recovery

Ensure-PostgresService -Paths $paths -PostgresAdminPassword $postgresAdminPassword -DatabasePassword $databasePassword -NewCluster $newCluster -ProvisionDatabase (-not $transactionIsRepair)
Set-InstallPhase 'postgres-ready'

Write-Step '安装 Node.js 应用 Windows 服务'
$appWrapper = Join-Path $paths.AppServiceTools 'ZhiXuApp.exe'
Copy-Item -LiteralPath (Join-Path (Join-Path $paths.Runtime 'winsw') 'WinSW-x64.exe') -Destination $appWrapper -Force
$activeNodePath = Join-Path (Join-Path $paths.Runtime 'node') 'node.exe'
if ($existingStateObject -and $existingStateObject.PSObject.Properties['currentNodePath'] -and
    -not [string]::IsNullOrWhiteSpace([string]$existingStateObject.currentNodePath) -and (Test-Path -LiteralPath ([string]$existingStateObject.currentNodePath))) {
    $activeNodePath = [string]$existingStateObject.currentNodePath
}
$appEnvironment = @{}
foreach ($key in $configuration.Keys) {
    if ($key -notin @('POSTGRES_APP_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'BACKUP_INTEGRITY_KEY')) { $appEnvironment[$key] = [string]$configuration[$key] }
}
Write-WinSwConfiguration -Path (Join-Path $paths.AppServiceTools 'ZhiXuApp.xml') -Id $script:AppServiceName -DisplayName '智序企业管理系统（应用）' -Executable $activeNodePath -Arguments 'server.js' -WorkingDirectory $paths.App -Environment $appEnvironment -LogDirectory $paths.AppLogs
Install-WinSwService -WrapperPath $appWrapper -ServiceName $script:AppServiceName
& sc.exe config $script:AppServiceName depend= $script:PostgresServiceName | Out-Null
if ($LASTEXITCODE -ne 0) { throw '设置应用服务依赖失败。' }
Initialize-MaintenanceBrokerStorage -Paths $paths
$appEnvironment['MAINTENANCE_BROKER_QUEUE_DIR'] = $paths.Maintenance
$appEnvironment['MAINTENANCE_BROKER_QUEUE_KEY'] = (Get-Content -LiteralPath $paths.MaintenanceBrokerKey -Raw -Encoding UTF8).Trim()
Write-WinSwConfiguration -Path (Join-Path $paths.AppServiceTools 'ZhiXuApp.xml') -Id $script:AppServiceName -DisplayName '智序企业管理系统（应用）' -Executable $activeNodePath -Arguments 'server.js' -WorkingDirectory $paths.App -Environment $appEnvironment -LogDirectory $paths.AppLogs
# Node.js resolves the entry script with realpath/lstat before loading it. The
# virtual service account therefore needs read/attribute access on the
# `versions` parent as well as on the selected version directory itself.
Set-RestrictedAcl -Path $paths.Versions -ServiceRead @($script:AppServiceName)
Set-RestrictedAcl -Path $paths.App -ServiceRead @($script:AppServiceName)
Set-RestrictedAcl -Path (Join-Path $paths.Runtime 'node') -ServiceRead @($script:AppServiceName)
Set-RestrictedAcl -Path $paths.AppServiceTools -ServiceRead @($script:AppServiceName)
Set-RestrictedAcl -Path $paths.AppLogs -ServiceModify @($script:AppServiceName)
Set-RestrictedAcl -Path $paths.Storage -ServiceModify @($script:AppServiceName)
Start-ServiceSafe $script:AppServiceName
Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
Set-InstallPhase 'app-ready'

if (-not [string]::IsNullOrWhiteSpace($initialPassword)) {
    Write-Step '创建一次性管理员并从服务配置中清除明文初始密码'
    if ([string]::IsNullOrWhiteSpace($initialCredentialHandoverPath) -or -not (Test-Path -LiteralPath $initialCredentialHandoverPath -PathType Leaf)) {
        throw '一次性凭据交接单尚未写入服务器公共桌面，拒绝从服务配置中清除初始密码。'
    }
    $loginBody = @{ identifier = $configuration['INITIAL_ADMIN_USERNAME']; password = $initialPassword; remember = $false } | ConvertTo-Json
    Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/auth/login' -Method Post -ContentType 'application/json' -Headers @{ Origin = "https://$ServerAddress" } -Body $loginBody -TimeoutSec 30 | Out-Null
    $configuration.Remove('INITIAL_ADMIN_PASSWORD') | Out-Null
    $configuration.Remove('INITIAL_COMPANY_BANK_ACCOUNT') | Out-Null
    Write-KeyValueFile -Path $paths.EnvFile -Values $configuration
    # 原子替换会保留 previous 作为核心密钥恢复副本；清除一次性字段后立即让该副本
    # 与已清理的当前配置一致，避免临时密码/银行账号在 previous 中长期残留。
    $previousEnvSnapshot = $paths.EnvFile + '.previous'
    if (Test-Path -LiteralPath $previousEnvSnapshot) { Remove-Item -LiteralPath $previousEnvSnapshot -Force }
    Copy-Item -LiteralPath $paths.EnvFile -Destination $previousEnvSnapshot -Force
    Set-RestrictedAcl -Path $previousEnvSnapshot
    $appEnvironment.Remove('INITIAL_ADMIN_PASSWORD') | Out-Null
    $appEnvironment.Remove('INITIAL_COMPANY_BANK_ACCOUNT') | Out-Null
    Write-WinSwConfiguration -Path (Join-Path $paths.AppServiceTools 'ZhiXuApp.xml') -Id $script:AppServiceName -DisplayName '智序企业管理系统（应用）' -Executable $activeNodePath -Arguments 'server.js' -WorkingDirectory $paths.App -Environment $appEnvironment -LogDirectory $paths.AppLogs
    Set-RestrictedAcl -Path $paths.AppServiceTools -ServiceRead @($script:AppServiceName)
    Restart-Service -Name $script:AppServiceName -Force
    Wait-ServiceState -Name $script:AppServiceName -State 'Running'
    Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    $initialPassword = $null
}

if ($isRecoveryInstall) {
    Write-Step '以单事务导入业务数据库和同版本附件'
    Import-BusinessBackupForRecovery -Paths $paths -Archive $BusinessBackup -Configuration $configuration -ExpectedApplicationVersion ([string]$packageRelease.applicationVersion) -ExpectedPayloadManifestSha256 $payloadManifestHash -ExpectedPostgresMajor $packagePostgresMajor
    $caTarget = Join-Path (Join-Path (Join-Path (Join-Path $paths.CaddyData 'caddy') 'pki') 'authorities') 'local'
    if (Test-Path -LiteralPath $caTarget) { Remove-Item -LiteralPath $caTarget -Recurse -Force }
    New-Item -ItemType Directory -Path (Split-Path -Parent $caTarget) -Force | Out-Null
    Copy-Item -LiteralPath $recoveryMaterial.CaPath -Destination $caTarget -Recurse -Force
    if (Test-Path -LiteralPath $recoveryMaterial.Stage) { Remove-Item -LiteralPath $recoveryMaterial.Stage -Recurse -Force }
    Set-InstallPhase 'disaster-data-imported'
}

Write-Step '安装 Caddy HTTPS 反向代理 Windows 服务'
if ($localHostnameMode) {
    Write-Step '配置本机 zhixu 内网访问名称'
    $previousZhiXuMapping = Get-ZhiXuManagedHostsMappingAddress
    Set-ZhiXuManagedHostsMapping -Hostname 'zhixu' -Address $localHostnameMappingAddress | Out-Null
    $script:ZhiXuHostsMappingRollbackExpected = $localHostnameMappingAddress
    $script:ZhiXuHostsMappingRollbackPrevious = $previousZhiXuMapping
    if (-not $NonInteractive -and [Environment]::UserInteractive -and (Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed)) {
        try {
            $proxyBypass = Ensure-ZhiXuCurrentUserProxyBypass -Hostname 'zhixu'
            $script:ZhiXuProxyBypassEnsureResult = $proxyBypass
            if ([bool]$proxyBypass.Changed) {
                $script:ZhiXuProxyBypassRollbackExpected = [string]$proxyBypass.UpdatedOverride
                $script:ZhiXuProxyBypassRollbackPrevious = [string]$proxyBypass.PreviousOverride
            }
        } catch {
            Write-Warn "无法为当前用户添加 zhixu 代理直连例外；若该电脑启用了 HTTP 代理，请在浏览器重启后确认直连：$($_.Exception.Message)"
        }
    }
}
Write-Caddyfile -Paths $paths -Addresses $httpsEndpoints
$caddyWrapper = Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.exe'
Copy-Item -LiteralPath (Join-Path (Join-Path $paths.Runtime 'winsw') 'WinSW-x64.exe') -Destination $caddyWrapper -Force
$caddyEnvironment = @{ XDG_DATA_HOME = $paths.CaddyData; XDG_CONFIG_HOME = $paths.CaddyRuntimeConfig }
$caddyFile = Join-Path $paths.CaddyConfig 'Caddyfile'
Write-WinSwConfiguration -Path (Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.xml') -Id $script:CaddyServiceName -DisplayName '智序企业管理系统（HTTPS）' -Executable (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') -Arguments "run --config `"$caddyFile`" --adapter caddyfile" -WorkingDirectory $paths.CaddyServiceTools -Environment $caddyEnvironment -LogDirectory $paths.CaddyLogs
$previousXdgData = $env:XDG_DATA_HOME
$previousXdgConfig = $env:XDG_CONFIG_HOME
try {
    $env:XDG_DATA_HOME = $paths.CaddyData
    $env:XDG_CONFIG_HOME = $paths.CaddyRuntimeConfig
    Invoke-Native -FilePath (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') -ArgumentList @('validate', '--config', $caddyFile, '--adapter', 'caddyfile') | Out-Null
} finally {
    $env:XDG_DATA_HOME = $previousXdgData
    $env:XDG_CONFIG_HOME = $previousXdgConfig
}
Install-WinSwService -WrapperPath $caddyWrapper -ServiceName $script:CaddyServiceName
& sc.exe config $script:CaddyServiceName depend= $script:AppServiceName | Out-Null
if ($LASTEXITCODE -ne 0) { throw '设置 HTTPS 服务依赖失败。' }
Set-RestrictedAcl -Path (Join-Path $paths.Runtime 'caddy') -ServiceRead @($script:CaddyServiceName)
Set-RestrictedAcl -Path $paths.CaddyServiceTools -ServiceRead @($script:CaddyServiceName)
Set-RestrictedAcl -Path $paths.CaddyConfig -ServiceRead @($script:CaddyServiceName)
Set-RestrictedAcl -Path $paths.CaddyData -ServiceModify @($script:CaddyServiceName)
Set-RestrictedAcl -Path $paths.CaddyRuntimeConfig -ServiceModify @($script:CaddyServiceName)
Set-RestrictedAcl -Path $paths.CaddyLogs -ServiceModify @($script:CaddyServiceName)
Start-ServiceSafe $script:CaddyServiceName
Set-InstallPhase 'https-service-started'

Write-Step '安装无网络端口的受限本机维护 Broker'
Install-MaintenanceBrokerService -Paths $paths -NativeLauncherPackage $nativeLauncherPackage -Root $InstallRoot
Set-InstallPhase 'maintenance-broker-installed'

Write-Step '配置仅限内网配置文件的 Windows 防火墙规则'
Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$profiles = @('Domain', 'Private')
if ($allowPublicNetworkEffective) { $profiles += 'Public'; Write-Warn '已明确允许 Public 网络配置文件访问 443；请确认服务器确实位于受控网络。' }
$rootCertificatePath = Join-Path $paths.Client 'root.crt'
New-NetFirewallRule -DisplayName $script:FirewallRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort 443 -Profile $profiles -RemoteAddress $allowedNetworkList -Program (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') | Out-Null

Export-ClientAccessPack -Paths $paths -Address $ServerAddress -TemplateRoot (Join-Path $trustedPackageRoot 'client') -SignaturePolicy ([string]$packageRelease.signaturePolicy) -HostnameMappingAddress $localHostnameMappingAddress
Install-ServerTrustedRootCertificate -CertificatePath $rootCertificatePath

Write-Step '验收 HTTPS 证书 SAN、内部 CA 链和产品就绪端点'
$httpsProbe = $null
foreach ($httpsEndpoint in $httpsEndpoints) {
    $httpsProbe = Wait-LocalNodeHttpsProbe -NodePath $activeNodePath -RootCertificatePath $rootCertificatePath -ServerAddress $httpsEndpoint -ScratchDirectory $paths.Logs
    $httpsBody = [string]$httpsProbe.body
    if ([int]$httpsProbe.statusCode -ne 200) { throw "HTTPS/SAN 验收失败（$httpsEndpoint），HTTP 状态：$($httpsProbe.statusCode)；响应：$httpsBody" }
    try { $httpsReady = $httpsBody | ConvertFrom-Json } catch { throw "HTTPS 就绪端点未返回有效 JSON（$httpsEndpoint）：$httpsBody" }
    if ([string]$httpsReady.status -ne 'ready' -or [string]$httpsReady.database -ne 'ok') { throw "HTTPS 产品就绪验收未通过（$httpsEndpoint）：$httpsBody" }
}
# Validate the Caddy request-body boundary once; every endpoint above already
# completed a strict CA/SAN/readiness probe.
$limitProbe = Invoke-LocalNodeHttpsProbe -NodePath $activeNodePath -RootCertificatePath $rootCertificatePath -ServerAddress $httpsEndpoints[0] -Mode 'oversize' -ScratchDirectory $paths.Logs -BodyBytes 24117248
if ([int]$limitProbe.statusCode -ne 413) { throw "请求体上限验收失败，预期 413，实际：$($limitProbe.statusCode)" }
Set-InstallPhase 'https-readiness-verified'

Write-Step '创建每日自动备份任务'
$taskExecute = if ($nativeLauncherPackage) {
    Join-Path $paths.Tools 'Manage-System.exe'
} else {
    Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
}
$backupArguments = if ($nativeLauncherPackage) {
    "-Action Backup -InstallRoot `"$InstallRoot`" -NonInteractive"
} else {
    "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $paths.Tools 'Manage-System.ps1')`" -Action Backup -InstallRoot `"$InstallRoot`" -NonInteractive"
}
$cleanupArguments = if ($nativeLauncherPackage) {
    "-Action Cleanup -InstallRoot `"$InstallRoot`" -NonInteractive"
} else {
    "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $paths.Tools 'Manage-System.ps1')`" -Action Cleanup -InstallRoot `"$InstallRoot`" -NonInteractive"
}
Register-ZhiXuDailyTask -Name $script:BackupTaskName -At ([datetime]::Today.AddHours(2)) -Execute $taskExecute -Arguments $backupArguments
Register-ZhiXuDailyTask -Name $script:LogCleanupTaskName -At ([datetime]::Today.AddHours(3).AddMinutes(15)) -Execute $taskExecute -Arguments $cleanupArguments
Set-InitialManagementShortcut -Entry $(if ($nativeLauncherPackage) { Join-Path $paths.Tools 'Manage-System.exe' } else { Join-Path $paths.Tools 'Manage-System.cmd' }) -WorkingDirectory $paths.Tools

Set-StateProperty $existingStateObject 'serverAddress' $ServerAddress
Set-StateProperty $existingStateObject 'localHostnameMode' $localHostnameMode
Set-StateProperty $existingStateObject 'localHostname' $(if ($localHostnameMode) { 'zhixu' } else { $null })
Set-StateProperty $existingStateObject 'localHostnameIPv4' $localHostnameMappingAddress
Set-StateProperty $existingStateObject 'httpsEndpoints' @($httpsEndpoints)
Set-StateProperty $existingStateObject 'allowPublicNetwork' $allowPublicNetworkEffective
Set-StateProperty $existingStateObject 'os' $windows.Caption
Set-StateProperty $existingStateObject 'osBuild' $windows.Build
Set-StateProperty $existingStateObject 'currentAppPath' $paths.App
Set-StateProperty $existingStateObject 'currentNodePath' $activeNodePath
Set-StateProperty $existingStateObject 'currentToolsPath' $paths.Tools
Set-StateProperty $existingStateObject 'applicationVersion' ([string]$packageRelease.applicationVersion)
Set-StateProperty $existingStateObject 'payloadManifestSha256' $payloadManifestHash
Set-StateProperty $existingStateObject 'allowedNetworks' @($allowedNetworkList)
Set-StateProperty $existingStateObject 'releaseTier' ([string]$packageRelease.releaseTier)
Set-StateProperty $existingStateObject 'signaturePolicy' ([string]$packageRelease.signaturePolicy)
Set-StateProperty $existingStateObject 'publisherCertificateSha256' ([string]$packageRelease.publisherCertificateSha256)
Set-InstallPhase 'operational-validation-complete'

if (-not $transactionIsRepair) {
    Write-Step '生成独立灾难恢复密钥包'
    $previousInstallMarker = $env:ZHIXU_INSTALL_TRANSACTION
    $recoveryExitCode = 0
    try {
        $env:ZHIXU_INSTALL_TRANSACTION = '1'
        if ($nativeLauncherPackage) {
            # GUI-subsystem launchers return control to PowerShell immediately when invoked with
            # '&'.  Explicitly wait so the recovery package is truly finished before complete.
            $recoveryArguments = '-Action ExportRecovery -InstallRoot "' + $InstallRoot + '" -NonInteractive -InternalLockHeld'
            $recoveryProcess = Start-Process -FilePath (Join-Path $paths.Tools 'Manage-System.exe') -ArgumentList $recoveryArguments -WorkingDirectory $paths.Tools -Wait -PassThru
            $recoveryExitCode = [int]$recoveryProcess.ExitCode
        } else {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $paths.Tools 'Manage-System.ps1') -Action ExportRecovery -InstallRoot $InstallRoot -NonInteractive -InternalLockHeld
            $recoveryExitCode = [int]$LASTEXITCODE
        }
    } finally { $env:ZHIXU_INSTALL_TRANSACTION = $previousInstallMarker }
    if ($recoveryExitCode -ne 0) { throw '灾难恢复密钥包生成失败；为避免无法异机恢复，安装未标记为完整交付。' }
}

# 验收期间 Web 服务只按需临时运行。提交 complete 前再次停止，确保断电重启不会
# 暴露处于 installing 的系统；只有 complete 原子落盘后才恢复普通 Automatic 与正式运行。
Stop-ServiceSafe $script:CaddyServiceName
Stop-ServiceSafe $script:AppServiceName
Set-InstallPhase 'validated-web-services-stopped'
# 仅在服务、HTTPS/SAN、自动任务和灾备密钥全部验证成功后，原子地写入 complete。
Set-StateProperty $existingStateObject 'installMode' 'complete'
Set-StateProperty $existingStateObject 'pendingAppPath' $null
Set-InstallPhase 'complete' 'complete'
Set-InstallWebServiceStartup $true
Set-InstallBrokerStartup $true
Start-ServiceSafe $script:MaintenanceBrokerServiceName
Start-ServiceSafe $script:AppServiceName
Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
Start-ServiceSafe $script:CaddyServiceName
foreach ($httpsEndpoint in $httpsEndpoints) {
    $finalHttpsProbe = Wait-LocalNodeHttpsProbe -NodePath $activeNodePath -RootCertificatePath $rootCertificatePath -ServerAddress $httpsEndpoint -ScratchDirectory $paths.Logs
    $finalHttpsBody = [string]$finalHttpsProbe.body
    if ([int]$finalHttpsProbe.statusCode -ne 200) { throw "complete 后 HTTPS 正式启动验收失败（$httpsEndpoint），HTTP 状态：$($finalHttpsProbe.statusCode)；响应：$finalHttpsBody" }
    try { $finalHttpsReady = $finalHttpsBody | ConvertFrom-Json } catch { throw "complete 后 HTTPS 就绪端点未返回有效 JSON（$httpsEndpoint）：$finalHttpsBody" }
    if ([string]$finalHttpsReady.status -ne 'ready' -or [string]$finalHttpsReady.database -ne 'ok') { throw "complete 后 HTTPS 产品就绪验收未通过（$httpsEndpoint）：$finalHttpsBody" }
}
if ($script:ZhiXuProxyBypassEnsureResult) {
    Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server -EnsureResult $script:ZhiXuProxyBypassEnsureResult | Out-Null
}
$script:ZhiXuHostsMappingRollbackExpected = $null
$script:ZhiXuHostsMappingRollbackPrevious = $null
$script:ZhiXuProxyBypassRollbackExpected = $null
$script:ZhiXuProxyBypassRollbackPrevious = $null
$script:ZhiXuProxyBypassEnsureResult = $null
if ($script:TrustedInputStage -and (Test-Path -LiteralPath $script:TrustedInputStage)) { Remove-Item -LiteralPath $script:TrustedInputStage -Recurse -Force }
$script:TrustedInputStage = $null
if ($script:TrustedPackageStage -and (Test-Path -LiteralPath $script:TrustedPackageStage)) { Remove-Item -LiteralPath $script:TrustedPackageStage -Recurse -Force }
$script:TrustedPackageStage = $null
$script:InstallTransactionState = $null

try {
    $desktopConnectionFile = Write-DesktopEmployeeConnection -Addresses $httpsEndpoints -DestinationDirectory ([Environment]::GetFolderPath('CommonDesktopDirectory'))
    Write-Host "Desktop employee connection: $desktopConnectionFile" -ForegroundColor Green
} catch {
    # A public handoff failure must not roll back a fully committed shared server.
    Write-Warn 'Desktop connection file was not exported. Use the server desktop to export it after verifying the address.'
}

Write-Ok 'Windows 本地生产系统安装完成'
Write-Host "访问地址：https://$ServerAddress/" -ForegroundColor Green
if ($allowPublicNetworkEffective -and $httpsEndpoints.Count -gt 1) { Write-Host "手机直连地址：https://$($httpsEndpoints[1])/" -ForegroundColor Green }
Write-Host "员工访问包：$($paths.Client)" -ForegroundColor Green
$managementEntry = Join-Path $paths.Tools $(if ($nativeLauncherPackage) { 'Manage-System.exe' } else { 'Manage-System.cmd' })
Write-Host "管理入口：$managementEntry" -ForegroundColor Green
Write-Host "内部 CA SHA-256（必须通过独立渠道交接）：$((Get-Content -LiteralPath (Join-Path $paths.Client 'root.crt.sha256') -Raw).Trim())" -ForegroundColor Yellow
if (-not $transactionIsRepair) { Write-Host "灾难恢复密钥包目录：$($paths.Recovery)（必须另存到受控加密介质）" -ForegroundColor Yellow }
if (-not [string]::IsNullOrWhiteSpace($initialCredentialHandoverPath) -and (Test-Path -LiteralPath $initialCredentialHandoverPath)) {
    Write-Host "一次性管理员信息（服务器公共桌面）：$initialCredentialHandoverPath" -ForegroundColor Yellow
}
if ($localHostnameMode) {
    Write-Warn '已启用本地名称 https://zhixu/：无需配置客户路由器 DNS。员工首次安装访问包时会请求一次 Windows 管理员授权以写入本机受控 hosts 映射。若服务器 DHCP 地址变化，请在服务器运维中心重新“导出员工访问包”并让员工重新运行安装；现有电脑不会自行获知新 IP。'
} else {
    Write-Warn $(if ($formalPackage) {
        '请为服务器设置固定 IP 或 DHCP 保留地址，并把 client-access 文件夹复制到每台员工电脑运行已签名的 Install-Client.exe。'
    } elseif ($internalPackage) {
        '请为服务器设置固定 IP 或 DHCP 保留地址，并把 client-access 文件夹复制到每台员工电脑双击 Install-Client.exe。首次运行可能显示“未知发布者”。'
    } else {
        '请为服务器设置固定 IP 或 DHCP 保留地址，并把 client-access 文件夹复制到测试电脑运行“安装员工访问.cmd”。'
    })
}
Exit-SystemOperationLock $script:InstallOperationMutex
$script:InstallOperationMutex = $null
