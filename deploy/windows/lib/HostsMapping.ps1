# Shared, deliberately narrow support for the optional local-only `zhixu` name.
# The mapping is confined to one exact, clearly marked hosts-file block.  It never
# edits an administrator's existing zhixu entry or any other hostname.

$script:ZhiXuManagedHostsBegin = '# >>> ZhiXuSystem managed host mapping v1 >>>'
$script:ZhiXuManagedHostsEnd = '# <<< ZhiXuSystem managed host mapping v1 <<<'

function Test-ZhiXuLocalHostname([string]$Hostname) {
    return -not [string]::IsNullOrWhiteSpace($Hostname) -and
        $Hostname.Trim().Equals('zhixu', [StringComparison]::OrdinalIgnoreCase)
}

function Assert-ZhiXuLocalHostname([string]$Hostname) {
    if (-not (Test-ZhiXuLocalHostname $Hostname)) {
        throw '本地名称模式只允许固定名称 zhixu，拒绝写入其他 hosts 条目。'
    }
    return 'zhixu'
}

function Test-ZhiXuPrivateIPv4([string]$Address) {
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($Address, [ref]$ip) -or $ip.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    $bytes = $ip.GetAddressBytes()
    if ($bytes[0] -eq 10) { return $true }
    if ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) { return $true }
    if ($bytes[0] -eq 192 -and $bytes[1] -eq 168) { return $true }
    return $false
}

function Assert-ZhiXuPrivateIPv4([string]$Address) {
    if (-not (Test-ZhiXuPrivateIPv4 $Address)) {
        throw "本地名称映射只能指向 RFC1918 私有 IPv4 地址，拒绝：$Address"
    }
    return $Address.Trim()
}

function Test-ZhiXuAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-ZhiXuAdministrator {
    if (-not (Test-ZhiXuAdministrator)) {
        throw '修改本机 hosts 映射需要 Windows 管理员授权。'
    }
}

function Get-ZhiXuHostsFilePath {
    $windowsRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)
    if ([string]::IsNullOrWhiteSpace($windowsRoot)) { $windowsRoot = $env:SystemRoot }
    if ([string]::IsNullOrWhiteSpace($windowsRoot)) { throw '无法确定 Windows 系统目录，拒绝修改 hosts 文件。' }
    $root = [IO.Path]::GetFullPath($windowsRoot).TrimEnd('\')
    $path = [IO.Path]::GetFullPath((Join-Path $root 'System32\drivers\etc\hosts'))
    if (-not $path.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'hosts 文件路径越出 Windows 系统目录，拒绝操作。'
    }
    return $path
}

function Get-ZhiXuHostsTextInfo([byte[]]$Bytes) {
    $encoding = $null
    [byte[]]$prefix = @()
    $offset = 0
    if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) {
        $encoding = New-Object Text.UTF8Encoding($false); $prefix = @(0xEF, 0xBB, 0xBF); $offset = 3
    } elseif ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) {
        $encoding = New-Object Text.UnicodeEncoding($false, $false); $prefix = @(0xFF, 0xFE); $offset = 2
    } elseif ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF) {
        $encoding = New-Object Text.UnicodeEncoding($true, $false); $prefix = @(0xFE, 0xFF); $offset = 2
    } else {
        # Legacy Windows hosts files are commonly ANSI.  Preserve their bytes' code
        # page rather than silently converting unrelated administrator comments.
        $encoding = [Text.Encoding]::Default
    }
    $textLength = $Bytes.Length - $offset
    $text = if ($textLength -gt 0) { $encoding.GetString($Bytes, $offset, $textLength) } else { '' }
    return [pscustomobject]@{ Text = $text; Encoding = $encoding; Prefix = [byte[]]$prefix }
}

function ConvertTo-ZhiXuHostsBytes([string]$Text, $TextInfo) {
    [byte[]]$body = $TextInfo.Encoding.GetBytes($Text)
    [byte[]]$prefix = $TextInfo.Prefix
    if ($prefix.Length -eq 0) { return $body }
    [byte[]]$combined = New-Object byte[] ($prefix.Length + $body.Length)
    [Array]::Copy($prefix, 0, $combined, 0, $prefix.Length)
    [Array]::Copy($body, 0, $combined, $prefix.Length, $body.Length)
    return $combined
}

function Get-ZhiXuManagedHostsBlock([string]$Text) {
    $lines = [regex]::Split($Text, "`r`n|`n|`r")
    $begins = New-Object 'System.Collections.Generic.List[int]'
    $ends = New-Object 'System.Collections.Generic.List[int]'
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -eq $script:ZhiXuManagedHostsBegin) { $begins.Add($i) }
        if ($lines[$i] -eq $script:ZhiXuManagedHostsEnd) { $ends.Add($i) }
    }
    if ($begins.Count -eq 0 -and $ends.Count -eq 0) { return [pscustomobject]@{ Lines = $lines; Begin = -1; End = -1; Address = $null } }
    if ($begins.Count -ne 1 -or $ends.Count -ne 1 -or $begins[0] -ge $ends[0]) {
        throw 'hosts 文件中的智序受控映射标记不完整或重复；为避免破坏其他配置，未做任何修改。'
    }
    $body = @()
    if ($ends[0] -gt ($begins[0] + 1)) {
        $body = @($lines[($begins[0] + 1)..($ends[0] - 1)] | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }
    if ($body.Count -ne 1 -or $body[0] -notmatch '^\s*((?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}))\s+zhixu\s*$') {
        throw 'hosts 文件中的智序受控映射内容异常；为避免破坏其他配置，未做任何修改。'
    }
    if (-not (Test-ZhiXuPrivateIPv4 $matches[1])) { throw 'hosts 文件中的智序映射不是有效私有 IPv4，拒绝修改。' }
    return [pscustomobject]@{ Lines = $lines; Begin = $begins[0]; End = $ends[0]; Address = [string]$matches[1] }
}

function Assert-NoUnmanagedZhiXuHostsEntry([string]$Text, $ManagedBlock) {
    for ($i = 0; $i -lt $ManagedBlock.Lines.Count; $i++) {
        if ($i -ge $ManagedBlock.Begin -and $i -le $ManagedBlock.End) { continue }
        $line = ([string]$ManagedBlock.Lines[$i]).Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith('#')) { continue }
        $line = [regex]::Replace($line, '\s+#.*$', '').Trim()
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $tokens = @($line -split '\s+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($tokens.Count -lt 2) { continue }
        for ($tokenIndex = 1; $tokenIndex -lt $tokens.Count; $tokenIndex++) {
            if ($tokens[$tokenIndex].Equals('zhixu', [StringComparison]::OrdinalIgnoreCase)) {
                throw '发现非智序受控块中的 zhixu hosts 条目。为避免覆盖客户现有网络配置，拒绝继续。'
            }
        }
    }
}

function Get-ZhiXuManagedHostsMappingAddress {
    $hostsPath = Get-ZhiXuHostsFilePath
    if (-not (Test-Path -LiteralPath $hostsPath -PathType Leaf)) { return $null }
    $item = Get-Item -LiteralPath $hostsPath -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'hosts 文件包含 reparse point，拒绝读取映射。' }
    $textInfo = Get-ZhiXuHostsTextInfo ([IO.File]::ReadAllBytes($hostsPath))
    $block = Get-ZhiXuManagedHostsBlock $textInfo.Text
    Assert-NoUnmanagedZhiXuHostsEntry -Text $textInfo.Text -ManagedBlock $block
    return $block.Address
}

function Get-ZhiXuHostsTextWithoutManagedBlock([string]$Text) {
    $block = Get-ZhiXuManagedHostsBlock $Text
    if ($block.Begin -lt 0) { return $Text.TrimEnd("`r", "`n") }
    $kept = New-Object 'System.Collections.Generic.List[string]'
    for ($i = 0; $i -lt $block.Lines.Count; $i++) {
        if ($i -ge $block.Begin -and $i -le $block.End) { continue }
        $kept.Add([string]$block.Lines[$i])
    }
    return (($kept -join "`r`n").TrimEnd("`r", "`n"))
}

function Invoke-ZhiXuHostsFileMutation([scriptblock]$Mutation) {
    Assert-ZhiXuAdministrator
    $hostsPath = Get-ZhiXuHostsFilePath
    $parent = Split-Path -Parent $hostsPath
    $parentItem = Get-Item -LiteralPath $parent -Force -ErrorAction Stop
    if (($parentItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'hosts 父目录包含 reparse point，拒绝修改。' }
    $stream = $null
    $lastError = $null
    for ($attempt = 0; $attempt -lt 8 -and -not $stream; $attempt++) {
        try {
            $stream = New-Object IO.FileStream($hostsPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
        } catch {
            $lastError = $_
            if ($attempt -lt 7) { Start-Sleep -Milliseconds 250 }
        }
    }
    if (-not $stream) { throw "无法以受限写锁打开 hosts 文件：$($lastError.Exception.Message)" }
    try {
        $fileInfo = Get-Item -LiteralPath $hostsPath -Force -ErrorAction Stop
        if (($fileInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'hosts 文件包含 reparse point，拒绝修改。' }
        $length = [int]$stream.Length
        [byte[]]$bytes = New-Object byte[] $length
        $offset = 0
        while ($offset -lt $length) {
            $read = $stream.Read($bytes, $offset, $length - $offset)
            if ($read -le 0) { throw '读取 hosts 文件时发生意外 EOF。' }
            $offset += $read
        }
        $textInfo = Get-ZhiXuHostsTextInfo $bytes
        $result = & $Mutation $textInfo.Text
        if ($null -eq $result -or -not $result.PSObject.Properties['Text'] -or -not $result.PSObject.Properties['Changed']) {
            throw 'hosts 受控变更未返回有效结果。'
        }
        if ([bool]$result.Changed) {
            [byte[]]$output = ConvertTo-ZhiXuHostsBytes -Text ([string]$result.Text) -TextInfo $textInfo
            $stream.Position = 0
            $stream.SetLength(0)
            $stream.Write($output, 0, $output.Length)
            $stream.Flush($true)
        }
        return [bool]$result.Changed
    } finally {
        $stream.Dispose()
    }
}

function Set-ZhiXuManagedHostsMapping([string]$Hostname, [string]$Address) {
    $hostname = Assert-ZhiXuLocalHostname $Hostname
    $address = Assert-ZhiXuPrivateIPv4 $Address
    return Invoke-ZhiXuHostsFileMutation {
        param($text)
        $currentBlock = Get-ZhiXuManagedHostsBlock $text
        Assert-NoUnmanagedZhiXuHostsEntry -Text $text -ManagedBlock $currentBlock
        $withoutBlock = Get-ZhiXuHostsTextWithoutManagedBlock $text
        $block = $script:ZhiXuManagedHostsBegin + "`r`n" + $address + "`t" + $hostname + "`r`n" + $script:ZhiXuManagedHostsEnd
        $updated = if ([string]::IsNullOrWhiteSpace($withoutBlock)) { $block + "`r`n" } else { $withoutBlock + "`r`n" + $block + "`r`n" }
        return [pscustomobject]@{ Text = $updated; Changed = ($updated -cne $text) }
    }
}

function Remove-ZhiXuManagedHostsMapping([string]$ExpectedAddress) {
    if (-not [string]::IsNullOrWhiteSpace($ExpectedAddress)) { $ExpectedAddress = Assert-ZhiXuPrivateIPv4 $ExpectedAddress }
    return Invoke-ZhiXuHostsFileMutation {
        param($text)
        $currentBlock = Get-ZhiXuManagedHostsBlock $text
        if ($currentBlock.Begin -lt 0) { return [pscustomobject]@{ Text = $text; Changed = $false } }
        if (-not [string]::IsNullOrWhiteSpace($ExpectedAddress) -and $currentBlock.Address -ne $ExpectedAddress) {
            throw '智序 hosts 映射已被另一名管理员更新，拒绝回滚其他人的新映射。'
        }
        $withoutBlock = Get-ZhiXuHostsTextWithoutManagedBlock $text
        $updated = if ([string]::IsNullOrWhiteSpace($withoutBlock)) { '' } else { $withoutBlock + "`r`n" }
        return [pscustomobject]@{ Text = $updated; Changed = ($updated -cne $text) }
    }
}

function Restore-ZhiXuManagedHostsMapping([string]$ExpectedCurrentAddress, [AllowEmptyString()][string]$PreviousAddress) {
    $ExpectedCurrentAddress = Assert-ZhiXuPrivateIPv4 $ExpectedCurrentAddress
    if (-not [string]::IsNullOrWhiteSpace($PreviousAddress)) { $PreviousAddress = Assert-ZhiXuPrivateIPv4 $PreviousAddress }
    return Invoke-ZhiXuHostsFileMutation {
        param($text)
        $currentBlock = Get-ZhiXuManagedHostsBlock $text
        Assert-NoUnmanagedZhiXuHostsEntry -Text $text -ManagedBlock $currentBlock
        if ($currentBlock.Begin -lt 0 -or $currentBlock.Address -ne $ExpectedCurrentAddress) {
            throw '智序 hosts 映射已被另一名管理员更新，拒绝回滚其他人的新映射。'
        }
        $withoutBlock = Get-ZhiXuHostsTextWithoutManagedBlock $text
        if ([string]::IsNullOrWhiteSpace($PreviousAddress)) {
            $updated = if ([string]::IsNullOrWhiteSpace($withoutBlock)) { '' } else { $withoutBlock + "`r`n" }
        } else {
            $block = $script:ZhiXuManagedHostsBegin + "`r`n" + $PreviousAddress + "`tzhixu`r`n" + $script:ZhiXuManagedHostsEnd
            $updated = if ([string]::IsNullOrWhiteSpace($withoutBlock)) { $block + "`r`n" } else { $withoutBlock + "`r`n" + $block + "`r`n" }
        }
        return [pscustomobject]@{ Text = $updated; Changed = ($updated -cne $text) }
    }
}

function Get-ZhiXuClientHostsMappingRollbackRegistryPath {
    return 'HKLM:\SOFTWARE\ZhiXuSystem\ClientHostMappingRollback'
}

function Save-ZhiXuClientHostsMappingRollback([string]$ExpectedCurrentAddress, [AllowEmptyString()][string]$PreviousAddress) {
    Assert-ZhiXuAdministrator
    $ExpectedCurrentAddress = Assert-ZhiXuPrivateIPv4 $ExpectedCurrentAddress
    if (-not [string]::IsNullOrWhiteSpace($PreviousAddress)) { $PreviousAddress = Assert-ZhiXuPrivateIPv4 $PreviousAddress }
    $path = Get-ZhiXuClientHostsMappingRollbackRegistryPath
    New-Item -Path $path -Force | Out-Null
    New-ItemProperty -Path $path -Name 'FormatVersion' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $path -Name 'ExpectedCurrentAddress' -Value $ExpectedCurrentAddress -PropertyType String -Force | Out-Null
    New-ItemProperty -Path $path -Name 'PreviousAddress' -Value $(if ($null -eq $PreviousAddress) { '' } else { $PreviousAddress }) -PropertyType String -Force | Out-Null
    New-ItemProperty -Path $path -Name 'CreatedAtUtc' -Value ((Get-Date).ToUniversalTime().ToString('o')) -PropertyType String -Force | Out-Null
}

function Restore-ZhiXuClientHostsMappingRollback {
    Assert-ZhiXuAdministrator
    $path = Get-ZhiXuClientHostsMappingRollbackRegistryPath
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    $record = Get-ItemProperty -LiteralPath $path -ErrorAction Stop
    if ([int]$record.FormatVersion -ne 1 -or [string]::IsNullOrWhiteSpace([string]$record.ExpectedCurrentAddress) -or
        [string]::IsNullOrWhiteSpace([string]$record.CreatedAtUtc)) {
        throw '本机智序 hosts 回滚记录格式无效，拒绝修改 hosts 文件。'
    }
    try { $created = [datetime]::Parse([string]$record.CreatedAtUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
    catch { throw '本机智序 hosts 回滚记录时间无效，拒绝修改 hosts 文件。' }
    if (((Get-Date).ToUniversalTime() - $created.ToUniversalTime()).TotalMinutes -gt 15) {
        Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        throw '本机智序 hosts 回滚记录已过期，拒绝回滚可能已被其他管理员更新的映射。'
    }
    $changed = Restore-ZhiXuManagedHostsMapping -ExpectedCurrentAddress ([string]$record.ExpectedCurrentAddress) -PreviousAddress ([string]$record.PreviousAddress)
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    return $changed
}

function Clear-ZhiXuClientHostsMappingRollback {
    Assert-ZhiXuAdministrator
    $path = Get-ZhiXuClientHostsMappingRollbackRegistryPath
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
}

# A bare local hostname is resolved from hosts before ordinary DNS, but some
# Windows browsers first send it to an explicitly configured HTTP proxy.  That
# proxy cannot see the local hosts file and may close the TLS tunnel.  Chromium
# treats the WinINET override for a bare hostname inconsistently, so retain the
# fixed zhixu exception and add Windows' standard <local> token.  The token only
# bypasses proxying for names without a dot; it does not alter proxy enablement
# or any public-domain traffic.
function Get-ZhiXuCurrentUserProxySettingsPath([string]$OverridePath) {
    if (-not [string]::IsNullOrWhiteSpace($OverridePath)) { return $OverridePath }
    return 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
}

function Get-ZhiXuProxyBypassOwnershipRegistryPath([string]$OverridePath) {
    if (-not [string]::IsNullOrWhiteSpace($OverridePath)) { return $OverridePath }
    return 'HKCU:\Software\ZhiXuSystem\ProxyBypass'
}

function Get-ZhiXuCurrentUserSid {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        if ($null -eq $identity.User -or [string]::IsNullOrWhiteSpace([string]$identity.User.Value)) { return $null }
        return [string]$identity.User.Value
    } finally { $identity.Dispose() }
}

function Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed {
    $sid = Get-ZhiXuCurrentUserSid
    return -not [string]::IsNullOrWhiteSpace($sid) -and $sid -notin @('S-1-5-18', 'S-1-5-19', 'S-1-5-20')
}

function Update-ZhiXuCurrentUserProxySettings {
    if (-not ('ZhiXuWinInetSettings' -as [type])) {
        Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ZhiXuWinInetSettings {
    [DllImport("wininet.dll", SetLastError = true)]
    public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
}
'@
    }
    # INTERNET_OPTION_SETTINGS_CHANGED and INTERNET_OPTION_REFRESH.
    [void][ZhiXuWinInetSettings]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
    [void][ZhiXuWinInetSettings]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
}

function Ensure-ZhiXuCurrentUserProxyBypass(
    [string]$Hostname,
    [string]$ProxySettingsPath,
    [switch]$SkipWinInetRefresh
) {
    $hostname = Assert-ZhiXuLocalHostname $Hostname
    if (-not (Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed)) {
        return [pscustomobject]@{ Changed = $false; PreviousOverride = $null; UpdatedOverride = $null; AddedTokens = [string[]]@(); Reason = 'service-identity' }
    }
    $path = Get-ZhiXuCurrentUserProxySettingsPath $ProxySettingsPath
    if (-not (Test-Path -LiteralPath $path)) {
        return [pscustomobject]@{ Changed = $false; PreviousOverride = $null; UpdatedOverride = $null; AddedTokens = [string[]]@(); Reason = 'proxy-settings-unavailable' }
    }
    $settings = Get-ItemProperty -LiteralPath $path -ErrorAction Stop
    if ([int]$settings.ProxyEnable -ne 1) {
        return [pscustomobject]@{ Changed = $false; PreviousOverride = [string]$settings.ProxyOverride; UpdatedOverride = [string]$settings.ProxyOverride; AddedTokens = [string[]]@(); Reason = 'proxy-disabled' }
    }
    $previous = [string]$settings.ProxyOverride
    $entries = @($previous -split ';' | ForEach-Object { $_.Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $requiredEntries = @($hostname, '<local>')
    $missingEntries = @($requiredEntries | Where-Object {
        $required = $_
        @($entries | Where-Object { $_.Equals($required, [StringComparison]::OrdinalIgnoreCase) }).Count -eq 0
    })
    if ($missingEntries.Count -eq 0) {
        return [pscustomobject]@{ Changed = $false; PreviousOverride = $previous; UpdatedOverride = $previous; AddedTokens = [string[]]@(); Reason = 'already-present' }
    }
    $updated = (@($entries) + @($missingEntries)) -join ';'
    Set-ItemProperty -LiteralPath $path -Name 'ProxyOverride' -Value $updated -ErrorAction Stop
    if (-not $SkipWinInetRefresh) { Update-ZhiXuCurrentUserProxySettings }
    return [pscustomobject]@{ Changed = $true; PreviousOverride = $previous; UpdatedOverride = $updated; AddedTokens = [string[]]@($missingEntries); Reason = 'added' }
}

function Restore-ZhiXuCurrentUserProxyBypass(
    [string]$ExpectedCurrentOverride,
    [AllowEmptyString()][string]$PreviousOverride,
    [string]$ProxySettingsPath,
    [switch]$SkipWinInetRefresh
) {
    if ([string]::IsNullOrWhiteSpace($ExpectedCurrentOverride)) { return $false }
    $path = Get-ZhiXuCurrentUserProxySettingsPath $ProxySettingsPath
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    $current = [string](Get-ItemProperty -LiteralPath $path -Name 'ProxyOverride' -ErrorAction Stop).ProxyOverride
    # Do not overwrite a browser/proxy change made after this installer update.
    if ($current -cne $ExpectedCurrentOverride) { return $false }
    Set-ItemProperty -LiteralPath $path -Name 'ProxyOverride' -Value $PreviousOverride -ErrorAction Stop
    if (-not $SkipWinInetRefresh) { Update-ZhiXuCurrentUserProxySettings }
    return $true
}

function Get-ZhiXuProxyBypassTokenSet([object[]]$Tokens) {
    [string[]]$normalized = @()
    foreach ($tokenValue in @($Tokens)) {
        $token = [string]$tokenValue
        if ($token.Equals('zhixu', [StringComparison]::OrdinalIgnoreCase)) { $token = 'zhixu' }
        elseif ($token.Equals('<local>', [StringComparison]::OrdinalIgnoreCase)) { $token = '<local>' }
        else { throw "代理直连所有权记录包含未授权 token：$token" }
        if (@($normalized | Where-Object { $_.Equals($token, [StringComparison]::OrdinalIgnoreCase) }).Count -eq 0) {
            $normalized += $token
        }
    }
    return [string[]]$normalized
}

function Read-ZhiXuProxyBypassOwnershipState([string]$OwnershipRegistryPath) {
    $path = Get-ZhiXuProxyBypassOwnershipRegistryPath $OwnershipRegistryPath
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $property = Get-ItemProperty -LiteralPath $path -Name 'StateJson' -ErrorAction Stop
    $raw = [string]$property.StateJson
    if ([string]::IsNullOrWhiteSpace($raw) -or $raw.Length -gt 4096) {
        throw '当前用户的智序代理直连所有权记录为空或过大，拒绝修改代理例外。'
    }
    try { $state = $raw | ConvertFrom-Json }
    catch { throw '当前用户的智序代理直连所有权记录不是有效 JSON，拒绝修改代理例外。' }
    $expectedProperties = @('formatVersion', 'SID', 'hostname', 'AddedTokens', 'Owners')
    if ($null -eq $state -or @($state.PSObject.Properties.Name).Count -ne $expectedProperties.Count -or
        @($expectedProperties | Where-Object { -not $state.PSObject.Properties[$_] }).Count -ne 0 -or
        [int]$state.formatVersion -ne 1 -or -not (Test-ZhiXuLocalHostname ([string]$state.hostname))) {
        throw '当前用户的智序代理直连所有权记录格式无效，拒绝修改代理例外。'
    }
    $currentSid = Get-ZhiXuCurrentUserSid
    if ([string]::IsNullOrWhiteSpace($currentSid) -or -not ([string]$state.SID).Equals($currentSid, [StringComparison]::OrdinalIgnoreCase)) {
        throw '智序代理直连所有权记录不属于当前 Windows 用户，拒绝修改。'
    }
    [string[]]$tokens = Get-ZhiXuProxyBypassTokenSet @($state.AddedTokens)
    if ($tokens.Count -eq 0) { throw '智序代理直连所有权记录没有产品添加的 token，拒绝修改。' }
    [string[]]$owners = @()
    foreach ($ownerValue in @($state.Owners)) {
        $owner = [string]$ownerValue
        if ($owner -notin @('Server', 'Client')) { throw "智序代理直连所有权记录包含未知所有者：$owner" }
        if ($owners -notcontains $owner) { $owners += $owner }
    }
    if ($owners.Count -eq 0) { throw '智序代理直连所有权记录没有有效所有者，拒绝修改。' }
    return [pscustomobject]@{
        FormatVersion = 1
        SID = $currentSid
        Hostname = 'zhixu'
        AddedTokens = [string[]]$tokens
        Owners = [string[]]$owners
    }
}

function Write-ZhiXuProxyBypassOwnershipState($State, [string]$OwnershipRegistryPath) {
    $path = Get-ZhiXuProxyBypassOwnershipRegistryPath $OwnershipRegistryPath
    [string[]]$tokens = Get-ZhiXuProxyBypassTokenSet @($State.AddedTokens)
    if ($tokens.Count -eq 0) { throw '拒绝写入没有产品 token 的代理直连所有权记录。' }
    [string[]]$owners = @()
    foreach ($ownerValue in @($State.Owners)) {
        $owner = [string]$ownerValue
        if ($owner -notin @('Server', 'Client')) { throw "拒绝写入未知代理直连所有者：$owner" }
        if ($owners -notcontains $owner) { $owners += $owner }
    }
    if ($owners.Count -eq 0) { throw '拒绝写入没有所有者的代理直连记录。' }
    $record = [ordered]@{
        formatVersion = 1
        SID = [string]$State.SID
        hostname = 'zhixu'
        AddedTokens = [string[]]$tokens
        Owners = [string[]]$owners
    }
    $json = $record | ConvertTo-Json -Compress
    $created = -not (Test-Path -LiteralPath $path)
    try {
        New-Item -Path $path -Force | Out-Null
        New-ItemProperty -Path $path -Name 'StateJson' -Value $json -PropertyType String -Force -ErrorAction Stop | Out-Null
    } catch {
        if ($created -and (Test-Path -LiteralPath $path)) {
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        }
        throw
    }
}

function Commit-ZhiXuCurrentUserProxyBypassOwnership(
    [ValidateSet('Server', 'Client')][string]$Owner,
    $EnsureResult,
    [string]$OwnershipRegistryPath
) {
    if (-not (Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed)) {
        return [pscustomobject]@{ Committed = $false; Reason = 'service-identity'; AddedTokens = [string[]]@(); Owners = [string[]]@() }
    }
    $path = Get-ZhiXuProxyBypassOwnershipRegistryPath $OwnershipRegistryPath
    $state = Read-ZhiXuProxyBypassOwnershipState -OwnershipRegistryPath $path
    [string[]]$newTokens = if ($null -eq $EnsureResult -or -not $EnsureResult.PSObject.Properties['AddedTokens']) {
        @()
    } else {
        Get-ZhiXuProxyBypassTokenSet @($EnsureResult.AddedTokens)
    }
    if ($null -eq $state -and $newTokens.Count -eq 0) {
        return [pscustomobject]@{ Committed = $false; Reason = 'nothing-added'; AddedTokens = [string[]]@(); Owners = [string[]]@() }
    }
    [string[]]$tokens = if ($null -eq $state) { @() } else { @($state.AddedTokens) }
    foreach ($token in @($newTokens)) {
        $alreadyOwned = $false
        foreach ($existingToken in @($tokens)) {
            if ($null -ne $existingToken -and $existingToken.Equals($token, [StringComparison]::OrdinalIgnoreCase)) {
                $alreadyOwned = $true
                break
            }
        }
        if (-not $alreadyOwned) { $tokens += $token }
    }
    [string[]]$owners = if ($null -eq $state) { @() } else { @($state.Owners) }
    if ($owners -notcontains $Owner) { $owners += $Owner }
    $next = [pscustomobject]@{ SID = Get-ZhiXuCurrentUserSid; AddedTokens = [string[]]$tokens; Owners = [string[]]$owners }
    Write-ZhiXuProxyBypassOwnershipState -State $next -OwnershipRegistryPath $path
    return [pscustomobject]@{ Committed = $true; Reason = 'owned'; AddedTokens = [string[]]$tokens; Owners = [string[]]$owners }
}

function Remove-ZhiXuCurrentUserProxyBypassOwner(
    [ValidateSet('Server', 'Client')][string]$Owner,
    [string]$ProxySettingsPath,
    [string]$OwnershipRegistryPath,
    [switch]$SkipWinInetRefresh
) {
    if (-not (Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed)) {
        return [pscustomobject]@{ Changed = $false; StateRetained = $true; Warning = '当前身份不是交互用户，已保留代理直连所有权记录。' }
    }
    $ownershipPath = Get-ZhiXuProxyBypassOwnershipRegistryPath $OwnershipRegistryPath
    if (-not (Test-Path -LiteralPath $ownershipPath)) {
        return [pscustomobject]@{ Changed = $false; StateRetained = $false; Warning = $null }
    }
    try { $state = Read-ZhiXuProxyBypassOwnershipState -OwnershipRegistryPath $ownershipPath }
    catch { return [pscustomobject]@{ Changed = $false; StateRetained = $true; Warning = $_.Exception.Message } }
    [string[]]$remainingOwners = @($state.Owners | Where-Object { -not $_.Equals($Owner, [StringComparison]::OrdinalIgnoreCase) })
    if ($remainingOwners.Count -gt 0) {
        try {
            $next = [pscustomobject]@{ SID = $state.SID; AddedTokens = [string[]]$state.AddedTokens; Owners = [string[]]$remainingOwners }
            Write-ZhiXuProxyBypassOwnershipState -State $next -OwnershipRegistryPath $ownershipPath
            return [pscustomobject]@{ Changed = $true; StateRetained = $true; Warning = $null }
        } catch {
            return [pscustomobject]@{ Changed = $false; StateRetained = $true; Warning = "无法更新代理直连所有权记录，已保留原记录和代理例外：$($_.Exception.Message)" }
        }
    }
    $proxyPath = Get-ZhiXuCurrentUserProxySettingsPath $ProxySettingsPath
    if (-not (Test-Path -LiteralPath $proxyPath)) {
        return [pscustomobject]@{ Changed = $false; StateRetained = $true; Warning = '当前用户代理设置不存在，已保留所有权记录以便稍后安全清理。' }
    }
    try {
        $property = Get-ItemProperty -LiteralPath $proxyPath -Name 'ProxyOverride' -ErrorAction SilentlyContinue
        $current = if ($null -eq $property) { '' } else { [string]$property.ProxyOverride }
        $entries = @($current -split ';' | ForEach-Object { $_.Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $kept = @($entries | Where-Object {
            $entry = $_
            @($state.AddedTokens | Where-Object { $entry.Equals($_, [StringComparison]::OrdinalIgnoreCase) }).Count -eq 0
        })
        $updated = $kept -join ';'
        $proxyChanged = $updated -cne $current
        if ($proxyChanged) {
            Set-ItemProperty -LiteralPath $proxyPath -Name 'ProxyOverride' -Value $updated -ErrorAction Stop
            if (-not $SkipWinInetRefresh) { Update-ZhiXuCurrentUserProxySettings }
        }
    } catch {
        return [pscustomobject]@{ Changed = $false; StateRetained = $true; Warning = "无法安全移除智序添加的代理例外，已保留所有权记录：$($_.Exception.Message)" }
    }
    try { Remove-Item -LiteralPath $ownershipPath -Force -ErrorAction Stop }
    catch {
        return [pscustomobject]@{ Changed = $proxyChanged; StateRetained = $true; Warning = "代理例外已清理，但所有权记录暂未删除；下次卸载会安全重试：$($_.Exception.Message)" }
    }
    return [pscustomobject]@{ Changed = $proxyChanged; StateRetained = $false; Warning = $null }
}

function Write-ZhiXuHostsMappingMetadata([string]$Path, [string]$Address) {
    $address = Assert-ZhiXuPrivateIPv4 $Address
    $metadata = [ordered]@{ formatVersion = 1; mode = 'managed-hosts'; hostname = 'zhixu'; address = $address }
    [IO.File]::WriteAllText($Path, ($metadata | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
}

function Write-ZhiXuNoHostsMappingMetadata([string]$Path) {
    $metadata = [ordered]@{ formatVersion = 1; mode = 'none' }
    [IO.File]::WriteAllText($Path, ($metadata | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
}

function Read-ZhiXuHostsMappingMetadata([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "访问包缺少本地名称映射元数据：$Path" }
    $raw = [IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding($false)))
    if ([string]::IsNullOrWhiteSpace($raw) -or $raw.Length -gt 2048) { throw '本地名称映射元数据为空或过大。' }
    try { $metadata = $raw | ConvertFrom-Json } catch { throw "本地名称映射元数据不是有效 JSON：$($_.Exception.Message)" }
    if ($null -eq $metadata -or -not $metadata.PSObject.Properties['formatVersion'] -or [int]$metadata.formatVersion -ne 1 -or -not $metadata.PSObject.Properties['mode']) {
        throw '本地名称映射元数据格式版本无效。'
    }
    $mode = [string]$metadata.mode
    if ($mode -eq 'none') {
        if (@($metadata.PSObject.Properties.Name).Count -ne 2) { throw '无本地名称映射的元数据包含未授权字段。' }
        return $null
    }
    if ($mode -ne 'managed-hosts' -or @($metadata.PSObject.Properties.Name).Count -ne 4 -or
        -not $metadata.PSObject.Properties['hostname'] -or -not $metadata.PSObject.Properties['address']) {
        throw '本地名称映射元数据字段无效。'
    }
    $hostname = Assert-ZhiXuLocalHostname ([string]$metadata.hostname)
    $address = Assert-ZhiXuPrivateIPv4 ([string]$metadata.address)
    return [pscustomobject]@{ Hostname = $hostname; Address = $address }
}
