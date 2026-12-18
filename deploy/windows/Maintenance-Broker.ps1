[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:ProgramData 'ZhiXuSystem'),
    [ValidateRange(250, 5000)][int]$PollMilliseconds = 1000,
    [switch]$Once
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Common.ps1')

$script:ProtocolVersion = 1
$script:MaximumRequestBytes = 8192
$script:MaximumRequestLifetimeSeconds = 300
$script:RestartCooldownSeconds = 900
$script:AllowedActions = @('diagnostics.export', 'dns.flush', 'stack.start', 'stack.restart')
$script:ExpectedRequestProperties = @('action', 'expiresAt', 'hmacSha256', 'issuedAt', 'requestId', 'version')
$script:Journal = $null
$script:JournalDirectory = $null
$script:JournalPath = $null
$script:HmacKey = $null

function Set-SystemOnlyAcl([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { throw "SYSTEM ACL 目标不存在：$Path" }
    $isDirectory = Test-Path -LiteralPath $Path -PathType Container
    $security = if ($isDirectory) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $security.SetAccessRuleProtection($true, $false)
    $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
    $security.SetOwner($system)
    $inheritance = if ($isDirectory) { [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [Security.AccessControl.InheritanceFlags]::None }
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($system, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    $security.AddAccessRule($rule) | Out-Null
    Set-Acl -LiteralPath $Path -AclObject $security
    $verified = Get-Acl -LiteralPath $Path
    $owner = (New-Object Security.Principal.NTAccount([string]$verified.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    if (-not $verified.AreAccessRulesProtected -or $owner -ne 'S-1-5-18') { throw "SYSTEM-only ACL 回读失败：$Path" }
    foreach ($entry in $verified.Access) {
        $sid = $entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($entry.IsInherited -or $entry.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $sid -ne 'S-1-5-18') {
            throw "SYSTEM-only ACL 含未授权 ACE：$Path（$sid）"
        }
    }
}

function Protect-BrokerText([string]$Text, [int]$MaximumLength = 2000) {
    if ($null -eq $Text) { return '' }
    $value = $Text
    $value = [regex]::Replace($value, '(?i)(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+', '$1: <已脱敏>')
    $value = [regex]::Replace($value, '(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*["'']?\s*[:=]\s*["'']?[^,;\s"'']+', '$1=<已脱敏>')
    $value = [regex]::Replace($value, '(?i)postgres(?:ql)?://[^\s"'']+', 'postgresql://<已脱敏>')
    $value = [regex]::Replace($value, '(?<!\d)\d{15,24}(?!\d)', '<敏感号码已脱敏>')
    $value = [regex]::Replace($value, '(?<!\d)1[3-9]\d{9}(?!\d)', '<手机号已脱敏>')
    if ($value.Length -gt $MaximumLength) { return $value.Substring(0, $MaximumLength) }
    return $value
}

function New-BrokerFault([string]$Code, [string]$Message) {
    $error = New-Object System.InvalidOperationException -ArgumentList $Message
    $error.Data['BrokerCode'] = $Code
    return $error
}

function Write-BrokerLog([string]$Level, [string]$Message) {
    Write-Host ('{0} [{1}] {2}' -f (Get-Date).ToUniversalTime().ToString('o'), $Level, (Protect-BrokerText $Message 1000))
}

function Set-ObjectProperty($Object, [string]$Name, $Value) {
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Write-SystemJsonAtomic([string]$Path, $Value) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) { throw "journal 父目录不存在：$parent" }
    $temporary = Join-Path $parent ('.journal-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $replacement = Join-Path $parent ('.journal-' + [Guid]::NewGuid().ToString('N') + '.previous')
    try {
        $json = $Value | ConvertTo-Json -Depth 8
        $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($json)
        $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        Set-SystemOnlyAcl $temporary
        if (Test-Path -LiteralPath $Path -PathType Leaf) { [IO.File]::Replace($temporary, $Path, $replacement, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $Path }
        Set-SystemOnlyAcl $Path
    } finally {
        foreach ($candidate in @($temporary, $replacement)) { if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue } }
    }
}

function Save-BrokerJournal {
    Write-SystemJsonAtomic -Path $script:JournalPath -Value $script:Journal
}

function Append-SystemJournalEvent([string]$Event, [string]$RequestId, [string]$Action, [string]$Status, [string]$Code) {
    $journalPath = Join-Path $script:JournalDirectory ('broker-journal-' + (Get-Date).ToUniversalTime().ToString('yyyy-MM') + '.jsonl')
    $entry = [ordered]@{
        version = 1; event = $Event; requestId = $RequestId; action = $Action; status = $Status; code = $Code
        recordedAt = (Get-Date).ToUniversalTime().ToString('o')
    }
    $line = (($entry | ConvertTo-Json -Compress) + [Environment]::NewLine)
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($line)
    $stream = New-Object IO.FileStream($journalPath, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read, 4096, [IO.FileOptions]::WriteThrough)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    Set-SystemOnlyAcl $journalPath
}

function Initialize-SystemJournal {
    $script:JournalDirectory = Join-Path $paths.Maintenance 'system-journal'
    $script:JournalPath = Join-Path $script:JournalDirectory 'broker-state.json'
    if (-not (Test-Path -LiteralPath $script:JournalDirectory -PathType Container)) { New-Item -ItemType Directory -Path $script:JournalDirectory | Out-Null }
    Set-SystemOnlyAcl $script:JournalDirectory
    if (Test-Path -LiteralPath $script:JournalPath -PathType Leaf) {
        Set-SystemOnlyAcl $script:JournalPath
        try { $script:Journal = Get-Content -LiteralPath $script:JournalPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw "SYSTEM journal 无法解析，Broker 拒绝启动：$($_.Exception.Message)" }
        if ([int]$script:Journal.formatVersion -ne 1) { throw 'SYSTEM journal 版本不受支持。' }
        if (-not $script:Journal.PSObject.Properties['requests']) { throw 'SYSTEM journal 缺少 requests。' }
    } else {
        $script:Journal = [pscustomobject][ordered]@{ formatVersion = 1; lastStackRestartAt = $null; requests = @() }
        Save-BrokerJournal
    }
    $interrupted = $false
    foreach ($record in @($script:Journal.requests)) {
        if ([string]$record.status -eq 'running') {
            Set-ObjectProperty $record 'status' 'failed'
            Set-ObjectProperty $record 'completedAt' ((Get-Date).ToUniversalTime().ToString('o'))
            Set-ObjectProperty $record 'response' ([pscustomobject][ordered]@{
                version = 1; requestId = [string]$record.requestId; action = [string]$record.action
                status = 'manual_required'; code = 'interrupted_operation'; completedAt = (Get-Date).ToUniversalTime().ToString('o'); hmacSha256 = ''
            })
            $response = $record.response
            $response.hmacSha256 = Get-ResponseHmac $response
            Append-SystemJournalEvent 'interrupted' ([string]$record.requestId) ([string]$record.action) 'manual_required' 'interrupted_operation'
            $interrupted = $true
        }
    }
    if ($interrupted) { Save-BrokerJournal }
}

function Read-HmacKey {
    Assert-NoReparsePath -Path $paths.MaintenanceBrokerKey -RequireLeaf
    $encoded = (Get-Content -LiteralPath $paths.MaintenanceBrokerKey -Raw -Encoding UTF8).Trim()
    try { $key = [Convert]::FromBase64String($encoded) } catch { throw '维护请求 HMAC 密钥格式无效。' }
    if ($key.Length -lt 32 -or $key.Length -gt 128) { throw '维护请求 HMAC 密钥长度无效。' }
    return $key
}

function Get-RequestHmac([string]$Canonical) {
    $hmac = New-Object Security.Cryptography.HMACSHA256(,$script:HmacKey)
    try {
        $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Canonical)
        return ([BitConverter]::ToString($hmac.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally { $hmac.Dispose() }
}

function Get-ResponseHmac($Response) {
    $canonical = "{0}`n{1}`n{2}`n{3}`n{4}`n{5}" -f [int]$Response.version, [string]$Response.requestId, [string]$Response.action, [string]$Response.status, [string]$Response.code, [string]$Response.completedAt
    return Get-RequestHmac $canonical
}

function ConvertTo-ValidatedRequest([string]$Path) {
    Assert-NoReparsePath -Path $Path -RequireLeaf
    $file = Get-Item -LiteralPath $Path -Force
    if ($file.Length -le 0 -or $file.Length -gt $script:MaximumRequestBytes) { throw (New-BrokerFault 'invalid_size' '维护请求必须大于 0 且不超过 8KB。') }
    $bytes = [IO.File]::ReadAllBytes($Path)
    try { $text = (New-Object Text.UTF8Encoding($false, $true)).GetString($bytes) }
    catch { throw (New-BrokerFault 'invalid_utf8' '维护请求必须是严格 UTF-8 JSON。') }
    try { $request = $text | ConvertFrom-Json } catch { throw (New-BrokerFault 'invalid_json' '维护请求 JSON 无法解析。') }
    if ($null -eq $request -or $request -is [Array] -or $request -is [string]) { throw (New-BrokerFault 'invalid_schema' '维护请求必须是 JSON 对象。') }
    $actualProperties = @($request.PSObject.Properties.Name | Sort-Object)
    if (($actualProperties -join "`n") -cne ($script:ExpectedRequestProperties -join "`n")) { throw (New-BrokerFault 'invalid_schema' '维护请求字段不在固定协议白名单中。') }
    if ($request.version -isnot [int] -and $request.version -isnot [long]) { throw (New-BrokerFault 'invalid_schema' 'version 必须是 JSON 整数。') }
    if ([int]$request.version -ne $script:ProtocolVersion) { throw (New-BrokerFault 'unsupported_version' '维护请求协议版本不受支持。') }
    if ($request.requestId -isnot [string] -or [string]$request.requestId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') { throw (New-BrokerFault 'invalid_request_id' 'requestId 必须是规范的小写 UUID v4。') }
    $expectedFileName = ([string]$request.requestId) + '.json'
    if ((Split-Path -Leaf $Path) -cne $expectedFileName) { throw (New-BrokerFault 'invalid_request_id' '请求文件名必须与 requestId 完全一致。') }
    if ($request.action -isnot [string] -or $script:AllowedActions -cnotcontains [string]$request.action) { throw (New-BrokerFault 'action_not_allowed' '维护动作不在固定白名单中。') }
    foreach ($name in @('issuedAt', 'expiresAt', 'hmacSha256')) { if ($request.$name -isnot [string]) { throw (New-BrokerFault 'invalid_schema' "维护请求字段 $name 类型无效。") } }
    if ([string]$request.issuedAt -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$' -or [string]$request.expiresAt -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$') { throw (New-BrokerFault 'invalid_time' 'issuedAt/expiresAt 必须是 UTC ISO-8601 时间。') }
    $issuedAt = [DateTimeOffset]::MinValue
    $expiresAt = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse([string]$request.issuedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$issuedAt) -or
        -not [DateTimeOffset]::TryParse([string]$request.expiresAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$expiresAt)) { throw (New-BrokerFault 'invalid_time' '维护请求时间无法解析。') }
    $lifetime = ($expiresAt - $issuedAt).TotalSeconds
    $now = [DateTimeOffset]::UtcNow
    if ($lifetime -le 0 -or $lifetime -gt $script:MaximumRequestLifetimeSeconds) { throw (New-BrokerFault 'invalid_lifetime' '维护请求有效期必须大于 0 且不超过 5 分钟。') }
    if ($issuedAt -gt $now.AddSeconds(30)) { throw (New-BrokerFault 'issued_in_future' '维护请求签发时间超出允许时钟偏差。') }
    if ($expiresAt -lt $now) { throw (New-BrokerFault 'expired_request' '维护请求已经过期。') }
    if ([string]$request.hmacSha256 -notmatch '^[0-9a-f]{64}$') { throw (New-BrokerFault 'invalid_hmac' '维护请求 HMAC 格式无效。') }
    $canonical = "{0}`n{1}`n{2}`n{3}`n{4}" -f [int]$request.version, [string]$request.requestId, [string]$request.action, [string]$request.issuedAt, [string]$request.expiresAt
    $expectedHmac = Get-RequestHmac $canonical
    if (-not (Test-FixedTimeHexEqual $expectedHmac ([string]$request.hmacSha256))) { throw (New-BrokerFault 'invalid_hmac' '维护请求 HMAC 校验失败。') }
    return $request
}

function Write-BrokerResponse($Response) {
    $expected = @('action', 'code', 'completedAt', 'hmacSha256', 'requestId', 'status', 'version')
    $actual = @($Response.PSObject.Properties.Name | Sort-Object)
    if (($actual -join "`n") -cne ($expected -join "`n")) { throw '维护响应字段不符合固定协议。' }
    if ([string]$Response.status -notin @('succeeded', 'manual_required', 'rejected') -or [string]$Response.code -notmatch '^[a-z0-9_]{1,64}$') { throw '维护响应状态或代码不符合固定协议。' }
    if (-not (Test-FixedTimeHexEqual (Get-ResponseHmac $Response) ([string]$Response.hmacSha256))) { throw '维护响应 HMAC 自检失败。' }
    $requestId = [string]$Response.requestId
    if ($requestId -notmatch '^[0-9a-f-]{36}$') { return }
    $target = Join-Path $paths.MaintenanceResponses ($requestId + '.json')
    $temporary = Join-Path $paths.MaintenanceResponses ('.response-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $replacement = Join-Path $paths.MaintenanceResponses ('.response-' + [Guid]::NewGuid().ToString('N') + '.previous')
    try {
        $json = $Response | ConvertTo-Json -Depth 6 -Compress
        if ((New-Object Text.UTF8Encoding($false)).GetByteCount($json) -gt 16384) { throw '维护响应超过 16KB 固定上限。' }
        [IO.File]::WriteAllText($temporary, $json, (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $target -PathType Leaf) { [IO.File]::Replace($temporary, $target, $replacement, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $target }
    } finally {
        foreach ($candidate in @($temporary, $replacement)) { if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue } }
    }
}

function New-Response([string]$RequestId, [string]$Action, [string]$Status, [string]$Code) {
    $response = [pscustomobject][ordered]@{
        version = 1; requestId = $RequestId; action = $Action; status = $Status; code = $Code
        completedAt = (Get-Date).ToUniversalTime().ToString('o'); hmacSha256 = ''
    }
    $response.hmacSha256 = Get-ResponseHmac $response
    return $response
}

function Write-BrokerHeartbeat {
    $generatedAt = (Get-Date).ToUniversalTime()
    $heartbeat = [pscustomobject][ordered]@{
        version = 1; brokerId = 'zhixu-maintenance-broker'; generatedAt = $generatedAt.ToString('o')
        expiresAt = $generatedAt.AddMinutes(3).ToString('o'); hmacSha256 = ''
    }
    $canonical = "{0}`n{1}`n{2}`n{3}" -f [int]$heartbeat.version, [string]$heartbeat.brokerId, [string]$heartbeat.generatedAt, [string]$heartbeat.expiresAt
    $heartbeat.hmacSha256 = Get-RequestHmac $canonical
    $target = Join-Path $paths.Maintenance 'broker-heartbeat.json'
    $temporary = Join-Path $paths.Maintenance ('.heartbeat-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $replacement = Join-Path $paths.Maintenance ('.heartbeat-' + [Guid]::NewGuid().ToString('N') + '.previous')
    try {
        [IO.File]::WriteAllText($temporary, ($heartbeat | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $target -PathType Leaf) { [IO.File]::Replace($temporary, $target, $replacement, $true) }
        else { Move-Item -LiteralPath $temporary -Destination $target }
    } finally {
        foreach ($candidate in @($temporary, $replacement)) { if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue } }
    }
}

function Find-JournalRecord([string]$RequestId) {
    return @($script:Journal.requests | Where-Object { [string]$_.requestId -ceq $RequestId } | Select-Object -First 1)[0]
}

function Assert-OperationalInstallation {
    Assert-TrustedExistingInstallState -Root $paths.Root -Config $paths.Config -StateFile $paths.StateFile
    $state = Get-Content -LiteralPath $paths.StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$state.product -ne 'ZhiXuSystem' -or ([string]$state.status -and [string]$state.status -ne 'complete')) { throw (New-BrokerFault 'installation_not_complete' '安装状态不是 complete，已转人工处理。') }
    if (-not $state.PSObject.Properties['installId']) { throw (New-BrokerFault 'installation_untrusted' '安装状态缺少可信 InstallId。') }
    Assert-SystemBootstrapMarker -InstallRoot $InstallRoot -InstallId ([string]$state.installId)
    if ($state.PSObject.Properties['maintenanceStatus'] -and -not [string]::IsNullOrWhiteSpace([string]$state.maintenanceStatus)) { throw (New-BrokerFault 'maintenance_in_progress' '系统存在恢复、升级或回退维护状态，禁止自动操作。') }
    Assert-ServiceImagePath -Name $script:AppServiceName -AllowedExecutablePaths @((Join-Path $paths.AppServiceTools 'ZhiXuApp.exe'), (Join-Path $paths.Tools 'ZhiXuApp.exe'))
    Assert-ServiceImagePath -Name $script:CaddyServiceName -AllowedExecutablePaths @((Join-Path $paths.CaddyServiceTools 'ZhiXuCaddy.exe'), (Join-Path $paths.Tools 'ZhiXuCaddy.exe'))
    Assert-ServiceImagePath -Name $script:PostgresServiceName -AllowedExecutablePaths @((Join-Path (Join-Path (Join-Path $paths.Runtime 'postgresql') 'bin') 'pg_ctl.exe'))
    Assert-ServiceImagePath -Name $script:MaintenanceBrokerServiceName -AllowedExecutablePaths @((Join-Path $paths.MaintenanceBrokerTools 'ZhiXuMaintenanceBroker.exe'))
    return $state
}

function Wait-ProductReady([int]$TimeoutSeconds = 90) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        try {
            $ready = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSec 5
            if ([string]$ready.status -eq 'ready' -and [string]$ready.database -eq 'ok') { return $ready }
        } catch { }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    throw (New-BrokerFault 'readiness_failed' '应用或数据库未在 90 秒内恢复就绪，已停止自动处理。')
}

function Assert-PostgresAlreadyRunning {
    $postgres = Get-ServiceOrNull $script:PostgresServiceName
    if ($null -eq $postgres -or [string]$postgres.Status -ne 'Running') { throw (New-BrokerFault 'postgres_not_running' 'PostgreSQL 未运行；Broker 不具备启动或重启数据库的权限，已转人工处理。') }
}

function Invoke-StackStart {
    [void](Assert-OperationalInstallation)
    Assert-PostgresAlreadyRunning
    $app = Get-ServiceOrNull $script:AppServiceName
    if ($null -eq $app) { throw (New-BrokerFault 'app_service_missing' '应用服务不存在，已转人工处理。') }
    if ([string]$app.Status -ne 'Running') {
        Stop-ServiceSafe $script:CaddyServiceName
        Start-ServiceSafe $script:AppServiceName
    }
    [void](Wait-ProductReady 90)
    Start-ServiceSafe $script:CaddyServiceName
    return [pscustomobject]@{ code = 'stack_started'; message = '应用与 HTTPS 服务已启动并通过就绪检查。'; details = [pscustomobject]@{ app = 'running'; https = 'running'; databaseAction = 'none' } }
}

function Invoke-StackRestart {
    [void](Assert-OperationalInstallation)
    Assert-PostgresAlreadyRunning
    $last = [DateTimeOffset]::MinValue
    if ($script:Journal.PSObject.Properties['lastStackRestartAt'] -and -not [string]::IsNullOrWhiteSpace([string]$script:Journal.lastStackRestartAt)) { [void][DateTimeOffset]::TryParse([string]$script:Journal.lastStackRestartAt, [ref]$last) }
    $remaining = $script:RestartCooldownSeconds - [int]([DateTimeOffset]::UtcNow - $last).TotalSeconds
    if ($last -ne [DateTimeOffset]::MinValue -and $remaining -gt 0) { throw (New-BrokerFault 'restart_cooldown' "应用栈重启处于冷却期，请在 $remaining 秒后重试。") }
    $script:Journal.lastStackRestartAt = (Get-Date).ToUniversalTime().ToString('o')
    Save-BrokerJournal
    Stop-ServiceSafe $script:CaddyServiceName
    Stop-ServiceSafe $script:AppServiceName
    Start-ServiceSafe $script:AppServiceName
    try {
        [void](Wait-ProductReady 90)
        Start-ServiceSafe $script:CaddyServiceName
    } catch {
        Stop-ServiceSafe $script:CaddyServiceName
        throw
    }
    return [pscustomobject]@{ code = 'stack_restarted'; message = '仅应用与 HTTPS 服务已重启并通过就绪检查；PostgreSQL 未被重启。'; details = [pscustomobject]@{ app = 'running'; https = 'running'; databaseAction = 'none'; cooldownSeconds = $script:RestartCooldownSeconds } }
}

function Invoke-DnsFlush {
    [void](Assert-OperationalInstallation)
    $ipconfig = Join-Path $env:SystemRoot 'System32\ipconfig.exe'
    if (-not (Test-Path -LiteralPath $ipconfig -PathType Leaf)) { throw (New-BrokerFault 'ipconfig_missing' '系统固定 DNS 工具不存在，已转人工处理。') }
    $output = (& $ipconfig '/flushdns' 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw (New-BrokerFault 'dns_flush_failed' 'Windows DNS 缓存清理失败，已转人工处理。') }
    return [pscustomobject]@{ code = 'dns_flushed'; message = 'Windows DNS 解析缓存已清理。'; details = [pscustomobject]@{ output = Protect-BrokerText $output 500 } }
}

function Write-DiagnosticFile([string]$Path, $Value) {
    $text = if ($Value -is [string]) { [string]$Value } else { $Value | ConvertTo-Json -Depth 6 }
    [IO.File]::WriteAllText($Path, (Protect-BrokerText $text 262144), (New-Object Text.UTF8Encoding($false)))
}

function Invoke-DiagnosticsExport([string]$RequestId) {
    $state = Assert-OperationalInstallation
    $targetName = 'diagnostics-' + $RequestId + '.zip'
    $target = Join-Path $paths.MaintenanceDiagnostics $targetName
    $stage = Join-Path $paths.MaintenanceDiagnostics ('.stage-' + $RequestId)
    if (Test-Path -LiteralPath $target -PathType Leaf) { return [pscustomobject]@{ code = 'diagnostics_exists'; message = '该 requestId 的诊断包已经存在，未重复生成。'; details = [pscustomobject]@{ fileName = $targetName } } }
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage | Out-Null
    Set-RestrictedAcl -Path $stage
    try {
        $os = Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber, LastBootUpTime
        Write-DiagnosticFile (Join-Path $stage 'os.json') $os
        $serviceNames = @($script:PostgresServiceName, $script:AppServiceName, $script:CaddyServiceName, $script:MaintenanceBrokerServiceName)
        $services = Get-CimInstance Win32_Service | Where-Object { $serviceNames -contains [string]$_.Name } | Select-Object Name, State, StartMode, StartName, PathName
        Write-DiagnosticFile (Join-Path $stage 'services.json') $services
        $network = Get-NetIPConfiguration -ErrorAction SilentlyContinue | Select-Object InterfaceAlias, InterfaceDescription, @{ Name = 'IPv4'; Expression = { @($_.IPv4Address.IPAddress) } }, @{ Name = 'DnsServers'; Expression = { @($_.DNSServer.ServerAddresses) } }
        Write-DiagnosticFile (Join-Path $stage 'network.json') $network
        $disk = Get-PSDrive -PSProvider FileSystem | Select-Object Name, Used, Free, Root
        Write-DiagnosticFile (Join-Path $stage 'disk.json') $disk
        try { Write-DiagnosticFile (Join-Path $stage 'readiness.json') (Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/ready' -TimeoutSec 5) }
        catch { Write-DiagnosticFile (Join-Path $stage 'readiness-error.txt') $_.Exception.Message }
        $runtime = [ordered]@{
            applicationVersion = [string]$state.applicationVersion
            nodeVersion = (& (Join-Path (Join-Path $paths.Runtime 'node') 'node.exe') '--version' 2>&1 | Out-String).Trim()
            caddyVersion = (& (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') 'version' 2>&1 | Out-String).Trim()
            nodeSha256 = (Get-FileHash -LiteralPath (Join-Path (Join-Path $paths.Runtime 'node') 'node.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
            caddySha256 = (Get-FileHash -LiteralPath (Join-Path (Join-Path $paths.Runtime 'caddy') 'caddy.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        Write-DiagnosticFile (Join-Path $stage 'runtime.json') $runtime
        # Only Broker-owned operational logs are eligible. Application and proxy logs may
        # contain user or business context, so the maintenance boundary never reads them.
        $logFiles = @($paths.MaintenanceBrokerLogs) | ForEach-Object {
            if (Test-Path -LiteralPath $_ -PathType Container) { Get-ChildItem -LiteralPath $_ -Recurse -File -ErrorAction SilentlyContinue }
        } | Sort-Object LastWriteTime -Descending | Select-Object -First 8
        $index = 0
        foreach ($log in @($logFiles)) {
            $index++
            $safeName = ('log-{0:00}-{1}' -f $index, ($log.Name -replace '[^a-zA-Z0-9._-]', '_'))
            $content = (Get-Content -LiteralPath $log.FullName -Tail 300 -ErrorAction SilentlyContinue | ForEach-Object { Protect-BrokerText ([string]$_) 4000 }) -join [Environment]::NewLine
            Write-DiagnosticFile (Join-Path $stage $safeName) $content
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::CreateFromDirectory($stage, $target, [IO.Compression.CompressionLevel]::Optimal, $false)
        Set-RestrictedAcl -Path $target
        return [pscustomobject]@{ code = 'diagnostics_created'; message = '自动脱敏诊断包已生成到服务器固定受限目录，发送给外部前仍须管理员复核。'; details = [pscustomobject]@{ fileName = $targetName; externalReviewRequired = $true } }
    } finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue } }
}

function Invoke-FixedAction($Request) {
    switch ([string]$Request.action) {
        'diagnostics.export' { return Invoke-DiagnosticsExport ([string]$Request.requestId) }
        'dns.flush' { return Invoke-DnsFlush }
        'stack.start' { return Invoke-StackStart }
        'stack.restart' { return Invoke-StackRestart }
        default { throw (New-BrokerFault 'action_not_allowed' '维护动作不在固定白名单中。') }
    }
}

function Process-StagedRequest([string]$Path) {
    $request = $null
    $fallbackId = [IO.Path]::GetFileNameWithoutExtension($Path)
    try {
        $request = ConvertTo-ValidatedRequest $Path
        $existing = Find-JournalRecord ([string]$request.requestId)
        if ($null -ne $existing) {
            if ([string]$existing.action -cne [string]$request.action) { throw (New-BrokerFault 'request_id_conflict' 'requestId 已被其他动作使用，拒绝执行。') }
            if ($existing.PSObject.Properties['response'] -and $null -ne $existing.response) {
                Write-BrokerResponse $existing.response
                Append-SystemJournalEvent 'replayed' ([string]$request.requestId) ([string]$request.action) ([string]$existing.response.status) ([string]$existing.response.code)
                return
            }
            throw (New-BrokerFault 'interrupted_operation' '相同 requestId 已进入处理但没有安全完成，禁止自动重试。')
        }
        $mutex = $null
        try {
            $mutex = Enter-SystemOperationLock -TimeoutSeconds 0
            $record = [pscustomobject][ordered]@{
                requestId = [string]$request.requestId; action = [string]$request.action; issuedAt = [string]$request.issuedAt
                status = 'running'; startedAt = (Get-Date).ToUniversalTime().ToString('o'); completedAt = $null; response = $null
            }
            $script:Journal.requests = @($script:Journal.requests) + @($record)
            Save-BrokerJournal
            Append-SystemJournalEvent 'accepted' ([string]$request.requestId) ([string]$request.action) 'running' 'accepted'
            try {
                $result = Invoke-FixedAction $request
                $response = New-Response ([string]$request.requestId) ([string]$request.action) 'succeeded' ([string]$result.code)
            } catch {
                $code = if ($_.Exception.Data.Contains('BrokerCode')) { [string]$_.Exception.Data['BrokerCode'] } else { 'manual_required' }
                $response = New-Response ([string]$request.requestId) ([string]$request.action) 'manual_required' $code
                Write-BrokerLog 'ERROR' ("动作 {0} 失败：{1}" -f [string]$request.action, $_.Exception.Message)
            }
            $record.status = [string]$response.status
            $record.completedAt = [string]$response.completedAt
            $record.response = $response
            Save-BrokerJournal
            Append-SystemJournalEvent 'completed' ([string]$request.requestId) ([string]$request.action) ([string]$response.status) ([string]$response.code)
            Write-BrokerResponse $response
        } finally { if ($null -ne $mutex) { Exit-SystemOperationLock $mutex } }
    } catch {
        $code = if ($_.Exception.Data.Contains('BrokerCode')) { [string]$_.Exception.Data['BrokerCode'] } else { 'invalid_request' }
        $message = if ($_.Exception.Data.Contains('BrokerCode')) { [string]$_.Exception.Message } else { '维护请求校验失败。' }
        if ($fallbackId -match '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
            $action = if ($null -ne $request) { [string]$request.action } else { '' }
            $response = New-Response $fallbackId $action 'rejected' $code
            Write-BrokerResponse $response
            Append-SystemJournalEvent 'rejected' $fallbackId $action 'rejected' $code
        }
        Write-BrokerLog 'WARN' ("请求 {0} 被拒绝：{1}" -f $fallbackId, $message)
    } finally { if (Test-Path -LiteralPath $Path -PathType Leaf) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue } }
}

function Stage-InboxRequests {
    $count = 0
    foreach ($file in @(Get-ChildItem -LiteralPath $paths.MaintenanceInbox -File -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object CreationTimeUtc)) {
        if ($count -ge 32) { break }
        $count++
        try {
            Assert-NoReparsePath -Path $file.FullName -RequireLeaf
            if ($file.Length -le 0 -or $file.Length -gt $script:MaximumRequestBytes) { Remove-Item -LiteralPath $file.FullName -Force; continue }
            $destination = Join-Path $paths.MaintenanceProcessing $file.Name
            if (Test-Path -LiteralPath $destination -PathType Leaf) { Remove-Item -LiteralPath $file.FullName -Force; continue }
            Move-Item -LiteralPath $file.FullName -Destination $destination
        } catch { Write-BrokerLog 'WARN' ("请求暂存失败：{0}" -f $_.Exception.Message) }
    }
}

function Invoke-BrokerCycle {
    foreach ($staged in @(Get-ChildItem -LiteralPath $paths.MaintenanceProcessing -File -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object CreationTimeUtc | Select-Object -First 32)) { Process-StagedRequest $staged.FullName }
    Stage-InboxRequests
    foreach ($staged in @(Get-ChildItem -LiteralPath $paths.MaintenanceProcessing -File -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object CreationTimeUtc | Select-Object -First 32)) { Process-StagedRequest $staged.FullName }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($null -eq $identity.User -or $identity.User.Value -ne 'S-1-5-18') { throw '维护 Broker 只允许作为 LocalSystem Windows 服务运行。' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$paths = Get-InstallPaths $InstallRoot
[void](Assert-OperationalInstallation)
foreach ($directory in @($paths.Maintenance, $paths.MaintenanceInbox, $paths.MaintenanceProcessing, $paths.MaintenanceResponses, $paths.MaintenanceDiagnostics, $paths.MaintenanceBrokerLogs)) {
    Assert-NoReparsePath -Path $directory -RequireContainer
}
$script:HmacKey = Read-HmacKey
Initialize-SystemJournal
Write-BrokerLog 'INFO' '本机维护 Broker 已启动；仅接受固定 HMAC 文件协议，不开放网络端口。'
do {
    Write-BrokerHeartbeat
    Invoke-BrokerCycle
    if (-not $Once) { Start-Sleep -Milliseconds $PollMilliseconds }
} while (-not $Once)
