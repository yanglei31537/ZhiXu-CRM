[CmdletBinding()]
param(
    [ValidateSet('Menu', 'Status', 'Start', 'Stop', 'Restart', 'Backup', 'Restore', 'Upgrade', 'Rollback', 'Recover', 'Cleanup', 'Diagnostics', 'ExportClient', 'ExportRecovery', 'FixServerIp', 'RestoreDhcp', 'ConfigureMobileAccess', 'Open', 'Uninstall')]
    [string]$Action = 'Menu',
    [string]$InstallRoot = (Join-Path $env:ProgramData 'ZhiXuSystem'),
    [string]$BackupPath,
    [string]$RestorePath,
    [string]$UpgradePackage,
    [string]$OutputPath,
    [switch]$Force,
    [switch]$AllowTestPackage,
    [switch]$AllowInternalPackage,
    [switch]$AuthorizePublisherRotation,
    [string]$ExpectedNewPublisherSha256,
    [switch]$AllowLegacyBackup,
    [switch]$NonInteractive,
    [switch]$InternalLockHeld,
    [string]$NetworkRollbackToken
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Protect-MaintenanceEventText([string]$Text) {
    if ($null -eq $Text) { return '' }
    $safe = [string]$Text
    # The Application log is commonly readable by ordinary local users. Redact
    # credential-bearing fragments before a GUI launcher records its hidden
    # PowerShell error there; preserve only enough operational context to repair
    # the system.
    $safe = [regex]::Replace($safe, '(?i)(authorization\s*:\s*(?:bearer\s+)?)\S+', '$1<redacted>')
    $safe = [regex]::Replace($safe, '(?i)((?:set-)?cookie\s*:\s*)[^\r\n]+', '$1<redacted>')
    $safe = [regex]::Replace($safe, '(?i)(password|token|secret|api[_-]?key|database_url)\s*[:=]\s*[^\s,;]+', '$1=<redacted>')
    $safe = [regex]::Replace($safe, '(?i)postgres(?:ql)?://[^\s/]+', 'postgresql://<redacted>')
    return $safe
}

# Native EXE launchers intentionally do not leave a PowerShell console open. Keep
# a bounded, redacted failure in the Windows Application log so an administrator
# can diagnose failures even if dependency loading or install-path resolution
# stops before the normal management flow begins.
trap {
    $failureMessage = Protect-MaintenanceEventText ([string]$_.Exception.Message)
    if ($failureMessage.Length -gt 600) { $failureMessage = $failureMessage.Substring(0, 600) }
    try {
        & (Join-Path $env:SystemRoot 'System32\eventcreate.exe') /T ERROR /ID 101 /L APPLICATION /SO ZhiXuSystemMaintenance /D ("Operation {0} failed: {1}" -f $Action, $failureMessage) | Out-Null
    } catch { }
    [Console]::Error.WriteLine(('运维操作失败：{0}' -f $failureMessage))
    exit 1
}

. (Join-Path $PSScriptRoot 'lib\Common.ps1')
. (Join-Path $PSScriptRoot 'lib\HostsMapping.ps1')

$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$paths = Get-InstallPaths $InstallRoot
$script:NetworkRollbackTaskName = '智序企业管理系统-服务器网络安全回退'
$script:NetworkRollbackBackupName = 'server-network-before-static-ip.json'

function Assert-Installed {
    if (-not (Test-Path -LiteralPath $paths.StateFile -PathType Leaf)) {
        throw "未发现有效安装：$InstallRoot。请先运行离线包中的 Install-System.exe。"
    }
    Assert-TrustedExistingInstallState -Root $paths.Root -Config $paths.Config -StateFile $paths.StateFile
    $state = Get-Content -LiteralPath $paths.StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $state.PSObject.Properties['installId']) { throw '安装状态缺少 HKLM 绑定 InstallId，拒绝运维。' }
    Assert-SystemBootstrapMarker -InstallRoot $InstallRoot -InstallId ([string]$state.installId)
    $complete = -not $state.PSObject.Properties['status'] -or [string]$state.status -eq 'complete'
    if (-not $complete -and -not ($InternalLockHeld -and $env:ZHIXU_INSTALL_TRANSACTION -eq '1' -and $Action -eq 'ExportRecovery')) {
        throw "安装状态尚未完成（阶段：$($state.phase)）。请从原离线包重新运行 Install-System.exe 续装/修复。"
    }
    Assert-ServiceImagePath -Name $script:AppServiceName -AllowedExecutablePaths @((Join-Path $paths.AppServiceTools 'ZhiXuApp.exe'), (Join-Path $paths.Tools 'ZhiXuApp.exe'))
    Assert-ServiceImagePath -Name $script:CaddyServiceName -AllowedExecutablePaths @((Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.exe'), (Join-Path $paths.Tools 'ZhiXuCaddy.exe'))
    Assert-ServiceImagePath -Name $script:PostgresServiceName -AllowedExecutablePaths @((Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_ctl.exe'))
    Assert-ServiceImagePath -Name $script:MaintenanceBrokerServiceName -AllowedExecutablePaths @((Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.exe'))
}

function Assert-NetworkRollbackInstallation {
    # The three-minute safety rollback must remain available even if an unrelated
    # backup/upgrade currently owns the business-operation mutex. It validates
    # the sealed install root and HKLM binding, but intentionally does not
    # inspect service targets or installation completion state.
    if (-not (Test-Path -LiteralPath $paths.StateFile -PathType Leaf)) { throw "未发现有效安装：$InstallRoot。" }
    Assert-TrustedExistingInstallState -Root $paths.Root -Config $paths.Config -StateFile $paths.StateFile
    $state = Get-Content -LiteralPath $paths.StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $state.PSObject.Properties['installId']) { throw '安装状态缺少 HKLM 绑定 InstallId，拒绝网络安全回退。' }
    Assert-SystemBootstrapMarker -InstallRoot $InstallRoot -InstallId ([string]$state.installId)
}

function Get-State {
    return Get-Content -LiteralPath $paths.StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Set-StateProperty($Object, [string]$Name, $Value) {
    if ($null -eq $Object) { throw '无法更新空的安装状态对象。' }
    if ([string]::IsNullOrWhiteSpace($Name)) { throw '安装状态属性名不能为空。' }
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Ensure-ZhiXuInteractiveUserLocalHostnameProxyBypass {
    # HKCU belongs to the interactive operator. Never run this repair from a
    # scheduled/non-interactive maintenance context or a built-in service
    # identity, because that would update the service profile instead of the
    # person who opens https://zhixu/.
    if ($NonInteractive -or -not [Environment]::UserInteractive) { return }
    $result = $null
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        try {
            $currentSid = if ($null -ne $identity.User) { [string]$identity.User.Value } else { '' }
        } finally { $identity.Dispose() }
        if ($currentSid -in @('S-1-5-18', 'S-1-5-19', 'S-1-5-20')) { return }

        $state = Get-State
        $localHostnameMode = $state.PSObject.Properties['localHostnameMode'] -and [bool]$state.localHostnameMode
        if (-not $localHostnameMode -or -not (Test-ZhiXuLocalHostname ([string]$state.serverAddress))) { return }
        $result = Ensure-ZhiXuCurrentUserProxyBypass -Hostname 'zhixu'
        $ownership = Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server -EnsureResult $result
        if ([bool]$result.Changed -or [bool]$ownership.Committed) {
            Write-Ok '已为当前用户恢复 zhixu 本地名称代理直连例外'
        }
    } catch {
        if ($result -and [bool]$result.Changed) {
            try {
                Restore-ZhiXuCurrentUserProxyBypass -ExpectedCurrentOverride ([string]$result.UpdatedOverride) -PreviousOverride ([string]$result.PreviousOverride) | Out-Null
            } catch { }
        }
        # Proxy repair is a convenience for the current browser profile. It
        # must never abort start, recovery, upgrade, or another business-safe
        # maintenance transaction.
        Write-Warn "无法为当前用户确认 zhixu 代理直连例外；请完全退出浏览器后重试：$($_.Exception.Message)"
    }
}

function Test-NativeLauncherPolicy([string]$SignaturePolicy) {
    return $SignaturePolicy -in @('authenticode-required', 'hash-pinned-unsigned-internal')
}

function Save-State($State) {
    Write-JsonAtomic -Path $paths.StateFile -Value $State
    Set-RestrictedAcl -Path $paths.Config
}

function Get-KeyFingerprint([string]$Key) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Key)
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Get-InstalledPostgresMajor {
    $postgres = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'postgres.exe'
    $version = (& $postgres '--version' 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $version -notmatch 'PostgreSQL\)?\s+(\d+)\.') { throw "无法读取 PostgreSQL 主版本：$version" }
    return [int]$matches[1]
}

function Get-Configuration {
    $configuration = Read-KeyValueFile $paths.EnvFile
    foreach ($key in @('POSTGRES_APP_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'DATABASE_URL', 'DATA_ENCRYPTION_KEY', 'BACKUP_INTEGRITY_KEY')) {
        if (-not $configuration.ContainsKey($key) -or [string]::IsNullOrWhiteSpace([string]$configuration[$key])) { throw "生产配置缺少 $key，停止操作。" }
    }
    return $configuration
}

function Reset-BusinessDatabase([System.Collections.IDictionary]$Configuration) {
    Stop-ServiceSafe $script:AppServiceName
    $psql = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'psql.exe'
    $previous = $env:PGPASSWORD
    try {
        $env:PGPASSWORD = [string]$Configuration['POSTGRES_ADMIN_PASSWORD']
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='zhixu' AND pid <> pg_backend_pid();") | Out-Null
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'DROP DATABASE IF EXISTS zhixu;') | Out-Null
        Invoke-Native -FilePath $psql -ArgumentList @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE DATABASE zhixu OWNER zhixu_app TEMPLATE template0 ENCODING ''UTF8'';') | Out-Null
    } finally { $env:PGPASSWORD = $previous }
}

function Assert-NoRecoveryRequired {
    $state = Get-State
    $maintenanceStatus = if ($state.PSObject.Properties['maintenanceStatus']) { [string]$state.maintenanceStatus } else { '' }
    switch ($maintenanceStatus) {
        'restore-in-progress' { Recover-InterruptedRestore; $state = Get-State }
        'upgrade-in-progress' { Recover-InterruptedUpgrade; $state = Get-State }
        'rollback-in-progress' { Recover-InterruptedRollback; $state = Get-State }
    }
    $maintenanceStatus = if ($state.PSObject.Properties['maintenanceStatus']) { [string]$state.maintenanceStatus } else { '' }
    if (@('restore-preparing', 'upgrade-preparing', 'rollback-preparing') -contains $maintenanceStatus) {
        Write-Warn "检测到可安全续开的维护阶段 $maintenanceStatus；业务数据已处于一致状态，正在恢复原服务。"
        Reset-SafePreparingMaintenance -AllowedStatuses @($maintenanceStatus)
        $state = Get-State
    }
    if ($state.PSObject.Properties['maintenanceStatus'] -and -not [string]::IsNullOrWhiteSpace([string]$state.maintenanceStatus)) {
        throw "系统处于受保护的维护状态：$($state.maintenanceStatus)。为避免代码、数据库和附件不一致，禁止启动；请先完成恢复/回退。"
    }
    if (Test-Path -LiteralPath (Join-Path $paths.Config 'RECOVERY_REQUIRED.txt')) { throw '检测到 RECOVERY_REQUIRED.txt，系统必须先由技术人员完成一致性恢复。' }
}

function Set-WebServiceStartup([bool]$Automatic) {
    if ($Automatic) {
        # This path is also the in-place migration for existing installations:
        # normal Automatic avoids the post-reboot delayed-start connection gap.
        Configure-OperationalServiceResilience -Name $script:AppServiceName -DependencyName $script:PostgresServiceName
        Configure-OperationalServiceResilience -Name $script:CaddyServiceName -DependencyName $script:AppServiceName
        Configure-OperationalServiceResilience -Name $script:MaintenanceBrokerServiceName
        return
    }

    # Maintenance transactions isolate only the externally reachable web path.
    # Broker lifecycle is controlled explicitly by each transaction.
    foreach ($name in @($script:AppServiceName, $script:CaddyServiceName)) {
        if (Get-ServiceOrNull $name) {
            & sc.exe config $name start= demand | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "无法设置服务 $name 的维护启动策略。" }
        }
    }
}

function Reset-SafePreparingMaintenance([string[]]$AllowedStatuses) {
    $journal = Get-State
    $actualStatus = if ($journal.PSObject.Properties['maintenanceStatus']) { [string]$journal.maintenanceStatus } else { '' }
    if ($actualStatus -notmatch '-preparing$' -or @($AllowedStatuses | Where-Object { $_ -notmatch '-preparing$' }).Count -ne 0) {
        throw "只有已提交一致状态的 preparing journal 才能直接恢复服务：$actualStatus"
    }
    if ($AllowedStatuses -notcontains $actualStatus) {
        throw "维护状态不是可安全取消的准备阶段：$actualStatus"
    }
    $caddyWasRunning = $false
    if ($journal.PSObject.Properties['maintenanceCaddyWasRunning']) { $caddyWasRunning = [bool]$journal.maintenanceCaddyWasRunning }

    # preparing 阶段的定义保证尚未修改代码、数据库或附件，因此只恢复服务，不导入保护点。
    # 先恢复并验证旧系统，再清 journal；恢复中再次断电仍会保留 preparing 状态供下次重试。
    Set-WebServiceStartup $true
    Start-ServiceSafe $script:PostgresServiceName
    Start-ServiceSafe $script:AppServiceName
    Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    foreach ($property in @('maintenanceStatus', 'maintenanceStartedAt', 'maintenanceBackup', 'maintenanceCaddyWasRunning', 'maintenancePreviousToolsPath', 'maintenanceClientBackupPath', 'maintenanceVersionRootPath')) {
        if ($journal.PSObject.Properties[$property]) { $journal.$property = $null }
    }
    Save-State $journal
    # journal 清除失败时外部入口必须仍关闭，避免随后回滚时丢失刚产生的新写入。
    Start-ServiceSafe $script:MaintenanceBrokerServiceName
    if ($caddyWasRunning) { Start-ServiceSafe $script:CaddyServiceName }
}

function Reset-BeforeMutationFailure([string]$InProgressStatus, [string]$PreparingStatus) {
    if ($InProgressStatus -notmatch '-in-progress$' -or $PreparingStatus -notmatch '-preparing$') { throw '维护阶段转换参数无效。' }
    $journal = Get-State
    $actualStatus = if ($journal.PSObject.Properties['maintenanceStatus']) { [string]$journal.maintenanceStatus } else { '' }
    if ($actualStatus -eq $InProgressStatus) {
        # 调用方保证尚未执行任何代码/数据库/附件 mutation；必须先持久降级为 preparing，
        # 才能恢复 auto。若本次 Save 失败，服务继续 demand，下一次按原 in-progress anchor 恢复也安全。
        $journal.maintenanceStatus = $PreparingStatus
        if ($journal.PSObject.Properties['maintenanceBackup']) { $journal.maintenanceBackup = $null }
        Save-State $journal
    } elseif ($actualStatus -ne $PreparingStatus) {
        throw "无法把未知维护状态作为 mutation 前失败取消：$actualStatus"
    }
    Reset-SafePreparingMaintenance -AllowedStatuses @($PreparingStatus)
}

function Recover-SafePreparingMaintenance([string]$ExpectedStatus) {
    $journal = Get-State
    $actualStatus = if ($journal.PSObject.Properties['maintenanceStatus']) { [string]$journal.maintenanceStatus } else { '' }
    if ($actualStatus -ne $ExpectedStatus) { return }
    Write-Warn "检测到上次操作停在 $ExpectedStatus；尚未修改业务数据，正在恢复原服务。"
    Reset-SafePreparingMaintenance -AllowedStatuses @($ExpectedStatus)
}

function Show-Status {
    $state = Get-State
    $windows = Get-SupportedWindowsInfo
    Write-Host "`n$script:ProductName - 运行状态" -ForegroundColor Cyan
    Write-Host "系统：$($windows.Caption)（$($windows.Profile)）"
    Write-Host "应用版本：$($state.applicationVersion)"
    $releaseTier = if ($state.PSObject.Properties['releaseTier']) { [string]$state.releaseTier } else { 'legacy' }
    $signaturePolicy = if ($state.PSObject.Properties['signaturePolicy']) { [string]$state.signaturePolicy } else { 'legacy-unknown' }
    Write-Host "发布层级：$releaseTier"
    Write-Host "发布保护：$(if ($signaturePolicy -eq 'authenticode-required') { '公司签名正式版' } elseif ($signaturePolicy -eq 'hash-pinned-unsigned-internal') { '个人开发者内部版（EXE 哈希绑定，未签名）' } else { $signaturePolicy })"
    if ($state.PSObject.Properties['maintenanceStatus'] -and -not [string]::IsNullOrWhiteSpace([string]$state.maintenanceStatus)) { Write-Host "维护保护状态：$($state.maintenanceStatus)" -ForegroundColor Red }
    Write-Host "入口：https://$($state.serverAddress)/"
    if ($state.PSObject.Properties['localHostnameMode'] -and [bool]$state.localHostnameMode) {
        $mappedAddress = if ($state.PSObject.Properties['localHostnameIPv4']) { [string]$state.localHostnameIPv4 } else { '待刷新' }
        Write-Host "本地名称：zhixu（当前员工访问包映射：$mappedAddress；导出访问包会自动刷新）"
    }
    if ($state.PSObject.Properties['mobileDirectAccessIPv4'] -and -not [string]::IsNullOrWhiteSpace([string]$state.mobileDirectAccessIPv4)) {
        Write-Host "手机安全直连：https://$($state.mobileDirectAccessIPv4)/（仅公司 Wi-Fi；手机需信任内部根证书）"
    }
    if ($state.PSObject.Properties['allowedNetworks']) { Write-Host "允许网段：$(@($state.allowedNetworks) -join ', ')" }
    try {
        $serverNetwork = Get-ServerLanIpv4Configuration
        $networkMode = if ($serverNetwork.DhcpEnabled) { 'DHCP 自动分配（建议在路由器保留 MAC → IP）' } else { 'Windows 静态地址' }
        Write-Host "服务器网络：$($serverNetwork.InterfaceAlias) / MAC $($serverNetwork.MacAddress) / $($serverNetwork.IPAddress)/$($serverNetwork.PrefixLength) / $networkMode"
        Write-Host "网络网关：$($serverNetwork.Gateway)；DNS：$($serverNetwork.DnsServers -join ', ')"
    } catch { Write-Warn "服务器网络状态无法自动判定：$($_.Exception.Message)" }
    foreach ($name in @($script:PostgresServiceName, $script:AppServiceName, $script:CaddyServiceName, $script:MaintenanceBrokerServiceName)) {
        $service = Get-ServiceOrNull $name
        if ($service) {
            $color = 'Yellow'; if ($service.Status -eq 'Running') { $color = 'Green' }
            Write-Host ("服务 {0,-20} {1}" -f $name, $service.Status) -ForegroundColor $color
        } else { Write-Host "服务 $name 不存在" -ForegroundColor Red }
    }
    try {
        $ready = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSec 5
        Write-Host "应用就绪：$($ready.status)，数据库：$($ready.database)，延迟：$($ready.latencyMs)ms" -ForegroundColor Green
    } catch { Write-Host "应用就绪检查失败：$($_.Exception.Message)" -ForegroundColor Red }
    $drive = Get-PSDrive -Name ([IO.Path]::GetPathRoot($InstallRoot).Substring(0, 1))
    Write-Host ('磁盘剩余：{0:N1} GB' -f ($drive.Free / 1GB))
    try {
        $bitLocker = Get-BitLockerVolume -MountPoint ([IO.Path]::GetPathRoot($InstallRoot)) -ErrorAction Stop
        if ($bitLocker.ProtectionStatus -eq 'On') { Write-Host '数据盘 BitLocker：已启用' -ForegroundColor Green }
        else { Write-Host '数据盘 BitLocker：未启用保护' -ForegroundColor Yellow }
    } catch { Write-Host '数据盘 BitLocker：无法检测，请人工核验' -ForegroundColor Yellow }
    $lastBackup = Get-ChildItem -LiteralPath $paths.Backups -File -Filter 'zhixu-backup-*.zip' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($lastBackup) { Write-Host "最近备份：$($lastBackup.LastWriteTime)  $($lastBackup.FullName)" }
    else { Write-Host '最近备份：尚无' -ForegroundColor Yellow }
    if ($windows.Profile -eq 'Workstation') { Write-Warn 'Windows 11 服务器电脑必须保持开机，并关闭自动睡眠/休眠。' }
}

function Convert-IPv4PrefixLengthToSubnetMask([int]$PrefixLength) {
    if ($PrefixLength -lt 8 -or $PrefixLength -gt 30) { throw "IPv4 前缀长度不适合服务器局域网固定地址：/$PrefixLength" }
    $octets = @()
    for ($octetIndex = 0; $octetIndex -lt 4; $octetIndex++) {
        $remaining = $PrefixLength - ($octetIndex * 8)
        $bits = [Math]::Min([Math]::Max($remaining, 0), 8)
        if ($bits -eq 0) { $octets += '0' }
        else { $octets += [string][int](256 - [Math]::Pow(2, 8 - $bits)) }
    }
    return ($octets -join '.')
}

function Test-ValidIPv4Address([string]$Address) {
    $parsed = $null
    return [Net.IPAddress]::TryParse($Address, [ref]$parsed) -and $parsed.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork
}

function Test-IPv4AddressInPrefix([string]$Address, [string]$NetworkAddress, [int]$PrefixLength) {
    if (-not (Test-ValidIPv4Address $Address) -or -not (Test-ValidIPv4Address $NetworkAddress) -or $PrefixLength -lt 0 -or $PrefixLength -gt 32) { return $false }
    $left = ([Net.IPAddress]::Parse($Address)).GetAddressBytes()
    $right = ([Net.IPAddress]::Parse($NetworkAddress)).GetAddressBytes()
    $wholeBytes = [int][Math]::Floor($PrefixLength / 8)
    for ($index = 0; $index -lt $wholeBytes; $index++) { if ($left[$index] -ne $right[$index]) { return $false } }
    $remainder = $PrefixLength % 8
    if ($remainder -eq 0) { return $true }
    $mask = [byte](256 - [Math]::Pow(2, 8 - $remainder))
    return (($left[$wholeBytes] -band $mask) -eq ($right[$wholeBytes] -band $mask))
}

function Normalize-NetworkMacAddress([string]$Address) {
    if ([string]::IsNullOrWhiteSpace($Address)) { return '' }
    return ([regex]::Replace($Address, '[^0-9A-Fa-f]', '')).ToUpperInvariant()
}

function Get-ServerLanIpv4Configuration {
    $routes = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop |
        Where-Object { $_.State -eq 'Alive' -and (Test-ValidIPv4Address ([string]$_.NextHop)) -and [string]$_.NextHop -ne '0.0.0.0' })
    if ($routes.Count -eq 0) { throw '未找到已连接的 IPv4 默认网关。请确认服务器已接入公司内网。' }
    $ranked = @($routes | ForEach-Object {
        [pscustomobject]@{ Route = $_; TotalMetric = ([int]$_.RouteMetric + [int]$_.InterfaceMetric) }
    } | Sort-Object TotalMetric)
    $bestMetric = [int]$ranked[0].TotalMetric
    $bestRoutes = @($ranked | Where-Object { $_.TotalMetric -eq $bestMetric })
    if ($bestRoutes.Count -ne 1) {
        $labels = @($bestRoutes | ForEach-Object { "接口 $($_.Route.InterfaceIndex) → $($_.Route.NextHop)" }) -join '；'
        throw "检测到多个同优先级默认路由：$labels。请断开 VPN/备用网卡后重试。"
    }
    $defaultRoute = $bestRoutes[0].Route
    $interfaceIndex = [int]$defaultRoute.InterfaceIndex
    $adapter = Get-NetAdapter -InterfaceIndex $interfaceIndex -ErrorAction Stop
    if ([string]$adapter.Status -ne 'Up' -or $adapter.HardwareInterface -ne $true) {
        throw "默认路由接口不是已连接的实体网卡：$($adapter.Name)。请断开 VPN/虚拟网卡后重试。"
    }
    $macAddress = Normalize-NetworkMacAddress ([string]$adapter.MacAddress)
    if ($macAddress -notmatch '^[0-9A-F]{12}$') { throw "默认路由网卡缺少有效 MAC 地址：$($adapter.Name)。" }
    $configuration = Get-NetIPConfiguration -InterfaceIndex $interfaceIndex -ErrorAction Stop
    $addresses = @($configuration.IPv4Address | Where-Object {
        $_ -and [string]$_.AddressState -eq 'Preferred' -and (Test-PrivateIPv4 ([string]$_.IPAddress))
    })
    if ($addresses.Count -ne 1) { throw "默认路由网卡 $($adapter.Name) 没有唯一的首选私有 IPv4 地址。" }
    $address = $addresses[0]
    $prefixLength = [int]$address.PrefixLength
    if ($prefixLength -lt 8 -or $prefixLength -gt 30) { throw "当前网卡前缀长度异常：/$prefixLength" }
    if (-not (Test-IPv4AddressInPrefix -Address ([string]$defaultRoute.NextHop) -NetworkAddress ([string]$address.IPAddress) -PrefixLength $prefixLength)) {
        throw '默认网关不在服务器 IPv4 网段内，拒绝写入静态网络设置。'
    }
    $dnsConfiguration = Get-DnsClientServerAddress -InterfaceIndex $interfaceIndex -AddressFamily IPv4 -ErrorAction Stop
    $dnsServers = @($dnsConfiguration | ForEach-Object { @($_.ServerAddresses) } | Where-Object { Test-ValidIPv4Address ([string]$_) })
    if ($dnsServers.Count -lt 1) { throw "默认路由网卡 $($adapter.Name) 没有可保留的 IPv4 DNS。" }
    $ipInterface = Get-NetIPInterface -InterfaceIndex $interfaceIndex -AddressFamily IPv4 -ErrorAction Stop
    $dhcpCustomRoutes = @(Get-NetRoute -InterfaceIndex $interfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { [string]$_.Protocol -eq 'Dhcp' -and [string]$_.DestinationPrefix -ne '0.0.0.0/0' })
    if ($dhcpCustomRoutes.Count -gt 0) {
        $destinations = @($dhcpCustomRoutes | ForEach-Object { [string]$_.DestinationPrefix }) -join '；'
        throw "此网络通过 DHCP 下发了额外路由（$destinations）。固定本机 IP 会丢失这些企业路由，请改用路由器 DHCP 地址保留。"
    }
    return [pscustomobject]@{
        InterfaceIndex = $interfaceIndex
        InterfaceAlias = [string]$adapter.Name
        InterfaceDescription = [string]$adapter.InterfaceDescription
        InterfaceGuid = [string]$adapter.InterfaceGuid
        MacAddress = [string]$adapter.MacAddress
        IPAddress = [string]$address.IPAddress
        PrefixLength = $prefixLength
        PrefixOrigin = [string]$address.PrefixOrigin
        Gateway = [string]$defaultRoute.NextHop
        GatewayMetric = [int]$defaultRoute.RouteMetric
        DnsServers = @($dnsServers)
        DhcpEnabled = ([string]$ipInterface.Dhcp -eq 'Enabled')
    }
}

function Get-NetworkRollbackBackupPath {
    $networkDirectory = Join-Path $paths.Config 'network'
    if (-not (Test-Path -LiteralPath $networkDirectory -PathType Container)) {
        New-RestrictedDirectory -Path $networkDirectory | Out-Null
    } else {
        Assert-NoReparsePath -Path $networkDirectory -RequireContainer
    }
    return Join-Path $networkDirectory $script:NetworkRollbackBackupName
}

function Invoke-NetworkNetsh([string[]]$Arguments) {
    $netsh = Join-Path $env:SystemRoot 'System32\netsh.exe'
    if (-not (Test-Path -LiteralPath $netsh -PathType Leaf)) { throw "未找到 Windows netsh：$netsh" }
    $output = (& $netsh @Arguments 2>&1 | Out-String)
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        $safeOutput = $output.Trim()
        if ($safeOutput.Length -gt 500) { $safeOutput = $safeOutput.Substring(0, 500) }
        throw "Windows 网络命令失败（退出码 $exitCode）：$safeOutput"
    }
}

function Remove-NetworkRollbackTask([switch]$Required) {
    try {
        $existing = Get-ScheduledTask -TaskName $script:NetworkRollbackTaskName -ErrorAction SilentlyContinue
        if ($existing) { Unregister-ScheduledTask -TaskName $script:NetworkRollbackTaskName -Confirm:$false -ErrorAction Stop | Out-Null }
        if (Get-ScheduledTask -TaskName $script:NetworkRollbackTaskName -ErrorAction SilentlyContinue) { throw '计划任务删除后仍可读取。' }
        return $true
    } catch {
        if ($Required) { throw "无法移除旧的网络安全回退任务：$($_.Exception.Message)" }
        Write-Warn "无法移除网络安全回退任务：$($_.Exception.Message)"
        return $false
    }
}

function New-NetworkRollbackTask([string]$RollbackToken) {
    if ([string]::IsNullOrWhiteSpace($RollbackToken)) { throw '网络安全回退令牌为空。' }
    $scheduleService = Get-Service -Name 'Schedule' -ErrorAction SilentlyContinue
    if ($null -eq $scheduleService -or $scheduleService.Status -ne 'Running') { throw 'Windows Task Scheduler 服务未运行，无法安全固定服务器 IP。' }
    [void](Remove-NetworkRollbackTask -Required)
    $powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $currentToolsPath = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
    $installPrefix = $paths.Root.TrimEnd('\') + '\'
    if (-not $currentToolsPath.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw '当前运维入口不在受保护的安装目录内，拒绝创建网络回退任务。' }
    Assert-NoReparsePath -Path $currentToolsPath -RequireContainer
    $nativeLauncher = Join-Path $currentToolsPath 'Manage-System.exe'
    if (Test-Path -LiteralPath $nativeLauncher -PathType Leaf) {
        $execute = $nativeLauncher
        $arguments = "-Action RestoreDhcp -InstallRoot `"$InstallRoot`" -NonInteractive -Force -NetworkRollbackToken `"$RollbackToken`""
    } else {
        $scriptPath = Join-Path $currentToolsPath 'Manage-System.ps1'
        if (-not (Test-Path -LiteralPath $powerShell -PathType Leaf) -or -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw '无法创建网络安全回退任务：缺少受保护的运维入口。' }
        $execute = $powerShell
        $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`" -Action RestoreDhcp -InstallRoot `"$InstallRoot`" -NonInteractive -Force -NetworkRollbackToken `"$RollbackToken`""
    }
    $action = New-ScheduledTaskAction -Execute $execute -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(3)
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
    Register-ScheduledTask -TaskName $script:NetworkRollbackTaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    $registered = Get-ScheduledTask -TaskName $script:NetworkRollbackTaskName -ErrorAction SilentlyContinue
    if ($null -eq $registered) { throw '网络安全回退任务创建后无法回读。' }
    $actions = @($registered.Actions)
    $expectedActions = @($actions | Where-Object {
        [string]$_.Execute -ieq $execute -and [string]$_.Arguments -match [regex]::Escape($RollbackToken) -and [string]$_.Arguments -match '-Action\s+RestoreDhcp'
    })
    $taskUser = [string]$registered.Principal.UserId
    if ($actions.Count -ne 1 -or $expectedActions.Count -ne 1 -or $taskUser -notin @('SYSTEM', 'S-1-5-18') -or [string]$registered.Principal.LogonType -ne 'ServiceAccount' -or [string]$registered.Principal.RunLevel -ne 'Highest' -or @($registered.Triggers).Count -ne 1 -or -not [bool]$registered.Settings.StartWhenAvailable) {
        [void](Remove-NetworkRollbackTask -Required:$false)
        throw '网络安全回退任务回读校验失败，拒绝修改服务器 IP。'
    }
}

function Read-NetworkRollbackBackup {
    $path = Get-NetworkRollbackBackupPath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw '未找到可恢复的 DHCP 网络备份。' }
    Assert-NoReparsePath -Path $path -RequireLeaf
    try { $backup = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json } catch { throw "网络备份无法解析：$($_.Exception.Message)" }
    foreach ($property in @('version', 'rollbackToken', 'interfaceIndex', 'interfaceGuid', 'macAddress', 'dhcpEnabled')) {
        if (-not $backup.PSObject.Properties[$property]) { throw "网络备份缺少 $property，拒绝恢复。" }
    }
    if ([int]$backup.version -ne 1 -or -not [bool]$backup.dhcpEnabled -or [string]::IsNullOrWhiteSpace([string]$backup.rollbackToken)) {
        throw '网络备份格式或原始 DHCP 状态无效，拒绝恢复。'
    }
    return $backup
}

function Confirm-NetworkRollbackKept([string]$ExpectedRollbackToken) {
    $backup = Read-NetworkRollbackBackup
    if ([string]::IsNullOrWhiteSpace($ExpectedRollbackToken) -or [string]$backup.rollbackToken -cne $ExpectedRollbackToken) {
        throw '网络安全回退令牌不匹配，拒绝确认保留。'
    }
    if ($backup.PSObject.Properties['keepConfirmed']) { $backup.keepConfirmed = $true }
    else { $backup | Add-Member -NotePropertyName keepConfirmed -NotePropertyValue $true }
    if ($backup.PSObject.Properties['confirmedAt']) { $backup.confirmedAt = (Get-Date).ToUniversalTime().ToString('o') }
    else { $backup | Add-Member -NotePropertyName confirmedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) }
    Write-JsonAtomic -Path (Get-NetworkRollbackBackupPath) -Value $backup
}

function Restore-ServerDhcp([string]$ExpectedRollbackToken) {
    $backup = Read-NetworkRollbackBackup
    $scheduledRollback = -not [string]::IsNullOrWhiteSpace($ExpectedRollbackToken)
    if ($scheduledRollback -and [string]$backup.rollbackToken -cne $ExpectedRollbackToken) { throw '网络安全回退令牌不匹配，拒绝执行。' }
    if ($scheduledRollback -and $backup.PSObject.Properties['keepConfirmed'] -and [bool]$backup.keepConfirmed) {
        Write-Ok '固定 IP 已被本机管理员确认保留，安全回退任务不再修改网络。'
        [void](Remove-NetworkRollbackTask)
        return
    }
    if ($NonInteractive -and -not $scheduledRollback) { throw '恢复 DHCP 的非交互模式仅允许由受保护的网络安全回退任务调用。' }
    if (-not $scheduledRollback) {
        $confirmation = Read-Host '恢复 DHCP 会让服务器地址重新由路由器分配，输入 DHCP 继续'
        if ($confirmation -cne 'DHCP') { Write-Host '已取消，未修改网络设置。' -ForegroundColor Yellow; return }
    }
    $expectedMac = Normalize-NetworkMacAddress ([string]$backup.macAddress)
    $expectedGuid = [string]$backup.interfaceGuid
    $adapter = @(Get-NetAdapter -ErrorAction Stop | Where-Object {
        (Normalize-NetworkMacAddress ([string]$_.MacAddress)) -eq $expectedMac -and [string]$_.InterfaceGuid -ceq $expectedGuid
    })
    if ($adapter.Count -ne 1) { throw '无法按原网卡 MAC 唯一定位服务器网卡，拒绝对可能错误的网卡恢复 DHCP。' }
    $interfaceIndex = [int]$adapter[0].InterfaceIndex
    Invoke-NetworkNetsh @('interface', 'ipv4', 'set', 'address', ("name={0}" -f $interfaceIndex), 'source=dhcp')
    Set-DnsClientServerAddress -InterfaceIndex $interfaceIndex -ResetServerAddresses -ErrorAction Stop
    $ipconfig = Join-Path $env:SystemRoot 'System32\ipconfig.exe'
    # Do not renew VPNs, virtual adapters, or other DHCP links on a server.
    # The rollback is intentionally limited to the adapter identified by the
    # original MAC address and InterfaceGuid above.
    if (Test-Path -LiteralPath $ipconfig -PathType Leaf) { & $ipconfig /renew ([string]$adapter[0].Name) | Out-Null }
    if ($scheduledRollback) {
        Write-Warn '固定 IP 未在安全确认期内保留，已自动恢复 DHCP 自动获取。'
    } else {
        Write-Ok '已恢复 DHCP 自动获取地址和 DNS。服务器地址可能变化；如使用员工访问包，请重新导出后再分发。'
    }
    [void](Remove-NetworkRollbackTask)
}

function Wait-ForStaticIpv4Readback($ExpectedNetwork, [int]$TimeoutSeconds = 30) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastReason = ''
    do {
        try {
            $updated = Get-ServerLanIpv4Configuration
            $matches = $updated.InterfaceIndex -eq $ExpectedNetwork.InterfaceIndex -and
                $updated.InterfaceGuid -ceq $ExpectedNetwork.InterfaceGuid -and
                $updated.IPAddress -ceq $ExpectedNetwork.IPAddress -and
                $updated.PrefixLength -eq $ExpectedNetwork.PrefixLength -and
                -not $updated.DhcpEnabled -and $updated.PrefixOrigin -ceq 'Manual' -and
                ((@($updated.DnsServers) -join ',') -ceq (@($ExpectedNetwork.DnsServers) -join ','))
            if ($matches) { return $updated }
            $lastReason = '网卡、IPv4、DHCP 状态或 DNS 尚未完成回读。'
        } catch { $lastReason = $_.Exception.Message }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    throw "固定 IP 后等待网络配置稳定超时：$lastReason"
}

function Fix-ServerIpv4 {
    if ($NonInteractive) { throw '固定服务器 IP 不允许静默执行；请在服务器本机打开运维中心进行确认。' }
    if ($env:SESSIONNAME -match '^RDP-') { throw '请在服务器屏幕前本地执行固定 IP，不要通过远程桌面执行；网络变更可能中断远程连接。' }
    $requestedNetwork = Get-ServerLanIpv4Configuration
    if (-not $requestedNetwork.DhcpEnabled -or $requestedNetwork.PrefixOrigin -cne 'Dhcp') {
        Write-Ok "服务器当前已是静态地址：$($requestedNetwork.IPAddress)/$($requestedNetwork.PrefixLength)"
        return
    }
    $subnetMask = Convert-IPv4PrefixLengthToSubnetMask $requestedNetwork.PrefixLength
    Write-Host ''
    Write-Host '将固定当前服务器局域网地址（不会改路由器）：' -ForegroundColor Yellow
    Write-Host "网卡：$($requestedNetwork.InterfaceAlias)；MAC：$($requestedNetwork.MacAddress)"
    Write-Host "地址：$($requestedNetwork.IPAddress)/$($requestedNetwork.PrefixLength)；掩码：$subnetMask；网关：$($requestedNetwork.Gateway)"
    Write-Host "DNS：$($requestedNetwork.DnsServers -join ', ')"
    Write-Warn '请先在路由器中将以上 MAC 地址保留到以上 IP，或将该 IP 排除出 DHCP 地址池。否则未来可能与其他设备 IP 冲突。'
    $answer = Read-Host ("确认已完成路由器保留，输入 RESERVE {0} 继续" -f $requestedNetwork.IPAddress)
    if ($answer -cne ("RESERVE {0}" -f $requestedNetwork.IPAddress)) { Write-Host '已取消，未修改网络设置。' -ForegroundColor Yellow; return }
    $rollbackToken = New-SecureRandomString 48
    try {
        Invoke-WithSystemOperationLock {
            Assert-NoRecoveryRequired
            $network = Get-ServerLanIpv4Configuration
            if ($network.InterfaceIndex -ne $requestedNetwork.InterfaceIndex -or $network.InterfaceGuid -cne $requestedNetwork.InterfaceGuid -or $network.MacAddress -cne $requestedNetwork.MacAddress -or $network.IPAddress -cne $requestedNetwork.IPAddress -or $network.PrefixLength -ne $requestedNetwork.PrefixLength -or -not $network.DhcpEnabled -or $network.PrefixOrigin -cne 'Dhcp') {
                throw '确认期间服务器网络状态已经变化，拒绝写入可能过期的固定地址。请重新打开运维中心后再试。'
            }
            $currentMask = Convert-IPv4PrefixLengthToSubnetMask $network.PrefixLength
            $backup = [pscustomobject]@{
                version = 1
                createdAt = (Get-Date).ToUniversalTime().ToString('o')
                rollbackToken = $rollbackToken
                interfaceIndex = $network.InterfaceIndex
                interfaceAlias = $network.InterfaceAlias
                interfaceGuid = $network.InterfaceGuid
                macAddress = $network.MacAddress
                dhcpEnabled = $true
                ipAddress = $network.IPAddress
                prefixLength = $network.PrefixLength
                subnetMask = $currentMask
                gateway = $network.Gateway
                gatewayMetric = $network.GatewayMetric
                dnsServers = @($network.DnsServers)
                keepConfirmed = $false
            }
            Write-JsonAtomic -Path (Get-NetworkRollbackBackupPath) -Value $backup
            New-NetworkRollbackTask $rollbackToken
            try {
                Invoke-NetworkNetsh @('interface', 'ipv4', 'set', 'address', ("name={0}" -f $network.InterfaceIndex), 'source=static', ("address={0}" -f $network.IPAddress), ("mask={0}" -f $currentMask), ("gateway={0}" -f $network.Gateway), ("gwmetric={0}" -f $network.GatewayMetric), 'store=persistent')
                Set-DnsClientServerAddress -InterfaceIndex $network.InterfaceIndex -ServerAddresses @($network.DnsServers) -ErrorAction Stop
                [void](Wait-ForStaticIpv4Readback -ExpectedNetwork $network -TimeoutSeconds 30)
            } catch {
                $failure = $_
                try { Restore-ServerDhcp $rollbackToken } catch { Write-Warn "固定 IP 失败且即时恢复 DHCP 也失败：$($_.Exception.Message)。安全回退任务仍会继续尝试。" }
                throw $failure
            }
        }
    } catch {
        throw
    }
    # Pinning keeps the address currently in use, so it must not also mutate
    # hosts or employee machines.  Detect an address change that happened
    # earlier and direct the administrator to the separate access-pack export.
    try {
        $mappingState = Get-State
        if ($mappingState.PSObject.Properties['localHostnameMode'] -and [bool]$mappingState.localHostnameMode -and $mappingState.PSObject.Properties['localHostnameIPv4'] -and [string]$mappingState.localHostnameIPv4 -cne $requestedNetwork.IPAddress) {
            Write-Warn "当前 zhixu 员工访问包记录的服务器地址为 $($mappingState.localHostnameIPv4)，与当前固定地址不一致；请稍后在运维中心选择“导出员工访问包”后重新分发。"
        }
    } catch { Write-Warn "无法核对员工访问包中的 zhixu 地址：$($_.Exception.Message)。如曾变更服务器地址，请稍后导出员工访问包后重新分发。" }
    Write-Ok '服务器 IPv4 已固定。系统已保留 3 分钟自动回退保护。'
    Write-Host '请立即用另一台已连接公司网络的设备打开 https://zhixu/ 进行确认。' -ForegroundColor Yellow
    $keep = Read-Host '确认访问正常后输入 KEEP；任何其他输入或关闭窗口都会在约 3 分钟后自动恢复 DHCP'
    if ($keep -cne 'KEEP') { Write-Warn '未确认保留；将等待自动回退任务恢复 DHCP。'; return }
    Invoke-WithSystemOperationLock {
        $updatedNetwork = Get-ServerLanIpv4Configuration
        if ($updatedNetwork.InterfaceIndex -ne $requestedNetwork.InterfaceIndex -or $updatedNetwork.InterfaceGuid -cne $requestedNetwork.InterfaceGuid -or $updatedNetwork.IPAddress -cne $requestedNetwork.IPAddress -or $updatedNetwork.DhcpEnabled -or $updatedNetwork.PrefixOrigin -cne 'Manual') {
            throw '安全确认期已结束或网络状态已变化；固定 IP 未被保留。请检查 DHCP 状态后重新执行。'
        }
        Confirm-NetworkRollbackKept $rollbackToken
        if (-not (Remove-NetworkRollbackTask)) { Write-Warn '固定 IP 已保留，但网络安全回退任务未能删除；它会因已确认标记而不再修改网络。' }
    }
    Write-Ok "已保留固定服务器 IP：$($requestedNetwork.IPAddress)"
}

function Start-System {
    Assert-NoRecoveryRequired
    Set-WebServiceStartup $true
    Start-ServiceSafe $script:PostgresServiceName
    Start-ServiceSafe $script:MaintenanceBrokerServiceName
    Start-ServiceSafe $script:AppServiceName
    Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    Start-ServiceSafe $script:CaddyServiceName
    Write-Ok '全部服务已启动'
}

function Stop-System {
    Stop-ServiceSafe $script:MaintenanceBrokerServiceName
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    Stop-ServiceSafe $script:PostgresServiceName
    Write-Ok '全部服务已停止'
}

function Restart-System {
    Assert-NoRecoveryRequired
    Set-WebServiceStartup $true
    Stop-ServiceSafe $script:MaintenanceBrokerServiceName
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    Restart-Service -Name $script:PostgresServiceName -Force
    Wait-ServiceState -Name $script:PostgresServiceName -State 'Running'
    Start-ServiceSafe $script:AppServiceName
    Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    Start-ServiceSafe $script:MaintenanceBrokerServiceName
    Start-ServiceSafe $script:CaddyServiceName
    Write-Ok '全部服务已重启并通过就绪检查'
}

function Resolve-BackupTarget([string]$RequestedPath) {
    $name = 'zhixu-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip'
    if ([string]::IsNullOrWhiteSpace($RequestedPath)) { return Join-Path $paths.Backups $name }
    $full = [IO.Path]::GetFullPath($RequestedPath)
    if ([IO.Path]::GetExtension($full) -ieq '.zip') {
        $parent = Split-Path -Parent $full
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
        return $full
    }
    if (-not (Test-Path -LiteralPath $full)) { New-Item -ItemType Directory -Path $full -Force | Out-Null }
    return Join-Path $full $name
}

function Flush-FileDurable([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "待持久化文件不存在：$Path" }
    $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read, 4096, [IO.FileOptions]::WriteThrough)
    try { $stream.Flush($true) } finally { $stream.Dispose() }
}

function Compress-Directory([string]$Source, [string]$Destination) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($Source, $Destination, [IO.Compression.CompressionLevel]::Optimal, $false)
    # 完整读取每个 entry，让截断/损坏在归档成为 maintenance anchor 前失败。
    $archive = [IO.Compression.ZipFile]::OpenRead($Destination)
    try {
        $buffer = New-Object byte[] (1024 * 1024)
        foreach ($entry in $archive.Entries) {
            if ($entry.FullName.EndsWith('/')) { continue }
            $entryStream = $entry.Open()
            try { while ($entryStream.Read($buffer, 0, $buffer.Length) -gt 0) { } }
            finally { $entryStream.Dispose() }
        }
    } finally { $archive.Dispose() }
    Flush-FileDurable -Path $Destination
}

function Write-ArchiveHashHandoff([string]$Kind, [string]$ArchivePath, [string]$Sha256) {
    if ($Sha256 -notmatch '^[0-9a-f]{64}$') { throw '归档交接 SHA-256 格式无效。' }
    $recordPath = Join-Path $paths.Recovery ('archive-handoff-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
    $content = "类型：$Kind`r`n生成时间：$((Get-Date).ToUniversalTime().ToString('o'))`r`n归档文件：$(Split-Path -Leaf $ArchivePath)`r`n完整 ZIP SHA-256：$Sha256`r`n`r`n本交接值必须通过与 ZIP 不同的受控渠道/介质保管。`r`n"
    [IO.File]::WriteAllText($recordPath, $content, (New-Object Text.UTF8Encoding($false)))
    Set-RestrictedAcl -Path $recordPath
    Write-Host "$Kind 完整 ZIP SHA-256（必须独立交接）：$Sha256" -ForegroundColor Yellow
    Write-Host "服务器受限交接记录：$recordPath" -ForegroundColor Yellow
    return $recordPath
}

function Export-RecoveryKeyPackage([string]$RequestedOutput) {
    $configuration = Get-Configuration
    $state = Get-State
    $name = 'zhixu-disaster-recovery-keys-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip'
    if ([string]::IsNullOrWhiteSpace($RequestedOutput)) {
        $target = Join-Path $paths.Recovery $name
    } else {
        $target = [IO.Path]::GetFullPath($RequestedOutput)
        if ([IO.Path]::GetExtension($target) -ine '.zip') {
            if (-not (Test-Path -LiteralPath $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
            $target = Join-Path $target $name
        }
    }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $recoveryEstimate = (Get-DirectorySize $paths.Config) + (Get-DirectorySize $paths.CaddyData) + (Get-DirectorySize $paths.Client)
    $recoveryStageRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($paths.Recovery))
    $recoveryOutputRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($parent))
    if ($recoveryStageRoot -ieq $recoveryOutputRoot) {
        Assert-MinimumFreeSpace -Path $parent -RequiredBytes ([Math]::Max([Int64](2GB), [Int64]($recoveryEstimate * 2 + 1GB))) -Operation '灾备密钥暂存与 ZIP 输出（同卷聚合）'
    } else {
        Assert-MinimumFreeSpace -Path $paths.Recovery -RequiredBytes ([Math]::Max([Int64](1GB), [Int64]($recoveryEstimate + 512MB))) -Operation '灾备密钥暂存'
        Assert-MinimumFreeSpace -Path $parent -RequiredBytes ([Math]::Max([Int64](1GB), [Int64]($recoveryEstimate + 512MB))) -Operation '灾备密钥 ZIP 输出'
    }
    if (-not [string]::IsNullOrWhiteSpace($RequestedOutput)) {
        try {
            $targetDrive = [IO.Path]::GetPathRoot($target)
            $targetBitLocker = Get-BitLockerVolume -MountPoint $targetDrive -ErrorAction Stop
            if ($targetBitLocker.ProtectionStatus -ne 'On' -and -not $Force) { throw '目标介质未检测到 BitLocker 保护。请启用加密，或在使用经批准的硬件加密介质时明确使用 -Force。' }
        } catch {
            if (-not $Force) { throw "无法确认目标介质已加密：$($_.Exception.Message)" }
            Write-Warn '已通过 -Force 跳过 BitLocker 检测；操作人必须确认目标是公司批准的硬件/文件加密介质。'
        }
    }
    if (Test-Path -LiteralPath $target) { throw "灾难恢复密钥包已存在，拒绝覆盖：$target" }
    $stage = Join-Path $paths.Recovery ('.recovery-staging-' + [Guid]::NewGuid().ToString('N'))
    $outputStage = Join-Path $parent ('.zhixu-recovery-output-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $stage | Out-Null
    New-RestrictedDirectory -Path $outputStage | Out-Null
    try { Set-RestrictedAcl -Path $outputStage }
    catch {
        Remove-Item -LiteralPath $outputStage -Recurse -Force -ErrorAction SilentlyContinue
        throw '目标介质不支持所需 ACL。请改用受 BitLocker 保护的 NTFS 介质。'
    }
    try {
        Copy-Item -LiteralPath $paths.EnvFile -Destination (Join-Path $stage 'production.env') -Force
        Copy-Item -LiteralPath $paths.StateFile -Destination (Join-Path $stage 'install-state.json') -Force
        if (Test-Path -LiteralPath $paths.Client) { Copy-Item -LiteralPath $paths.Client -Destination (Join-Path $stage 'client-access') -Recurse -Force }
        $caRoot = Get-ChildItem -LiteralPath $paths.CaddyData -Recurse -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '[\\/]pki[\\/]authorities[\\/]local$' } | Select-Object -First 1
        if (-not $caRoot) { throw '找不到 Caddy 内部 CA；不能生成完整灾难恢复密钥包。' }
        Copy-Item -LiteralPath $caRoot.FullName -Destination (Join-Path $stage 'caddy-local-ca') -Recurse -Force
        $warning = @"
高度敏感：智序系统灾难恢复密钥包

本包包含生产环境密钥、数据库连接口令和 Caddy 内部 CA 私钥。任何得到本文件的人都可能解密敏感配置或冒充内部 HTTPS 服务。
必须保存到公司批准的 BitLocker/硬件加密介质或企业密码保管系统；禁止聊天、普通邮件、公开网盘传输。
业务备份恢复到新服务器时，必须同时使用同一指纹的密钥包。恢复操作应由授权技术人员在隔离环境执行。
"@
        [IO.File]::WriteAllText((Join-Path $stage '务必先读.txt'), $warning, (New-Object Text.UTF8Encoding($false)))
        $fileEntries = New-Object System.Collections.Generic.List[object]
        foreach ($file in (Get-ChildItem -LiteralPath $stage -Recurse -Force -File | Sort-Object FullName)) {
            $fileEntries.Add([ordered]@{
                path = $file.FullName.Substring($stage.Length).TrimStart('\').Replace('\', '/')
                sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            })
        }
        $manifest = [ordered]@{
            product = 'ZhiXuSystem-RecoveryKeys'
            formatVersion = 2
            createdAt = (Get-Date).ToUniversalTime().ToString('o')
            serverAddress = [string]$state.serverAddress
            encryptionKeyFingerprint = Get-KeyFingerprint ([string]$configuration['DATA_ENCRYPTION_KEY'])
            backupIntegrityKeyFingerprint = Get-KeyFingerprint ([string]$configuration['BACKUP_INTEGRITY_KEY'])
            containsSecrets = $true
            files = $fileEntries.ToArray()
        }
        $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $stage 'manifest.json') -Encoding UTF8
        $stagedTarget = Join-Path $outputStage (Split-Path -Leaf $target)
        Compress-Directory -Source $stage -Destination $stagedTarget
        & icacls.exe $stagedTarget '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '无法保护灾难恢复密钥包 ACL。' }
        Move-Item -LiteralPath $stagedTarget -Destination $target
        Set-RestrictedAcl -Path $target
        Flush-FileDurable -Path $target
        Write-Ok "灾难恢复密钥包已生成：$target"
        $archiveSha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
        Write-ArchiveHashHandoff -Kind '灾难恢复密钥包' -ArchivePath $target -Sha256 $archiveSha256 | Out-Null
        Write-Host "数据加密密钥 SHA-256 指纹（请另行记入受控交接单）：$($manifest.encryptionKeyFingerprint)" -ForegroundColor Yellow
        Write-Warn '此文件含明文生产密钥和内部 CA 私钥。现在请复制到公司批准的加密介质，记录保管人并限制访问。'
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        if (Test-Path -LiteralPath $outputStage) { Remove-Item -LiteralPath $outputStage -Recurse -Force }
    }
    return $target
}

function Get-NewBackupStagePath([string]$BackupRoot) {
    # Keep attachment paths below WinPS 5.1 / .NET Framework MAX_PATH. The
    # former 48-character staging name made a valid 211-character migration
    # attachment path grow to 268 characters during the safety backup.
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        $candidate = Join-Path $BackupRoot ('.b-' + [Guid]::NewGuid().ToString('N').Substring(0, 16))
        if (-not (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    throw 'Unable to allocate a unique backup staging directory.'
}

function Assert-BackupStoragePathLengths([string]$StorageRoot, [string]$Stage) {
    if (-not (Test-Path -LiteralPath $StorageRoot -PathType Container)) { return }
    $sourceRoot = [IO.Path]::GetFullPath($StorageRoot).TrimEnd('\')
    $destinationRoot = Join-Path $Stage 'storage'
    foreach ($item in Get-ChildItem -LiteralPath $sourceRoot -Recurse -Force -ErrorAction Stop) {
        $relative = $item.FullName.Substring($sourceRoot.Length).TrimStart('\')
        $destination = Join-Path $destinationRoot $relative
        $limit = if ($item.PSIsContainer) { 247 } else { 259 }
        if ($destination.Length -gt $limit) {
            throw ('Backup path exceeds the Windows PowerShell 5.1 limit ({0}/{1}): {2}. No application services have been stopped by this backup.' -f $destination.Length, $limit, $relative)
        }
    }
}

function New-SystemBackup([string]$RequestedPath, [switch]$Quiet, [switch]$AllowMaintenance) {
    if (-not $AllowMaintenance) { Assert-NoRecoveryRequired }
    $configuration = Get-Configuration
    $target = Resolve-BackupTarget $RequestedPath
    if (Test-Path -LiteralPath $target) { throw "备份文件已存在，拒绝覆盖：$target" }
    $estimatedData = (Get-DirectorySize $paths.DbData) + (Get-DirectorySize $paths.Storage)
    $requiredBytes = [Math]::Max([Int64](3GB), [Int64]($estimatedData + 2GB))
    $targetParent = Split-Path -Parent $target
    $backupStageRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($paths.Backups))
    $backupOutputRoot = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($targetParent))
    if ($backupStageRoot -ieq $backupOutputRoot) {
        Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes ([Math]::Max([Int64](4GB), [Int64]($estimatedData * 2 + 3GB))) -Operation '备份暂存与 ZIP 输出（同卷聚合）'
    } else {
        Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes $requiredBytes -Operation '备份暂存'
        Assert-MinimumFreeSpace -Path $targetParent -RequiredBytes $requiredBytes -Operation '备份输出'
    }
    if (-not [string]::IsNullOrWhiteSpace($RequestedPath) -and -not (Test-VolumeEncryption $target)) {
        if (-not $Force) { throw '无法确认外部备份目标已启用 BitLocker/企业加密，默认拒绝写出敏感业务 ZIP。确认使用公司批准的硬件/文件加密介质后才可显式 -Force。' }
        Write-Warn '已通过 -Force 向无法确认 BitLocker 的目标写出业务备份；必须在交付审计中记录批准介质、操作人和去向。'
    }
    $stage = Get-NewBackupStagePath -BackupRoot $paths.Backups
    Assert-BackupStoragePathLengths -StorageRoot $paths.Storage -Stage $stage
    $outputStage = Join-Path (Split-Path -Parent $target) ('.zhixu-backup-output-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $stage | Out-Null
    New-RestrictedDirectory -Path $outputStage | Out-Null
    try { Set-RestrictedAcl -Path $outputStage }
    catch {
        Remove-Item -LiteralPath $outputStage -Recurse -Force -ErrorAction SilentlyContinue
        throw '备份目标不支持安全 ACL。请使用受 BitLocker 保护的 NTFS 介质。'
    }
    $appService = Get-ServiceOrNull $script:AppServiceName
    $appWasRunning = $null -ne $appService -and $appService.Status -eq 'Running'
    # Caddy is configured as a dependent service of the application. Stopping
    # the application for a consistent backup therefore makes Windows stop
    # Caddy as well, even though this function does not call Stop-ServiceSafe
    # for Caddy directly. Preserve its pre-backup state so the public HTTPS
    # entry is restored on both success and failure paths.
    $caddyService = Get-ServiceOrNull $script:CaddyServiceName
    $caddyWasRunning = $null -ne $caddyService -and $caddyService.Status -eq 'Running'
    try {
        if (-not $Quiet) { Write-Step '暂停应用写入并创建一致性备份' }
        Stop-ServiceSafe $script:AppServiceName
        $dump = Join-Path $stage 'database.dump'
        $pgDump = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_dump.exe'
        $previous = $env:PGPASSWORD
        try {
            $env:PGPASSWORD = [string]$configuration['POSTGRES_APP_PASSWORD']
            Invoke-Native -FilePath $pgDump -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--format=custom', '--no-owner', '--no-privileges', '--file', $dump) | Out-Null
        } finally { $env:PGPASSWORD = $previous }
        if ((Get-Item -LiteralPath $dump).Length -lt 100) { throw '数据库备份文件异常，停止打包。' }

        $storageBackup = Join-Path $stage 'storage'
        New-Item -ItemType Directory -Path $storageBackup | Out-Null
        if (Test-Path -LiteralPath $paths.Storage) {
            Get-ChildItem -LiteralPath $paths.Storage -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $storageBackup -Recurse -Force }
        }
        $fileEntries = New-Object System.Collections.Generic.List[object]
        foreach ($file in (Get-ChildItem -LiteralPath $stage -Recurse -Force -File | Sort-Object FullName)) {
            $fileEntries.Add([ordered]@{
                path = $file.FullName.Substring($stage.Length).TrimStart('\').Replace('\', '/')
                sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            })
        }
        $manifest = [ordered]@{
            product = 'ZhiXuSystem'
            formatVersion = 2
            createdAt = (Get-Date).ToUniversalTime().ToString('o')
            databaseSha256 = (Get-FileHash -LiteralPath $dump -Algorithm SHA256).Hash.ToLowerInvariant()
            serverAddress = (Get-State).serverAddress
            applicationEnvironment = 'production'
            applicationVersion = [string]((Get-State).applicationVersion)
            payloadManifestSha256 = [string]((Get-State).payloadManifestSha256)
            postgresMajor = Get-InstalledPostgresMajor
            encryptionKeyFingerprint = Get-KeyFingerprint ([string]$configuration['DATA_ENCRYPTION_KEY'])
            files = $fileEntries.ToArray()
        }
        $manifest['manifestHmacSha256'] = Get-BackupManifestHmac -Key ([string]$configuration['BACKUP_INTEGRITY_KEY']) -Manifest $manifest
        $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $stage 'manifest.json') -Encoding UTF8
        $stagedTarget = Join-Path $outputStage (Split-Path -Leaf $target)
        Compress-Directory -Source $stage -Destination $stagedTarget
        if (-not (Test-Path -LiteralPath $stagedTarget) -or (Get-Item -LiteralPath $stagedTarget).Length -lt 100) { throw '备份 ZIP 生成失败。' }
        & icacls.exe $stagedTarget '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw '备份目标不支持安全 ACL，已删除未受保护的备份。请使用受 BitLocker 保护的 NTFS 介质。'
        }
        Move-Item -LiteralPath $stagedTarget -Destination $target
        Set-RestrictedAcl -Path $target
        Flush-FileDurable -Path $target
        $archiveSha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
        Write-ArchiveHashHandoff -Kind '业务备份' -ArchivePath $target -Sha256 $archiveSha256 | Out-Null
        if (-not $Quiet) { Write-Ok "备份完成：$target" }
    } finally {
        # Temporary-file cleanup must never be able to skip service recovery.
        # The nested finally runs even when a protected staging directory
        # cannot be removed and the cleanup error still needs to propagate.
        try {
            if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
            if (Test-Path -LiteralPath $outputStage) { Remove-Item -LiteralPath $outputStage -Recurse -Force }
        } finally {
            if ($appWasRunning) {
                Start-ServiceSafe $script:AppServiceName
                Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
            }
            if ($caddyWasRunning) { Start-ServiceSafe $script:CaddyServiceName }
        }
    }

    if ([string]::IsNullOrWhiteSpace($RequestedPath)) {
        $retentionState = Get-State
        $protectedAnchors = New-Object System.Collections.Generic.List[string]
        foreach ($property in @('lastUpgradeBackup', 'maintenanceBackup')) {
            if ($retentionState.PSObject.Properties[$property] -and -not [string]::IsNullOrWhiteSpace([string]$retentionState.$property)) {
                try { $protectedAnchors.Add([IO.Path]::GetFullPath([string]$retentionState.$property)) } catch { }
            }
        }
        Get-ChildItem -LiteralPath $paths.Backups -File -Filter 'zhixu-backup-*.zip' |
            Where-Object {
                $candidate = [IO.Path]::GetFullPath($_.FullName)
                $_.LastWriteTime -lt (Get-Date).AddDays(-30) -and -not (@($protectedAnchors) | Where-Object { $_.Equals($candidate, [StringComparison]::OrdinalIgnoreCase) })
            } |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
    } else {
        Write-Warn '备份文件可能包含敏感业务数据。复制到移动硬盘或异地介质时必须使用公司批准的磁盘/文件加密方案。'
    }
    return $target
}

function Assert-ZipSafe([string]$Archive, [string]$Destination) {
    return Get-SafeZipArchiveInfo -Archive $Archive -Destination $Destination
}

function Assert-ExpandedBackup([string]$Stage, [System.Collections.IDictionary]$Configuration) {
    $manifestPath = Join-Path $Stage 'manifest.json'
    $dump = Join-Path $Stage 'database.dump'
    if (-not (Test-Path -LiteralPath $manifestPath) -or -not (Test-Path -LiteralPath $dump)) { throw '不是有效的智序系统备份包。' }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$manifest.product -ne 'ZhiXuSystem' -or [int]$manifest.formatVersion -notin @(1, 2)) { throw '备份产品或格式版本不受支持。' }
    $hasHmac = $manifest.PSObject.Properties['manifestHmacSha256'] -and ([string]$manifest.manifestHmacSha256 -match '^[0-9a-fA-F]{64}$')
    if (([int]$manifest.formatVersion -ne 2 -or -not $hasHmac) -and -not $AllowLegacyBackup) {
        throw '生产恢复默认只接受带 BACKUP_INTEGRITY_KEY HMAC 的 v2 备份。旧备份必须在隔离环境显式 -AllowLegacyBackup 验收/转换。'
    }
    if (-not $hasHmac) { Write-Warn '已显式放行缺少 HMAC 的历史备份；其内容真实性无法由服务器密钥证明，禁止直接用于生产。' }
    else {
        $actualHmac = Get-BackupManifestHmac -Key ([string]$Configuration['BACKUP_INTEGRITY_KEY']) -Manifest $manifest
        if (-not (Test-FixedTimeHexEqual $actualHmac ([string]$manifest.manifestHmacSha256))) { throw '业务备份 HMAC 验证失败，内容可能被替换或重算。' }
    }
    $currentFingerprint = Get-KeyFingerprint ([string]$Configuration['DATA_ENCRYPTION_KEY'])
    if ([string]::IsNullOrWhiteSpace([string]$manifest.encryptionKeyFingerprint) -or [string]$manifest.encryptionKeyFingerprint -ne $currentFingerprint) {
        throw '备份的数据加密密钥指纹与本机不一致。请先使用对应的灾难恢复密钥包恢复生产配置，禁止强行导入。'
    }
    if ((Get-FileHash -LiteralPath $dump -Algorithm SHA256).Hash.ToLowerInvariant() -ne ([string]$manifest.databaseSha256).ToLowerInvariant()) { throw '数据库备份哈希校验失败。' }
    if ([int]$manifest.formatVersion -eq 2) {
        $listed = @{}
        foreach ($entry in @($manifest.files)) {
            $relative = ([string]$entry.path).Replace('/', '\')
            if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative -ieq 'manifest.json') { throw "备份清单路径无效：$relative" }
            $candidate = [IO.Path]::GetFullPath((Join-Path $Stage $relative))
            $prefix = [IO.Path]::GetFullPath($Stage).TrimEnd('\') + '\'
            if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "备份清单文件缺失：$relative" }
            if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant() -ne ([string]$entry.sha256).ToLowerInvariant()) { throw "备份文件校验失败：$relative" }
            $listed[$relative.ToLowerInvariant()] = $true
        }
        $actualFiles = @(Get-ChildItem -LiteralPath $Stage -Recurse -Force -File | Where-Object { $_.FullName -ne $manifestPath })
        if ($actualFiles.Count -ne $listed.Count) { throw '备份包含未列入完整性清单的文件。' }
        foreach ($file in $actualFiles) {
            $relative = $file.FullName.Substring($Stage.Length).TrimStart('\').ToLowerInvariant()
            if (-not $listed.ContainsKey($relative)) { throw "备份包含未授权文件：$relative" }
        }
    }
    return [pscustomobject]@{ Manifest = $manifest; Dump = $dump }
}

function Restore-SystemBackup([string]$Archive, [switch]$SkipConfirmation, [switch]$LeaveStoppedOnFailure, [string]$ExpectedApplicationVersion, [switch]$PreserveMaintenanceState, [switch]$UseArchiveAsRecoveryAnchor) {
    if ($UseArchiveAsRecoveryAnchor -and -not $PreserveMaintenanceState) { throw '内部 recovery anchor 模式必须保留外层维护 journal。' }
    if (-not $PreserveMaintenanceState) {
        Recover-InterruptedRestore
        Recover-SafePreparingMaintenance -ExpectedStatus 'restore-preparing'
        Assert-NoRecoveryRequired
    }
    if ([string]::IsNullOrWhiteSpace($Archive)) { throw '恢复操作必须指定 -RestorePath。' }
    $archivePath = [IO.Path]::GetFullPath($Archive)
    Assert-NoReparsePath -Path $archivePath -RequireLeaf
    $archiveSnapshot = $null
    $stage = Join-Path $paths.Backups ('.restore-staging-' + [Guid]::NewGuid().ToString('N'))
    Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes ([Math]::Max([Int64](2GB), [Int64]((Get-Item -LiteralPath $archivePath).Length + 1GB))) -Operation '恢复归档受限本地快照'
    if (-not $Force -and -not $SkipConfirmation) {
        if ($NonInteractive) { throw '非交互恢复必须同时使用 -Force。' }
        $answer = Read-Host '恢复会替换当前数据库和附件。安装程序将先做保护性备份。请输入 RESTORE 继续'
        if ($answer -cne 'RESTORE') { Write-Host '已取消。'; return }
    }

    try {
        $archiveSnapshot = Join-Path $paths.Backups ('.restore-source-' + [Guid]::NewGuid().ToString('N') + '.zip')
        Copy-Item -LiteralPath $archivePath -Destination $archiveSnapshot
        Assert-NoReparsePath -Path $archiveSnapshot -RequireLeaf
        Set-RestrictedAcl -Path $archiveSnapshot
        Assert-TrustedAdminOnlyPath -Path $archiveSnapshot -RequireLeaf
        $archivePath = $archiveSnapshot
    $zipInfo = Assert-ZipSafe -Archive $archivePath -Destination $stage
    $currentDataBytes = (Get-DirectorySize $paths.DbData) + (Get-DirectorySize $paths.Storage)
    $restoreRequired = [Math]::Max([Int64](6GB), [Int64]($zipInfo.UncompressedBytes + ($currentDataBytes * 2) + 2GB))
    Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes $restoreRequired -Operation '恢复解包、保护性备份与回滚'

    # 必须在本函数第一次停止 Caddy 之前记录运行态；否则停止后再读取会恒为 false，
    # 导致直接恢复成功或保护性回滚成功后 HTTPS 无法恢复到操作前状态。
    $caddyService = Get-ServiceOrNull $script:CaddyServiceName
    $caddyWasRunning = $null -ne $caddyService -and $caddyService.Status -eq 'Running'

    if (-not $PreserveMaintenanceState) {
        $restoreState = Get-State
        foreach ($property in @('maintenanceStatus', 'maintenanceStartedAt', 'maintenanceBackup', 'maintenanceCaddyWasRunning')) { if (-not $restoreState.PSObject.Properties[$property]) { $restoreState | Add-Member -NotePropertyName $property -NotePropertyValue $null } }
        $restoreState.maintenanceStatus = 'restore-preparing'
        $restoreState.maintenanceStartedAt = (Get-Date).ToUniversalTime().ToString('o')
        $restoreState.maintenanceBackup = $null
        $restoreState.maintenanceCaddyWasRunning = $caddyWasRunning
        Save-State $restoreState
    }

    $safetyBackup = $null
    try {
        # preparing 先落盘，再切 demand/停入口；任一断点都能明确判断尚未修改业务数据。
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:CaddyServiceName
        if ($UseArchiveAsRecoveryAnchor) {
            # 中断恢复时当前库可能只完成了一半，绝不能 pg_dump 它或覆盖原始保护点。
            $safetyBackup = $archivePath
            Write-Step '使用持久化保护点继续中断恢复（不备份半恢复数据）'
        } else {
            Write-Step '创建恢复前保护性备份（HTTPS 已隔离）'
            $safetyBackup = New-SystemBackup -RequestedPath $null -Quiet -AllowMaintenance
        }
        Write-Host "保护性备份：$safetyBackup"
        New-RestrictedDirectory -Path $stage | Out-Null
        $configuration = Get-Configuration
        if (-not $PreserveMaintenanceState) {
            $restoreState.maintenanceStatus = 'restore-in-progress'
            $restoreState.maintenanceBackup = $safetyBackup
            Save-State $restoreState
        }
    } catch {
        $preparationError = $_
        if (-not $PreserveMaintenanceState) {
            try {
                Reset-BeforeMutationFailure -InProgressStatus 'restore-in-progress' -PreparingStatus 'restore-preparing'
            } catch { Write-Warn "恢复尚未改动数据，但原服务自动恢复失败：$($_.Exception.Message)" }
        }
        throw $preparationError
    }

    $storageRollback = Join-Path $paths.Data ('.storage-before-restore-' + [Guid]::NewGuid().ToString('N'))
    $oldStorageMoved = $false
    $newStorageCreated = $false
    $rollbackSucceeded = $false
    $restoreSucceeded = $false
    try {
        Expand-Archive -LiteralPath $archivePath -DestinationPath $stage -Force
        $verifiedBackup = Assert-ExpandedBackup -Stage $stage -Configuration $configuration
        $dump = $verifiedBackup.Dump
        if ([string]::IsNullOrWhiteSpace($ExpectedApplicationVersion)) { $ExpectedApplicationVersion = [string](Get-State).applicationVersion }
        if ([string]$verifiedBackup.Manifest.applicationVersion -ne $ExpectedApplicationVersion) { throw "备份应用版本 $($verifiedBackup.Manifest.applicationVersion) 与当前代码版本 $ExpectedApplicationVersion 不一致，拒绝制造代码/数据不一致。" }

        Write-Step '停止应用并恢复数据库'
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        $pgRestore = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_restore.exe'
        Reset-BusinessDatabase -Configuration $configuration
        $previous = $env:PGPASSWORD
        try {
            $env:PGPASSWORD = [string]$configuration['POSTGRES_APP_PASSWORD']
            Invoke-Native -FilePath $pgRestore -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', $dump) | Out-Null
        } finally { $env:PGPASSWORD = $previous }

        Write-Step '恢复订单图片和附件'
        if (Test-Path -LiteralPath $paths.Storage) {
            Move-Item -LiteralPath $paths.Storage -Destination $storageRollback
            $oldStorageMoved = $true
        }
        New-Item -ItemType Directory -Path $paths.Storage | Out-Null
        $newStorageCreated = $true
        $backupStorage = Join-Path $stage 'storage'
        if (Test-Path -LiteralPath $backupStorage) {
            Get-ChildItem -LiteralPath $backupStorage -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $paths.Storage -Recurse -Force }
        }
        Set-RestrictedAcl -Path $paths.Storage -ServiceModify @($script:AppServiceName)
        Start-ServiceSafe $script:AppServiceName
        Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
        Invoke-SchemaInitializationProbe
        if (-not $PreserveMaintenanceState) {
            $restoredState = Get-State
            # 数据已一致后先转为可安全续开的 preparing，再恢复外部入口并最终清 journal。
            if ($restoredState.PSObject.Properties['maintenanceStatus']) { $restoredState.maintenanceStatus = 'restore-preparing' }
            if ($restoredState.PSObject.Properties['maintenanceBackup']) { $restoredState.maintenanceBackup = $null }
            Save-State $restoredState
            $recoveryMarker = Join-Path $paths.Config 'RECOVERY_REQUIRED.txt'
            if (Test-Path -LiteralPath $recoveryMarker) { Remove-Item -LiteralPath $recoveryMarker -Force }
            Reset-SafePreparingMaintenance -AllowedStatuses @('restore-preparing')
        }
        $restoreSucceeded = $true
        # 状态提交与健康检查均成功后旧附件才失去回滚用途；清理失败不反转已提交恢复。
        if (Test-Path -LiteralPath $storageRollback) {
            try { Remove-Item -LiteralPath $storageRollback -Recurse -Force }
            catch { Write-Warn "恢复已成功，但旧附件临时目录清理失败：$($_.Exception.Message)" }
        }
        Write-Ok '恢复完成并通过健康检查'
    } catch {
        $primaryError = $_
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        if ($newStorageCreated -and (Test-Path -LiteralPath $paths.Storage)) { Remove-Item -LiteralPath $paths.Storage -Recurse -Force }
        if ($oldStorageMoved -and (Test-Path -LiteralPath $storageRollback)) {
            Move-Item -LiteralPath $storageRollback -Destination $paths.Storage
        }
        Write-Warn "恢复失败：$($primaryError.Exception.Message)。正在用保护性备份回滚数据库。"
        $rollbackStage = Join-Path $paths.Backups ('.rollback-staging-' + [Guid]::NewGuid().ToString('N'))
        try {
            New-RestrictedDirectory -Path $rollbackStage | Out-Null
            $rollbackZipInfo = Assert-ZipSafe -Archive $safetyBackup -Destination $rollbackStage
            Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes ([Math]::Max([Int64](2GB), [Int64]($rollbackZipInfo.UncompressedBytes + 1GB))) -Operation '保护性备份回滚解包'
            Expand-Archive -LiteralPath $safetyBackup -DestinationPath $rollbackStage -Force
            $rollbackVerified = Assert-ExpandedBackup -Stage $rollbackStage -Configuration $configuration
            $rollbackDump = $rollbackVerified.Dump
            $pgRestore = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_restore.exe'
            Reset-BusinessDatabase -Configuration $configuration
            $previous = $env:PGPASSWORD
            try {
                $env:PGPASSWORD = [string]$configuration['POSTGRES_APP_PASSWORD']
                Invoke-Native -FilePath $pgRestore -ArgumentList @('-h', '127.0.0.1', '-U', 'zhixu_app', '-d', 'zhixu', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', $rollbackDump) | Out-Null
            } finally { $env:PGPASSWORD = $previous }
            $rollbackSucceeded = $true
            Write-Warn '数据库已回滚到恢复操作开始前的状态。'
        } catch {
            Write-Warn "自动数据库回滚失败：$($_.Exception.Message)。请保留保护性备份并联系技术支持：$safetyBackup"
        } finally {
            if (Test-Path -LiteralPath $rollbackStage) { Remove-Item -LiteralPath $rollbackStage -Recurse -Force }
        }
        if (-not $rollbackSucceeded) {
            Stop-ServiceSafe $script:CaddyServiceName
            Stop-ServiceSafe $script:AppServiceName
            $marker = Join-Path $paths.Config 'RECOVERY_REQUIRED.txt'
            [IO.File]::WriteAllText($marker, "恢复和自动回滚均失败。为防止代码、数据库与附件版本不一致，应用已强制停止。`r`n保护性备份：$safetyBackup`r`n", (New-Object Text.UTF8Encoding($false)))
            Set-RestrictedAcl -Path $paths.Config
        } elseif (-not $PreserveMaintenanceState) {
            $rolledBackState = Get-State
            if ($rolledBackState.PSObject.Properties['maintenanceStatus']) { $rolledBackState.maintenanceStatus = 'restore-preparing' }
            if ($rolledBackState.PSObject.Properties['maintenanceBackup']) { $rolledBackState.maintenanceBackup = $null }
            Save-State $rolledBackState
            Reset-SafePreparingMaintenance -AllowedStatuses @('restore-preparing')
        }
        throw $primaryError
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        if ($archiveSnapshot -and (Test-Path -LiteralPath $archiveSnapshot)) { Remove-Item -LiteralPath $archiveSnapshot -Force }
        if ($restoreSucceeded -or ($rollbackSucceeded -and -not $LeaveStoppedOnFailure)) {
            if (-not $PreserveMaintenanceState) { Set-WebServiceStartup $true }
            $finalAppService = Get-ServiceOrNull $script:AppServiceName
            if ($null -eq $finalAppService -or $finalAppService.Status -ne 'Running') {
                try { Start-ServiceSafe $script:AppServiceName } catch { Write-Warn "应用恢复启动失败：$($_.Exception.Message)" }
            }
            if ($caddyWasRunning) { try { Start-ServiceSafe $script:CaddyServiceName } catch { Write-Warn "HTTPS 服务恢复启动失败：$($_.Exception.Message)" } }
        } else {
            Stop-ServiceSafe $script:CaddyServiceName
            Stop-ServiceSafe $script:AppServiceName
        }
        }
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
        if ($archiveSnapshot -and (Test-Path -LiteralPath $archiveSnapshot)) { Remove-Item -LiteralPath $archiveSnapshot -Force -ErrorAction SilentlyContinue }
    }
}

function Recover-InterruptedRestore {
    $journal = Get-State
    if (-not $journal.PSObject.Properties['maintenanceStatus'] -or [string]$journal.maintenanceStatus -ne 'restore-in-progress') { return }
    if (-not $journal.PSObject.Properties['maintenanceBackup'] -or [string]::IsNullOrWhiteSpace([string]$journal.maintenanceBackup)) {
        throw '中断恢复日志缺少原始 protection anchor，禁止覆盖当前数据。'
    }
    $anchor = [IO.Path]::GetFullPath([string]$journal.maintenanceBackup)
    Assert-NoReparsePath -Path $anchor -RequireLeaf
    Assert-TrustedAdminOnlyPath -Path $anchor -RequireLeaf
    if (-not $journal.PSObject.Properties['applicationVersion'] -or [string]::IsNullOrWhiteSpace([string]$journal.applicationVersion)) {
        throw '中断恢复日志缺少应用版本，无法校验保护点。'
    }
    Write-Warn '检测到上次业务恢复被断电/异常中断；正在使用原始保护点回到操作前一致状态。'
    try {
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        Start-ServiceSafe $script:PostgresServiceName
        Restore-SystemBackup -Archive $anchor -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion ([string]$journal.applicationVersion) -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
        $journal = Get-State
        $journal.maintenanceStatus = 'restore-preparing'
        $journal.maintenanceBackup = $null
        Save-State $journal
        Reset-SafePreparingMaintenance -AllowedStatuses @('restore-preparing')
        Write-Ok '中断恢复已回到原始保护点，可以重新发起恢复。'
    } catch {
        $recoveryError = $_
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        try {
            $failedState = Get-State
            if (-not $failedState.PSObject.Properties['maintenanceStatus']) { $failedState | Add-Member -NotePropertyName maintenanceStatus -NotePropertyValue 'recovery-required' }
            else { $failedState.maintenanceStatus = 'recovery-required' }
            if (-not $failedState.PSObject.Properties['maintenanceBackup']) { $failedState | Add-Member -NotePropertyName maintenanceBackup -NotePropertyValue $anchor }
            elseif ([string]::IsNullOrWhiteSpace([string]$failedState.maintenanceBackup)) { $failedState.maintenanceBackup = $anchor }
            Save-State $failedState
        } catch { Write-Warn "中断恢复失败状态写入也失败：$($_.Exception.Message)" }
        throw $recoveryError
    }
}

function Assert-UpgradeReleaseTrust([string]$PackageRoot, $Release) {
    $manifest = Join-Path $PackageRoot 'release-files.sha256'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw '升级包缺少 release-files.sha256。' }
    $catalogPath = Join-Path $PackageRoot 'release-catalog.psd1'
    if (-not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) { throw '升级包缺少 release-catalog.psd1。' }
    $catalog = Import-PowerShellDataFile -LiteralPath $catalogPath
    if ([string]$catalog.Product -ne 'ZhiXuSystem' -or [int]$catalog.FormatVersion -ne 1) { throw '升级发布目录产品或格式无效。' }
    foreach ($item in @(
        @('PayloadManifestSha256', (Join-Path $PackageRoot 'payload\checksums.sha256')),
        @('ReleaseJsonSha256', (Join-Path $PackageRoot 'release.json')),
        @('ReleaseFilesManifestSha256', $manifest)
    )) {
        if ((Get-FileHash -LiteralPath $item[1] -Algorithm SHA256).Hash.ToLowerInvariant() -ne ([string]$catalog[$item[0]]).ToLowerInvariant()) { throw "升级发布目录锨点校验失败：$($item[0])" }
    }
    $listed = @{}
    foreach ($line in Get-Content -LiteralPath $manifest -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "升级发布清单格式错误：$line" }
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative.StartsWith('payload\', [StringComparison]::OrdinalIgnoreCase)) { throw "升级发布清单路径无效：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $PackageRoot $relative))
        $prefix = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\') + '\'
        if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "升级发布文件缺失：$relative" }
        if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant() -ne $matches[1].ToLowerInvariant()) { throw "升级发布文件被修改：$relative" }
        $listed[$relative.ToLowerInvariant()] = $true
    }
    $actual = @(Get-ChildItem -LiteralPath $PackageRoot -Recurse -Force -File | Where-Object { $_.FullName -ne $manifest -and $_.FullName -ne (Join-Path $PackageRoot 'release-catalog.psd1') -and -not $_.FullName.StartsWith((Join-Path $PackageRoot 'payload') + '\', [StringComparison]::OrdinalIgnoreCase) })
    if ($actual.Count -ne $listed.Count) { throw '升级包存在未列入发布清单的文件。' }
    foreach ($file in $actual) {
        $relative = $file.FullName.Substring($PackageRoot.Length).TrimStart('\').ToLowerInvariant()
        if (-not $listed.ContainsKey($relative)) { throw "升级包包含未授权发布文件：$relative" }
    }

    $state = Get-State
    $currentPolicy = if ($state.PSObject.Properties['signaturePolicy']) { [string]$state.signaturePolicy } else { 'legacy-unknown' }
    $newPolicy = [string]$Release.signaturePolicy
    $newTier = ([string]$Release.releaseTier).ToLowerInvariant()
    if ($currentPolicy -eq 'authenticode-required' -and $newPolicy -ne 'authenticode-required') { throw '当前是正式签名安装，拒绝降级到未签名/测试升级包。' }
    if ($currentPolicy -eq 'hash-pinned-unsigned-internal' -and $newTier -eq 'test') { throw '当前是家庭公司内部版，拒绝降级到隔离测试包。' }
    $isFormal = $newTier -eq 'formal' -and $newPolicy -eq 'authenticode-required'
    $isInternal = $newTier -eq 'internal' -and $newPolicy -eq 'hash-pinned-unsigned-internal'
    $isTest = $newTier -eq 'test' -and $newPolicy -in @('unsigned-test-only', 'signed-test-only', 'authenticode-present')
    if (-not $isFormal -and -not $isInternal -and -not $isTest) { throw "升级包发布层级与签名策略组合无效：$newTier + $newPolicy" }
    if ($isInternal -and -not $AllowInternalPackage) { throw '家庭公司内部升级包必须由 Internal 版 Manage-System.exe 明确放行。' }
    if ($isTest -and -not $AllowTestPackage) { throw '隔离测试升级包必须明确使用 -AllowTestPackage。' }
    if ($isInternal) {
        if ($env:ZHIXU_LAUNCHER_POLICY -ne 'hash-pinned-unsigned-internal') { throw 'Internal 升级未通过匹配策略的 Manage-System.exe 启动，拒绝继续。' }
        foreach ($relative in @('Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'launcher-policy.txt', 'client\Install-Client.exe', 'client\Remove-Client.exe', 'client\launcher-policy.txt')) {
            if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot $relative) -PathType Leaf)) { throw "内部升级包缺少受哈希绑定的 EXE/策略文件：$relative" }
        }
        foreach ($relative in @('Install-System.cmd', 'Manage-System.cmd', 'client\安装员工访问.cmd', 'client\移除员工访问.cmd', 'publisher.cer', 'publisher.cer.sha256', 'client\publisher.cer', 'client\publisher.cer.sha256')) {
            if (Test-Path -LiteralPath (Join-Path $PackageRoot $relative)) { throw "内部升级包包含不应出现的测试/签名文件：$relative" }
        }
        if ((Get-Content -LiteralPath (Join-Path $PackageRoot 'launcher-policy.txt') -Raw).Trim() -ne 'hash-pinned-unsigned-internal' -or
            (Get-Content -LiteralPath (Join-Path $PackageRoot 'client\launcher-policy.txt') -Raw).Trim() -ne 'hash-pinned-unsigned-internal') { throw '内部升级包的 EXE 固定策略不一致。' }
        Write-Warn '正在使用个人开发者内部升级包：EXE 与随包脚本已做哈希绑定，但没有商业代码签名。'
    } elseif ($isTest) { Write-Warn '已明确放行测试升级包：仅可用于无生产数据的隔离验收机。' }
    if ($newPolicy -in @('authenticode-required', 'signed-test-only', 'authenticode-present')) {
        $publisherPath = Join-Path $PackageRoot 'publisher.cer'
        $publisherHashPath = Join-Path $PackageRoot 'publisher.cer.sha256'
        if (-not (Test-Path -LiteralPath $publisherPath) -or -not (Test-Path -LiteralPath $publisherHashPath)) { throw '签名升级包缺少固定发布证书。' }
        $publisher = New-Object Security.Cryptography.X509Certificates.X509Certificate2($publisherPath)
        try {
            Assert-ValidCodeSigningCertificate $publisher
            $publisherSha = Get-CertificateSha256 $publisher
            if ($publisherSha -ne (Get-Content -LiteralPath $publisherHashPath -Raw).Trim().ToLowerInvariant() -or $publisherSha -ne ([string]$Release.publisherCertificateSha256).ToLowerInvariant()) { throw '升级包发布证书指纹不一致。' }
            if ($state.PSObject.Properties['publisherCertificateSha256'] -and -not [string]::IsNullOrWhiteSpace([string]$state.publisherCertificateSha256) -and $publisherSha -ne ([string]$state.publisherCertificateSha256).ToLowerInvariant()) {
                if (-not $AuthorizePublisherRotation -or $ExpectedNewPublisherSha256 -notmatch '^[0-9a-fA-F]{64}$' -or $publisherSha -ne $ExpectedNewPublisherSha256.ToLowerInvariant()) {
                    throw '升级包不是由当前固定发布证书签名。轮换必须由现有受信运维脚本显式使用 -AuthorizePublisherRotation，并提供独立交接的新证书 SHA-256。'
                }
                if (-not $isFormal) { throw '发布者轮换只允许目标为 Formal 正式包。' }
                Write-Warn "已显式授权发布者轮换：$publisherSha。请把旧/新证书与审批记录归档。"
            }
            foreach ($relative in @('Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1')) { Assert-AuthenticodeFile -Path (Join-Path $PackageRoot $relative) -ExpectedPublisherSha256 $publisherSha }
            if ($isFormal) {
                foreach ($relative in @('Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'client\Install-Client.exe', 'client\Remove-Client.exe')) { Assert-AuthenticodeFile -Path (Join-Path $PackageRoot $relative) -ExpectedPublisherSha256 $publisherSha }
            }
            Assert-AuthenticodeFile -Path $catalogPath -ExpectedPublisherSha256 $publisherSha
        } finally { $publisher.Dispose() }
    } elseif ($newPolicy -eq 'hash-pinned-unsigned-internal') {
        # Internal 已在上方完成精确发行元组、EXE-only 结构和逐文件 SHA-256 校验。
    } elseif ($newPolicy -eq 'unsigned-test-only') { Write-Warn '当前使用未签名测试升级包，不得用于客户正式生产系统。' }
    else { throw "不支持的升级包签名策略：$newPolicy" }
}

function Assert-UpgradePayload([string]$PackageRoot) {
    $releasePath = Join-Path $PackageRoot 'release.json'
    $payloadRoot = Join-Path $PackageRoot 'payload'
    $checksums = Join-Path $payloadRoot 'checksums.sha256'
    foreach ($required in @($releasePath, $checksums, (Join-Path $payloadRoot 'app\server.js'), (Join-Path $payloadRoot 'app\drizzle-postgres\meta\_journal.json'), (Join-Path $payloadRoot 'runtime\node\node.exe'))) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "升级包缺少：$required" }
    }
    $release = Get-Content -LiteralPath $releasePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$release.product -ne 'ZhiXuSystem' -or [int]$release.formatVersion -ne 1) { throw '升级包产品或格式版本不匹配。' }
    if ([string]$release.buildEnvironment -ne 'production' -or [bool]$release.demoMode) { throw '升级包不是固定的 production / DEMO_MODE=false 构建，拒绝升级。' }
    Assert-UpgradeReleaseTrust -PackageRoot $PackageRoot -Release $release
    $count = 0
    $listed = @{}
    foreach ($line in Get-Content -LiteralPath $checksums -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "升级包哈希清单格式错误：$line" }
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative)) { throw "升级包包含危险路径：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $payloadRoot $relative))
        $payloadPrefix = [IO.Path]::GetFullPath($payloadRoot).TrimEnd('\') + '\'
        if (-not $candidate.StartsWith($payloadPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw "升级包路径越界：$relative" }
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "升级包文件缺失：$relative" }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $matches[1].ToLowerInvariant()) { throw "升级包文件校验失败：$relative" }
        $listed[$relative.Replace('\', '/')] = $true
        $count++
    }
    if ($count -lt 5) { throw '升级包哈希清单内容不足。' }
    $actualPayloadFiles = @(Get-ChildItem -LiteralPath $payloadRoot -Recurse -File | Where-Object { $_.FullName -ne $checksums })
    if ($actualPayloadFiles.Count -ne $count) { throw '升级 payload 存在未列入哈希清单的额外文件或重复条目。' }
    foreach ($payloadFile in $actualPayloadFiles) {
        $relativeActual = $payloadFile.FullName.Substring($payloadRoot.Length).TrimStart('\').Replace('\', '/')
        if (-not $listed.ContainsKey($relativeActual)) { throw "升级 payload 存在未授权文件：$relativeActual" }
    }
    $envLeak = Get-ChildItem -LiteralPath (Join-Path $payloadRoot 'app') -Recurse -Force -File | Where-Object { $_.Name -like '.env*' } | Select-Object -First 1
    if ($envLeak) { throw "升级应用包含禁止发布的环境文件：$($envLeak.FullName)" }
    return [pscustomobject]@{
        Release = $release
        Payload = $payloadRoot
        VerifiedFiles = $count
        ManifestSha256 = (Get-FileHash -LiteralPath $checksums -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}

function Copy-TreeForUpgrade([string]$Source, [string]$Destination) {
    if (Test-Path -LiteralPath $Destination) { throw "版本目录已存在，拒绝覆盖：$Destination" }
    New-Item -ItemType Directory -Path $Destination | Out-Null
    Get-ChildItem -LiteralPath $Source -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force }
}

function Set-AppServiceTarget([string]$AppPath, [string]$NodePath) {
    $xmlPath = Join-Path $paths.AppServiceTools 'ZhiXuApp.xml'
    if (-not (Test-Path -LiteralPath $xmlPath)) { throw '应用服务配置不存在，无法切换版本。' }
    [xml]$xml = Get-Content -LiteralPath $xmlPath -Raw -Encoding UTF8
    # PowerShell's XML adapter can coerce a text-only child element to String.
    # Select the XmlElement explicitly before changing InnerText, otherwise a
    # direct property assignment fails on Windows PowerShell 5.1.
    $xml.SelectSingleNode('/service/workingdirectory').InnerText = $AppPath
    $xml.SelectSingleNode('/service/executable').InnerText = $NodePath
    $temporary = Join-Path $paths.AppServiceTools ('.ZhiXuApp.' + [Guid]::NewGuid().ToString('N') + '.xml.tmp')
    $previousXml = Join-Path $paths.AppServiceTools 'ZhiXuApp.xml.previous'
    $settings = New-Object Xml.XmlWriterSettings
    $settings.Encoding = New-Object Text.UTF8Encoding($false)
    $settings.Indent = $true
    $writer = [Xml.XmlWriter]::Create($temporary, $settings)
    try { $xml.Save($writer) } finally { $writer.Dispose() }
    try {
        [xml]$verified = Get-Content -LiteralPath $temporary -Raw -Encoding UTF8
        if ([string]$verified.service.workingdirectory -ne $AppPath -or [string]$verified.service.executable -ne $NodePath) { throw '应用服务临时 XML 回读校验失败。' }
        Set-RestrictedAcl -Path $temporary -ServiceRead @($script:AppServiceName)
        if (Test-Path -LiteralPath $previousXml) { Remove-Item -LiteralPath $previousXml -Force }
        [IO.File]::Replace($temporary, $xmlPath, $previousXml, $true)
        Set-RestrictedAcl -Path $previousXml
        Set-RestrictedAcl -Path $paths.AppServiceTools -ServiceRead @($script:AppServiceName)
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Set-MaintenanceBrokerTarget([string]$ToolsPath, [string]$SignaturePolicy) {
    $xmlPath = Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.xml'
    if (-not (Test-Path -LiteralPath $xmlPath -PathType Leaf)) { throw '维护 Broker 服务配置不存在，无法切换版本。' }
    $nativeLauncher = Test-NativeLauncherPolicy $SignaturePolicy
    $entry = if ($nativeLauncher) { Join-Path $ToolsPath 'Maintenance-Broker.exe' } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    $arguments = if ($nativeLauncher) {
        "-InstallRoot `"$InstallRoot`""
    } else {
        "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $ToolsPath 'Maintenance-Broker.ps1')`" -InstallRoot `"$InstallRoot`""
    }
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "维护 Broker 新入口不存在：$entry" }
    Stop-ServiceSafe $script:MaintenanceBrokerServiceName
    [xml]$xml = Get-Content -LiteralPath $xmlPath -Raw -Encoding UTF8
    $xml.SelectSingleNode('/service/executable').InnerText = $entry
    $xml.SelectSingleNode('/service/arguments').InnerText = $arguments
    $xml.SelectSingleNode('/service/workingdirectory').InnerText = $ToolsPath
    $temporary = Join-Path $paths.MaintenanceBrokerTools ('.ZhiXuMaintenanceBroker.' + [Guid]::NewGuid().ToString('N') + '.xml.tmp')
    $previous = Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.xml.previous'
    $settings = New-Object Xml.XmlWriterSettings
    $settings.Encoding = New-Object Text.UTF8Encoding($false)
    $settings.Indent = $true
    $writer = [Xml.XmlWriter]::Create($temporary, $settings)
    try { $xml.Save($writer) } finally { $writer.Dispose() }
    try {
        [xml]$verified = Get-Content -LiteralPath $temporary -Raw -Encoding UTF8
        if ([string]$verified.service.executable -ne $entry -or [string]$verified.service.arguments -ne $arguments -or [string]$verified.service.workingdirectory -ne $ToolsPath) { throw '维护 Broker 临时 XML 回读校验失败。' }
        Set-RestrictedAcl -Path $temporary
        if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Force }
        [IO.File]::Replace($temporary, $xmlPath, $previous, $true)
        Set-RestrictedAcl -Path $previous
        Set-RestrictedAcl -Path $paths.MaintenanceBrokerTools
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Set-OperationalTasksTarget([string]$ToolsPath, [string]$SignaturePolicy, [string]$ExpectedPublisherSha256) {
    $ToolsPath = [IO.Path]::GetFullPath($ToolsPath).TrimEnd('\')
    if (-not $ToolsPath.StartsWith($paths.Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "运维工具目录越出安装根：$ToolsPath" }
    Assert-NoReparseTree -Path $ToolsPath
    # 保持所有 current/previous 工具入口均可由普通令牌读取 manifest 并触发 UAC，但不可写。
    Set-RestrictedAcl -Path $ToolsPath -UsersRead
    $formal = $SignaturePolicy -eq 'authenticode-required'
    $internal = $SignaturePolicy -eq 'hash-pinned-unsigned-internal'
    $nativeLauncher = Test-NativeLauncherPolicy $SignaturePolicy
    $execute = if ($nativeLauncher) { Join-Path $ToolsPath 'Manage-System.exe' } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    if (-not (Test-Path -LiteralPath $execute -PathType Leaf)) { throw "新运维入口不存在：$execute" }
    if ($internal) {
        $marker = Join-Path $ToolsPath 'launcher-policy.txt'
        if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or (Get-Content -LiteralPath $marker -Raw).Trim() -ne 'hash-pinned-unsigned-internal') { throw 'Internal 运维工具缺少 EXE 哈希绑定策略。' }
        if (-not (Test-Path -LiteralPath (Join-Path $ToolsPath 'Maintenance-Broker.exe') -PathType Leaf)) { throw 'Internal 运维工具缺少 Maintenance-Broker.exe。' }
        foreach ($legacy in @('Manage-System.cmd', 'Maintenance-Broker.cmd')) { if (Test-Path -LiteralPath (Join-Path $ToolsPath $legacy)) { throw "Internal 当前运维目录包含不应出现的 CMD：$legacy" } }
    }
    if ($formal) {
        if ($ExpectedPublisherSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '正式运维入口缺少固定发布证书 SHA-256。' }
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'Manage-System.exe') -ExpectedPublisherSha256 $ExpectedPublisherSha256
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'Manage-System.ps1') -ExpectedPublisherSha256 $ExpectedPublisherSha256
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'Maintenance-Broker.exe') -ExpectedPublisherSha256 $ExpectedPublisherSha256
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'Maintenance-Broker.ps1') -ExpectedPublisherSha256 $ExpectedPublisherSha256
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'lib\Common.ps1') -ExpectedPublisherSha256 $ExpectedPublisherSha256
        Assert-AuthenticodeFile -Path (Join-Path $ToolsPath 'lib\HostsMapping.ps1') -ExpectedPublisherSha256 $ExpectedPublisherSha256
    }
    foreach ($definition in @(
        @($script:BackupTaskName, [datetime]::Today.AddHours(2), 'Backup'),
        @($script:LogCleanupTaskName, [datetime]::Today.AddHours(3).AddMinutes(15), 'Cleanup')
    )) {
        $arguments = if ($nativeLauncher) {
            "-Action $($definition[2]) -InstallRoot `"$InstallRoot`" -NonInteractive"
        } else {
            "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $ToolsPath 'Manage-System.ps1')`" -Action $($definition[2]) -InstallRoot `"$InstallRoot`" -NonInteractive"
        }
        $action = New-ScheduledTaskAction -Execute $execute -Argument $arguments
        $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]$definition[1])
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 12) -MultipleInstances IgnoreNew -StartWhenAvailable
        Register-ScheduledTask -TaskName ([string]$definition[0]) -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        $readBack = Get-ScheduledTask -TaskName ([string]$definition[0])
        $actual = @($readBack.Actions)[0]
        if (@($readBack.Actions).Count -ne 1 -or -not ([IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables([string]$actual.Execute))).Equals([IO.Path]::GetFullPath($execute), [StringComparison]::OrdinalIgnoreCase) -or [string]$actual.Arguments -cne $arguments) {
            throw "运维计划任务目标回读不一致：$($definition[0])"
        }
    }
    Set-MaintenanceBrokerTarget -ToolsPath $ToolsPath -SignaturePolicy $SignaturePolicy
}

function Set-ManagementShortcut([string]$ToolsPath, [string]$SignaturePolicy) {
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    if ([string]::IsNullOrWhiteSpace($desktop) -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { return }
    $target = if (Test-NativeLauncherPolicy $SignaturePolicy) { Join-Path $ToolsPath 'Manage-System.exe' } else { Join-Path $ToolsPath 'Manage-System.cmd' }
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "桌面运维入口不存在：$target" }
    $shortcutPath = Join-Path $desktop '智序系统运维中心.lnk'
    $temporary = Join-Path $desktop ('.智序运维-' + [Guid]::NewGuid().ToString('N') + '.lnk')
    $replacementBackup = Join-Path $desktop ('.智序运维-' + [Guid]::NewGuid().ToString('N') + '.replace-backup')
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($temporary)
        $shortcut.TargetPath = $target
        $shortcut.WorkingDirectory = $ToolsPath
        $shortcut.Description = '智序企业管理系统运维中心'
        $shortcut.Save()
        if (Test-Path -LiteralPath $shortcutPath -PathType Leaf) { [IO.File]::Replace($temporary, $shortcutPath, $replacementBackup, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $shortcutPath }
        $readBack = $shell.CreateShortcut($shortcutPath)
        if (-not ([IO.Path]::GetFullPath([string]$readBack.TargetPath)).Equals([IO.Path]::GetFullPath($target), [StringComparison]::OrdinalIgnoreCase) -or
            -not ([IO.Path]::GetFullPath([string]$readBack.WorkingDirectory)).Equals([IO.Path]::GetFullPath($ToolsPath), [StringComparison]::OrdinalIgnoreCase)) {
            throw '公共桌面运维快捷方式回读不一致。'
        }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
        if (Test-Path -LiteralPath $replacementBackup) { Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue }
        if ($shell) { [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null }
    }
}

function Update-ClientTemplateFromPackage([string]$PackageRoot, [string]$SignaturePolicy) {
    $source = Join-Path $PackageRoot 'client'
    $staticNames = @('Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1')
    if ($SignaturePolicy -in @('authenticode-required', 'signed-test-only', 'authenticode-present')) { $staticNames += @('publisher.cer', 'publisher.cer.sha256') }
    if (Test-NativeLauncherPolicy $SignaturePolicy) { $staticNames += @('Install-Client.exe', 'Remove-Client.exe', 'launcher-policy.txt') }
    else { $staticNames += @('安装员工访问.cmd', '移除员工访问.cmd') }
    foreach ($name in @('Install-Client.exe', 'Remove-Client.exe', 'launcher-policy.txt', '安装员工访问.cmd', '移除员工访问.cmd', 'publisher.cer', 'publisher.cer.sha256')) {
        $old = Join-Path $paths.Client $name
        if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force }
    }
    foreach ($name in $staticNames) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination (Join-Path $paths.Client $name) -Force }
    [IO.File]::WriteAllText((Join-Path $paths.Client 'signature-policy.txt'), $SignaturePolicy, (New-Object Text.UTF8Encoding($false)))
    Set-RestrictedAcl -Path $paths.Client -UsersRead
    [void](Refresh-ClientPackHostnameMapping)
}

function Invoke-SchemaInitializationProbe {
    $state = Get-State
    $body = @{ identifier = ('__upgrade_probe_' + [Guid]::NewGuid().ToString('N')); password = 'Invalid-Probe-Only-2026!'; remember = $false } | ConvertTo-Json
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3000/api/auth/login' -Method Post -ContentType 'application/json' -Headers @{ Origin = "https://$($state.serverAddress)" } -Body $body -TimeoutSec 45
        throw "升级初始化探针返回了意外状态：$($response.StatusCode)"
    } catch {
        $status = $null
        if ($_.Exception.Response) { try { $status = [int]$_.Exception.Response.StatusCode } catch { } }
        if ($status -eq 401) { return }
        throw "升级后的数据库结构初始化失败：$($_.Exception.Message)"
    }
}

function Recover-InterruptedUpgrade {
    $journal = Get-State
    if (-not $journal.PSObject.Properties['maintenanceStatus'] -or [string]$journal.maintenanceStatus -ne 'upgrade-in-progress') { return }
    foreach ($required in @('currentAppPath', 'currentNodePath', 'applicationVersion', 'maintenanceBackup')) {
        if (-not $journal.PSObject.Properties[$required] -or [string]::IsNullOrWhiteSpace([string]$journal.$required)) { throw "中断升级日志缺少 $required，无法自动回到保护点。" }
    }
    $backup = [IO.Path]::GetFullPath([string]$journal.maintenanceBackup)
    Assert-NoReparsePath -Path $backup -RequireLeaf
    Assert-TrustedAdminOnlyPath -Path $backup -RequireLeaf
    foreach ($path in @([string]$journal.currentAppPath, [string]$journal.currentNodePath)) {
        $full = [IO.Path]::GetFullPath($path)
        if (-not $full.StartsWith($paths.Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $full)) { throw "中断升级记录的旧版本路径无效：$path" }
    }
    Write-Warn '检测到上次升级在断电/异常中中断；先自动切回持久化旧版本并恢复升级前保护点。'
    Set-WebServiceStartup $false
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    Start-ServiceSafe $script:PostgresServiceName
    Set-AppServiceTarget -AppPath ([string]$journal.currentAppPath) -NodePath ([string]$journal.currentNodePath)
    Restore-SystemBackup -Archive $backup -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion ([string]$journal.applicationVersion) -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
    $recoveryTools = if ($journal.PSObject.Properties['maintenancePreviousToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.maintenancePreviousToolsPath)) { [string]$journal.maintenancePreviousToolsPath } elseif ($journal.PSObject.Properties['currentToolsPath']) { [string]$journal.currentToolsPath } else { $paths.Tools }
    if ($journal.PSObject.Properties['maintenanceClientBackupPath'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.maintenanceClientBackupPath) -and (Test-Path -LiteralPath ([string]$journal.maintenanceClientBackupPath))) {
        if (Test-Path -LiteralPath $paths.Client) { Remove-Item -LiteralPath $paths.Client -Recurse -Force }
        Copy-Item -LiteralPath ([string]$journal.maintenanceClientBackupPath) -Destination $paths.Client -Recurse
        Set-RestrictedAcl -Path $paths.Client -UsersRead
    }
    $recoveryPolicy = if ($journal.PSObject.Properties['signaturePolicy']) { [string]$journal.signaturePolicy } else { 'unsigned-test-only' }
    Set-OperationalTasksTarget -ToolsPath $recoveryTools -SignaturePolicy $recoveryPolicy -ExpectedPublisherSha256 ([string]$journal.publisherCertificateSha256)
    Set-ManagementShortcut -ToolsPath $recoveryTools -SignaturePolicy $recoveryPolicy
    $journal = Get-State
    $journal.maintenanceStatus = 'upgrade-preparing'
    $journal.maintenanceBackup = $null
    Save-State $journal
    Set-WebServiceStartup $true
    Start-ServiceSafe $script:PostgresServiceName
    Start-ServiceSafe $script:AppServiceName
    Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    Reset-SafePreparingMaintenance -AllowedStatuses @('upgrade-preparing')
    Write-Ok '中断升级已回到原版本保护点，可以重新开始升级。'
}

function Recover-FailedUpgrade {
    $state = Get-State
    $status = if ($state.PSObject.Properties['maintenanceStatus']) { [string]$state.maintenanceStatus } else { '' }
    if ($status -eq 'upgrade-in-progress') {
        Recover-InterruptedUpgrade
        return
    }
    if ($status -ne 'recovery-required') {
        throw "当前不是可恢复的失败升级状态：$status"
    }
    if (-not $state.PSObject.Properties['maintenanceBackup'] -or [string]::IsNullOrWhiteSpace([string]$state.maintenanceBackup)) {
        throw '失败升级缺少受保护的升级前备份，拒绝猜测性启动服务。'
    }

    $backup = [IO.Path]::GetFullPath([string]$state.maintenanceBackup)
    Assert-NoReparsePath -Path $backup -RequireLeaf
    Assert-TrustedAdminOnlyPath -Path $backup -RequireLeaf
    $appPath = if ($state.PSObject.Properties['currentAppPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.currentAppPath)) { [IO.Path]::GetFullPath([string]$state.currentAppPath) } else { $paths.App }
    $nodePath = if ($state.PSObject.Properties['currentNodePath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.currentNodePath)) { [IO.Path]::GetFullPath([string]$state.currentNodePath) } else { Join-Path (Join-Path $paths.Runtime 'node') 'node.exe' }
    $rootPrefix = $paths.Root.TrimEnd('\') + '\'
    if (-not $appPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $appPath -PathType Container)) { throw "失败升级记录的当前应用路径无效：$appPath" }
    if (-not $nodePath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw "失败升级记录的当前 Node 路径无效：$nodePath" }
    Assert-NoReparseTree -Path $appPath
    Assert-NoReparsePath -Path $nodePath -RequireLeaf
    $toolsPath = if ($state.PSObject.Properties['currentToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.currentToolsPath)) { [IO.Path]::GetFullPath([string]$state.currentToolsPath) } else { $paths.Tools }
    if (-not $toolsPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $toolsPath -PathType Container)) { throw "失败升级记录的当前运维工具路径无效：$toolsPath" }
    $signaturePolicy = if ($state.PSObject.Properties['signaturePolicy']) { [string]$state.signaturePolicy } else { 'unsigned-test-only' }
    $publisherSha256 = if ($state.PSObject.Properties['publisherCertificateSha256']) { [string]$state.publisherCertificateSha256 } else { '' }
    $caddyWasRunning = if ($state.PSObject.Properties['maintenanceCaddyWasRunning']) { [bool]$state.maintenanceCaddyWasRunning } else { $true }

    # The durable upgrade backup is the only authority for this recovery.  Keep an
    # in-progress journal before touching services so a power failure re-enters the
    # existing Recover-InterruptedUpgrade path rather than starting mixed code/data.
    $state.maintenanceStatus = 'upgrade-in-progress'
    $state.maintenanceBackup = $backup
    $state.maintenanceCaddyWasRunning = $caddyWasRunning
    Save-State $state
    try {
        Write-Step '从升级前保护点恢复失败的离线升级'
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:MaintenanceBrokerServiceName
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        Start-ServiceSafe $script:PostgresServiceName
        Set-AppServiceTarget -AppPath $appPath -NodePath $nodePath
        Restore-SystemBackup -Archive $backup -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion ([string]$state.applicationVersion) -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
        Set-OperationalTasksTarget -ToolsPath $toolsPath -SignaturePolicy $signaturePolicy -ExpectedPublisherSha256 $publisherSha256
        Set-ManagementShortcut -ToolsPath $toolsPath -SignaturePolicy $signaturePolicy
        $recovered = Get-State
        $recovered.maintenanceStatus = 'upgrade-preparing'
        $recovered.maintenanceBackup = $null
        $recovered.maintenanceCaddyWasRunning = $caddyWasRunning
        Save-State $recovered
        Reset-SafePreparingMaintenance -AllowedStatuses @('upgrade-preparing')
        Write-Ok '失败升级已恢复到升级前的受保护状态。'
    } catch {
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        throw
    }
}

function Install-OfflineUpgrade([string]$PackageDirectory) {
    if ([string]::IsNullOrWhiteSpace($PackageDirectory)) { throw '升级必须指定 -UpgradePackage 离线交付目录。' }
    Recover-InterruptedUpgrade
    Recover-SafePreparingMaintenance -ExpectedStatus 'upgrade-preparing'
    Assert-NoRecoveryRequired
    $sourcePackageRoot = [IO.Path]::GetFullPath($PackageDirectory)
    if (-not (Test-Path -LiteralPath $sourcePackageRoot -PathType Container)) { throw "升级包目录不存在：$sourcePackageRoot" }
    if (((Get-Item -LiteralPath $sourcePackageRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        (Get-ChildItem -LiteralPath $sourcePackageRoot -Recurse -Force | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 } | Select-Object -First 1)) { throw '升级包包含 reparse point/符号链接。' }
    $sourceBytes = Get-DirectorySize $sourcePackageRoot
    Assert-MinimumFreeSpace -Path $paths.Root -RequiredBytes ([Math]::Max([Int64](4GB), [Int64]($sourceBytes * 2 + 2GB))) -Operation '升级包受限本地快照'
    Get-ChildItem -LiteralPath $paths.Tools -Directory -Filter '.upgrade-source-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    $upgradeSourceStage = Join-Path $paths.Tools ('.upgrade-source-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $upgradeSourceStage | Out-Null
    try {
        Get-ChildItem -LiteralPath $sourcePackageRoot -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $upgradeSourceStage -Recurse -Force }
        Assert-NoReparseTree -Path $upgradeSourceStage
        Write-Step '在受限本地快照中校验离线升级包与发布信息'
        $packageRoot = $upgradeSourceStage
        $verified = Assert-UpgradePayload $packageRoot
    } catch {
        Remove-Item -LiteralPath $upgradeSourceStage -Recurse -Force -ErrorAction SilentlyContinue
        throw
    }
    $state = Get-State
    $oldState = ($state | ConvertTo-Json -Depth 10 | ConvertFrom-Json)
    $oldVersion = [string]$oldState.applicationVersion
    $newVersion = [string]$verified.Release.applicationVersion
    if ([string]::IsNullOrWhiteSpace($newVersion)) { throw '升级包未声明 applicationVersion。' }
    if ($newVersion -eq [string]$state.applicationVersion -and -not $Force) { throw "当前已经是版本 $newVersion；如确需重装同版本，请明确使用 -Force。" }
    $safeVersion = ($newVersion -replace '[^a-zA-Z0-9._-]', '_')
    $versionRoot = Join-Path $paths.Versions ($safeVersion + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N'))
    $newApp = Join-Path $versionRoot 'app'
    $newNodeRoot = Join-Path $versionRoot 'node'
    $newNode = Join-Path $newNodeRoot 'node.exe'
    $newTools = Join-Path $versionRoot 'tools'
    $clientBeforeUpgrade = Join-Path $versionRoot 'client-before-upgrade'
    $oldTools = if ($state.PSObject.Properties['currentToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.currentToolsPath)) { [string]$state.currentToolsPath } else { $paths.Tools }
    $upgradeBytes = Get-DirectorySize $verified.Payload
    $dataBytes = (Get-DirectorySize $paths.DbData) + (Get-DirectorySize $paths.Storage)
    Assert-MinimumFreeSpace -Path $paths.Root -RequiredBytes ([Math]::Max([Int64](8GB), [Int64]($upgradeBytes * 2 + $dataBytes + 3GB))) -Operation '离线升级、保护性备份与回滚'

    $caddyService = Get-ServiceOrNull $script:CaddyServiceName
    $caddyWasRunningBeforeUpgrade = $null -ne $caddyService -and $caddyService.Status -eq 'Running'
    $oldApp = [string]$state.currentAppPath
    if ([string]::IsNullOrWhiteSpace($oldApp)) { $oldApp = $paths.App }
    $oldNode = [string]$state.currentNodePath
    if ([string]::IsNullOrWhiteSpace($oldNode)) { $oldNode = Join-Path (Join-Path $paths.Runtime 'node') 'node.exe' }
    foreach ($property in @('maintenanceStatus', 'maintenanceStartedAt', 'maintenanceBackup', 'maintenanceCaddyWasRunning', 'maintenancePreviousToolsPath', 'maintenanceClientBackupPath', 'maintenanceVersionRootPath')) {
        if (-not $state.PSObject.Properties[$property]) { $state | Add-Member -NotePropertyName $property -NotePropertyValue $null }
    }
    $state.maintenanceStatus = 'upgrade-preparing'
    $state.maintenanceStartedAt = (Get-Date).ToUniversalTime().ToString('o')
    $state.maintenanceBackup = $null
    $state.maintenanceCaddyWasRunning = $caddyWasRunningBeforeUpgrade
    $state.maintenancePreviousToolsPath = $oldTools
    $state.maintenanceClientBackupPath = $clientBeforeUpgrade
    $state.maintenanceVersionRootPath = $versionRoot
    try { Save-State $state }
    catch {
        Remove-Item -LiteralPath $upgradeSourceStage -Recurse -Force -ErrorAction SilentlyContinue
        throw
    }

    $upgradeBackup = $null
    try {
        # 两阶段 journal：preparing 先于 demand；只有保护点与回滚材料齐备后才提交 in-progress。
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:MaintenanceBrokerServiceName
        Stop-ServiceSafe $script:CaddyServiceName
        Write-Step '创建升级前业务保护备份（HTTPS 已隔离）'
        $upgradeBackup = New-SystemBackup -RequestedPath $null -Quiet -AllowMaintenance
        New-RestrictedDirectory -Path $versionRoot | Out-Null
        if (Test-Path -LiteralPath $paths.Client) {
            Copy-Item -LiteralPath $paths.Client -Destination $clientBeforeUpgrade -Recurse -Force
            Set-RestrictedAcl -Path $clientBeforeUpgrade
        }
        $state.maintenanceStatus = 'upgrade-in-progress'
        $state.maintenanceBackup = $upgradeBackup
        Save-State $state
    }
    catch {
        $preparationError = $_
        try {
            Reset-BeforeMutationFailure -InProgressStatus 'upgrade-in-progress' -PreparingStatus 'upgrade-preparing'
        } catch { Write-Warn "升级尚未切换代码或数据，但原服务自动恢复失败：$($_.Exception.Message)" }
        if (Test-Path -LiteralPath $versionRoot) { Remove-Item -LiteralPath $versionRoot -Recurse -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $upgradeSourceStage -Recurse -Force -ErrorAction SilentlyContinue
        throw $preparationError
    }
    try {
        Write-Step "部署版本 $newVersion（保留当前版本，不覆盖）"
        Copy-TreeForUpgrade -Source (Join-Path $verified.Payload 'app') -Destination $newApp
        Copy-TreeForUpgrade -Source (Join-Path $verified.Payload 'runtime\node') -Destination $newNodeRoot
        New-Item -ItemType Directory -Path $newTools | Out-Null
        Copy-Item -LiteralPath (Join-Path $packageRoot 'Manage-System.ps1') -Destination $newTools
        Copy-Item -LiteralPath (Join-Path $packageRoot 'Maintenance-Broker.ps1') -Destination $newTools
        Copy-Item -LiteralPath (Join-Path $packageRoot 'lib') -Destination $newTools -Recurse
        if (Test-NativeLauncherPolicy ([string]$verified.Release.signaturePolicy)) {
            Copy-Item -LiteralPath (Join-Path $packageRoot 'Manage-System.exe') -Destination $newTools
            Copy-Item -LiteralPath (Join-Path $packageRoot 'Maintenance-Broker.exe') -Destination $newTools
            if ([string]$verified.Release.signaturePolicy -eq 'hash-pinned-unsigned-internal') {
                Copy-Item -LiteralPath (Join-Path $packageRoot 'launcher-policy.txt') -Destination $newTools
            }
        }
        else { Copy-Item -LiteralPath (Join-Path $packageRoot 'Manage-System.cmd') -Destination $newTools }
        Set-RestrictedAcl -Path $versionRoot -ServiceRead @($script:AppServiceName)
        # 普通令牌必须能读取 EXE manifest 才能触发 UAC；目录仍不可被普通用户写入。
        Set-RestrictedAcl -Path $newTools -UsersRead
        & $newNode '--version' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '新版本 Node.js 无法运行。' }

        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        Set-AppServiceTarget -AppPath $newApp -NodePath $newNode
        Start-ServiceSafe $script:AppServiceName
        Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
        Invoke-SchemaInitializationProbe
        Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 30 | Out-Null
        Update-ClientTemplateFromPackage -PackageRoot $packageRoot -SignaturePolicy ([string]$verified.Release.signaturePolicy)
        Set-OperationalTasksTarget -ToolsPath $newTools -SignaturePolicy ([string]$verified.Release.signaturePolicy) -ExpectedPublisherSha256 ([string]$verified.Release.publisherCertificateSha256)
        Set-ManagementShortcut -ToolsPath $newTools -SignaturePolicy ([string]$verified.Release.signaturePolicy)
        foreach ($property in @('previousAppPath', 'previousNodePath', 'previousToolsPath', 'previousClientTemplatePath', 'previousApplicationVersion', 'previousPayloadManifestSha256', 'previousReleaseTier', 'previousSignaturePolicy', 'previousPublisherCertificateSha256', 'lastUpgradeBackup', 'currentAppPath', 'currentNodePath', 'currentToolsPath', 'applicationVersion', 'lastUpgradedAt', 'payloadManifestSha256', 'releaseTier', 'signaturePolicy', 'publisherCertificateSha256')) {
            if (-not $state.PSObject.Properties[$property]) { $state | Add-Member -NotePropertyName $property -NotePropertyValue $null }
        }
        $state.previousAppPath = $oldApp
        $state.previousNodePath = $oldNode
        $state.previousToolsPath = $oldTools
        $state.previousClientTemplatePath = $clientBeforeUpgrade
        $state.previousApplicationVersion = $oldVersion
        $state.previousPayloadManifestSha256 = [string]$state.payloadManifestSha256
        $state.previousReleaseTier = if ($state.PSObject.Properties['releaseTier']) { [string]$state.releaseTier } elseif ([string]$state.signaturePolicy -eq 'authenticode-required') { 'formal' } elseif ([string]$state.signaturePolicy -eq 'hash-pinned-unsigned-internal') { 'internal' } else { 'test' }
        $state.previousSignaturePolicy = [string]$state.signaturePolicy
        $state.previousPublisherCertificateSha256 = [string]$state.publisherCertificateSha256
        $state.lastUpgradeBackup = $upgradeBackup
        $state.currentAppPath = $newApp
        $state.currentNodePath = $newNode
        $state.currentToolsPath = $newTools
        $state.applicationVersion = $newVersion
        $state.payloadManifestSha256 = [string]$verified.ManifestSha256
        $state.releaseTier = [string]$verified.Release.releaseTier
        $state.signaturePolicy = [string]$verified.Release.signaturePolicy
        $state.publisherCertificateSha256 = [string]$verified.Release.publisherCertificateSha256
        $state.lastUpgradedAt = (Get-Date).ToUniversalTime().ToString('o')
        $state.maintenanceStatus = 'upgrade-preparing'
        $state.maintenanceBackup = $null
        Save-State $state
        Reset-SafePreparingMaintenance -AllowedStatuses @('upgrade-preparing')
        Remove-Item -LiteralPath $upgradeSourceStage -Recurse -Force -ErrorAction SilentlyContinue
        Write-Ok "已升级到 $newVersion，并保留上一版本和升级前备份"
    } catch {
        $upgradeError = $_
        Write-Warn "升级失败：$($upgradeError.Exception.Message)。正在恢复上一版本和升级前数据。"
        try {
            Stop-ServiceSafe $script:AppServiceName
            Set-AppServiceTarget -AppPath $oldApp -NodePath $oldNode
            Restore-SystemBackup -Archive $upgradeBackup -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion $oldVersion -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
            if (Test-Path -LiteralPath $clientBeforeUpgrade) {
                if (Test-Path -LiteralPath $paths.Client) { Remove-Item -LiteralPath $paths.Client -Recurse -Force }
                Copy-Item -LiteralPath $clientBeforeUpgrade -Destination $paths.Client -Recurse
                Set-RestrictedAcl -Path $paths.Client -UsersRead
            }
            Set-OperationalTasksTarget -ToolsPath $oldTools -SignaturePolicy ([string]$oldState.signaturePolicy) -ExpectedPublisherSha256 ([string]$oldState.publisherCertificateSha256)
            Set-ManagementShortcut -ToolsPath $oldTools -SignaturePolicy ([string]$oldState.signaturePolicy)
            $state = $oldState
            foreach ($property in @('maintenanceStatus', 'maintenanceStartedAt', 'maintenanceBackup', 'maintenanceCaddyWasRunning')) {
                if (-not $state.PSObject.Properties[$property]) { $state | Add-Member -NotePropertyName $property -NotePropertyValue $null }
            }
            $state.maintenanceStatus = 'upgrade-preparing'
            $state.maintenanceBackup = $null
            $state.maintenanceCaddyWasRunning = $caddyWasRunningBeforeUpgrade
            Save-State $state
            Reset-SafePreparingMaintenance -AllowedStatuses @('upgrade-preparing')
            Write-Warn '上一应用版本、数据库和附件已恢复。失败的新版本目录被保留用于诊断。'
        } catch {
            Stop-ServiceSafe $script:CaddyServiceName
            Stop-ServiceSafe $script:AppServiceName
            $state.maintenanceStatus = 'recovery-required'
            $state.maintenanceBackup = $upgradeBackup
            Save-State $state
            Write-Warn "自动回滚失败：$($_.Exception.Message)。为防止代码、数据库与附件不一致，系统已停止。升级前备份：$upgradeBackup" 
        }
        Remove-Item -LiteralPath $upgradeSourceStage -Recurse -Force -ErrorAction SilentlyContinue
        throw $upgradeError
    }
}

function Recover-InterruptedRollback {
    $journal = Get-State
    if (-not $journal.PSObject.Properties['maintenanceStatus'] -or [string]$journal.maintenanceStatus -ne 'rollback-in-progress') { return }
    foreach ($required in @('previousAppPath', 'previousNodePath', 'previousApplicationVersion', 'lastUpgradeBackup')) {
        if (-not $journal.PSObject.Properties[$required] -or [string]::IsNullOrWhiteSpace([string]$journal.$required)) {
            throw "中断回退日志缺少 $required，无法安全完成已确认的回退。"
        }
    }
    $rollbackPolicy = if ($journal.PSObject.Properties['previousSignaturePolicy'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.previousSignaturePolicy)) { [string]$journal.previousSignaturePolicy } else { [string]$journal.signaturePolicy }
    if ([string]$journal.signaturePolicy -eq 'authenticode-required' -and $rollbackPolicy -ne 'authenticode-required') {
        throw '当前已升级为正式签名版，拒绝通过中断回退降级到未签名 Internal/Test 版本。'
    }
    if ([string]$journal.signaturePolicy -eq 'hash-pinned-unsigned-internal' -and $rollbackPolicy -notin @('hash-pinned-unsigned-internal', 'authenticode-required')) {
        throw '当前已升级为家庭公司 Internal 版，拒绝通过中断回退降级到隔离测试版本。'
    }
    $anchor = [IO.Path]::GetFullPath([string]$journal.lastUpgradeBackup)
    Assert-NoReparsePath -Path $anchor -RequireLeaf
    Assert-TrustedAdminOnlyPath -Path $anchor -RequireLeaf
    foreach ($previousPath in @([string]$journal.previousAppPath, [string]$journal.previousNodePath)) {
        $fullPrevious = [IO.Path]::GetFullPath($previousPath)
        if (-not $fullPrevious.StartsWith($paths.Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $fullPrevious)) {
            throw "中断回退记录的上一版本路径无效：$previousPath"
        }
        Assert-NoReparsePath -Path $fullPrevious
    }
    $rollbackTools = if ($journal.PSObject.Properties['previousToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.previousToolsPath)) { [string]$journal.previousToolsPath } else { $paths.Tools }
    $rollbackPublisher = if ($journal.PSObject.Properties['previousPublisherCertificateSha256'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.previousPublisherCertificateSha256)) { [string]$journal.previousPublisherCertificateSha256 } else { [string]$journal.publisherCertificateSha256 }

    Write-Warn '检测到上一版本回退被断电/异常中断；正在从固定升级保护点完成已确认的回退。'
    try {
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        Start-ServiceSafe $script:PostgresServiceName
        Set-AppServiceTarget -AppPath ([string]$journal.previousAppPath) -NodePath ([string]$journal.previousNodePath)
        Restore-SystemBackup -Archive $anchor -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion ([string]$journal.previousApplicationVersion) -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
        Invoke-SchemaInitializationProbe
        if ($journal.PSObject.Properties['previousClientTemplatePath'] -and -not [string]::IsNullOrWhiteSpace([string]$journal.previousClientTemplatePath)) {
            $previousClient = [IO.Path]::GetFullPath([string]$journal.previousClientTemplatePath)
            if (-not $previousClient.StartsWith($paths.Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '上一员工访问包路径越出安装根。' }
            Assert-NoReparseTree -Path $previousClient
            Assert-TrustedAdminOnlyPath -Path $previousClient -RequireContainer
            if (Test-Path -LiteralPath $paths.Client) { Remove-Item -LiteralPath $paths.Client -Recurse -Force }
            Copy-Item -LiteralPath $previousClient -Destination $paths.Client -Recurse
            Set-RestrictedAcl -Path $paths.Client -UsersRead
        }
        Set-OperationalTasksTarget -ToolsPath $rollbackTools -SignaturePolicy $rollbackPolicy -ExpectedPublisherSha256 $rollbackPublisher
        Set-ManagementShortcut -ToolsPath $rollbackTools -SignaturePolicy $rollbackPolicy

        $journal.currentAppPath = [string]$journal.previousAppPath
        $journal.currentNodePath = [string]$journal.previousNodePath
        if (-not $journal.PSObject.Properties['currentToolsPath']) { $journal | Add-Member -NotePropertyName currentToolsPath -NotePropertyValue $rollbackTools }
        else { $journal.currentToolsPath = $rollbackTools }
        $journal.applicationVersion = [string]$journal.previousApplicationVersion
        if ($journal.PSObject.Properties['previousPayloadManifestSha256']) { $journal.payloadManifestSha256 = [string]$journal.previousPayloadManifestSha256 }
        if ($journal.PSObject.Properties['previousReleaseTier']) { $journal.releaseTier = [string]$journal.previousReleaseTier }
        if ($journal.PSObject.Properties['previousSignaturePolicy']) { $journal.signaturePolicy = [string]$journal.previousSignaturePolicy }
        if ($journal.PSObject.Properties['previousPublisherCertificateSha256']) { $journal.publisherCertificateSha256 = [string]$journal.previousPublisherCertificateSha256 }
        foreach ($property in @('previousAppPath', 'previousNodePath', 'previousToolsPath', 'previousClientTemplatePath', 'previousApplicationVersion', 'previousPayloadManifestSha256', 'previousReleaseTier', 'previousSignaturePolicy', 'previousPublisherCertificateSha256', 'lastUpgradeBackup')) {
            if ($journal.PSObject.Properties[$property]) { $journal.$property = $null }
        }
        $journal.maintenanceStatus = 'rollback-preparing'
        $journal.maintenanceBackup = $null
        Save-State $journal
        Reset-SafePreparingMaintenance -AllowedStatuses @('rollback-preparing')
        Write-Ok '中断回退已完成，应用、数据、员工包和运维入口均已回到上一版本。'
    } catch {
        $recoveryError = $_
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        try {
            $failedState = Get-State
            if (-not $failedState.PSObject.Properties['maintenanceStatus']) { $failedState | Add-Member -NotePropertyName maintenanceStatus -NotePropertyValue 'recovery-required' }
            else { $failedState.maintenanceStatus = 'recovery-required' }
            if (-not $failedState.PSObject.Properties['maintenanceBackup']) { $failedState | Add-Member -NotePropertyName maintenanceBackup -NotePropertyValue $anchor }
            else { $failedState.maintenanceBackup = $anchor }
            Save-State $failedState
        } catch { Write-Warn "中断回退失败状态写入也失败：$($_.Exception.Message)" }
        throw $recoveryError
    }
}

function Rollback-PreviousVersion {
    $entryState = Get-State
    if ($entryState.PSObject.Properties['maintenanceStatus'] -and [string]$entryState.maintenanceStatus -eq 'rollback-in-progress') {
        Recover-InterruptedRollback
        return
    }
    Recover-SafePreparingMaintenance -ExpectedStatus 'rollback-preparing'
    Assert-NoRecoveryRequired
    $state = Get-State
    if (-not $state.PSObject.Properties['previousAppPath'] -or -not $state.PSObject.Properties['lastUpgradeBackup'] -or
        [string]::IsNullOrWhiteSpace([string]$state.previousAppPath) -or [string]::IsNullOrWhiteSpace([string]$state.lastUpgradeBackup)) {
        throw '没有可恢复的上一版本或升级前备份。'
    }
    $rollbackPolicy = if ($state.PSObject.Properties['previousSignaturePolicy'] -and -not [string]::IsNullOrWhiteSpace([string]$state.previousSignaturePolicy)) { [string]$state.previousSignaturePolicy } else { [string]$state.signaturePolicy }
    if ([string]$state.signaturePolicy -eq 'authenticode-required' -and $rollbackPolicy -ne 'authenticode-required') {
        throw '当前已升级为正式签名版，拒绝回退降级到未签名 Internal/Test 版本。'
    }
    if ([string]$state.signaturePolicy -eq 'hash-pinned-unsigned-internal' -and $rollbackPolicy -notin @('hash-pinned-unsigned-internal', 'authenticode-required')) {
        throw '当前已升级为家庭公司 Internal 版，拒绝回退降级到隔离测试版本。'
    }
    if (-not $Force) {
        if ($NonInteractive) { throw '非交互回滚必须同时使用 -Force。' }
        $answer = Read-Host "将恢复应用 $($state.previousApplicationVersion) 及升级前数据库/附件。请输入 ROLLBACK 继续"
        if ($answer -cne 'ROLLBACK') { Write-Host '已取消。'; return }
    }
    $rollbackArchive = [IO.Path]::GetFullPath([string]$state.lastUpgradeBackup)
    Assert-NoReparsePath -Path $rollbackArchive -RequireLeaf
    Assert-TrustedAdminOnlyPath -Path $rollbackArchive -RequireLeaf
    foreach ($previousPath in @([string]$state.previousAppPath, [string]$state.previousNodePath)) {
        $fullPrevious = [IO.Path]::GetFullPath($previousPath)
        if (-not $fullPrevious.StartsWith($paths.Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $fullPrevious)) { throw "上一版本路径不存在或越出安装根：$previousPath" }
        Assert-NoReparsePath -Path $fullPrevious
    }
    $preflightStage = Join-Path $paths.Backups ('.rollback-preflight-' + [Guid]::NewGuid().ToString('N'))
    try {
        $preflightZip = Assert-ZipSafe -Archive $rollbackArchive -Destination $preflightStage
        Assert-MinimumFreeSpace -Path $paths.Backups -RequiredBytes ([Math]::Max([Int64](2GB), [Int64]($preflightZip.UncompressedBytes + 1GB))) -Operation '上一版本回滚预检'
        New-RestrictedDirectory -Path $preflightStage | Out-Null
        Expand-Archive -LiteralPath $rollbackArchive -DestinationPath $preflightStage -Force
        $preflightVerified = Assert-ExpandedBackup -Stage $preflightStage -Configuration (Get-Configuration)
        if ([string]$preflightVerified.Manifest.applicationVersion -ne [string]$state.previousApplicationVersion) { throw '回滚锚点业务版本与 previousApplicationVersion 不一致。' }
    } finally { if (Test-Path -LiteralPath $preflightStage) { Remove-Item -LiteralPath $preflightStage -Recurse -Force } }
    Start-ServiceSafe $script:PostgresServiceName
    $currentApp = [string]$state.currentAppPath
    $currentNode = [string]$state.currentNodePath
    $currentTools = if ($state.PSObject.Properties['currentToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.currentToolsPath)) { [string]$state.currentToolsPath } else { $paths.Tools }
    $rollbackTools = if ($state.PSObject.Properties['previousToolsPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.previousToolsPath)) { [string]$state.previousToolsPath } else { $paths.Tools }
    $currentPolicy = [string]$state.signaturePolicy
    $currentPublisher = [string]$state.publisherCertificateSha256
    $caddyService = Get-ServiceOrNull $script:CaddyServiceName
    $caddyWasRunningBeforeRollback = $null -ne $caddyService -and $caddyService.Status -eq 'Running'
    foreach ($property in @('maintenanceStatus', 'maintenanceStartedAt', 'maintenanceBackup', 'maintenanceCaddyWasRunning')) { if (-not $state.PSObject.Properties[$property]) { $state | Add-Member -NotePropertyName $property -NotePropertyValue $null } }
    $state.maintenanceStatus = 'rollback-preparing'
    $state.maintenanceStartedAt = (Get-Date).ToUniversalTime().ToString('o')
    $state.maintenanceBackup = $null
    $state.maintenanceCaddyWasRunning = $caddyWasRunningBeforeRollback
    Save-State $state
    try {
        Set-WebServiceStartup $false
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        $state.maintenanceStatus = 'rollback-in-progress'
        $state.maintenanceBackup = [string]$state.lastUpgradeBackup
        Save-State $state
    } catch {
        $preparationError = $_
        try { Reset-BeforeMutationFailure -InProgressStatus 'rollback-in-progress' -PreparingStatus 'rollback-preparing' }
        catch { Write-Warn "回退尚未修改代码或数据，但原服务自动恢复失败：$($_.Exception.Message)" }
        throw $preparationError
    }
    try {
        Set-AppServiceTarget -AppPath ([string]$state.previousAppPath) -NodePath ([string]$state.previousNodePath)
        Restore-SystemBackup -Archive ([string]$state.lastUpgradeBackup) -SkipConfirmation -LeaveStoppedOnFailure -ExpectedApplicationVersion ([string]$state.previousApplicationVersion) -PreserveMaintenanceState -UseArchiveAsRecoveryAnchor
        Invoke-SchemaInitializationProbe
        if ($state.PSObject.Properties['previousClientTemplatePath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.previousClientTemplatePath) -and (Test-Path -LiteralPath ([string]$state.previousClientTemplatePath))) {
            if (Test-Path -LiteralPath $paths.Client) { Remove-Item -LiteralPath $paths.Client -Recurse -Force }
            Copy-Item -LiteralPath ([string]$state.previousClientTemplatePath) -Destination $paths.Client -Recurse
            Set-RestrictedAcl -Path $paths.Client -UsersRead
        }
        $rollbackPublisher = if ($state.PSObject.Properties['previousPublisherCertificateSha256']) { [string]$state.previousPublisherCertificateSha256 } else { [string]$state.publisherCertificateSha256 }
        Set-OperationalTasksTarget -ToolsPath $rollbackTools -SignaturePolicy $rollbackPolicy -ExpectedPublisherSha256 $rollbackPublisher
        Set-ManagementShortcut -ToolsPath $rollbackTools -SignaturePolicy $rollbackPolicy
        $state.currentAppPath = [string]$state.previousAppPath
        $state.currentNodePath = [string]$state.previousNodePath
        if (-not $state.PSObject.Properties['currentToolsPath']) { $state | Add-Member -NotePropertyName currentToolsPath -NotePropertyValue $rollbackTools }
        else { $state.currentToolsPath = $rollbackTools }
        $state.applicationVersion = [string]$state.previousApplicationVersion
        if ($state.PSObject.Properties['previousPayloadManifestSha256']) { $state.payloadManifestSha256 = [string]$state.previousPayloadManifestSha256 }
        if ($state.PSObject.Properties['previousReleaseTier']) { $state.releaseTier = [string]$state.previousReleaseTier }
        if ($state.PSObject.Properties['previousSignaturePolicy']) { $state.signaturePolicy = [string]$state.previousSignaturePolicy }
        if ($state.PSObject.Properties['previousPublisherCertificateSha256']) { $state.publisherCertificateSha256 = [string]$state.previousPublisherCertificateSha256 }
        $state.previousAppPath = $null
        $state.previousNodePath = $null
        if ($state.PSObject.Properties['previousToolsPath']) { $state.previousToolsPath = $null }
        if ($state.PSObject.Properties['previousClientTemplatePath']) { $state.previousClientTemplatePath = $null }
        $state.previousApplicationVersion = $null
        if ($state.PSObject.Properties['previousPayloadManifestSha256']) { $state.previousPayloadManifestSha256 = $null }
        if ($state.PSObject.Properties['previousReleaseTier']) { $state.previousReleaseTier = $null }
        if ($state.PSObject.Properties['previousSignaturePolicy']) { $state.previousSignaturePolicy = $null }
        if ($state.PSObject.Properties['previousPublisherCertificateSha256']) { $state.previousPublisherCertificateSha256 = $null }
        $state.lastUpgradeBackup = $null
        $state.maintenanceStatus = 'rollback-preparing'
        $state.maintenanceBackup = $null
        Save-State $state
        Reset-SafePreparingMaintenance -AllowedStatuses @('rollback-preparing')
        Write-Ok "已恢复上一版本 $($state.applicationVersion) 及对应数据"
    } catch {
        Stop-ServiceSafe $script:AppServiceName
        Set-AppServiceTarget -AppPath $currentApp -NodePath $currentNode
        try {
            Set-OperationalTasksTarget -ToolsPath $currentTools -SignaturePolicy $currentPolicy -ExpectedPublisherSha256 $currentPublisher
            Set-ManagementShortcut -ToolsPath $currentTools -SignaturePolicy $currentPolicy
        } catch { Write-Warn "回退失败后当前运维入口恢复失败：$($_.Exception.Message)" }
        Stop-ServiceSafe $script:CaddyServiceName
        $failedState = Get-State
        if (-not $failedState.PSObject.Properties['maintenanceStatus']) { $failedState | Add-Member -NotePropertyName maintenanceStatus -NotePropertyValue 'recovery-required' }
        else { $failedState.maintenanceStatus = 'recovery-required' }
        if (-not $failedState.PSObject.Properties['maintenanceBackup']) { $failedState | Add-Member -NotePropertyName maintenanceBackup -NotePropertyValue $rollbackArchive }
        else { $failedState.maintenanceBackup = $rollbackArchive }
        Save-State $failedState
        Write-Warn '回退未完成。系统已保持停止，禁止手工启动；请使用 maintenanceBackup 并联系技术支持。'
        throw
    }
}

function New-Diagnostics([string]$RequestedOutput) {
    $target = $RequestedOutput
    if ([string]::IsNullOrWhiteSpace($target)) { $target = Join-Path $paths.Logs ('diagnostics-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip') }
    $target = [IO.Path]::GetFullPath($target)
    if ([IO.Path]::GetExtension($target) -ine '.zip') { $target = Join-Path $target ('diagnostics-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip') }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    if (Test-Path -LiteralPath $target) { throw "诊断包已存在：$target" }
    $stage = Join-Path $paths.Logs ('.diagnostics-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
        Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber, LastBootUpTime | Format-List | Out-File (Join-Path $stage 'os.txt') -Encoding UTF8
        Get-CimInstance Win32_Service -Filter "Name='$script:PostgresServiceName' OR Name='$script:AppServiceName' OR Name='$script:CaddyServiceName' OR Name='$script:MaintenanceBrokerServiceName'" | Select-Object Name, State, StartMode, StartName, PathName | Format-List | Out-File (Join-Path $stage 'services.txt') -Encoding UTF8
        Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress, PrefixLength, AddressState | Format-Table -AutoSize | Out-File (Join-Path $stage 'network.txt') -Encoding UTF8
        Get-PSDrive -PSProvider FileSystem | Select-Object Name, Used, Free, Root | Format-Table -AutoSize | Out-File (Join-Path $stage 'disk.txt') -Encoding UTF8
        try { Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSec 5 | ConvertTo-Json | Out-File (Join-Path $stage 'readiness.json') -Encoding UTF8 } catch { (Protect-DiagnosticText ($_ | Out-String)) | Out-File (Join-Path $stage 'readiness-error.txt') -Encoding UTF8 }
        $configuration = Read-KeyValueFile $paths.EnvFile
        $sanitized = @{}
        foreach ($key in $configuration.Keys) {
            if ($key -match '(PASSWORD|KEY|SECRET|TOKEN|DATABASE_URL)') { $sanitized[$key] = '<已脱敏>' }
            else { $sanitized[$key] = $configuration[$key] }
        }
        Write-KeyValueFile -Path (Join-Path $stage 'configuration-sanitized.txt') -Values $sanitized
        $logFiles = Get-ChildItem -LiteralPath $paths.Logs -Recurse -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 12
        foreach ($log in $logFiles) {
            $safeName = ($log.FullName.Substring($paths.Logs.Length).TrimStart('\') -replace '[\\/:*?"<>|]', '_')
            Get-Content -LiteralPath $log.FullName -Tail 500 -ErrorAction SilentlyContinue |
                ForEach-Object { Protect-DiagnosticText ([string]$_) } |
                Out-File (Join-Path $stage $safeName) -Encoding UTF8
        }
        Compress-Directory -Source $stage -Destination $target
        & icacls.exe $target '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Warn '无法为诊断包设置受限 ACL；对外发送前必须人工确认目标目录权限。' }
        Write-Ok "自动脱敏诊断包已生成：$target"
        Write-Warn '自动脱敏不能保证覆盖所有业务语境。对外交付前必须由管理员再次检查；诊断包不包含订单原图、数据库或生产配置原文。'
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    }
}

function Remove-ExpiredLogs {
    $cutoff = (Get-Date).AddDays(-30)
    $roots = @($paths.AppLogs, $paths.CaddyLogs, $paths.PostgresLogs, (Join-Path $paths.DbData 'log'))
    $removed = 0
    foreach ($root in $roots) {
        if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
        $prefix = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
        foreach ($file in (Get-ChildItem -LiteralPath $root -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $cutoff })) {
            $full = [IO.Path]::GetFullPath($file.FullName)
            if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "日志清理路径越界：$full" }
            Remove-Item -LiteralPath $full -Force
            $removed++
        }
    }
    Write-Ok "已清理 $removed 个超过 30 天的日志文件"
}

function Protect-DiagnosticText([string]$Text) {
    if ($null -eq $Text) { return '' }
    $value = $Text
    $value = [regex]::Replace($value, '(?i)(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+', '$1: <已脱敏>')
    $value = [regex]::Replace($value, '(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*["'']?\s*[:=]\s*["'']?[^,;\s"'']+', '$1=<已脱敏>')
    $value = [regex]::Replace($value, '(?i)postgres(?:ql)?://[^\s"'']+', 'postgresql://<已脱敏>')
    $value = [regex]::Replace($value, '(?<!\d)\d{15,20}(?!\d)', '<税号或账号已脱敏>')
    $value = [regex]::Replace($value, '(?<!\d)1[3-9]\d{9}(?!\d)', '<手机号已脱敏>')
    return $value
}

function Refresh-ClientPackHostnameMapping {
    $state = Get-State
    $metadataPath = Join-Path $paths.Client 'hostname-mapping.json'
    $helperPath = Join-Path $paths.Client 'HostsMapping.ps1'
    $localHostnameMode = $state.PSObject.Properties['localHostnameMode'] -and [bool]$state.localHostnameMode
    if (-not (Test-Path -LiteralPath $helperPath -PathType Leaf)) {
        if ($localHostnameMode) { throw '当前员工访问包缺少本地名称映射组件。请先通过运维中心完成同版本升级或 Repair。' }
        # Keep legacy direct-IP installations exportable; only newer client
        # launchers require the explicit mode=none metadata file.
        return $null
    }
    if (-not $localHostnameMode) {
        Write-ZhiXuNoHostsMappingMetadata -Path $metadataPath
        Set-RestrictedAcl -Path $paths.Client -UsersRead
        return $null
    }
    if (-not (Test-ZhiXuLocalHostname ([string]$state.serverAddress))) {
        throw '安装状态中的本地名称模式与服务器地址不一致，拒绝生成可能错误的员工访问包。'
    }
    $currentAddress = Assert-ZhiXuPrivateIPv4 (Get-PreferredIPv4Address)
    # Reading first keeps an already-correct mapping idempotent.  This avoids a
    # needless protected hosts write during an app-only/same-version upgrade,
    # while the reader still rejects unmanaged or malformed zhixu entries.
    $existingMappingAddress = Get-ZhiXuManagedHostsMappingAddress
    if ($existingMappingAddress -ne $currentAddress) {
        Set-ZhiXuManagedHostsMapping -Hostname 'zhixu' -Address $currentAddress | Out-Null
    }
    Write-ZhiXuHostsMappingMetadata -Path $metadataPath -Address $currentAddress
    Set-StateProperty $state 'localHostnameIPv4' $currentAddress
    Set-StateProperty $state 'localHostname' 'zhixu'
    Set-StateProperty $state 'localHostnameMode' $true
    Save-State $state
    Set-RestrictedAcl -Path $paths.Client -UsersRead
    Write-Ok "已刷新本机和员工访问包的 zhixu 映射：$currentAddress"
    return $currentAddress
}

function Get-MobileAccessTransactionPath {
    return Join-Path $paths.Config 'mobile-access-transaction.json'
}

function New-MobileAccessFailureDiagnostic {
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    Assert-NoReparsePath -Path $desktop -RequireContainer
    $name = '智序手机访问-失败诊断-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt'
    $path = Join-Path $desktop $name
    if (Test-Path -LiteralPath $path) { throw "手机访问诊断文件名意外冲突：$path" }
    $header = @(
        '智序企业管理系统 - 手机访问失败诊断',
        "开始时间：$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))",
        '本文件不包含账号、数据库口令、API Key 或内部 CA 私钥。',
        ''
    ) -join [Environment]::NewLine
    [IO.File]::WriteAllText($path, $header + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    Set-RestrictedAcl -Path $path -UsersRead
    Assert-NoReparsePath -Path $path -RequireLeaf
    return $path
}

function Write-MobileAccessFailureDiagnostic([string]$Path, [string]$Stage, [string]$Message) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    try {
        if ([string]::IsNullOrWhiteSpace($Stage)) { throw '手机访问诊断阶段不能为空。' }
        Assert-NoReparsePath -Path $Path -RequireLeaf
        $safeMessage = Protect-MaintenanceEventText $Message
        $line = ('[{0}] {1}: {2}' -f (Get-Date).ToString('HH:mm:ss'), $Stage, $safeMessage)
        [IO.File]::AppendAllText($Path, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    } catch {
        Write-Warn "无法写入手机访问诊断文件：$($_.Exception.Message)"
    }
}

function Remove-MobileAccessFailureDiagnostic([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return }
    try {
        Assert-NoReparsePath -Path $Path -RequireLeaf
        Remove-Item -LiteralPath $Path -Force
    } catch {
        Write-Warn "无法清理手机访问诊断文件：$($_.Exception.Message)"
    }
}

function Assert-MobileAccessSnapshotDirectory([string]$SnapshotDirectory) {
    $full = [IO.Path]::GetFullPath($SnapshotDirectory).TrimEnd('\')
    $prefix = ([IO.Path]::GetFullPath($paths.Config).TrimEnd('\') + '\mobile-access-snapshot-')
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "手机访问配置快照越出受保护配置目录：$full"
    }
    Assert-NoReparseTree -Path $full
    Assert-TrustedAdminOnlyPath -Path $full -RequireContainer
    return $full
}

function Write-MobileAccessFileAtomic {
    param(
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][byte[]]$Content,
        [string[]]$ServiceRead = @()
    )
    Assert-NoReparsePath -Path $Destination -RequireLeaf
    $parent = Split-Path -Parent $Destination
    Assert-NoReparsePath -Path $parent -RequireContainer
    $temporary = Join-Path $parent ('.' + (Split-Path -Leaf $Destination) + '.mobile-access-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $replacementBackup = Join-Path $parent ('.' + (Split-Path -Leaf $Destination) + '.mobile-access-' + [Guid]::NewGuid().ToString('N') + '.replace-backup')
    try {
        [IO.File]::WriteAllBytes($temporary, $Content)
        Set-RestrictedAcl -Path $temporary -ServiceRead $ServiceRead
        [IO.File]::Replace($temporary, $Destination, $replacementBackup, $true)
        Set-RestrictedAcl -Path $Destination -ServiceRead $ServiceRead
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $replacementBackup) { Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue }
    }
}

function Get-MobileAccessEndpointConfiguration {
    $state = Get-State
    $localHostnameMode = $state.PSObject.Properties['localHostnameMode'] -and [bool]$state.localHostnameMode
    if (-not $localHostnameMode -or -not (Test-ZhiXuLocalHostname ([string]$state.serverAddress))) {
        throw '当前安装不是受控的 zhixu 本地名称模式，拒绝把手机入口附加到未知服务器地址。请先使用当前交付包完成 Repair。'
    }
    $address = Assert-ZhiXuPrivateIPv4 (Get-PreferredIPv4Address)
    if ($state.PSObject.Properties['localHostnameIPv4'] -and -not [string]::IsNullOrWhiteSpace([string]$state.localHostnameIPv4) -and [string]$state.localHostnameIPv4 -ne $address) {
        Write-Warn "检测到服务器内网地址已从 $($state.localHostnameIPv4) 变为 $address；本次将仅把当前私有地址写入受控 HTTPS 入口。"
    }
    $endpoints = @('zhixu', $address)
    return [pscustomobject]@{
        Address = $address
        Endpoints = $endpoints
        TrustedOrigins = (@($endpoints | ForEach-Object { "https://$_" }) -join ',')
    }
}

function Get-MobileAccessCaddyfileContent([string[]]$Endpoints) {
    if ($null -eq $Endpoints -or $Endpoints.Count -ne 2) { throw '手机访问必须同时包含 zhixu 和一个私有 IPv4 HTTPS 地址。' }
    $validated = New-Object System.Collections.Generic.List[string]
    foreach ($candidate in $Endpoints) {
        $address = ([string]$candidate).Trim().ToLowerInvariant()
        if (-not (Test-SafeServerAddress $address)) { throw "Caddy HTTPS 地址格式无效：$candidate" }
        if (-not $validated.Contains($address)) { $validated.Add($address) }
    }
    if ($validated.Count -ne 2 -or $validated[0] -ne 'zhixu' -or -not (Test-PrivateIPv4 $validated[1])) {
        throw '手机访问 HTTPS 地址必须精确为 zhixu 与当前 RFC1918 私有 IPv4。'
    }
    $siteAddresses = (@($validated | ForEach-Object { "https://$_" }) -join ', ')
    $logPath = (Join-Path $paths.CaddyLogs 'access.log').Replace('\', '/')
    return @"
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
}

function Test-MobileAccessCaddyCandidate([string]$CandidatePath) {
    $caddy = Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe'
    if (-not (Test-Path -LiteralPath $caddy -PathType Leaf)) { throw "未找到受信 Caddy：$caddy" }
    Assert-NoReparsePath -Path $caddy -RequireLeaf
    $previousData = $env:XDG_DATA_HOME
    $previousConfig = $env:XDG_CONFIG_HOME
    Assert-NoReparsePath -Path $paths.Config -RequireContainer
    $preflightRoot = Join-Path $paths.Config ('.mobile-access-caddy-preflight-' + [Guid]::NewGuid().ToString('N'))
    $preflightData = Join-Path $preflightRoot 'data'
    $preflightConfig = Join-Path $preflightRoot 'config'
    $preflightLogs = Join-Path $preflightRoot 'logs'
    $preflightCandidate = Join-Path $preflightRoot 'Caddyfile'
    $preflightCreated = $false
    $output = ''
    $exitCode = -1
    try {
        New-RestrictedDirectory -Path $preflightRoot | Out-Null
        $preflightCreated = $true
        New-RestrictedDirectory -Path $preflightData | Out-Null
        New-RestrictedDirectory -Path $preflightConfig | Out-Null
        New-RestrictedDirectory -Path $preflightLogs | Out-Null
        # Validation of `tls internal` can create a local CA.  It must never
        # write into the live Caddy data directory before the real service has
        # passed its post-change CA/SAN/ready checks, or a failed preflight
        # could rotate the CA behind an existing employee access package.
        $env:XDG_DATA_HOME = $preflightData
        $env:XDG_CONFIG_HOME = $preflightConfig
        # Caddy provisions the configured log writer while adapting with
        # --validate. Point this disposable copy at the sealed preflight log
        # directory, so an old/locked production access.log cannot make an
        # otherwise valid HTTPS candidate fail before the transaction reaches
        # its real service restart and strict end-to-end probes.
        $liveLogPath = (Join-Path $paths.CaddyLogs 'access.log').Replace('\', '/')
        $preflightLogPath = (Join-Path $preflightLogs 'access.log').Replace('\', '/')
        $candidateContent = [IO.File]::ReadAllText($CandidatePath, [Text.Encoding]::UTF8)
        if (-not $candidateContent.Contains($liveLogPath)) { throw '手机访问候选 Caddyfile 缺少受控访问日志路径。' }
        $preflightContent = $candidateContent.Replace($liveLogPath, $preflightLogPath)
        [IO.File]::WriteAllText($preflightCandidate, $preflightContent, (New-Object Text.UTF8Encoding($false)))
        # `caddy validate` loads and provisions runtime modules. A candidate
        # preflight instead adapts the Caddyfile and validates its JSON shape
        # inside the isolated Caddy directories above; the transaction then
        # restarts the real service and performs strict CA/SAN/ready probes
        # against the production log/data directories before opening the
        # Public firewall profile.
        # Do not invoke Caddy through PowerShell's native-command pipeline.
        # Windows PowerShell 5.1 can promote even a successful program's
        # stderr notice (for example, Caddy's harmless formatting warning) to
        # NativeCommandError when the outer script uses ErrorActionPreference
        # Stop.  Read both streams directly from the trusted process instead:
        # only its actual exit code decides whether the candidate is invalid.
        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $caddy
        $startInfo.Arguments = ('adapt --config "{0}" --adapter caddyfile --validate' -f $preflightCandidate.Replace('"', '\"'))
        $startInfo.UseShellExecute = $false
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $startInfo.CreateNoWindow = $true
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $startInfo
        try {
            if (-not $process.Start()) { throw '无法启动受信 Caddy 进行 HTTPS 预检。' }
            # Start both asynchronous reads before waiting for process exit so
            # a verbose future Caddy diagnostic cannot fill a pipe and hang the
            # maintenance action.
            $stdoutTask = $process.StandardOutput.ReadToEndAsync()
            $stderrTask = $process.StandardError.ReadToEndAsync()
            $process.WaitForExit()
            $stdout = $stdoutTask.Result
            $stderr = $stderrTask.Result
            $output = (@($stdout, $stderr) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join [Environment]::NewLine
            $output = $output.Trim()
            $exitCode = $process.ExitCode
        } finally {
            $process.Dispose()
        }
    } finally {
        $env:XDG_DATA_HOME = $previousData
        $env:XDG_CONFIG_HOME = $previousConfig
        if ($preflightCreated -and (Test-Path -LiteralPath $preflightRoot)) {
            try {
                Assert-NoReparseTree -Path $preflightRoot
                Remove-Item -LiteralPath $preflightRoot -Recurse -Force
            } catch {
                # The isolated directory contains only a disposable test CA;
                # never hide the real Caddy validation result because cleanup
                # was interrupted.  A later administrator can remove this
                # sealed directory during normal maintenance.
                Write-Warn "未能清理手机访问 HTTPS 预检临时目录：$preflightRoot；$($_.Exception.Message)"
            }
        }
    }
    if ($exitCode -ne 0) {
        # Caddy emits normal JSON startup/adaptation messages before its actual
        # error. Keep the tail so an administrator sees the useful reason rather
        # than a harmless "using config from file" line.
        if ($output.Length -gt 1400) { $output = $output.Substring($output.Length - 1400) }
        throw "新的 HTTPS 配置未通过 Caddy 适配校验（退出码 $exitCode）：$output"
    }
}

function Assert-MobileAccessRootCertificateConsistency([string]$RootCertificatePath) {
    if (-not (Test-Path -LiteralPath $RootCertificatePath -PathType Leaf)) { throw "当前安装缺少员工访问根证书：$RootCertificatePath" }
    $liveRoot = Join-Path $paths.CaddyData 'caddy\pki\authorities\local\root.crt'
    Assert-NoReparsePath -Path $liveRoot -RequireLeaf
    $expectedHash = (Get-FileHash -LiteralPath $RootCertificatePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $liveHash = (Get-FileHash -LiteralPath $liveRoot -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($liveHash -cne $expectedHash) {
        throw '当前 Caddy 内部根证书与员工访问包的根证书不一致。为避免员工浏览器信任被意外更换，已停止手机访问配置；请先使用原交付包 Repair 重新生成一致的访问包。'
    }
}

function Set-MobileAccessCaddyConfiguration([string[]]$Endpoints) {
    $caddyFile = Join-Path $paths.CaddyConfig 'Caddyfile'
    Assert-NoReparsePath -Path $caddyFile -RequireLeaf
    $candidate = Join-Path $paths.CaddyConfig ('.Caddyfile.mobile-access-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $content = Get-MobileAccessCaddyfileContent $Endpoints
        [IO.File]::WriteAllText($candidate, $content, (New-Object Text.UTF8Encoding($false)))
        Set-RestrictedAcl -Path $candidate -ServiceRead @($script:CaddyServiceName)
        Test-MobileAccessCaddyCandidate $candidate
        Write-MobileAccessFileAtomic -Destination $caddyFile -Content ([IO.File]::ReadAllBytes($candidate)) -ServiceRead @($script:CaddyServiceName)
    } finally {
        if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue }
    }
}

function Set-AppServiceTrustedOrigins([string]$TrustedOrigins) {
    if ([string]::IsNullOrWhiteSpace($TrustedOrigins)) { throw '应用可信来源不能为空。' }
    $xmlPath = Join-Path $paths.AppServiceTools 'ZhiXuApp.xml'
    Assert-NoReparsePath -Path $xmlPath -RequireLeaf
    [xml]$xml = Get-Content -LiteralPath $xmlPath -Raw -Encoding UTF8
    $nodes = $xml.SelectNodes('/service/env[@name="AUTH_TRUSTED_ORIGINS"]')
    if ($null -eq $nodes -or $nodes.Count -ne 1) { throw '应用服务配置中必须且只能有一个 AUTH_TRUSTED_ORIGINS 环境变量。' }
    [System.Xml.XmlElement]$node = $nodes.Item(0)
    $node.SetAttribute('value', $TrustedOrigins)
    $settings = New-Object Xml.XmlWriterSettings
    $settings.Encoding = New-Object Text.UTF8Encoding($false)
    $settings.Indent = $true
    $memory = New-Object IO.MemoryStream
    $writer = [Xml.XmlWriter]::Create($memory, $settings)
    try { $xml.Save($writer) } finally { $writer.Dispose() }
    try {
        $bytes = $memory.ToArray()
    } finally { $memory.Dispose() }
    [xml]$verified = (New-Object Text.UTF8Encoding($false)).GetString($bytes)
    $verifiedNodes = $verified.SelectNodes('/service/env[@name="AUTH_TRUSTED_ORIGINS"]')
    if ($null -eq $verifiedNodes -or $verifiedNodes.Count -ne 1 -or [string]$verifiedNodes.Item(0).GetAttribute('value') -cne $TrustedOrigins) {
        throw '应用服务可信来源 XML 临时回读校验失败。'
    }
    Write-MobileAccessFileAtomic -Destination $xmlPath -Content $bytes -ServiceRead @($script:AppServiceName)
    Set-RestrictedAcl -Path $paths.AppServiceTools -ServiceRead @($script:AppServiceName)
}

function Set-MobileAccessServiceAcl {
    # Old test/repair attempts can leave a service-owned runtime directory with
    # an incomplete ACL.  The mobile transaction already restores these exact
    # canonical ACLs after a failed migration; assert them before Caddy parses
    # a candidate as well, so a valid configuration is not rejected merely
    # because its configured log/data directories are unreadable to the
    # elevated maintenance operation.
    Set-RestrictedAcl -Path $paths.CaddyConfig -ServiceRead @($script:CaddyServiceName)
    Set-RestrictedAcl -Path $paths.CaddyData -ServiceModify @($script:CaddyServiceName)
    Set-RestrictedAcl -Path $paths.CaddyRuntimeConfig -ServiceModify @($script:CaddyServiceName)
    Set-RestrictedAcl -Path $paths.CaddyLogs -ServiceModify @($script:CaddyServiceName)
    Set-RestrictedAcl -Path $paths.AppServiceTools -ServiceRead @($script:AppServiceName)
}

function Get-MobileAccessFirewallSnapshot {
    $rules = @(Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue)
    if ($rules.Count -eq 0) {
        return [pscustomobject]@{ existed = $false; name = $null; profiles = @(); remoteAddresses = @() }
    }
    if ($rules.Count -ne 1) { throw "检测到 $($rules.Count) 条同名 HTTPS 防火墙规则，拒绝猜测要修改的规则。" }
    $rule = $rules[0]
    if ([string]$rule.Direction -ne 'Inbound' -or [string]$rule.Action -ne 'Allow' -or -not [bool]$rule.Enabled) {
        throw '现有 HTTPS 防火墙规则不是已启用的入站允许规则，拒绝扩大访问范围。'
    }
    $portFilters = @($rule | Get-NetFirewallPortFilter)
    $applicationFilters = @($rule | Get-NetFirewallApplicationFilter)
    $addressFilters = @($rule | Get-NetFirewallAddressFilter)
    if ($portFilters.Count -ne 1 -or $applicationFilters.Count -ne 1 -or $addressFilters.Count -ne 1) { throw '现有 HTTPS 防火墙规则过滤器数量异常。' }
    if ([string]$portFilters[0].Protocol -ne 'TCP' -or [string]$portFilters[0].LocalPort -ne '443') { throw '现有 HTTPS 防火墙规则未精确限定 TCP 443。' }
    $expectedProgram = [IO.Path]::GetFullPath((Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe'))
    $actualProgram = [IO.Path]::GetFullPath([string]$applicationFilters[0].Program)
    if (-not $actualProgram.Equals($expectedProgram, [StringComparison]::OrdinalIgnoreCase)) { throw '现有 HTTPS 防火墙规则未精确绑定本系统 Caddy 程序。' }
    $remoteAddresses = @($addressFilters[0].RemoteAddress | ForEach-Object { [string]$_ })
    if ($remoteAddresses.Count -lt 1 -or $remoteAddresses -contains 'Any') { throw '现有 HTTPS 防火墙规则包含未受限的远程地址，拒绝继续。' }
    $profiles = @(([string]$rule.Profile).Split(',') | ForEach-Object { $_.Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    return [pscustomobject]@{ existed = $true; name = [string]$rule.Name; profiles = $profiles; remoteAddresses = $remoteAddresses }
}

function Enable-MobileAccessFirewall([pscustomobject]$Before) {
    $targetProfiles = @('Domain', 'Private', 'Public')
    if ([bool]$Before.existed) {
        $rule = Get-NetFirewallRule -Name ([string]$Before.name) -ErrorAction Stop
        $rule | Set-NetFirewallRule -Profile $targetProfiles | Out-Null
    } else {
        New-NetFirewallRule -DisplayName $script:FirewallRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort 443 -Profile $targetProfiles -RemoteAddress 'LocalSubnet' -Program (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') | Out-Null
    }
    $after = Get-MobileAccessFirewallSnapshot
    if (-not [bool]$after.existed -or $after.profiles -notcontains 'Public') { throw 'HTTPS 防火墙规则未能启用 Public 网络配置文件。' }
    if ([bool]$Before.existed) {
        $beforeAddresses = @($Before.remoteAddresses | Sort-Object)
        $afterAddresses = @($after.remoteAddresses | Sort-Object)
        if (($beforeAddresses -join '|') -cne ($afterAddresses -join '|')) { throw 'HTTPS 防火墙远程地址范围发生意外变化，已拒绝提交。' }
    } elseif ($after.remoteAddresses -notcontains 'LocalSubnet') {
        throw '新建 HTTPS 防火墙规则未保持 LocalSubnet 限制。'
    }
}

function New-MobileAccessTransaction([pscustomobject]$FirewallSnapshot, [bool]$AppWasRunning, [bool]$CaddyWasRunning) {
    $markerPath = Get-MobileAccessTransactionPath
    if (Test-Path -LiteralPath $markerPath) { throw '检测到未完成的手机访问配置事务；请先自动恢复该事务。' }
    $snapshot = Join-Path $paths.Config ('mobile-access-snapshot-' + [Guid]::NewGuid().ToString('N'))
    New-RestrictedDirectory -Path $snapshot | Out-Null
    try {
        $files = [ordered]@{
            'Caddyfile' = Join-Path $paths.CaddyConfig 'Caddyfile'
            'production.env' = $paths.EnvFile
            'ZhiXuApp.xml' = Join-Path $paths.AppServiceTools 'ZhiXuApp.xml'
            'install-state.json' = $paths.StateFile
        }
        foreach ($name in $files.Keys) {
            $source = [string]$files[$name]
            Assert-NoReparsePath -Path $source -RequireLeaf
            $target = Join-Path $snapshot $name
            Copy-Item -LiteralPath $source -Destination $target -Force
            Set-RestrictedAcl -Path $target
        }
        $marker = [pscustomobject][ordered]@{
            formatVersion = 1
            snapshotDirectory = $snapshot
            appWasRunning = $AppWasRunning
            caddyWasRunning = $CaddyWasRunning
            firewall = $FirewallSnapshot
            createdAt = (Get-Date).ToUniversalTime().ToString('o')
        }
        Write-JsonAtomic -Path $markerPath -Value $marker
        return $marker
    } catch {
        if (Test-Path -LiteralPath $snapshot) {
            Assert-MobileAccessSnapshotDirectory $snapshot | Out-Null
            Remove-Item -LiteralPath $snapshot -Recurse -Force
        }
        throw
    }
}

function Get-MobileAccessTransaction {
    $markerPath = Get-MobileAccessTransactionPath
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $null }
    Assert-TrustedAdminOnlyPath -Path $markerPath -RequireLeaf
    try { $marker = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw "手机访问配置事务记录无法解析：$($_.Exception.Message)" }
    if ([int]$marker.formatVersion -ne 1 -or [string]::IsNullOrWhiteSpace([string]$marker.snapshotDirectory) -or $null -eq $marker.firewall) {
        throw '手机访问配置事务记录字段不完整，拒绝猜测恢复内容。'
    }
    Assert-MobileAccessSnapshotDirectory ([string]$marker.snapshotDirectory) | Out-Null
    return $marker
}

function Remove-MobileAccessTransaction([pscustomobject]$Marker) {
    $markerPath = Get-MobileAccessTransactionPath
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
        Assert-TrustedAdminOnlyPath -Path $markerPath -RequireLeaf
        Remove-Item -LiteralPath $markerPath -Force
    }
    if ($Marker -and -not [string]::IsNullOrWhiteSpace([string]$Marker.snapshotDirectory) -and (Test-Path -LiteralPath ([string]$Marker.snapshotDirectory) -PathType Container)) {
        $snapshot = Assert-MobileAccessSnapshotDirectory ([string]$Marker.snapshotDirectory)
        Remove-Item -LiteralPath $snapshot -Recurse -Force
    }
}

function Restore-MobileAccessTransaction([pscustomobject]$Marker) {
    $snapshot = Assert-MobileAccessSnapshotDirectory ([string]$Marker.snapshotDirectory)
    $restoreFiles = @(
        [pscustomobject]@{ Source = (Join-Path $snapshot 'Caddyfile'); Destination = (Join-Path $paths.CaddyConfig 'Caddyfile'); ServiceRead = @($script:CaddyServiceName) },
        [pscustomobject]@{ Source = (Join-Path $snapshot 'production.env'); Destination = $paths.EnvFile; ServiceRead = @() },
        [pscustomobject]@{ Source = (Join-Path $snapshot 'ZhiXuApp.xml'); Destination = (Join-Path $paths.AppServiceTools 'ZhiXuApp.xml'); ServiceRead = @($script:AppServiceName) },
        [pscustomobject]@{ Source = (Join-Path $snapshot 'install-state.json'); Destination = $paths.StateFile; ServiceRead = @() }
    )
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    foreach ($entry in $restoreFiles) {
        Assert-NoReparsePath -Path $entry.Source -RequireLeaf
        Write-MobileAccessFileAtomic -Destination $entry.Destination -Content ([IO.File]::ReadAllBytes($entry.Source)) -ServiceRead @($entry.ServiceRead)
    }
    $firewall = $Marker.firewall
    if ([bool]$firewall.existed) {
        $rule = Get-NetFirewallRule -Name ([string]$firewall.name) -ErrorAction Stop
        $profiles = @($firewall.profiles | ForEach-Object { ([string]$_).Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($profiles.Count -lt 1) { throw '手机访问配置事务缺少原防火墙配置文件。' }
        $rule | Set-NetFirewallRule -Profile $profiles | Out-Null
    } else {
        $currentRules = @(Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue)
        if ($currentRules.Count -gt 1) { throw '恢复时发现多个同名 HTTPS 防火墙规则，拒绝删除。' }
        if ($currentRules.Count -eq 1) { $currentRules[0] | Remove-NetFirewallRule }
    }
    Set-MobileAccessServiceAcl
    Start-ServiceSafe $script:PostgresServiceName
    if ([bool]$Marker.appWasRunning) {
        Start-ServiceSafe $script:AppServiceName
        Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
    }
    if ([bool]$Marker.caddyWasRunning) { Start-ServiceSafe $script:CaddyServiceName }
    Remove-MobileAccessTransaction $Marker
    Write-Warn '未完成的手机访问配置已自动回退到变更前状态。'
}

function Invoke-MobileAccessHttpsProbe {
    param(
        [Parameter(Mandatory = $true)][string]$NodePath,
        [Parameter(Mandatory = $true)][string]$RootCertificatePath,
        [Parameter(Mandatory = $true)][string]$ServerAddress
    )
    if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "HTTPS 验收缺少受信 Node.js：$NodePath" }
    if (-not (Test-Path -LiteralPath $RootCertificatePath -PathType Leaf)) { throw "HTTPS 验收缺少内部 CA 根证书：$RootCertificatePath" }
    $probe = Join-Path $paths.Logs ('.mobile-https-probe-' + [Guid]::NewGuid().ToString('N') + '.cjs')
    $source = @'
"use strict";
const fs = require("fs");
const https = require("https");
const tls = require("tls");
const [caPath, address] = process.argv.slice(2);
if (!caPath || !address) throw new Error("invalid probe arguments");
const request = https.request({
  host: "127.0.0.1", hostname: "127.0.0.1", port: 443,
  method: "GET", path: "/api/ready", headers: { Host: address },
  ca: fs.readFileSync(caPath), rejectUnauthorized: true, minVersion: "TLSv1.2",
  servername: address,
  checkServerIdentity: (_host, certificate) => tls.checkServerIdentity(address, certificate),
}, (response) => {
  const chunks = [];
  response.on("data", (chunk) => chunks.push(chunk));
  response.on("end", () => process.stdout.write(JSON.stringify({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") })));
});
request.setTimeout(30000, () => request.destroy(new Error("HTTPS probe timeout")));
request.on("error", (error) => { process.stderr.write(error && error.message ? error.message : String(error)); process.exitCode = 1; });
request.end();
'@
    try {
        [IO.File]::WriteAllText($probe, $source, (New-Object Text.UTF8Encoding($false)))
        Set-RestrictedAcl -Path $probe
        # The first probe may legitimately race a just-started Caddy service.
        # Capture Node's streams directly so its expected ECONNREFUSED stderr
        # reaches Wait-MobileAccessHttpsReady as a retryable probe failure,
        # rather than becoming a terminating PowerShell NativeCommandError.
        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $NodePath
        $startInfo.Arguments = ('--no-warnings "{0}" "{1}" "{2}"' -f $probe.Replace('"', '\"'), $RootCertificatePath.Replace('"', '\"'), $ServerAddress.Replace('"', '\"'))
        $startInfo.UseShellExecute = $false
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $startInfo.CreateNoWindow = $true
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $startInfo
        try {
            if (-not $process.Start()) { throw '无法启动受信 Node.js 进行 HTTPS 探测。' }
            $stdoutTask = $process.StandardOutput.ReadToEndAsync()
            $stderrTask = $process.StandardError.ReadToEndAsync()
            $process.WaitForExit()
            $stdout = $stdoutTask.Result
            $stderr = $stderrTask.Result
            $raw = (@($stdout, $stderr) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join [Environment]::NewLine
            $raw = $raw.Trim()
            $exitCode = $process.ExitCode
        } finally {
            $process.Dispose()
        }
    } finally {
        if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue }
    }
    if ($exitCode -ne 0) {
        if ($raw.Length -gt 500) { $raw = $raw.Substring(0, 500) }
        throw "Node.js HTTPS 探测失败（$ServerAddress）：$raw"
    }
    try { return ($raw | ConvertFrom-Json) }
    catch { throw "Node.js HTTPS 探测未返回有效 JSON（$ServerAddress）：$raw" }
}

function Wait-MobileAccessHttpsReady([string]$NodePath, [string]$RootCertificatePath, [string]$ServerAddress, [int]$TimeoutSeconds = 60) {
    $deadline = (Get-Date).AddSeconds([Math]::Max(10, $TimeoutSeconds))
    $lastError = $null
    do {
        try {
            $probe = Invoke-MobileAccessHttpsProbe -NodePath $NodePath -RootCertificatePath $RootCertificatePath -ServerAddress $ServerAddress
            $body = [string]$probe.body
            if ([int]$probe.statusCode -ne 200) { throw "HTTP 状态 $($probe.statusCode)：$body" }
            $ready = $body | ConvertFrom-Json
            if ([string]$ready.status -ne 'ready' -or [string]$ready.database -ne 'ok') { throw "就绪响应异常：$body" }
            return
        } catch {
            $lastError = $_.Exception.Message
            if ((Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
        }
    } while ((Get-Date) -lt $deadline)
    throw "HTTPS 地址 $ServerAddress 在 $TimeoutSeconds 秒内未通过内部 CA、证书 SAN 与就绪检查：$lastError"
}

function Export-MobileAccessCertificate([string]$Address, [string]$RootCertificatePath) {
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    Assert-NoReparsePath -Path $desktop -RequireContainer
    $base = Join-Path $desktop '智序系统-手机访问证书'
    $output = $base
    if (Test-Path -LiteralPath $output) {
        $suffix = Get-Date -Format 'yyyyMMdd-HHmmss'
        $output = "$base-$suffix"
        $attempt = 2
        while (Test-Path -LiteralPath $output) {
            $output = "$base-$suffix-$attempt"
            $attempt++
            if ($attempt -gt 100) { throw '无法为手机访问证书分配新的公共桌面目录。' }
        }
    }
    New-Item -ItemType Directory -Path $output | Out-Null
    $pemPath = Join-Path $output '智序内部根证书.crt'
    Copy-Item -LiteralPath $RootCertificatePath -Destination $pemPath -Force
    $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]([IO.File]::ReadAllBytes($RootCertificatePath)))
    try {
        [IO.File]::WriteAllBytes((Join-Path $output '智序内部根证书.cer'), $certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
    } finally { $certificate.Dispose() }
    $sha256 = (Get-FileHash -LiteralPath $RootCertificatePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $guide = @"
智序企业管理系统 - 手机安全访问

1. 手机必须先连接公司 Wi-Fi。
2. 在手机浏览器打开：https://$Address/
3. 首次访问前安装本目录中的“智序内部根证书.crt”或“.cer”。
   - iPhone/iPad：安装描述文件后，还需在“设置 > 通用 > 关于本机 > 证书信任设置”中开启完全信任。
   - Android：在“设置 > 安全/隐私 > 加密与凭据 > 安装证书”中安装 CA 证书；请用实际浏览器验证。
4. 仅信任本目录证书；SHA-256：$sha256

这是公司内网 HTTPS 证书，不包含私钥，不可用于公网访问。
"@
    [IO.File]::WriteAllText((Join-Path $output '手机访问说明.txt'), $guide, (New-Object Text.UTF8Encoding($false)))
    return $output
}

function Configure-MobileAccess {
    $pending = Get-MobileAccessTransaction
    if ($pending) { Restore-MobileAccessTransaction $pending }
    Assert-NoRecoveryRequired
    $diagnosticPath = $null
    try {
        $diagnosticPath = New-MobileAccessFailureDiagnostic
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '开始' -Message '已启动手机 HTTPS 直连配置；尚未修改业务数据或防火墙。'
    } catch {
        Write-Warn "无法创建手机访问失败诊断文件：$($_.Exception.Message)"
    }
    # This action is an intentional configuration migration.  It starts the
    # product first so the post-change TLS check exercises the real service.
    Start-System
    Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '服务检查' -Message '原有业务服务已正常运行。'
    $endpoint = Get-MobileAccessEndpointConfiguration
    $currentState = Get-State
    $nodePath = [string]$currentState.currentNodePath
    if ([string]::IsNullOrWhiteSpace($nodePath)) { throw '安装状态缺少当前受信 Node.js 路径。' }
    $rootCertificatePath = Join-Path $paths.Client 'root.crt'
    if (-not (Test-Path -LiteralPath $rootCertificatePath -PathType Leaf)) { throw '当前安装缺少内部 CA 根证书；请使用原交付包 Repair。' }
    $firewallBefore = Get-MobileAccessFirewallSnapshot
    $appService = Get-ServiceOrNull $script:AppServiceName
    $caddyService = Get-ServiceOrNull $script:CaddyServiceName
    $appWasRunning = $null -ne $appService -and $appService.Status -eq 'Running'
    $caddyWasRunning = $null -ne $caddyService -and $caddyService.Status -eq 'Running'
    $transaction = New-MobileAccessTransaction -FirewallSnapshot $firewallBefore -AppWasRunning $appWasRunning -CaddyWasRunning $caddyWasRunning
    Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '事务快照' -Message '已保存变更前的 Caddy、应用配置、状态和防火墙配置。'
    try {
        # Repair only the sealed service runtime ACLs that this transaction
        # already owns, before Caddy provisions the candidate's log/data
        # modules. No business data or externally reachable firewall state is
        # changed at this point; the transaction restores the original files
        # and canonical service ACLs on any later failure.
        Set-MobileAccessServiceAcl
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '服务权限' -Message '已恢复受控 Caddy 和应用服务目录权限。'
        Assert-MobileAccessRootCertificateConsistency -RootCertificatePath $rootCertificatePath
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '证书一致性' -Message '生产内部根证书与员工访问包一致。'
        $configuration = Get-Configuration
        $configuration['AUTH_TRUSTED_ORIGINS'] = $endpoint.TrustedOrigins
        Set-MobileAccessCaddyConfiguration -Endpoints $endpoint.Endpoints
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage 'Caddy 预检' -Message '双 HTTPS 地址候选配置已通过隔离预检。'
        Write-KeyValueFile -Path $paths.EnvFile -Values $configuration
        Set-AppServiceTrustedOrigins -TrustedOrigins $endpoint.TrustedOrigins
        # Re-assert service ACLs while preserving the existing internal CA.
        Set-MobileAccessServiceAcl
        Stop-ServiceSafe $script:CaddyServiceName
        Stop-ServiceSafe $script:AppServiceName
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '服务切换' -Message '旧 HTTPS 和应用服务已停止，正在启动新配置。'
        Start-ServiceSafe $script:PostgresServiceName
        Start-ServiceSafe $script:AppServiceName
        Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSeconds 90 | Out-Null
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '应用就绪' -Message '应用已通过本机就绪检查。'
        Start-ServiceSafe $script:CaddyServiceName
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage 'HTTPS 启动' -Message 'Caddy HTTPS 服务已启动，正在验证证书、地址和就绪端点。'
        foreach ($httpsEndpoint in @($endpoint.Endpoints)) {
            Wait-MobileAccessHttpsReady -NodePath $nodePath -RootCertificatePath $rootCertificatePath -ServerAddress $httpsEndpoint
            Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage 'HTTPS 验证' -Message "地址 https://$httpsEndpoint/ 已通过内部 CA、证书 SAN 与就绪检查。"
        }
        Enable-MobileAccessFirewall $firewallBefore
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '防火墙' -Message '已将受限 LocalSubnet HTTPS 规则加入当前 Windows 网络配置文件。'
        $state = Get-State
        Set-StateProperty $state 'localHostnameIPv4' $endpoint.Address
        Set-StateProperty $state 'httpsEndpoints' @($endpoint.Endpoints)
        Set-StateProperty $state 'allowPublicNetwork' $true
        Set-StateProperty $state 'mobileDirectAccessIPv4' $endpoint.Address
        Set-StateProperty $state 'mobileDirectAccessConfiguredAt' (Get-Date).ToUniversalTime().ToString('o')
        Save-State $state
        Remove-MobileAccessTransaction $transaction
    } catch {
        $originalError = $_
        Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '失败' -Message $originalError.Exception.Message
        Write-Warn "手机访问配置失败，正在自动恢复原配置：$($originalError.Exception.Message)"
        try {
            Restore-MobileAccessTransaction $transaction
            Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '自动恢复' -Message '已恢复变更前的业务配置、服务状态和防火墙配置。'
        } catch {
            Write-MobileAccessFailureDiagnostic -Path $diagnosticPath -Stage '自动恢复失败' -Message $_.Exception.Message
            throw "手机访问配置失败：$($originalError.Exception.Message)；自动恢复也失败：$($_.Exception.Message)。失败诊断：$diagnosticPath"
        }
        throw "手机访问配置失败：$($originalError.Exception.Message)。失败诊断：$diagnosticPath"
    }
    Remove-MobileAccessFailureDiagnostic $diagnosticPath
    try {
        $handoff = Export-MobileAccessCertificate -Address $endpoint.Address -RootCertificatePath $rootCertificatePath
        Write-Ok "手机安全直连已配置：https://$($endpoint.Address)/"
        Write-Host "手机证书与说明：$handoff" -ForegroundColor Green
    } catch {
        Write-Warn "手机安全直连已配置，但公共桌面证书说明导出失败：$($_.Exception.Message)"
    }
}

function Export-ClientPack([string]$Destination) {
    if (-not (Test-Path -LiteralPath (Join-Path $paths.Client 'root.crt'))) { throw '服务器上不存在有效员工访问包，请使用安装包 Repair 重新生成。' }
    [void](Refresh-ClientPackHostnameMapping)
    if ([string]::IsNullOrWhiteSpace($Destination)) {
        # Re-exporting should never overwrite the package that may already be
        # in use by staff.  Keep the familiar first folder name, then create a
        # timestamped sibling for later exports instead of making the operator
        # manually clean up or choose a path.
        $baseDestination = [IO.Path]::GetFullPath((Join-Path ([Environment]::GetFolderPath('Desktop')) '智序系统-员工访问包'))
        $destinationFull = $baseDestination
        if (Test-Path -LiteralPath $destinationFull) {
            $suffix = Get-Date -Format 'yyyyMMdd-HHmmss'
            $destinationFull = "$baseDestination-$suffix"
            $attempt = 2
            while (Test-Path -LiteralPath $destinationFull) {
                $destinationFull = "$baseDestination-$suffix-$attempt"
                $attempt++
                if ($attempt -gt 100) { throw '无法为员工访问包分配不覆盖旧包的新导出目录。' }
            }
            Write-Warn "原员工访问包已保留；本次将导出到新目录：$destinationFull"
        }
    } else {
        $destinationFull = [IO.Path]::GetFullPath($Destination)
        if (Test-Path -LiteralPath $destinationFull) { throw "目标已存在，拒绝覆盖：$destinationFull" }
    }
    New-Item -ItemType Directory -Path $destinationFull | Out-Null
    Get-ChildItem -LiteralPath $paths.Client -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $destinationFull -Recurse -Force }
    $desktopState = Get-State
    $desktopAddresses = if ($desktopState.PSObject.Properties['httpsEndpoints']) { @($desktopState.httpsEndpoints) } else { @($desktopState.serverAddress) }
    Write-DesktopEmployeeConnection -Addresses $desktopAddresses -DestinationDirectory $destinationFull | Out-Null
    Write-Ok "员工访问包已导出：$destinationFull"
}

function Uninstall-ServicesOnly {
    if (-not $Force) {
        if ($NonInteractive) { throw '非交互卸载必须同时使用 -Force。' }
        $answer = Read-Host '此操作会移除服务和防火墙规则，但绝不删除数据库、附件、备份和配置。请输入 UNINSTALL 继续'
        if ($answer -cne 'UNINSTALL') { Write-Host '已取消。'; return }
    }
    Stop-ServiceSafe $script:MaintenanceBrokerServiceName
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    Stop-ServiceSafe $script:PostgresServiceName
    foreach ($item in @(@($script:MaintenanceBrokerServiceName, (Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.exe')), @($script:CaddyServiceName, (Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.exe')), @($script:AppServiceName, (Join-Path $paths.AppServiceTools 'ZhiXuApp.exe')))) {
        if (Get-ServiceOrNull $item[0]) {
            if (Test-Path -LiteralPath $item[1]) { & $item[1] 'uninstall' | Out-Null }
            else { & sc.exe delete $item[0] | Out-Null }
        }
    }
    if (Get-ServiceOrNull $script:PostgresServiceName) {
        $pgCtl = Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_ctl.exe'
        if (Test-Path -LiteralPath $pgCtl) { & $pgCtl unregister -N $script:PostgresServiceName | Out-Null }
        else { & sc.exe delete $script:PostgresServiceName | Out-Null }
    }
    Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    & schtasks.exe /Delete /TN $script:BackupTaskName /F 2>$null | Out-Null
    & schtasks.exe /Delete /TN $script:LogCleanupTaskName /F 2>$null | Out-Null
    Remove-NetworkRollbackTask
    Write-Ok 'Windows 服务、计划任务和防火墙规则已移除'
    Write-Host "业务数据完整保留在：$InstallRoot" -ForegroundColor Yellow
    Write-Host '若要恢复运行，请从原离线交付包运行已签名的 Install-System.exe，并传入 -Repair。'
}

function Show-Menu {
    while ($true) {
        Write-Host "`n=== 智序企业管理系统运维中心 ===" -ForegroundColor Cyan
        Write-Host '1. 查看状态       2. 启动系统       3. 重启系统'
        Write-Host '4. 停止系统       5. 立即备份       6. 从备份恢复'
        Write-Host '7. 一键离线升级   8. 恢复上一版本   9. 生成诊断包'
        Write-Host '10. 导出员工访问包 11. 导出灾难恢复密钥包 12. 打开系统'
        Write-Host '13. 清理过期日志  14. 卸载服务（保留数据）  15. 恢复失败升级'
        Write-Host '16. 固定当前服务器 IP（需已做路由器保留）  17. 恢复 DHCP 自动获取'
        Write-Host '18. 配置手机安全直连（公司 Wi-Fi HTTPS）  0. 退出'
        $choice = Read-Host '请选择'
        try {
            switch ($choice) {
                '1' { Show-Status }
                '2' { Invoke-WithSystemOperationLock { Start-System } }
                '3' { Invoke-WithSystemOperationLock { Restart-System } }
                '4' { Invoke-WithSystemOperationLock { Stop-System } }
                '5' { Invoke-WithSystemOperationLock { New-SystemBackup -RequestedPath $null | Out-Null } }
                '6' { $file = Read-Host '请输入备份 ZIP 完整路径'; Invoke-WithSystemOperationLock { Restore-SystemBackup $file } }
                '7' { $package = Read-Host '请输入离线升级包目录完整路径'; Invoke-WithSystemOperationLock { Install-OfflineUpgrade $package } }
                '8' { Invoke-WithSystemOperationLock { Rollback-PreviousVersion } }
                '9' { Invoke-WithSystemOperationLock { New-Diagnostics $null } }
                '10' { Invoke-WithSystemOperationLock { Export-ClientPack $null } }
                '11' { Invoke-WithSystemOperationLock { Export-RecoveryKeyPackage $null | Out-Null } }
                '12' { Invoke-WithSystemOperationLock { Assert-NoRecoveryRequired; Start-Process ("https://{0}/" -f (Get-State).serverAddress) } }
                '13' { Invoke-WithSystemOperationLock { Remove-ExpiredLogs } }
                '14' { Invoke-WithSystemOperationLock { Uninstall-ServicesOnly } }
                '15' { Invoke-WithSystemOperationLock { Recover-FailedUpgrade } }
                '16' { Fix-ServerIpv4 }
                '17' { Invoke-WithSystemOperationLock { Restore-ServerDhcp $null } }
                '18' { Invoke-WithSystemOperationLock { Configure-MobileAccess } }
                '0' { return }
                default { Write-Host '无效选择。' -ForegroundColor Yellow }
            }
        } catch { Write-Host "操作失败：$($_.Exception.Message)" -ForegroundColor Red }
    }
}

function Invoke-ManagedOperation([scriptblock]$Operation) {
    if ($InternalLockHeld) {
        if ($env:ZHIXU_INSTALL_TRANSACTION -ne '1' -or $Action -ne 'ExportRecovery') { throw 'InternalLockHeld 只能由受保护的安装事务用于导出灾备密钥。' }
        & $Operation
    } else { Invoke-WithSystemOperationLock -ScriptBlock $Operation }
}

Assert-Administrator
$isScheduledNetworkRollback = $Action -eq 'RestoreDhcp' -and $NonInteractive -and -not [string]::IsNullOrWhiteSpace($NetworkRollbackToken)
if ($isScheduledNetworkRollback) {
    Assert-NetworkRollbackInstallation
    Restore-ServerDhcp $NetworkRollbackToken
} else {
    Assert-Installed
    $proxyBypassLifecycleActions = @('Menu', 'Status', 'Start', 'Restart', 'Upgrade', 'Recover', 'Open')
    if ($proxyBypassLifecycleActions -contains $Action) { Ensure-ZhiXuInteractiveUserLocalHostnameProxyBypass }
    switch ($Action) {
        'Menu' { if ($NonInteractive) { throw '非交互模式必须指定具体 Action。' }; Show-Menu }
        'Status' { Show-Status }
        'Start' { Invoke-ManagedOperation { Start-System } }
        'Stop' { Invoke-ManagedOperation { Stop-System } }
        'Restart' { Invoke-ManagedOperation { Restart-System } }
        'Backup' { Invoke-ManagedOperation { New-SystemBackup -RequestedPath $BackupPath -Quiet:$NonInteractive | Out-Null } }
        'Restore' { Invoke-ManagedOperation { Restore-SystemBackup $RestorePath } }
        'Upgrade' { Invoke-ManagedOperation { Install-OfflineUpgrade $UpgradePackage } }
        'Rollback' { Invoke-ManagedOperation { Rollback-PreviousVersion } }
        'Recover' { Invoke-ManagedOperation { Recover-FailedUpgrade } }
        'Cleanup' { Invoke-ManagedOperation { Remove-ExpiredLogs } }
        'Diagnostics' { Invoke-ManagedOperation { New-Diagnostics $OutputPath } }
        'ExportClient' { Invoke-ManagedOperation { Export-ClientPack $OutputPath } }
        'ExportRecovery' { Invoke-ManagedOperation { Export-RecoveryKeyPackage $OutputPath | Out-Null } }
        'FixServerIp' { Fix-ServerIpv4 }
        'RestoreDhcp' { Invoke-ManagedOperation { Restore-ServerDhcp $NetworkRollbackToken } }
        'ConfigureMobileAccess' { Invoke-ManagedOperation { Configure-MobileAccess } }
        'Open' { Invoke-ManagedOperation { Assert-NoRecoveryRequired; Start-Process ("https://{0}/" -f (Get-State).serverAddress) } }
        'Uninstall' { Invoke-ManagedOperation { Uninstall-ServicesOnly } }
    }
}
