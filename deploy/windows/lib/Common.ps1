Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:ProductName = '智序企业管理系统'
$script:ProductId = 'ZhiXuSystem'
$script:DefaultInstallRoot = Join-Path $env:ProgramData $script:ProductId
$script:PostgresServiceName = 'ZhiXuPostgreSQL'
$script:AppServiceName = 'ZhiXuApp'
$script:CaddyServiceName = 'ZhiXuCaddy'
$script:MaintenanceBrokerServiceName = 'ZhiXuMaintenanceBroker'
$script:FirewallRuleName = '智序企业管理系统 HTTPS（内网）'
$script:BackupTaskName = '智序企业管理系统-每日备份'
$script:LogCleanupTaskName = '智序企业管理系统-日志清理'
$script:OperationMutexName = 'Global\ZhiXuSystem-Operations-v1'
$script:BootstrapRegistrySubKey = 'SOFTWARE\ZhiXuSystem'

function Write-Step([string]$Message) {
    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "[完成] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Warning $Message
}

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Administrator {
    if (-not (Test-Administrator)) {
        throw '此操作必须以管理员身份运行。请双击随包的 Install-System.exe/Manage-System.exe 并接受 UAC；仅隔离测试包使用同目录 CMD。'
    }
}

function Get-SupportedWindowsInfo {
    $os = Get-CimInstance Win32_OperatingSystem
    $caption = [string]$os.Caption
    $build = [int]$os.BuildNumber
    $productType = [int]$os.ProductType
    $sku = [int]$os.OperatingSystemSKU
    $isDomainController = $productType -eq 2
    $isServer = $productType -eq 3
    $supported = $false
    $family = ''
    $profile = ''

    # Win32_OperatingSystem.OperatingSystemSKU values from the Windows SDK:
    # 4/27 = Enterprise(/N), 48/49 = Pro(/N), 161/162 = Pro for Workstations(/N)。
    # 98/99/100/101 = Home N/China/Single Language/Core；家庭公司 Internal 版允许安装，
    # 但会明确提示磁盘加密与集中策略能力弱于 Pro/Enterprise。
    # 7/8 = Server Standard/Datacenter Desktop Experience；12/13 = 对应 Server Core。
    $homeSkus = @(98, 99, 100, 101)
    $workstationSkus = @(4, 27, 48, 49, 98, 99, 100, 101, 161, 162)
    $serverSkus = @(7, 8)
    if ($isServer) {
        if ($serverSkus -contains $sku -and ($build -eq 20348 -or $build -eq 26100)) {
            $supported = $true
            $profile = 'Server'
            if ($caption -match '2025' -or $build -eq 26100) { $family = 'Windows Server 2025' }
            else { $family = 'Windows Server 2022' }
        }
    } elseif ($productType -eq 1 -and $workstationSkus -contains $sku -and $build -ge 22000) {
        $supported = $true
        $family = 'Windows 11'
        $profile = 'Workstation'
    }

    [pscustomobject]@{
        Caption = $caption
        Version = [string]$os.Version
        Build = $build
        IsServer = $isServer
        IsDomainController = $isDomainController
        ProductType = $productType
        OperatingSystemSKU = $sku
        IsHome = ($homeSkus -contains $sku)
        Family = $family
        Profile = $profile
        Supported = $supported
    }
}

function Assert-SupportedWindows([switch]$AllowUnsupported) {
    $info = Get-SupportedWindowsInfo
    if ($info.IsDomainController) {
        throw '拒绝安装到 Active Directory 域控制器（ProductType=2）。请使用独立成员服务器或 Windows 11 专机。'
    }
    $eligibleWorkstationSkus = @(4, 27, 48, 49, 98, 99, 100, 101, 161, 162)
    $eligibleServerSkus = @(7, 8)
    if (($info.ProductType -eq 1 -and $eligibleWorkstationSkus -notcontains $info.OperatingSystemSKU) -or
        ($info.ProductType -eq 3 -and $eligibleServerSkus -notcontains $info.OperatingSystemSKU) -or
        $info.ProductType -notin @(1, 3)) {
        throw "拒绝不支持的 Windows 版本/SKU（ProductType=$($info.ProductType), SKU=$($info.OperatingSystemSKU)）。仅允许 Windows 11 Home/Pro/Enterprise/Workstations 或批准的 Windows Server Desktop Experience。"
    }
    if (($info.ProductType -eq 1 -and $info.Build -lt 22000) -or ($info.ProductType -eq 3 -and $info.Build -lt 20348)) {
        throw "拒绝低于安全支持下限的 Windows 内部版本 $($info.Build)。AllowUnsupportedWindows 只允许合格 SKU 的未来版本，不能放行 Windows 10 或 Server 2022 之前版本。"
    }
    if (-not $info.Supported -and -not $AllowUnsupported) {
        throw "不支持当前系统：$($info.Caption)（内部版本 $($info.Build)）。本交付包仅支持 Windows 11 Home/Pro/Enterprise/Workstations 和 Windows Server 2022/2025 Desktop Experience。"
    }
    if ($info.IsHome) { Write-Warn '检测到 Windows 11 Home。家庭公司内部部署可以继续，但 Home 缺少完整 BitLocker 与集中组策略能力；正式服务器仍建议使用 Pro/Enterprise 或 Windows Server。' }
    if (-not $info.Supported -and $AllowUnsupported) { Write-Warn '已仅对合格 SKU 的未来/未验证内部版本放行。此开关不能绕过域控制器或其他未批准 SKU。' }
    return $info
}

function Enter-SystemOperationLock([int]$TimeoutSeconds = 0) {
    $createdNew = $false
    try {
        $mutex = New-Object Threading.Mutex($false, $script:OperationMutexName, [ref]$createdNew)
    } catch {
        throw "无法创建全局运维互斥锁：$($_.Exception.Message)"
    }
    $acquired = $false
    try {
        try { $acquired = $mutex.WaitOne([TimeSpan]::FromSeconds($TimeoutSeconds)) }
        catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (-not $acquired) { throw '另一个安装、备份、恢复或升级操作正在进行。请稍后重试。' }
        return $mutex
    } catch {
        $mutex.Dispose()
        throw
    }
}

function Exit-SystemOperationLock($Mutex) {
    if ($null -eq $Mutex) { return }
    try { $Mutex.ReleaseMutex() } catch { }
    $Mutex.Dispose()
}

function Get-SystemBootstrapMarker {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $key = $base.OpenSubKey($script:BootstrapRegistrySubKey, $false)
        if ($null -eq $key) { return $null }
        try {
            $security = $key.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access)
            if (-not $security.AreAccessRulesProtected) { throw 'HKLM 安装引导标记 DACL 仍在继承。' }
            $allowedSids = @('S-1-5-18', 'S-1-5-32-544')
            $ownerSid = $security.GetOwner([Security.Principal.SecurityIdentifier]).Value
            if ($allowedSids -notcontains $ownerSid) { throw 'HKLM 安装引导标记所有者无效。' }
            $present = @{}
            foreach ($entry in $security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
                $sid = [string]$entry.IdentityReference.Value
                if ($entry.IsInherited -or $entry.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $allowedSids -notcontains $sid) {
                    throw "HKLM 安装引导标记含未授权 ACE：$sid"
                }
                $present[$sid] = $true
            }
            foreach ($sid in $allowedSids) { if (-not $present.ContainsKey($sid)) { throw "HKLM 安装引导标记缺少必要主体：$sid" } }
            $root = [string]$key.GetValue('InstallRoot', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $id = [string]$key.GetValue('InstallId', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ([string]::IsNullOrWhiteSpace($root) -or $id -notmatch '^[0-9a-f]{32}$') { throw 'HKLM 安装引导标记格式无效。' }
            return [pscustomobject]@{ InstallRoot = [IO.Path]::GetFullPath($root).TrimEnd('\'); InstallId = $id.ToLowerInvariant() }
        } finally { $key.Dispose() }
    } finally { $base.Dispose() }
}

function Initialize-SystemBootstrapMarker([string]$InstallRoot) {
    $expectedRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    $existing = Get-SystemBootstrapMarker
    if ($existing) {
        if (-not ([string]$existing.InstallRoot).Equals($expectedRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw "本机已有其他安装根的 HKLM 引导标记：$($existing.InstallRoot)"
        }
        return $existing
    }
    $installId = [Guid]::NewGuid().ToString('N')
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $key = $base.CreateSubKey($script:BootstrapRegistrySubKey, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree)
        if ($null -eq $key) { throw '无法创建 HKLM 安装引导标记。' }
        try {
            $security = New-Object Security.AccessControl.RegistrySecurity
            $security.SetAccessRuleProtection($true, $false)
            $adminSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
            $systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
            $security.SetOwner($adminSid)
            foreach ($sid in @($systemSid, $adminSid)) {
                $rule = New-Object Security.AccessControl.RegistryAccessRule($sid, [Security.AccessControl.RegistryRights]::FullControl, [Security.AccessControl.InheritanceFlags]::ContainerInherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
                $security.AddAccessRule($rule) | Out-Null
            }
            $key.SetAccessControl($security)
            $key.SetValue('InstallRoot', $expectedRoot, [Microsoft.Win32.RegistryValueKind]::String)
            $key.SetValue('InstallId', $installId, [Microsoft.Win32.RegistryValueKind]::String)
            $key.Flush()
        } finally { $key.Dispose() }
    } finally { $base.Dispose() }
    $created = Get-SystemBootstrapMarker
    if (-not $created -or -not ([string]$created.InstallRoot).Equals($expectedRoot, [StringComparison]::OrdinalIgnoreCase) -or [string]$created.InstallId -ne $installId) {
        throw 'HKLM 安装引导标记写入后回读不一致。'
    }
    return $created
}

function Reset-IncompleteSystemBootstrapMarker([string]$InstallRoot) {
    if (Get-Item -LiteralPath ([IO.Path]::GetFullPath($InstallRoot)) -Force -ErrorAction SilentlyContinue) {
        throw '安装根已经存在，绝不自动重建不完整的 HKLM 引导标记。'
    }
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $software = $base.OpenSubKey('SOFTWARE', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree)
        if ($null -eq $software) { throw '无法打开 HKLM\SOFTWARE 以修复断电遗留标记。' }
        try {
            $security = $software.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access)
            $ownerSid = $security.GetOwner([Security.Principal.SecurityIdentifier]).Value
            if ($ownerSid -notin @('S-1-5-18', 'S-1-5-32-544')) { throw 'HKLM\SOFTWARE 所有者异常，拒绝自动修复标记。' }
            $trustedWriteSids = @('S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')
            $dangerous = [Security.AccessControl.RegistryRights]::SetValue -bor [Security.AccessControl.RegistryRights]::CreateSubKey -bor
                [Security.AccessControl.RegistryRights]::Delete -bor [Security.AccessControl.RegistryRights]::ChangePermissions -bor [Security.AccessControl.RegistryRights]::TakeOwnership
            foreach ($entry in $security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
                if ($entry.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
                    (($entry.RegistryRights -band $dangerous) -ne 0) -and $trustedWriteSids -notcontains [string]$entry.IdentityReference.Value) {
                    throw "HKLM\SOFTWARE 向非受信主体授予写/删除/改权权限：$($entry.IdentityReference.Value)"
                }
            }
            $software.DeleteSubKeyTree('ZhiXuSystem', $false)
            $software.Flush()
        } finally { $software.Dispose() }
    } finally { $base.Dispose() }
}

function Assert-SystemBootstrapMarker([string]$InstallRoot, [string]$InstallId) {
    $marker = Get-SystemBootstrapMarker
    $expectedRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    if (-not $marker -or -not ([string]$marker.InstallRoot).Equals($expectedRoot, [StringComparison]::OrdinalIgnoreCase) -or
        [string]::IsNullOrWhiteSpace($InstallId) -or [string]$marker.InstallId -cne $InstallId.ToLowerInvariant()) {
        throw 'HKLM 安装引导标记与受保护状态不匹配；拒绝信任预建目录或继续运维。'
    }
}

function Invoke-WithSystemOperationLock {
    param([Parameter(Mandatory = $true)][scriptblock]$ScriptBlock, [int]$TimeoutSeconds = 0)
    $mutex = Enter-SystemOperationLock -TimeoutSeconds $TimeoutSeconds
    try { & $ScriptBlock } finally { Exit-SystemOperationLock $mutex }
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(ValueFromRemainingArguments = $true)][string[]]$ArgumentList,
        [switch]$IgnoreExitCode
    )
    & $FilePath @ArgumentList
    $code = $LASTEXITCODE
    if (-not $IgnoreExitCode -and $code -ne 0) {
        throw "命令执行失败（退出码 $code）：$FilePath $($ArgumentList -join ' ')"
    }
    return $code
}

function Get-ServiceOrNull([string]$Name) {
    return Get-Service -Name $Name -ErrorAction SilentlyContinue
}

function Wait-ServiceState {
    param([string]$Name, [string]$State, [int]$TimeoutSeconds = 45)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        $service = Get-ServiceOrNull $Name
        if ($null -ne $service -and [string]$service.Status -eq $State) { return }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    throw "等待服务 $Name 进入 $State 状态超时。"
}

function Stop-ServiceSafe([string]$Name) {
    $service = Get-ServiceOrNull $Name
    if ($null -eq $service -or $service.Status -eq 'Stopped') { return }
    try {
        Stop-Service -Name $Name -Force
    } catch {
        # WinSW can report a transient Stop-Service error after the wrapped
        # process has already reached Stopped. Accept only that observed
        # terminal state; every other failure remains fail-closed.
        $stopFailure = $_
        try { Wait-ServiceState -Name $Name -State 'Stopped' -TimeoutSeconds 15 }
        catch { throw $stopFailure }
        return
    }
    Wait-ServiceState -Name $Name -State 'Stopped'
}

function Start-ServiceSafe([string]$Name) {
    $service = Get-ServiceOrNull $Name
    if ($null -eq $service) { throw "服务不存在：$Name" }
    if ($service.Status -ne 'Running') { Start-Service -Name $Name }
    Wait-ServiceState -Name $Name -State 'Running'
}

function New-SecureRandomString([int]$Length = 48) {
    if ($Length -lt 16) { throw '随机字符串长度不能小于 16。' }
    $sets = @(
        'ABCDEFGHJKLMNPQRSTUVWXYZ',
        'abcdefghijkmnopqrstuvwxyz',
        '23456789',
        '!@#%_-+=' 
    )
    $all = ($sets -join '')
    $rng = New-Object Security.Cryptography.RNGCryptoServiceProvider
    try {
        $chars = New-Object System.Collections.Generic.List[char]
        foreach ($set in $sets) { $chars.Add($set[(Get-CryptoIndex $rng $set.Length)]) }
        while ($chars.Count -lt $Length) { $chars.Add($all[(Get-CryptoIndex $rng $all.Length)]) }
        for ($i = $chars.Count - 1; $i -gt 0; $i--) {
            $j = Get-CryptoIndex $rng ($i + 1)
            $tmp = $chars[$i]; $chars[$i] = $chars[$j]; $chars[$j] = $tmp
        }
        return -join $chars
    } finally {
        $rng.Dispose()
    }
}

function Get-CryptoIndex($Rng, [int]$Maximum) {
    $bytes = New-Object byte[] 4
    $range = [uint64][uint32]::MaxValue + [uint64]1
    $limit = $range - ($range % [uint64]$Maximum)
    do {
        $Rng.GetBytes($bytes)
        $value = [BitConverter]::ToUInt32($bytes, 0)
    } while ([uint64]$value -ge $limit)
    return [int]([uint64]$value % [uint64]$Maximum)
}

function ConvertTo-UrlComponent([string]$Value) {
    return [Uri]::EscapeDataString($Value)
}

function ConvertTo-XmlText([string]$Value) {
    return [Security.SecurityElement]::Escape($Value)
}

function Read-KeyValueFile([string]$Path) {
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $values }
    foreach ($line in Get-Content -LiteralPath $Path -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line) -or $line.TrimStart().StartsWith('#')) { continue }
        $index = $line.IndexOf('=')
        if ($index -lt 1) { continue }
        $values[$line.Substring(0, $index).Trim()] = $line.Substring($index + 1)
    }
    return $values
}

function Write-KeyValueFile([string]$Path, [System.Collections.IDictionary]$Values) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('# 由安装程序生成。包含敏感信息；禁止通过聊天、邮件或网盘发送。')
    foreach ($key in ($Values.Keys | Sort-Object)) {
        $value = [string]$Values[$key]
        if ($value.Contains("`r") -or $value.Contains("`n")) { throw "配置项 $key 不能包含换行。" }
        $lines.Add("$key=$value")
    }
    $temporary = Join-Path $parent ('.' + (Split-Path -Leaf $Path) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $previous = $Path + '.previous'
    try {
        $encoding = New-Object Text.UTF8Encoding($false)
        $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
        try {
            $writer = New-Object IO.StreamWriter($stream, $encoding)
            try { foreach ($line in $lines) { $writer.WriteLine($line) }; $writer.Flush(); $stream.Flush($true) }
            finally { $writer.Dispose() }
        } finally { if ($stream) { $stream.Dispose() } }
        Set-RestrictedAcl -Path $temporary
        $roundTrip = Read-KeyValueFile $temporary
        if ($roundTrip.Count -ne $Values.Count) { throw '生产配置原子写入后的键数量校验失败。' }
        foreach ($key in $Values.Keys) {
            if (-not $roundTrip.ContainsKey($key) -or [string]$roundTrip[$key] -cne [string]$Values[$key]) { throw "生产配置原子写入校验失败：$key" }
        }
        if (Test-Path -LiteralPath $Path -PathType Leaf) {
            if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Force }
            [IO.File]::Replace($temporary, $Path, $previous, $true)
            Set-RestrictedAcl -Path $previous
        } else { Move-Item -LiteralPath $temporary -Destination $Path }
        Set-RestrictedAcl -Path $Path
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

function Set-RestrictedAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$NetworkServiceRead,
        [switch]$NetworkServiceModify,
        [switch]$UsersRead,
        [string[]]$ServiceRead = @(),
        [string[]]$ServiceModify = @()
    )
    if (-not (Test-Path -LiteralPath $Path)) { throw "ACL 目标不存在：$Path" }
    $isDirectory = Test-Path -LiteralPath $Path -PathType Container
    $security = if ($isDirectory) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $security.SetAccessRuleProtection($true, $false)
    # 所有续装信任根统一归 Builtin Administrators 所有；不能依赖“当前管理员个人 SID”。
    $trustedOwner = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $security.SetOwner($trustedOwner)
    $inheritance = if ($isDirectory) { [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [Security.AccessControl.InheritanceFlags]::None }
    $propagation = [Security.AccessControl.PropagationFlags]::None
    $allow = [Security.AccessControl.AccessControlType]::Allow
    $expectedSids = New-Object System.Collections.Generic.List[string]
    $addRule = {
        param([Security.Principal.IdentityReference]$Identity, [Security.AccessControl.FileSystemRights]$Rights)
        $sid = $Identity.Translate([Security.Principal.SecurityIdentifier])
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, $Rights, $inheritance, $propagation, $allow)
        $security.AddAccessRule($rule) | Out-Null
        $expectedSids.Add($sid.Value)
    }
    & $addRule (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')) ([Security.AccessControl.FileSystemRights]::FullControl)
    & $addRule (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')) ([Security.AccessControl.FileSystemRights]::FullControl)
    if ($NetworkServiceModify) { & $addRule (New-Object Security.Principal.SecurityIdentifier('S-1-5-20')) ([Security.AccessControl.FileSystemRights]::Modify) }
    elseif ($NetworkServiceRead) { & $addRule (New-Object Security.Principal.SecurityIdentifier('S-1-5-20')) ([Security.AccessControl.FileSystemRights]::ReadAndExecute) }
    if ($UsersRead) { & $addRule (New-Object Security.Principal.SecurityIdentifier('S-1-5-11')) ([Security.AccessControl.FileSystemRights]::ReadAndExecute) }
    foreach ($service in $ServiceRead) { & $addRule (New-Object Security.Principal.NTAccount("NT SERVICE\$service")) ([Security.AccessControl.FileSystemRights]::ReadAndExecute) }
    foreach ($service in $ServiceModify) { & $addRule (New-Object Security.Principal.NTAccount("NT SERVICE\$service")) ([Security.AccessControl.FileSystemRights]::Modify) }
    Set-Acl -LiteralPath $Path -AclObject $security
    $verified = Get-Acl -LiteralPath $Path
    if (-not $verified.AreAccessRulesProtected) { throw "ACL 仍在继承：$Path" }
    $verifiedOwner = (New-Object Security.Principal.NTAccount([string]$verified.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($verifiedOwner -ne $trustedOwner.Value) { throw "ACL 所有者回读不一致：$Path（$verifiedOwner）" }
    foreach ($entry in $verified.Access) {
        $sid = $entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($entry.AccessControlType -ne $allow -or $expectedSids -notcontains $sid) { throw "ACL 含未授权显式 ACE（$sid）：$Path" }
    }
}

function New-RestrictedDirectory([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if (Get-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue) { throw "受限目录必须原子新建，目标已存在：$full" }
    $security = New-Object Security.AccessControl.DirectorySecurity
    $security.SetAccessRuleProtection($true, $false)
    $owner = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $security.SetOwner($owner)
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    foreach ($sid in @((New-Object Security.Principal.SecurityIdentifier('S-1-5-18')), $owner)) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
        $security.AddAccessRule($rule) | Out-Null
    }
    [IO.Directory]::CreateDirectory($full, $security) | Out-Null
    Assert-TrustedAdminOnlyPath -Path $full -RequireContainer
    return $full
}

function Assert-NoReparsePath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$RequireLeaf,
        [switch]$RequireContainer
    )
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ([string]::IsNullOrWhiteSpace($root)) { throw "无法确定路径根：$Path" }
    $relative = $full.Substring($root.Length).Trim('\')
    $current = $root
    if (Test-Path -LiteralPath $current) {
        $rootItem = Get-Item -LiteralPath $current -Force
        if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "路径根是 reparse point，拒绝继续：$current" }
    }
    if (-not [string]::IsNullOrWhiteSpace($relative)) {
        foreach ($component in $relative.Split('\')) {
            $current = Join-Path $current $component
            if (-not (Test-Path -LiteralPath $current)) { break }
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "路径包含 reparse point/符号链接：$current" }
        }
    }
    if ($RequireLeaf -and -not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "要求普通文件但目标不是文件：$full" }
    if ($RequireContainer -and -not (Test-Path -LiteralPath $full -PathType Container)) { throw "要求目录但目标不是目录：$full" }
}

function Assert-NoReparseTree {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        # 某些由 LocalSystem 独占的运行时日志目录不向提升后的管理员授予列举权限。
        # 调用方只能传入位于当前受检根目录内的、精确匹配的目录；其自身仍须不是 reparse point。
        [string[]]$OpaqueDirectories = @()
    )
    Assert-NoReparsePath -Path $Path -RequireContainer
    $treeRoot = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    $treePrefix = $treeRoot + '\'
    $opaque = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
    foreach ($candidate in @($OpaqueDirectories)) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { throw '不透明目录路径不能为空。' }
        $fullCandidate = [IO.Path]::GetFullPath($candidate).TrimEnd('\')
        if (-not $fullCandidate.StartsWith($treePrefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "不透明目录越出受检树：$fullCandidate"
        }
        [void]$opaque.Add($fullCandidate)
    }
    $pending = New-Object System.Collections.Generic.Queue[string]
    $pending.Enqueue($treeRoot)
    while ($pending.Count -gt 0) {
        $directory = $pending.Dequeue()
        # 不使用 PowerShell provider 枚举：它会在 materialize 子项时读取子目录属性，
        # 即使该目录是已知的 SYSTEM-only journal 也会提前 Access denied。原始目录枚举
        # 只从已验证父目录取得名称，先精确识别密封目录，其余项仍逐一读取属性并拒绝 link。
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $itemPath = [IO.Path]::GetFullPath($entry).TrimEnd('\')
            if ($opaque.Contains($itemPath)) { continue }
            $item = Get-Item -LiteralPath $itemPath -Force -ErrorAction Stop
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "目录树包含 reparse point/符号链接：$($item.FullName)" }
            if ($item.PSIsContainer) {
                $pending.Enqueue($itemPath)
            }
        }
    }
}

function Assert-TrustedAdminOnlyPath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$RequireLeaf,
        [switch]$RequireContainer
    )
    Assert-NoReparsePath -Path $Path -RequireLeaf:$RequireLeaf -RequireContainer:$RequireContainer
    $acl = Get-Acl -LiteralPath $Path
    $allowedSids = @('S-1-5-18', 'S-1-5-32-544')
    try { $ownerSid = $acl.Owner.Translate([Security.Principal.SecurityIdentifier]).Value }
    catch {
        try { $ownerSid = (New-Object Security.Principal.NTAccount([string]$acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { throw "无法确认受信路径所有者：$Path" }
    }
    if ($allowedSids -notcontains $ownerSid) { throw "受信路径所有者不是 SYSTEM 或 Builtin Administrators：$Path（$ownerSid）" }
    if (-not $acl.AreAccessRulesProtected) { throw "受信路径 DACL 仍在继承，拒绝作为续装状态：$Path" }
    $present = @{}
    foreach ($entry in $acl.Access) {
        $sid = $entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($entry.IsInherited -or $entry.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $allowedSids -notcontains $sid) {
            throw "受信路径 DACL 含非 SYSTEM/Administrators 的 ACE：$Path（$sid）"
        }
        $present[$sid] = $true
    }
    foreach ($requiredSid in $allowedSids) {
        if (-not $present.ContainsKey($requiredSid)) { throw "受信路径 DACL 缺少必要主体 $requiredSid：$Path" }
    }
}

function Assert-SealedSystemJournalParent([string]$Path) {
    # `maintenance\\system-journal` 是唯一允许不透明的子树。此父目录必须保持
    # 产品既定 ACL：SYSTEM/Administrators 全控制，应用服务至多读取。这样低权主体
    # 无法把固定名称替换为 junction 或在其中预置可被管理员误用的对象。
    Assert-NoReparsePath -Path $Path -RequireContainer
    $acl = Get-Acl -LiteralPath $Path
    $trustedSids = @('S-1-5-18', 'S-1-5-32-544')
    try { $ownerSid = $acl.Owner.Translate([Security.Principal.SecurityIdentifier]).Value }
    catch {
        try { $ownerSid = (New-Object Security.Principal.NTAccount([string]$acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { throw "无法确认密封 journal 父目录所有者：$Path" }
    }
    if ($trustedSids -notcontains $ownerSid) { throw "密封 journal 父目录所有者不受信：$Path（$ownerSid）" }
    if (-not $acl.AreAccessRulesProtected) { throw "密封 journal 父目录 DACL 仍在继承：$Path" }
    $appServiceSid = (New-Object Security.Principal.NTAccount("NT SERVICE\$script:AppServiceName")).Translate([Security.Principal.SecurityIdentifier]).Value
    $unsafeRights = [Security.AccessControl.FileSystemRights]::WriteData -bor
        [Security.AccessControl.FileSystemRights]::AppendData -bor
        [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor
        [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [Security.AccessControl.FileSystemRights]::WriteAttributes -bor
        [Security.AccessControl.FileSystemRights]::Delete -bor
        [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [Security.AccessControl.FileSystemRights]::TakeOwnership
    $present = @{}
    foreach ($entry in $acl.Access) {
        $sid = $entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($entry.IsInherited -or $entry.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) {
            throw "密封 journal 父目录含继承或拒绝 ACE：$Path（$sid）"
        }
        if ($trustedSids -contains $sid) {
            if (($entry.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) {
                throw "密封 journal 父目录的受信主体未获完整控制：$Path（$sid）"
            }
            $present[$sid] = $true
            continue
        }
        if ($sid -ne $appServiceSid) { throw "密封 journal 父目录含未授权主体：$Path（$sid）" }
        if (($entry.FileSystemRights -band $unsafeRights) -ne 0) { throw "应用服务对密封 journal 父目录拥有写入权限：$Path" }
    }
    foreach ($requiredSid in $trustedSids) {
        if (-not $present.ContainsKey($requiredSid)) { throw "密封 journal 父目录 DACL 缺少必要主体：$Path（$requiredSid）" }
    }
}

function Assert-TrustedExistingInstallState {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][string]$Config,
        [Parameter(Mandatory = $true)][string]$StateFile
    )
    # 必须先检查整个祖先链，不能通过一个已被替换的 junction 读取攻击者伪造的 state。
    Assert-NoReparsePath -Path $Root -RequireContainer
    Assert-TrustedAdminOnlyPath -Path $Root -RequireContainer
    Assert-TrustedAdminOnlyPath -Path $Config -RequireContainer
    Assert-TrustedAdminOnlyPath -Path $StateFile -RequireLeaf
    # Broker journal 由 LocalSystem 以 SYSTEM-only ACL 持有。先验证受信 Root、状态与
    # 可写性受控的 maintenance 父目录，再精确跳过这个唯一不可枚举的名称。
    $maintenanceRoot = Join-Path $Root 'maintenance'
    if (Test-Path -LiteralPath $maintenanceRoot -PathType Container) { Assert-SealedSystemJournalParent -Path $maintenanceRoot }
    $systemJournal = Join-Path $maintenanceRoot 'system-journal'
    Assert-NoReparseTree -Path $Root -OpaqueDirectories @($systemJournal)
}

function Assert-MinimumFreeSpace {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][Int64]$RequiredBytes,
        [string]$Operation = '当前操作'
    )
    if ($RequiredBytes -lt 0) { throw '磁盘空间预估不能为负数。' }
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ([string]::IsNullOrWhiteSpace($root)) { throw "无法确定目标卷：$Path" }
    $drive = New-Object IO.DriveInfo($root)
    if (-not $drive.IsReady) { throw "目标卷未就绪：$root" }
    if ($drive.AvailableFreeSpace -lt $RequiredBytes) {
        throw ('{0}需要至少 {1:N1} GB 可用空间，但 {2} 仅剩余 {3:N1} GB。' -f $Operation, ($RequiredBytes / 1GB), $root, ($drive.AvailableFreeSpace / 1GB))
    }
}

function Get-DirectorySize([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return [Int64]0 }
    # Windows PowerShell 5.1 emits no Measure-Object record at all for an empty
    # input pipeline.  Capture the pipeline as an array before reading Sum so an
    # empty optional directory (for example a new versions/backup branch during
    # an offline upgrade) correctly contributes zero bytes instead of aborting
    # the entire transaction with "property Sum was not found".
    $measurement = @(Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction Stop | Measure-Object -Property Length -Sum)
    if ($measurement.Count -eq 0 -or $null -eq $measurement[0].Sum) { return [Int64]0 }
    return [Int64]$measurement[0].Sum
}

function Get-SafeZipArchiveInfo {
    param(
        [Parameter(Mandatory = $true)][string]$Archive,
        [Parameter(Mandatory = $true)][string]$Destination,
        [int]$MaxEntries = 200000,
        [Int64]$MaxSingleFileBytes = 274877906944,
        [Int64]$MaxTotalUncompressedBytes = 1099511627776,
        [double]$MaxCompressionRatio = 200
    )
    $archivePath = [IO.Path]::GetFullPath($Archive)
    if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) { throw "ZIP 归档不存在：$archivePath" }
    if ($MaxEntries -lt 1 -or $MaxSingleFileBytes -lt 1 -or $MaxTotalUncompressedBytes -lt 1 -or $MaxCompressionRatio -le 1) { throw 'ZIP 安全限制配置无效。' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        $prefix = [IO.Path]::GetFullPath($Destination).TrimEnd('\') + '\'
        $seen = @{}
        [Int64]$totalUncompressed = 0
        [Int64]$totalCompressed = 0
        $fileCount = 0
        $entryCount = 0
        foreach ($entry in $zip.Entries) {
            $entryCount++
            if ($entryCount -gt $MaxEntries) { throw "ZIP 条目数量超过安全上限 $MaxEntries。" }
            $relative = ([string]$entry.FullName).Replace('/', '\')
            if ([string]::IsNullOrWhiteSpace($relative) -or [IO.Path]::IsPathRooted($relative)) { throw "ZIP 包含无效路径：$($entry.FullName)" }
            $candidate = [IO.Path]::GetFullPath((Join-Path $Destination $relative))
            if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "ZIP 包含越界路径：$($entry.FullName)" }
            $key = $candidate.ToLowerInvariant()
            if ($seen.ContainsKey($key)) { throw "ZIP 包含重复路径：$($entry.FullName)" }
            $seen[$key] = $true

            # Name 为空表示目录；只对实际文件累计解压体积和压缩比。
            if (-not [string]::IsNullOrEmpty([string]$entry.Name)) {
                $fileCount++
                [Int64]$length = $entry.Length
                [Int64]$compressedLength = $entry.CompressedLength
                if ($length -lt 0 -or $compressedLength -lt 0 -or $length -gt $MaxSingleFileBytes) { throw "ZIP 单文件大小超过安全上限：$($entry.FullName)" }
                if ($length -gt 0 -and $compressedLength -eq 0) { throw "ZIP 文件压缩比异常：$($entry.FullName)" }
                if ($compressedLength -gt 0 -and ([double]$length / [double]$compressedLength) -gt $MaxCompressionRatio) { throw "ZIP 单文件压缩比超过安全上限：$($entry.FullName)" }
                if ($totalUncompressed -gt ($MaxTotalUncompressedBytes - $length)) { throw 'ZIP 未压缩总量超过安全上限。' }
                $totalUncompressed += $length
                $totalCompressed += $compressedLength
            }
        }
        if ($fileCount -eq 0) { throw 'ZIP 归档不包含文件。' }
        if ($totalCompressed -eq 0 -or ([double]$totalUncompressed / [double]$totalCompressed) -gt $MaxCompressionRatio) { throw 'ZIP 总体压缩比超过安全上限。' }
        return [pscustomobject]@{
            Archive = $archivePath
            Entries = $entryCount
            Files = $fileCount
            UncompressedBytes = $totalUncompressed
            CompressedBytes = $totalCompressed
        }
    } finally { $zip.Dispose() }
}

function Test-VolumeEncryption([string]$Path) {
    try {
        $root = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path))
        $volume = Get-BitLockerVolume -MountPoint $root -ErrorAction Stop
        return $volume.ProtectionStatus -eq 'On'
    } catch { return $false }
}

function Assert-ServiceImagePath {
    param([string]$Name, [string[]]$AllowedExecutablePaths)
    $service = Get-CimInstance Win32_Service -Filter "Name='$Name'" -ErrorAction SilentlyContinue
    if (-not $service) { return }
    $imagePath = [Environment]::ExpandEnvironmentVariables([string]$service.PathName).Trim()
    $actualExecutable = $null
    if ($imagePath -match '^\s*"([^"]+)"') { $actualExecutable = $matches[1] }
    elseif ($imagePath -match '^\s*([^\s]+)') { $actualExecutable = $matches[1] }
    if ([string]::IsNullOrWhiteSpace($actualExecutable)) { throw "无法解析服务 $Name 的 ImagePath：$imagePath" }
    try { $actualExecutable = [IO.Path]::GetFullPath($actualExecutable) } catch { throw "服务 $Name 的 ImagePath 无效：$imagePath" }
    $allowed = $false
    foreach ($candidate in $AllowedExecutablePaths) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        $full = [IO.Path]::GetFullPath($candidate)
        if ($actualExecutable.Equals($full, [StringComparison]::OrdinalIgnoreCase)) { $allowed = $true; break }
    }
    if (-not $allowed) { throw "发现同名服务 $Name，但 ImagePath 不属于本安装目录：$imagePath" }
}

function Set-ServiceVirtualAccount([string]$Name) {
    # PowerShell 5.1 会丢弃空字符串 argv；虚拟服务账户本来就不需要 password=。
    & sc.exe config $Name obj= "NT SERVICE\$Name" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "配置服务虚拟账户失败：$Name" }
    & sc.exe sidtype $Name unrestricted | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "启用服务 SID 失败：$Name" }
    $service = Get-CimInstance Win32_Service -Filter "Name='$Name'"
    if (-not $service -or [string]$service.StartName -ne "NT SERVICE\$Name") { throw "服务账户回读不一致：$Name（$($service.StartName)）" }
}

function Configure-OperationalServiceResilience {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [string]$DependencyName
    )
    if (-not (Get-ServiceOrNull $Name)) { return }

    # Installation and maintenance callers deliberately switch web services to
    # demand. Call this only after a complete transaction, when normal
    # Automatic must be effective immediately at boot.
    if (-not [string]::IsNullOrWhiteSpace($DependencyName)) {
        & sc.exe config $Name depend= $DependencyName | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "配置服务依赖失败：$Name -> $DependencyName" }
    }
    & sc.exe config $Name start= auto | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "配置服务普通自动启动失败：$Name" }

    $registryPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name"
    $serviceRegistry = Get-ItemProperty -LiteralPath $registryPath -ErrorAction Stop
    $delayedProperty = $serviceRegistry.PSObject.Properties['DelayedAutoStart']
    if ($delayedProperty -and [int]$delayedProperty.Value -ne 0) {
        New-ItemProperty -LiteralPath $registryPath -Name DelayedAutoStart -PropertyType DWord -Value 0 -Force -ErrorAction Stop | Out-Null
    }

    & sc.exe failure $Name reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "配置服务故障恢复动作失败：$Name" }
    & sc.exe failureflag $Name 1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "配置服务非崩溃故障恢复标志失败：$Name" }

    $serviceInfo = Get-CimInstance Win32_Service -Filter "Name='$Name'" -ErrorAction Stop
    $serviceRegistry = Get-ItemProperty -LiteralPath $registryPath -ErrorAction Stop
    $delayedProperty = $serviceRegistry.PSObject.Properties['DelayedAutoStart']
    if ([string]$serviceInfo.StartMode -ne 'Auto' -or ($delayedProperty -and [int]$delayedProperty.Value -ne 0)) {
        throw "服务普通 Automatic 回读不一致：$Name"
    }
    if (-not [string]::IsNullOrWhiteSpace($DependencyName) -and -not (@($serviceRegistry.DependOnService) -contains $DependencyName)) {
        throw "服务依赖回读不一致：$Name -> $DependencyName"
    }
    if ($null -eq $serviceRegistry.FailureActions -or @($serviceRegistry.FailureActions).Count -lt 20 -or
        -not $serviceRegistry.PSObject.Properties['FailureActionsOnNonCrashFailures'] -or
        [int]$serviceRegistry.FailureActionsOnNonCrashFailures -ne 1) {
        throw "服务故障恢复策略回读不一致：$Name"
    }
}
function Write-JsonAtomic([string]$Path, $Value) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent)) { throw "原子写入目录不存在：$parent" }
    $temporary = Join-Path $parent ('.' + (Split-Path -Leaf $Path) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $replacementBackup = Join-Path $parent ('.' + (Split-Path -Leaf $Path) + '.' + [Guid]::NewGuid().ToString('N') + '.replace-backup')
    try {
        $json = $Value | ConvertTo-Json -Depth 8
        $encoding = New-Object Text.UTF8Encoding($false)
        $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
        try {
            $writer = New-Object IO.StreamWriter($stream, $encoding)
            try { $writer.Write($json); $writer.Flush(); $stream.Flush($true) }
            finally { $writer.Dispose() }
        } finally { if ($stream) { $stream.Dispose() } }
        Set-RestrictedAcl -Path $temporary
        if (Test-Path -LiteralPath $Path -PathType Leaf) { [IO.File]::Replace($temporary, $Path, $replacementBackup, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $Path }
        Set-RestrictedAcl -Path $Path
        # journal 返回成功前强制刷新已提交目标；后续业务 mutation 才能依赖磁盘上的最新阶段。
        $committed = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read, 4096, [IO.FileOptions]::WriteThrough)
        try { $committed.Flush($true) } finally { $committed.Dispose() }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
        if (Test-Path -LiteralPath $replacementBackup) { Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue }
    }
}

function Write-DesktopEmployeeConnection([string[]]$Addresses, [string]$DestinationDirectory) {
    # Public handoff contains only a URL. Never use Write-JsonAtomic here: it
    # deliberately makes private journals administrator-only, unlike this file.
    Assert-NoReparsePath -Path $DestinationDirectory -RequireContainer
    $valid = @($Addresses | Where-Object { (Test-SafeServerAddress ([string]$_)) -and $_ -notin @('localhost', '127.0.0.1') })
    if ($valid.Count -lt 1) { throw 'No valid company server endpoint for desktop handoff.' }
    $private = @($valid | Where-Object { Test-PrivateIPv4 ([string]$_) })
    $address = if ($private.Count -gt 0) { [string]$private[0] } else { [string]$valid[0] }
    $target = Join-Path $DestinationDirectory 'ZhiXu-Company-Connection.json'
    if (Test-Path -LiteralPath $target) {
        Assert-NoReparsePath -Path $target -RequireLeaf
        if ((Get-Item -LiteralPath $target).Length -gt 4096) { throw 'Existing handoff file is not a small connection descriptor.' }
        $existing = Get-Content -LiteralPath $target -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($existing.kind -ne 'zhixu-company-connection' -or $existing.version -ne 1) { throw 'Existing handoff file is not owned by this format.' }
    }
    $temporary = Join-Path $DestinationDirectory ('.zhixu-connection-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $value = [ordered]@{ kind = 'zhixu-company-connection'; version = 1; serverUrl = "https://$address" }
        $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes(($value | ConvertTo-Json) + "`n")
        $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        if (Test-Path -LiteralPath $target) { [IO.File]::Replace($temporary, $target, $null) }
        else { Move-Item -LiteralPath $temporary -Destination $target }
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
    return $target
}

function Get-CertificateSha256($Certificate) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Certificate.RawData))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Get-BackupManifestHmac([string]$Key, $Manifest) {
    if ([string]::IsNullOrWhiteSpace($Key)) { throw '缺少 BACKUP_INTEGRITY_KEY，无法验证业务备份真实性。' }
    $lines = New-Object System.Collections.Generic.List[string]
    $isDictionary = $Manifest -is [System.Collections.IDictionary]
    foreach ($name in @('product', 'formatVersion', 'applicationVersion', 'payloadManifestSha256', 'postgresMajor', 'encryptionKeyFingerprint', 'databaseSha256')) {
        if ($isDictionary) {
            $value = if ($Manifest.Contains($name)) { [string]$Manifest[$name] } else { '' }
        } else {
            $property = $Manifest.PSObject.Properties[$name]
            $value = if ($property) { [string]$property.Value } else { '' }
        }
        $lines.Add("$name=$value")
    }
    $files = if ($isDictionary -and $Manifest.Contains('files')) { $Manifest['files'] } else { $Manifest.files }
    $fileLines = New-Object System.Collections.Generic.List[string]
    foreach ($entry in @($files)) {
        if ($entry -is [System.Collections.IDictionary]) {
            $entryPath = [string]$entry['path']; $entryHash = [string]$entry['sha256']
        } else {
            $entryPath = [string]$entry.path; $entryHash = [string]$entry.sha256
        }
        $fileLines.Add(('file={0}|{1}' -f $entryPath.Replace('\', '/'), $entryHash.ToLowerInvariant()))
    }
    $fileLines.Sort([StringComparer]::Ordinal)
    foreach ($fileLine in $fileLines) { $lines.Add($fileLine) }
    $encoding = New-Object Text.UTF8Encoding($false)
    $keyBytes = $encoding.GetBytes($Key)
    # PowerShell 5.1 会把 byte[] 展开为多个构造参数，必须用一元数组保留单参数语义。
    $hmac = New-Object Security.Cryptography.HMACSHA256 -ArgumentList (,$keyBytes)
    try { return ([BitConverter]::ToString($hmac.ComputeHash($encoding.GetBytes(($lines -join "`n"))))).Replace('-', '').ToLowerInvariant() }
    finally { $hmac.Dispose() }
}

function Test-FixedTimeHexEqual([string]$Left, [string]$Right) {
    if ($null -eq $Left -or $null -eq $Right) { return $false }
    $leftBytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Left.ToLowerInvariant())
    $rightBytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Right.ToLowerInvariant())
    $difference = $leftBytes.Length -bxor $rightBytes.Length
    $count = [Math]::Max($leftBytes.Length, $rightBytes.Length)
    for ($i = 0; $i -lt $count; $i++) {
        $a = if ($i -lt $leftBytes.Length) { $leftBytes[$i] } else { 0 }
        $b = if ($i -lt $rightBytes.Length) { $rightBytes[$i] } else { 0 }
        $difference = $difference -bor ($a -bxor $b)
    }
    return $difference -eq 0
}

function Assert-ValidCodeSigningCertificate($Certificate, [switch]$RequirePrivateKey) {
    if ($null -eq $Certificate) { throw '未提供发布签名证书。' }
    if ($RequirePrivateKey) {
        $now = Get-Date
        if ($Certificate.NotBefore -gt $now -or $Certificate.NotAfter -le $now.AddDays(30)) { throw '用于新构建的发布签名证书尚未生效或剩余有效期不足 30 天。' }
        if (-not $Certificate.HasPrivateKey) { throw '发布签名证书没有可用私钥。' }
    }
    $eku = @($Certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } | ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value })
    if ($eku -notcontains '1.3.6.1.5.5.7.3.3') { throw '发布证书不包含 Code Signing EKU。' }
}

function Assert-AuthenticodeFile {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$ExpectedPublisherSha256)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "签名文件缺失：$Path" }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { throw "Authenticode 签名无效：$Path（$($signature.Status)）" }
    $actual = Get-CertificateSha256 $signature.SignerCertificate
    if ($actual -ne $ExpectedPublisherSha256.ToLowerInvariant()) { throw "签名发布者与固定发布证书不一致：$Path" }
}

function Test-SafeServerAddress([string]$Address) {
    if ([string]::IsNullOrWhiteSpace($Address) -or $Address.Length -gt 253) { return $false }
    $ip = $null
    if ([Net.IPAddress]::TryParse($Address, [ref]$ip)) { return $ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork }
    if ($Address -match '^\d+(?:\.\d+){3}$') { return $false }
    return $Address -match '^(?=.{1,253}$)([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$'
}

function Test-PrivateIPv4([string]$Address) {
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($Address, [ref]$ip) -or $ip.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    $bytes = $ip.GetAddressBytes()
    if ($bytes[0] -eq 10) { return $true }
    if ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) { return $true }
    if ($bytes[0] -eq 192 -and $bytes[1] -eq 168) { return $true }
    return $false
}

function Get-PreferredIPv4Address {
    $defaultInterface = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Where-Object { $_.State -eq 'Alive' -and $_.NextHop -ne '0.0.0.0' } |
        Sort-Object RouteMetric, InterfaceMetric |
        Select-Object -First 1
    $addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.AddressState -eq 'Preferred' }
    if ($defaultInterface) { $addresses = $addresses | Where-Object { $_.InterfaceIndex -eq $defaultInterface.InterfaceIndex } }
    $candidate = $addresses | Sort-Object -Property @{ Expression = { if ($_.PrefixOrigin -eq 'Manual') { 0 } else { 1 } } } | Select-Object -First 1
    if ($null -eq $candidate) { throw '未找到可用的内网 IPv4 地址。请先配置网卡，或使用 -ServerAddress 指定内网 DNS 名称/IP。' }
    return [string]$candidate.IPAddress
}

function Wait-HttpOk {
    param([string]$Uri, [int]$TimeoutSeconds = 60)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 5
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300) { return $response }
        } catch { }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    throw "健康检查超时：$Uri"
}

function Get-InstallPaths([string]$InstallRoot = $script:DefaultInstallRoot) {
    [pscustomobject]@{
        Root = $InstallRoot
        App = Join-Path (Join-Path $InstallRoot 'versions') 'initial'
        Versions = Join-Path $InstallRoot 'versions'
        Runtime = Join-Path $InstallRoot 'runtime'
        Config = Join-Path $InstallRoot 'config'
        # Caddyfile 是管理员维护的只读声明配置；XDG_CONFIG_HOME 必须单独可写，
        # 避免给 Caddy 服务账户修改受信配置或 production.env 的能力。
        CaddyConfig = Join-Path (Join-Path $InstallRoot 'config') 'caddy'
        CaddyRuntimeConfig = Join-Path (Join-Path $InstallRoot 'data') 'caddy-config'
        Data = Join-Path $InstallRoot 'data'
        DbData = Join-Path (Join-Path $InstallRoot 'data') 'postgresql'
        Storage = Join-Path (Join-Path $InstallRoot 'data') 'storage'
        CaddyData = Join-Path (Join-Path $InstallRoot 'data') 'caddy'
        Logs = Join-Path $InstallRoot 'logs'
        AppLogs = Join-Path (Join-Path $InstallRoot 'logs') 'app'
        CaddyLogs = Join-Path (Join-Path $InstallRoot 'logs') 'caddy'
        PostgresLogs = Join-Path (Join-Path $InstallRoot 'logs') 'postgresql'
        Backups = Join-Path $InstallRoot 'backups'
        Recovery = Join-Path $InstallRoot 'recovery-keys'
        Tools = Join-Path $InstallRoot 'tools'
        ServiceTools = Join-Path (Join-Path $InstallRoot 'tools') 'services'
        AppServiceTools = Join-Path (Join-Path (Join-Path $InstallRoot 'tools') 'services') 'app'
        CaddyServiceTools = Join-Path (Join-Path (Join-Path $InstallRoot 'tools') 'services') 'caddy'
        MaintenanceBrokerTools = Join-Path (Join-Path (Join-Path $InstallRoot 'tools') 'services') 'maintenance-broker'
        Maintenance = Join-Path $InstallRoot 'maintenance'
        MaintenanceInbox = Join-Path (Join-Path $InstallRoot 'maintenance') 'inbox'
        MaintenanceProcessing = Join-Path (Join-Path $InstallRoot 'maintenance') 'processing'
        MaintenanceResponses = Join-Path (Join-Path $InstallRoot 'maintenance') 'responses'
        MaintenanceDiagnostics = Join-Path (Join-Path $InstallRoot 'maintenance') 'diagnostics'
        MaintenanceBrokerLogs = Join-Path (Join-Path $InstallRoot 'maintenance') 'broker-logs'
        MaintenanceBrokerKey = Join-Path (Join-Path $InstallRoot 'maintenance') 'request-hmac.key'
        Client = Join-Path $InstallRoot 'client-access'
        EnvFile = Join-Path (Join-Path $InstallRoot 'config') 'production.env'
        StateFile = Join-Path (Join-Path $InstallRoot 'config') 'install-state.json'
    }
}
