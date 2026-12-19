[CmdletBinding()]
param(
    [string]$ProjectRoot = '',
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [switch]$RefreshApplicationOnly,
    [switch]$RefreshOperationsOnly,
    [string]$NodeArchive,
    [string]$PostgreSqlArchive,
    [string]$CaddyExecutable,
    [string]$WinSwExecutable,
    [string]$NodeArchiveSha256,
    [string]$PostgreSqlArchiveSha256,
    [string]$CaddyExecutableSha256,
    [string]$WinSwExecutableSha256,
    [ValidateSet('Test', 'Internal', 'Formal')][string]$ReleaseTier = 'Formal',
    [string]$PublisherCertificateThumbprint,
    [string]$TimestampServer,
    [string]$RecoveryBridgeSourcePackage,
    [string]$RecoveryBridgeExpectedPayloadManifestSha256
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 evaluates parameter default expressions before it
# initializes $PSScriptRoot. Resolve the default from the script body instead,
# while still accepting and validating an explicitly supplied project root.
$projectRootCandidate = if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    Join-Path -Path $PSScriptRoot -ChildPath '..\..'
} else {
    $ProjectRoot
}
try {
    $resolvedProjectRoot = Resolve-Path -LiteralPath $projectRootCandidate -ErrorAction Stop
} catch {
    throw "项目根目录不存在或不可访问：$projectRootCandidate"
}
if ($resolvedProjectRoot.Provider.Name -ne 'FileSystem' -or -not (Test-Path -LiteralPath $resolvedProjectRoot.Path -PathType Container)) {
    throw "项目根目录必须是本地文件系统目录：$projectRootCandidate"
}
$ProjectRoot = [IO.Path]::GetFullPath($resolvedProjectRoot.Path)
if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot 'package.json') -PathType Leaf)) {
    throw "项目根目录无效（缺少 package.json）：$ProjectRoot"
}

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

function Assert-File([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label 不存在：$Path" }
}

function Set-BuildSnapshotAcl([string]$Path) {
    $isDirectory = Test-Path -LiteralPath $Path -PathType Container
    $security = if ($isDirectory) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $security.SetAccessRuleProtection($true, $false)
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $security.SetOwner($currentSid)
    $inheritance = if ($isDirectory) { [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [Security.AccessControl.InheritanceFlags]::None }
    foreach ($sid in @($currentSid, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')), (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
        $security.AddAccessRule($rule) | Out-Null
    }
    Set-Acl -LiteralPath $Path -AclObject $security
}

function Assert-ExpectedSha256([string]$Path, [string]$Expected, [string]$Label, [bool]$Required) {
    if ([string]::IsNullOrWhiteSpace($Expected)) {
        if ($Required) { throw "Formal/Internal 构建必须提供 $Label 的独立审计 SHA-256。" }
        return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    if ($Expected -notmatch '^[0-9a-fA-F]{64}$') { throw "$Label 的 SHA-256 必须是 64 位十六进制。" }
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not (Test-FixedTimeHexEqual $actual $Expected)) { throw "$Label 与独立审计 SHA-256 不一致，禁止解压、执行或签名背书。" }
    return $actual
}

function Assert-PeX64([string]$Path, [string]$Label) {
    $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $reader = New-Object IO.BinaryReader($stream)
        try {
            if ($reader.ReadUInt16() -ne 0x5A4D) { throw "$Label 不是有效 PE 文件。" }
            $stream.Position = 0x3C
            $peOffset = $reader.ReadInt32()
            if ($peOffset -lt 64 -or $peOffset -gt ($stream.Length - 6)) { throw "$Label PE 头偏移无效。" }
            $stream.Position = $peOffset
            if ($reader.ReadUInt32() -ne 0x00004550 -or $reader.ReadUInt16() -ne 0x8664) { throw "$Label 不是 Windows x64 (AMD64) PE。" }
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Assert-EmptyOutput([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.TrimEnd('\') -eq $root.TrimEnd('\') -or $full.Length -lt 8) { throw "拒绝使用危险的输出目录：$full" }
    if (Test-Path -LiteralPath $full) {
        if ((Get-ChildItem -LiteralPath $full -Force | Select-Object -First 1)) {
            throw "输出目录必须为空，安装包构建程序不会自动删除现有文件：$full"
        }
    } else {
        New-Item -ItemType Directory -Path $full -Force | Out-Null
    }
    return $full
}

function Copy-DirectoryContents([string]$Source, [string]$Destination) {
    if (-not (Test-Path -LiteralPath $Destination)) { New-Item -ItemType Directory -Path $Destination -Force | Out-Null }
    Get-ChildItem -LiteralPath $Source -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force
    }
}

function Expand-Runtime([string]$Archive, [string]$Destination, [string]$SentinelRelativePath) {
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-runtime-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    try {
        Expand-Archive -LiteralPath $Archive -DestinationPath $temp -Force
        $sentinelName = Split-Path -Leaf $SentinelRelativePath
        $sentinels = @(Get-ChildItem -LiteralPath $temp -Recurse -File -Filter $sentinelName |
            Where-Object { $_.FullName.Replace('/', '\').EndsWith($SentinelRelativePath.Replace('/', '\'), [StringComparison]::OrdinalIgnoreCase) })
        if ($sentinels.Count -ne 1) { throw "无法在离线包中唯一定位 $SentinelRelativePath：$Archive" }
        $root = $sentinels[0].FullName.Substring(0, $sentinels[0].FullName.Length - $SentinelRelativePath.Length).TrimEnd('\')
        Copy-DirectoryContents -Source $root -Destination $Destination
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
    }
}

function Expand-PostgreSqlRuntime([string]$Archive, [string]$Destination) {
    # EDB 的 Windows binaries ZIP 同时携带约数百 MB 的 pgAdmin 4、StackBuilder、
    # 开发头文件与文档。它们不是数据库服务运行所需内容，而且 pgAdmin 的深层
    # 前端依赖路径会在 Windows PowerShell 5.1 的 Copy-Item 中触发 MAX_PATH。
    # 直接从 ZIP 流式提取固定 allowlist，避免先展开/复制这些目录。
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    $destinationFull = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
    if ([string]::IsNullOrWhiteSpace($destinationFull) -or $destinationFull -eq [IO.Path]::GetPathRoot($destinationFull).TrimEnd('\')) {
        throw "拒绝使用危险的 PostgreSQL 运行时目录：$Destination"
    }
    if (Test-Path -LiteralPath $destinationFull) {
        if (-not (Test-Path -LiteralPath $destinationFull -PathType Container)) { throw "PostgreSQL 运行时目标不是目录：$destinationFull" }
        if (Get-ChildItem -LiteralPath $destinationFull -Force | Select-Object -First 1) { throw "PostgreSQL 运行时目标必须为空：$destinationFull" }
    }

    $archiveNames = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $records = New-Object 'System.Collections.Generic.List[object]'
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        foreach ($entry in $zip.Entries) {
            $rawName = [string]$entry.FullName
            if ([string]::IsNullOrWhiteSpace($rawName) -or $rawName.IndexOf([char]0) -ge 0) { throw 'PostgreSQL ZIP 含空白或 NUL 路径。' }
            $normalizedName = $rawName.Replace('\', '/')
            $isDirectory = $normalizedName.EndsWith('/', [StringComparison]::Ordinal)
            $trimmedName = $normalizedName.TrimEnd('/')
            if ([string]::IsNullOrWhiteSpace($trimmedName) -or $normalizedName.StartsWith('/', [StringComparison]::Ordinal) -or $normalizedName -match '^[A-Za-z]:') {
                throw "PostgreSQL ZIP 含绝对或无效路径：$rawName"
            }
            foreach ($segment in $trimmedName.Split([char]'/')) {
                if ([string]::IsNullOrWhiteSpace($segment) -or $segment -eq '.' -or $segment -eq '..' -or
                    $segment.Length -gt 255 -or $segment.EndsWith('.', [StringComparison]::Ordinal) -or $segment.EndsWith(' ', [StringComparison]::Ordinal) -or
                    $segment.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or
                    $segment -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$') {
                    throw "PostgreSQL ZIP 含不安全的 Windows 路径：$rawName"
                }
            }
            if ($isDirectory -and $entry.Length -ne 0) { throw "PostgreSQL ZIP 的目录项含非零数据：$rawName" }
            if (-not $archiveNames.Add($normalizedName)) { throw "PostgreSQL ZIP 含大小写冲突或重复路径：$rawName" }
            $records.Add([pscustomobject]@{ Entry = $entry; Name = $normalizedName; IsDirectory = $isDirectory })
        }

        $sentinelSuffix = 'bin/initdb.exe'
        $sentinels = @($records | Where-Object {
            -not $_.IsDirectory -and ($_.Name.Equals($sentinelSuffix, [StringComparison]::OrdinalIgnoreCase) -or
                $_.Name.EndsWith('/' + $sentinelSuffix, [StringComparison]::OrdinalIgnoreCase))
        })
        if ($sentinels.Count -ne 1) { throw "无法在 PostgreSQL ZIP 中唯一定位 $sentinelSuffix：$Archive" }
        $runtimePrefix = $sentinels[0].Name.Substring(0, $sentinels[0].Name.Length - $sentinelSuffix.Length)

        $parent = Split-Path -Parent $destinationFull
        if (-not (Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
        $stage = Join-Path $parent ('.postgresql-runtime-' + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $stage | Out-Null
        try {
            $stageFull = [IO.Path]::GetFullPath($stage).TrimEnd('\')
            $stagePrefix = $stageFull + '\'
            $includedCounts = @{ bin = 0; lib = 0; share = 0; license = 0 }
            $includedFiles = 0
            foreach ($record in $records) {
                if ($record.IsDirectory -or -not $record.Name.StartsWith($runtimePrefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
                $relative = $record.Name.Substring($runtimePrefix.Length)
                $relativeLower = $relative.ToLowerInvariant()
                $category = $null
                if ($relativeLower.StartsWith('bin/', [StringComparison]::Ordinal)) { $category = 'bin' }
                elseif ($relativeLower.StartsWith('lib/', [StringComparison]::Ordinal)) { $category = 'lib' }
                elseif ($relativeLower.StartsWith('share/', [StringComparison]::Ordinal)) { $category = 'share' }
                elseif ($relativeLower -eq 'server_license.txt' -or $relativeLower -eq 'commandlinetools_3rd_party_licenses.txt') { $category = 'license' }
                else { continue }

                # StackBuilder 是 GUI 下载器；其 wxWidgets 二进制/导入库也不属于数据库服务。
                if ($relativeLower -eq 'bin/stackbuilder.exe' -or $relativeLower -like 'bin/wx*.dll' -or $relativeLower -like 'lib/wx*.lib') { continue }

                $target = [IO.Path]::GetFullPath((Join-Path $stageFull $relative.Replace('/', '\')))
                if (-not $target.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw "PostgreSQL ZIP 路径越出运行时目录：$($record.Name)" }
                $targetParent = Split-Path -Parent $target
                if (-not (Test-Path -LiteralPath $targetParent -PathType Container)) { New-Item -ItemType Directory -Path $targetParent -Force | Out-Null }
                $input = $record.Entry.Open()
                try {
                    $output = New-Object IO.FileStream($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                    try { $input.CopyTo($output); $output.Flush() }
                    finally { $output.Dispose() }
                } finally { $input.Dispose() }
                if ((Get-Item -LiteralPath $target).Length -ne $record.Entry.Length) { throw "PostgreSQL ZIP 项提取长度不一致：$($record.Name)" }
                $includedCounts[$category]++
                $includedFiles++
            }

            foreach ($required in @(
                'bin\initdb.exe', 'bin\postgres.exe', 'bin\pg_ctl.exe', 'bin\pg_isready.exe',
                'bin\psql.exe', 'bin\createdb.exe', 'bin\pg_dump.exe', 'bin\pg_restore.exe',
                'lib\plpgsql.dll', 'share\postgresql.conf.sample', 'share\extension\plpgsql.control'
            )) {
                if (-not (Test-Path -LiteralPath (Join-Path $stageFull $required) -PathType Leaf)) { throw "PostgreSQL 运行时缺少必需文件：$required" }
            }
            foreach ($category in @('bin', 'lib', 'share')) {
                if ($includedCounts[$category] -lt 1) { throw "PostgreSQL 运行时 allowlist 未提取任何 $category 文件。" }
            }
            foreach ($forbidden in @('pgAdmin 4', 'StackBuilder', 'bin\stackbuilder.exe')) {
                if (Test-Path -LiteralPath (Join-Path $stageFull $forbidden)) { throw "PostgreSQL 运行时混入禁止的 GUI 内容：$forbidden" }
            }

            if (Test-Path -LiteralPath $destinationFull) { Remove-Item -LiteralPath $destinationFull -Force }
            Move-Item -LiteralPath $stageFull -Destination $destinationFull
            Write-Host "PostgreSQL 运行时：已提取 $includedFiles 个 bin/lib/share/许可证文件；已排除 pgAdmin 4、StackBuilder、doc、include 与 wxWidgets GUI 依赖。"
        } finally {
            if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        }
    } finally {
        $zip.Dispose()
    }
}

function Assert-Version([string]$Executable, [string[]]$Arguments, [string]$Pattern, [string]$Label) {
    $output = (& $Executable @Arguments 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $output -notmatch $Pattern) { throw "$Label 版本不符合要求。检测输出：$output" }
    Write-Host "$Label：$output"
}

function Assert-WinSwVersion([string]$Executable) {
    # WinSW 2.12 requires a same-named XML/YML service configuration even for the
    # `version` command. Read the signed PE version resource instead of launching
    # an unconfigured dependency during package construction.
    $versionInfo = [Diagnostics.FileVersionInfo]::GetVersionInfo([IO.Path]::GetFullPath($Executable))
    $fileVersion = ([string]$versionInfo.FileVersion).Trim()
    $productVersion = ([string]$versionInfo.ProductVersion).Trim()
    $filePattern = '^2\.12\.[0-9]+(?:\.[0-9]+)?$'
    $productPattern = '^2\.12\.[0-9]+(?:\.[0-9]+)?(?:[-+][0-9A-Za-z][0-9A-Za-z.-]*)?$'
    $fixedPartsMatch =
        $versionInfo.FileMajorPart -eq 2 -and $versionInfo.FileMinorPart -eq 12 -and
        $versionInfo.ProductMajorPart -eq 2 -and $versionInfo.ProductMinorPart -eq 12
    if (-not $fixedPartsMatch -or $fileVersion -notmatch $filePattern -or $productVersion -notmatch $productPattern) {
        throw "WinSW 版本不符合固定验收范围 2.12.x。PE FileVersion：$fileVersion；ProductVersion：$productVersion"
    }
    Write-Host "WinSW（固定验收 2.12.x）：PE FileVersion=$fileVersion；ProductVersion=$productVersion"
}

function Assert-CaddyRequestBodySupport([string]$Executable) {
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-caddy-validate-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    $config = Join-Path $temp 'Caddyfile'
    $content = @"
{
    admin off
    auto_https off
    servers {
        timeouts {
            read_header 15s
            read_body 5m
            idle 90s
        }
        max_header_size 64KiB
    }
}
http://127.0.0.1:18080 {
    request_body {
        max_size 22MB
    }
    respond "validation-only"
}
"@
    [IO.File]::WriteAllText($config, $content, (New-Object Text.UTF8Encoding($false)))
    $oldData = $env:XDG_DATA_HOME
    $oldConfig = $env:XDG_CONFIG_HOME
    try {
        $env:XDG_DATA_HOME = Join-Path $temp 'data'
        $env:XDG_CONFIG_HOME = Join-Path $temp 'runtime-config'
        Invoke-Native -FilePath $Executable -ArgumentList @('validate', '--config', $config, '--adapter', 'caddyfile') | Out-Null
    } finally {
        $env:XDG_DATA_HOME = $oldData
        $env:XDG_CONFIG_HOME = $oldConfig
        Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Write-PayloadChecksums {
    param(
        [string]$PayloadRoot,
        [string]$DestinationPath = ''
    )
    $lines = New-Object System.Collections.Generic.List[string]
    $files = Get-ChildItem -LiteralPath $PayloadRoot -Recurse -File | Sort-Object FullName
    foreach ($file in $files) {
        if ($file.Name -eq 'checksums.sha256') { continue }
        $relative = $file.FullName.Substring($PayloadRoot.Length).TrimStart('\').Replace('\', '/')
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $lines.Add("$hash *$relative")
    }
    $manifestPath = if ([string]::IsNullOrWhiteSpace($DestinationPath)) { Join-Path $PayloadRoot 'checksums.sha256' } else { [IO.Path]::GetFullPath($DestinationPath) }
    [IO.File]::WriteAllLines($manifestPath, $lines, (New-Object Text.UTF8Encoding($false)))
}

function Get-PublisherCertificate([string]$Thumbprint) {
    if ([string]::IsNullOrWhiteSpace($Thumbprint)) { return $null }
    $normalized = $Thumbprint.Replace(' ', '').ToUpperInvariant()
    if ($normalized -notmatch '^[0-9A-F]{40}$') { throw 'PublisherCertificateThumbprint 必须是 40 位 SHA-1 证书指纹。' }
    $matches = @(
        Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -ErrorAction SilentlyContinue |
            Where-Object { $_.Thumbprint -eq $normalized }
    )
    if ($matches.Count -ne 1) { throw "无法唯一定位发布签名证书：$normalized" }
    Assert-ValidCodeSigningCertificate -Certificate $matches[0] -RequirePrivateKey
    return $matches[0]
}

function Set-ReleaseSignatures([string]$Root, $Certificate, [string]$TimestampUrl) {
    $scripts = @(
        (Join-Path $Root 'Install-System.ps1'),
        (Join-Path $Root 'Manage-System.ps1'),
        (Join-Path $Root 'Maintenance-Broker.ps1'),
        (Join-Path $Root 'lib\Common.ps1'),
        (Join-Path $Root 'lib\HostsMapping.ps1'),
        (Join-Path $Root 'client\Install-Client.ps1'),
        (Join-Path $Root 'client\Remove-Client.ps1'),
        (Join-Path $Root 'client\HostsMapping.ps1')
    )
    foreach ($scriptPath in $scripts) {
        $arguments = @{ FilePath = $scriptPath; Certificate = $Certificate; HashAlgorithm = 'SHA256'; IncludeChain = 'NotRoot' }
        if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) { $arguments['TimestampServer'] = $TimestampUrl }
        $signature = Set-AuthenticodeSignature @arguments
        if ($signature.Status -ne 'Valid') { throw "签名失败：$scriptPath（$($signature.StatusMessage)）" }
        if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
            $verifiedSignature = Get-AuthenticodeSignature -LiteralPath $scriptPath
            if ($verifiedSignature.Status -ne 'Valid' -or $null -eq $verifiedSignature.TimeStamperCertificate) { throw "签名缺少可信时间戳：$scriptPath" }
        }
    }
}

function Assert-InstallerHttpsStartupReadiness([string]$InstallerPath) {
    if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) { throw "安装器脚本不存在：$InstallerPath" }
    $content = Get-Content -LiteralPath $InstallerPath -Raw -Encoding UTF8
    if ($content -notmatch 'function Wait-LocalNodeHttpsProbe' -or
        $content -notmatch '\$httpsProbe\s*=\s*Wait-LocalNodeHttpsProbe' -or
        $content -notmatch '\$finalHttpsProbe\s*=\s*Wait-LocalNodeHttpsProbe') {
        throw '安装器缺少 Caddy 443 有界就绪等待，拒绝输出可能因服务启动竞态而失败的交付包。'
    }
    if ($content -match '\$httpsProbe\s*=\s*Invoke-LocalNodeHttpsProbe' -or
        $content -match '\$finalHttpsProbe\s*=\s*Invoke-LocalNodeHttpsProbe') {
        throw '安装器仍在 Caddy 启动后直接探测 HTTPS，拒绝输出。'
    }
}

function Set-ExecutableSignature([string]$Path, $Certificate, [string]$TimestampUrl) {
    $arguments = @{ FilePath = $Path; Certificate = $Certificate; HashAlgorithm = 'SHA256'; IncludeChain = 'NotRoot' }
    if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) { $arguments['TimestampServer'] = $TimestampUrl }
    $signature = Set-AuthenticodeSignature @arguments
    if ($signature.Status -ne 'Valid') { throw "可执行启动器签名失败：$Path（$($signature.StatusMessage)）" }
    if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
        $verifiedSignature = Get-AuthenticodeSignature -LiteralPath $Path
        if ($verifiedSignature.Status -ne 'Valid' -or $null -eq $verifiedSignature.TimeStamperCertificate) { throw "可执行启动器缺少可信时间戳：$Path" }
    }
}

function ConvertTo-NativeString([string]$Value) {
    return $Value.Replace('\', '\\').Replace('"', '\"')
}

function ConvertTo-NativeByteList([string]$Hex) {
    if ($Hex -notmatch '^[0-9a-fA-F]{64}$') { throw '原生启动器固定哈希必须是 64 位十六进制。' }
    return ((0..31 | ForEach-Object { '0x' + $Hex.Substring($_ * 2, 2).ToUpperInvariant() }) -join ', ')
}

function Get-VcVars64Path {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { throw 'Formal 构建需要 Visual Studio 2022 Build Tools（Desktop development with C++）。' }
    $installation = (& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($installation)) { throw '未找到 Visual Studio 2022 x64 C++ Build Tools。' }
    $vcvars = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
    if (-not (Test-Path -LiteralPath $vcvars -PathType Leaf)) { throw "缺少 vcvars64.bat：$vcvars" }
    return $vcvars
}

function Invoke-VcCommand([string]$VcVars, [string]$Command, [string]$WorkingDirectory) {
    Push-Location $WorkingDirectory
    try {
        $output = (& $env:ComSpec /d /s /c ('call "' + $VcVars + '" >nul && ' + $Command) 2>&1 | Out-String)
        if ($LASTEXITCODE -ne 0) { throw "原生构建命令失败：$Command`r`n$output" }
        return $output
    } finally { Pop-Location }
}

function Assert-NativeLauncherImports([string]$VcVars, [string]$Path, [string]$WorkingDirectory) {
    $audit = Invoke-VcCommand -VcVars $VcVars -WorkingDirectory $WorkingDirectory -Command ('dumpbin.exe /nologo /imports "' + $Path + '"')
    $dlls = @([regex]::Matches($audit, '(?im)^\s+([a-z0-9_.-]+\.dll)\s*$') | ForEach-Object { $_.Groups[1].Value.ToUpperInvariant() } | Select-Object -Unique)
    if ($dlls.Count -eq 0) { throw "dumpbin 未识别启动器导入表：$Path" }
    foreach ($dll in $dlls) {
        if ($dll -notin @('KERNEL32.DLL', 'USER32.DLL')) { throw "原生启动器含入口前非 KnownDLL 依赖 $dll：$Path" }
    }
    if ($audit -match '(?i)mscoree|wintrust\.dll|crypt32\.dll|bcrypt\.dll|advapi32\.dll') { throw "原生启动器静态导入了应在入口后绝对加载的安全组件：$Path" }
}

function Test-NativeLauncherSidecarResistance([string]$VcVars, [string]$Launcher, [string]$WorkingDirectory) {
    $probeSource = Join-Path $WorkingDirectory 'sidecar-probe.cpp'
    $probeDll = Join-Path $WorkingDirectory 'sidecar-probe.dll'
    $probeCode = @'
#define UNICODE
#include <windows.h>
BOOL WINAPI DllMain(HINSTANCE, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        wchar_t marker[32768];
        if (GetEnvironmentVariableW(L"ZHIXU_DLL_PROBE_MARKER", marker, 32768)) {
            HANDLE file = CreateFileW(marker, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
            if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
        }
    }
    return TRUE;
}
'@
    [IO.File]::WriteAllText($probeSource, $probeCode, (New-Object Text.UTF8Encoding($true)))
    Invoke-VcCommand -VcVars $VcVars -WorkingDirectory $WorkingDirectory -Command ('cl.exe /nologo /utf-8 /LD /MT /O2 /GS /Fe:"' + $probeDll + '" "' + $probeSource + '" /link /MACHINE:X64 /DYNAMICBASE /NXCOMPAT') | Out-Null
    $launcherDirectory = Split-Path -Parent $Launcher
    $sidecars = @('wintrust.dll', 'crypt32.dll', 'bcrypt.dll', 'advapi32.dll', 'mscoree.dll')
    $marker = Join-Path $WorkingDirectory 'sidecar-loaded.marker'
    try {
        foreach ($name in $sidecars) {
            $target = Join-Path $launcherDirectory $name
            if (Test-Path -LiteralPath $target) { throw "旁加载否定测试目标已存在：$target" }
            Copy-Item -LiteralPath $probeDll -Destination $target
        }
        $oldMarker = $env:ZHIXU_DLL_PROBE_MARKER
        $oldNoUi = $env:ZHIXU_LAUNCHER_AUDIT_NO_UI
        try {
            $env:ZHIXU_DLL_PROBE_MARKER = $marker
            $env:ZHIXU_LAUNCHER_AUDIT_NO_UI = '1'
            $process = Start-Process -FilePath $Launcher -PassThru
            if (-not $process.WaitForExit(10000)) {
                try { $process.Kill() } catch { }
                throw "旁加载否定测试启动器执行超时：$Launcher"
            }
            if ($process.ExitCode -ne 1) { throw "未签名审计启动器没有按预期在自签名验证处失败（退出码 $($process.ExitCode)）。" }
        } finally {
            $env:ZHIXU_DLL_PROBE_MARKER = $oldMarker
            $env:ZHIXU_LAUNCHER_AUDIT_NO_UI = $oldNoUi
        }
        if (Test-Path -LiteralPath $marker) { throw "启动器加载了包目录旁放 DLL：$Launcher" }
    } finally {
        foreach ($name in $sidecars) { Remove-Item -LiteralPath (Join-Path $launcherDirectory $name) -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
    }
}

function New-TrustedLauncher {
    param(
        [string]$Root,
        [string]$OutputRelativePath,
        [string]$ScriptRelativePath,
        [string[]]$BoundRelativePaths,
        [string[]]$StageRelativePaths = @(),
        [string]$PublisherSha256,
        [string]$Label,
        [bool]$RequireAdministrator,
        [bool]$RequireAuthenticodeSelf = $true,
        [ValidateSet('authenticode-required', 'hash-pinned-unsigned-internal')][string]$LauncherPolicy = 'authenticode-required',
        [string[]]$FixedArguments = @()
    )
    if (($LauncherPolicy -eq 'authenticode-required') -ne $RequireAuthenticodeSelf) {
        throw '原生启动器策略与自签名验证编译开关不一致；Formal 必须验证 Authenticode，Internal 必须使用独立哈希绑定策略。'
    }
    if ($LauncherPolicy -eq 'authenticode-required' -and $FixedArguments -contains '-AllowInternalPackage') {
        throw 'Formal 启动器禁止编译 Internal 放行参数。'
    }
    $templatePath = Join-Path $PSScriptRoot 'bootstrap\TrustedLauncher.cpp'
    if (-not (Test-Path -LiteralPath $templatePath -PathType Leaf)) { throw "可信启动器模板不存在：$templatePath" }
    $vcvars = Get-VcVars64Path
    $outputPath = Join-Path $Root $OutputRelativePath
    $outputParent = Split-Path -Parent $outputPath
    if (-not (Test-Path -LiteralPath $outputParent)) { New-Item -ItemType Directory -Path $outputParent -Force | Out-Null }
    $boundLines = New-Object System.Collections.Generic.List[string]
    foreach ($relative in $BoundRelativePaths) {
        $candidate = Join-Path $Root $relative
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "可信启动器绑定文件不存在：$relative" }
        $hash = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        $boundLines.Add(('    {{ L"{0}", {{ {1} }} }},' -f (ConvertTo-NativeString $relative), (ConvertTo-NativeByteList $hash)))
    }
    $stageLines = New-Object System.Collections.Generic.List[string]
    foreach ($relative in $StageRelativePaths) {
        if ([string]::IsNullOrWhiteSpace($relative) -or [IO.Path]::IsPathRooted($relative) -or $relative.Contains('..')) { throw "原生启动器运行时快照路径无效：$relative" }
        $stageLines.Add(('    L"{0}",' -f (ConvertTo-NativeString $relative)))
    }
    foreach ($argument in $FixedArguments) {
        # Fixed launcher arguments are deliberately limited to literal PowerShell switch
        # names. Values, quoting and release metadata must never become a native command
        # line injection surface.
        if ($argument -notmatch '^-[A-Za-z][A-Za-z0-9]{0,63}$') { throw "原生启动器固定参数不是安全的 PowerShell 开关：$argument" }
    }
    $fixedArgumentText = $FixedArguments -join ' '
    $source = Get-Content -LiteralPath $templatePath -Raw -Encoding UTF8
    $source = $source.Replace('__PUBLISHER_SHA256_BYTES__', (ConvertTo-NativeByteList $PublisherSha256))
    $source = $source.Replace('__SCRIPT_RELATIVE_PATH__', (ConvertTo-NativeString $ScriptRelativePath))
    $source = $source.Replace('__PRODUCT_LABEL__', (ConvertTo-NativeString $Label))
    $source = $source.Replace('__REQUIRE_AUTHENTICODE_SELF__', $(if ($RequireAuthenticodeSelf) { '1' } else { '0' }))
    $source = $source.Replace('__LAUNCHER_POLICY__', (ConvertTo-NativeString $LauncherPolicy))
    $source = $source.Replace('__FIXED_ARGUMENTS__', (ConvertTo-NativeString $fixedArgumentText))
    $source = $source.Replace('__BOUND_FILES__', ($boundLines -join "`r`n"))
    $source = $source.Replace('__STAGE_FILES__', ($stageLines -join "`r`n"))
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-bootstrap-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    try {
        $sourcePath = Join-Path $temp 'TrustedLauncher.g.cpp'
        $manifestPath = Join-Path $temp 'launcher.manifest'
        [IO.File]::WriteAllText($sourcePath, $source, (New-Object Text.UTF8Encoding($true)))
        $level = if ($RequireAdministrator) { 'requireAdministrator' } else { 'asInvoker' }
        $manifest = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges><requestedExecutionLevel level="$level" uiAccess="false" /></requestedPrivileges></security>
  </trustInfo>
</assembly>
"@
        [IO.File]::WriteAllText($manifestPath, $manifest, (New-Object Text.UTF8Encoding($false)))
        # Disable link.exe's automatically generated asInvoker UAC fragment. The
        # reviewed custom manifest below is the sole requestedExecutionLevel source;
        # otherwise requireAdministrator launchers fail mt.exe with conflicting levels.
        $compile = 'cl.exe /nologo /utf-8 /std:c++17 /W4 /WX /O2 /MT /GS /guard:cf /EHsc /Fo:"' + (Join-Path $temp 'TrustedLauncher.obj') + '" /Fe:"' + $outputPath + '" "' + $sourcePath + '" /link /SUBSYSTEM:WINDOWS /MACHINE:X64 /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MANIFEST:EMBED /MANIFESTUAC:NO /MANIFESTINPUT:"' + $manifestPath + '" user32.lib'
        Invoke-VcCommand -VcVars $vcvars -Command $compile -WorkingDirectory $temp | Out-Null
        if (-not (Test-Path -LiteralPath $outputPath -PathType Leaf) -or (Get-Item -LiteralPath $outputPath).Length -lt 8192) { throw "可信启动器编译失败：$outputPath" }
        $peBytes = [IO.File]::ReadAllBytes($outputPath)
        if ($peBytes[0] -ne 0x4D -or $peBytes[1] -ne 0x5A) { throw "可信启动器不是有效 PE 文件：$outputPath" }
        Assert-NativeLauncherImports -VcVars $vcvars -Path $outputPath -WorkingDirectory $temp
        # requireAdministrator 的正式入口不能在构建机上直接执行负测（会弹 UAC）。
        # 用完全同源/同选项、仅 manifest=asInvoker 的临时审计副本执行旁加载否定测试。
        $auditManifestPath = Join-Path $temp 'launcher-audit.manifest'
        $auditManifest = $manifest.Replace("level=`"$level`"", 'level="asInvoker"')
        [IO.File]::WriteAllText($auditManifestPath, $auditManifest, (New-Object Text.UTF8Encoding($false)))
        $auditPath = Join-Path $temp 'TrustedLauncher-audit.exe'
        $auditCompile = 'cl.exe /nologo /utf-8 /std:c++17 /W4 /WX /O2 /MT /GS /guard:cf /EHsc /Fo:"' + (Join-Path $temp 'TrustedLauncher-audit.obj') + '" /Fe:"' + $auditPath + '" "' + $sourcePath + '" /link /SUBSYSTEM:WINDOWS /MACHINE:X64 /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MANIFEST:EMBED /MANIFESTUAC:NO /MANIFESTINPUT:"' + $auditManifestPath + '" user32.lib'
        Invoke-VcCommand -VcVars $vcvars -Command $auditCompile -WorkingDirectory $temp | Out-Null
        Assert-NativeLauncherImports -VcVars $vcvars -Path $auditPath -WorkingDirectory $temp
        Test-NativeLauncherSidecarResistance -VcVars $vcvars -Launcher $auditPath -WorkingDirectory $temp
    } finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    return $outputPath
}

function Write-ReleaseFileChecksums {
    param(
        [string]$Root,
        [string]$DestinationPath = ''
    )
    $releaseManifestPath = Join-Path $Root 'release-files.sha256'
    $manifestPath = if ([string]::IsNullOrWhiteSpace($DestinationPath)) { $releaseManifestPath } else { [IO.Path]::GetFullPath($DestinationPath) }
    $files = Get-ChildItem -LiteralPath $Root -Recurse -Force -File |
        Where-Object { -not $_.FullName.StartsWith((Join-Path $Root 'payload') + '\', [StringComparison]::OrdinalIgnoreCase) -and $_.FullName -ne $releaseManifestPath -and $_.FullName -ne (Join-Path $Root 'release-catalog.psd1') } |
        Sort-Object FullName
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($Root.Length).TrimStart('\').Replace('\', '/')
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $lines.Add("$hash *$relative")
    }
    [IO.File]::WriteAllLines($manifestPath, $lines, (New-Object Text.UTF8Encoding($false)))
}

function Write-ReleaseCatalog {
    param(
        [string]$Root,
        $Certificate,
        [string]$TimestampUrl,
        [string]$DestinationPath = ''
    )
    $payloadHash = (Get-FileHash -LiteralPath (Join-Path $Root 'payload\checksums.sha256') -Algorithm SHA256).Hash.ToLowerInvariant()
    $releaseHash = (Get-FileHash -LiteralPath (Join-Path $Root 'release.json') -Algorithm SHA256).Hash.ToLowerInvariant()
    $filesHash = (Get-FileHash -LiteralPath (Join-Path $Root 'release-files.sha256') -Algorithm SHA256).Hash.ToLowerInvariant()
    $catalogPath = if ([string]::IsNullOrWhiteSpace($DestinationPath)) { Join-Path $Root 'release-catalog.psd1' } else { [IO.Path]::GetFullPath($DestinationPath) }
    $content = @"
@{
    Product = 'ZhiXuSystem'
    FormatVersion = 1
    PayloadManifestSha256 = '$payloadHash'
    ReleaseJsonSha256 = '$releaseHash'
    ReleaseFilesManifestSha256 = '$filesHash'
}
"@
    [IO.File]::WriteAllText($catalogPath, $content, (New-Object Text.UTF8Encoding($true)))
    if ($Certificate) {
        $arguments = @{ FilePath = $catalogPath; Certificate = $Certificate; HashAlgorithm = 'SHA256'; IncludeChain = 'NotRoot' }
        if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) { $arguments['TimestampServer'] = $TimestampUrl }
        $signature = Set-AuthenticodeSignature @arguments
        if ($signature.Status -ne 'Valid') { throw "发布目录签名失败：$($signature.StatusMessage)" }
        if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
            $verifiedSignature = Get-AuthenticodeSignature -LiteralPath $catalogPath
            if ($verifiedSignature.Status -ne 'Valid' -or $null -eq $verifiedSignature.TimeStamperCertificate) { throw '发布目录签名缺少可信时间戳。' }
        }
    }
}

function Assert-RecoveryBridgeSourcePackage([string]$Root, [string]$ExpectedPayloadManifestSha256) {
    if ($ExpectedPayloadManifestSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '恢复桥接包必须提供原事务 payload 清单的 64 位 SHA-256。' }
    Assert-NoReparseTree -Path $Root
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $payloadRoot = Join-Path $rootFull 'payload'
    $payloadManifest = Join-Path $payloadRoot 'checksums.sha256'
    $releaseManifest = Join-Path $rootFull 'release-files.sha256'
    $releaseCatalog = Join-Path $rootFull 'release-catalog.psd1'
    $releaseJson = Join-Path $rootFull 'release.json'
    foreach ($required in @($payloadRoot, $payloadManifest, $releaseManifest, $releaseCatalog, $releaseJson)) {
        if (-not (Test-Path -LiteralPath $required)) { throw "恢复桥接源包缺少必要文件：$required" }
    }
    $payloadManifestHash = (Get-FileHash -LiteralPath $payloadManifest -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not (Test-FixedTimeHexEqual $payloadManifestHash $ExpectedPayloadManifestSha256.ToLowerInvariant())) { throw '恢复桥接源包 payload 指纹与明确指定的旧事务不一致。' }

    $payloadListed = @{}
    $payloadCount = 0
    foreach ($line in Get-Content -LiteralPath $payloadManifest -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "恢复桥接源 payload 清单格式错误：$line" }
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative)) { throw "恢复桥接源 payload 清单包含危险路径：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $payloadRoot $relative))
        $prefix = [IO.Path]::GetFullPath($payloadRoot).TrimEnd('\') + '\'
        if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "恢复桥接源 payload 文件缺失或越界：$relative" }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if (-not (Test-FixedTimeHexEqual $actual $matches[1].ToLowerInvariant())) { throw "恢复桥接源 payload 文件校验失败：$relative" }
        $key = $relative.Replace('\', '/')
        if ($payloadListed.ContainsKey($key)) { throw "恢复桥接源 payload 清单重复：$relative" }
        $payloadListed[$key] = $true
        $payloadCount++
    }
    if ($payloadCount -lt 5) { throw '恢复桥接源 payload 清单内容不足。' }
    $payloadFiles = @(Get-ChildItem -LiteralPath $payloadRoot -Recurse -Force -File | Where-Object { $_.FullName -ne $payloadManifest })
    if ($payloadFiles.Count -ne $payloadCount) { throw '恢复桥接源 payload 包含未列入清单的文件或重复条目。' }
    foreach ($file in $payloadFiles) {
        $key = $file.FullName.Substring($payloadRoot.Length).TrimStart('\').Replace('\', '/')
        if (-not $payloadListed.ContainsKey($key)) { throw "恢复桥接源 payload 包含未授权文件：$key" }
    }

    $releaseListed = @{}
    $releaseCount = 0
    foreach ($line in Get-Content -LiteralPath $releaseManifest -Encoding UTF8) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -notmatch '^([0-9a-fA-F]{64}) \*(.+)$') { throw "恢复桥接源发布清单格式错误：$line" }
        $relative = $matches[2].Replace('/', '\')
        if ($relative.Contains('..') -or [IO.Path]::IsPathRooted($relative) -or $relative.StartsWith('payload\', [StringComparison]::OrdinalIgnoreCase)) { throw "恢复桥接源发布清单包含危险路径：$relative" }
        $candidate = [IO.Path]::GetFullPath((Join-Path $rootFull $relative))
        $prefix = $rootFull + '\'
        if (-not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "恢复桥接源发布文件缺失或越界：$relative" }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if (-not (Test-FixedTimeHexEqual $actual $matches[1].ToLowerInvariant())) { throw "恢复桥接源发布文件校验失败：$relative" }
        $key = $relative.ToLowerInvariant()
        if ($releaseListed.ContainsKey($key)) { throw "恢复桥接源发布清单重复：$relative" }
        $releaseListed[$key] = $true
        $releaseCount++
    }
    $releaseFiles = @(Get-ChildItem -LiteralPath $rootFull -Recurse -Force -File | Where-Object {
        $_.FullName -ne $releaseManifest -and $_.FullName -ne $releaseCatalog -and -not $_.FullName.StartsWith($payloadRoot + '\', [StringComparison]::OrdinalIgnoreCase)
    })
    if ($releaseFiles.Count -ne $releaseCount) { throw '恢复桥接源包包含未列入发布清单的文件或重复条目。' }
    foreach ($file in $releaseFiles) {
        $key = $file.FullName.Substring($rootFull.Length).TrimStart('\').ToLowerInvariant()
        if (-not $releaseListed.ContainsKey($key)) { throw "恢复桥接源包包含未授权发布文件：$key" }
    }

    $release = Get-Content -LiteralPath $releaseJson -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$release.product -ne 'ZhiXuSystem' -or [int]$release.formatVersion -ne 1 -or [string]$release.buildEnvironment -ne 'production' -or [bool]$release.demoMode -or
        [string]$release.releaseTier -ne 'internal' -or [string]$release.signaturePolicy -ne 'hash-pinned-unsigned-internal' -or [string]::IsNullOrWhiteSpace([string]$release.applicationVersion)) {
        throw '恢复桥接源包不是受支持的内部 production 交付包。'
    }
    $catalog = Import-PowerShellDataFile -LiteralPath $releaseCatalog
    if ([string]$catalog.Product -ne 'ZhiXuSystem' -or [int]$catalog.FormatVersion -ne 1 -or
        -not (Test-FixedTimeHexEqual ([string]$catalog.PayloadManifestSha256).ToLowerInvariant() $payloadManifestHash) -or
        -not (Test-FixedTimeHexEqual ([string]$catalog.ReleaseJsonSha256).ToLowerInvariant() ((Get-FileHash -LiteralPath $releaseJson -Algorithm SHA256).Hash.ToLowerInvariant())) -or
        -not (Test-FixedTimeHexEqual ([string]$catalog.ReleaseFilesManifestSha256).ToLowerInvariant() ((Get-FileHash -LiteralPath $releaseManifest -Algorithm SHA256).Hash.ToLowerInvariant()))) {
        throw '恢复桥接源包发布目录锚点校验失败。'
    }
    return $release
}

function Assert-RefreshApplicationSourcePackage {
    param(
        [string]$Root,
        [string]$ExpectedCatalogSha256 = ''
    )
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $driveRoot = [IO.Path]::GetPathRoot($rootFull).TrimEnd('\')
    if ($rootFull -eq $driveRoot -or $rootFull.Length -lt 8 -or -not (Test-Path -LiteralPath $rootFull -PathType Container)) {
        throw "应用刷新目标不是安全的现有交付目录：$rootFull"
    }
    $catalogPath = Join-Path $rootFull 'release-catalog.psd1'
    if (-not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) { throw '应用刷新目标缺少 release-catalog.psd1。' }
    $catalogSha256 = (Get-FileHash -LiteralPath $catalogPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not [string]::IsNullOrWhiteSpace($ExpectedCatalogSha256)) {
        if ($ExpectedCatalogSha256 -notmatch '^[0-9a-fA-F]{64}$' -or -not (Test-FixedTimeHexEqual $catalogSha256 $ExpectedCatalogSha256.ToLowerInvariant())) {
            throw '应用构建期间原交付包发布目录发生变化，拒绝继续。'
        }
    }
    try { $catalog = Import-PowerShellDataFile -LiteralPath $catalogPath }
    catch { throw "应用刷新目标的发布目录无法解析：$($_.Exception.Message)" }
    $expectedPayloadSha256 = [string]$catalog.PayloadManifestSha256
    if ($expectedPayloadSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '应用刷新目标的 payload 锚点无效。' }
    $release = Assert-RecoveryBridgeSourcePackage -Root $rootFull -ExpectedPayloadManifestSha256 $expectedPayloadSha256
    foreach ($required in @(
        'Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'launcher-policy.txt',
        'client\Install-Client.exe', 'client\Remove-Client.exe', 'client\launcher-policy.txt',
        'payload\app\server.js', 'payload\app\drizzle-postgres\meta\_journal.json',
        'payload\runtime\node\node.exe', 'payload\runtime\postgresql\bin\postgres.exe',
        'payload\runtime\caddy\caddy.exe', 'payload\runtime\winsw\WinSW-x64.exe'
    )) {
        if (-not (Test-Path -LiteralPath (Join-Path $rootFull $required) -PathType Leaf)) { throw "应用刷新目标缺少必要文件：$required" }
    }
    return [pscustomobject]@{
        Root = $rootFull
        Release = $release
        CatalogSha256 = $catalogSha256
        PayloadManifestSha256 = $expectedPayloadSha256.ToLowerInvariant()
    }
}

function Get-PayloadRuntimeManifestLines([string]$ManifestPath) {
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in Get-Content -LiteralPath $ManifestPath -Encoding UTF8) {
        if ($line -match '^([0-9a-fA-F]{64}) \*(runtime/.+)$') {
            $lines.Add(($matches[1].ToLowerInvariant() + ' *' + $matches[2]))
        }
    }
    if ($lines.Count -lt 1) { throw 'payload 清单未包含 runtime 文件，拒绝应用刷新。' }
    return $lines.ToArray()
}

function Get-RefreshImmutableFileHashes([string]$Root) {
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $excluded = @{
        'install-system.exe' = $true
        'release.json' = $true
        'release-files.sha256' = $true
        'release-catalog.psd1' = $true
    }
    $hashes = [ordered]@{}
    foreach ($file in Get-ChildItem -LiteralPath $rootFull -Recurse -Force -File | Sort-Object FullName) {
        if ($file.FullName.StartsWith((Join-Path $rootFull 'payload') + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
        $relative = $file.FullName.Substring($rootFull.Length).TrimStart('\').Replace('\', '/')
        if ($excluded.ContainsKey($relative.ToLowerInvariant())) { continue }
        $hashes[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    return $hashes
}

function Assert-RefreshImmutableFiles([string]$Root, [System.Collections.IDictionary]$Expected) {
    $actual = Get-RefreshImmutableFileHashes $Root
    if ($actual.Count -ne $Expected.Count) { throw '应用刷新修改了不应变化的顶层交付文件数量。' }
    foreach ($relative in $Expected.Keys) {
        if (-not $actual.Contains($relative) -or -not (Test-FixedTimeHexEqual ([string]$actual[$relative]) ([string]$Expected[$relative]))) {
            throw "应用刷新修改了不应变化的顶层交付文件：$relative"
        }
    }
}

function New-RefreshApplicationStage {
    param(
        [string]$ProjectRoot,
        [string]$StagePath,
        [string]$ExpectedApplicationVersion
    )
    if (Test-Path -LiteralPath $StagePath) { throw "应用刷新 staging 已存在：$StagePath" }
    $oldAppEnv = $env:APP_ENV
    $oldDemoMode = $env:DEMO_MODE
    try {
        $env:APP_ENV = 'production'
        $env:DEMO_MODE = 'false'
        Push-Location $ProjectRoot
        try { Invoke-Native -FilePath 'npm.cmd' -ArgumentList @('run', 'build') | Out-Null }
        finally { Pop-Location }
    } finally {
        $env:APP_ENV = $oldAppEnv
        $env:DEMO_MODE = $oldDemoMode
    }

    $standalone = Join-Path (Join-Path $ProjectRoot '.next') 'standalone'
    if (-not (Test-Path -LiteralPath (Join-Path $standalone 'server.js') -PathType Leaf)) { throw '应用刷新未生成 .next\standalone\server.js。' }
    $standaloneEnv = Get-ChildItem -LiteralPath $standalone -Recurse -Force -File | Where-Object { $_.Name -like '.env*' } | Select-Object -First 1
    if ($standaloneEnv) { throw "应用刷新 standalone 包含禁止发布的环境文件：$($standaloneEnv.FullName)" }

    New-Item -ItemType Directory -Path $StagePath | Out-Null
    Copy-DirectoryContents -Source $standalone -Destination $StagePath
    $nextTarget = Join-Path $StagePath '.next'
    if (-not (Test-Path -LiteralPath $nextTarget -PathType Container)) { New-Item -ItemType Directory -Path $nextTarget | Out-Null }
    $staticSource = Join-Path (Join-Path $ProjectRoot '.next') 'static'
    if (-not (Test-Path -LiteralPath $staticSource -PathType Container)) { throw '应用刷新构建缺少 .next\static。' }
    Copy-Item -LiteralPath $staticSource -Destination $nextTarget -Recurse -Force
    $publicSource = Join-Path $ProjectRoot 'public'
    if (Test-Path -LiteralPath $publicSource -PathType Container) { Copy-Item -LiteralPath $publicSource -Destination $StagePath -Recurse -Force }

    foreach ($required in @('server.js', 'package.json', 'drizzle-postgres\meta\_journal.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $StagePath $required) -PathType Leaf)) { throw "应用刷新 staging 缺少必要文件：$required" }
    }
    if (-not (Get-ChildItem -LiteralPath (Join-Path $StagePath '.next\static') -Recurse -File | Select-Object -First 1)) {
        throw '应用刷新 staging 的 .next\static 为空。'
    }
    $leakedEnv = Get-ChildItem -LiteralPath $StagePath -Recurse -Force -File | Where-Object { $_.Name -like '.env*' } | Select-Object -First 1
    if ($leakedEnv) { throw "应用刷新 staging 包含禁止发布的环境文件：$($leakedEnv.FullName)" }
    $builtVersion = [string]((Get-Content -LiteralPath (Join-Path $StagePath 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
    if ([string]::IsNullOrWhiteSpace($builtVersion) -or $builtVersion -ne $ExpectedApplicationVersion) {
        throw "应用刷新构建版本与原交付包不一致：构建=$builtVersion，交付=$ExpectedApplicationVersion"
    }
    Assert-NoReparseTree -Path $StagePath
    return $StagePath
}

function Invoke-RefreshApplicationOnly {
    param(
        [string]$BundleRoot,
        [string]$ProjectRoot
    )
    $bundle = [IO.Path]::GetFullPath($BundleRoot).TrimEnd('\')
    $project = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\')
    $bundlePrefix = $bundle + '\'
    $projectPrefix = $project + '\'
    if ($bundle.Equals($project, [StringComparison]::OrdinalIgnoreCase) -or
        $bundle.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase) -or
        $project.StartsWith($bundlePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw '应用刷新要求源码目录与交付包目录彼此独立，不能互为父子目录。'
    }

    Write-Step '完整验证待刷新的 Internal 离线交付包'
    $original = Assert-RefreshApplicationSourcePackage -Root $bundle
    $applicationVersion = [string]$original.Release.applicationVersion
    $sourceVersion = [string]((Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
    if ([string]::IsNullOrWhiteSpace($sourceVersion) -or $sourceVersion -ne $applicationVersion) {
        throw "源码版本与待刷新交付包不一致：源码=$sourceVersion，交付=$applicationVersion"
    }
    $payload = Join-Path $bundle 'payload'
    $application = Join-Path $payload 'app'
    $payloadManifest = Join-Path $payload 'checksums.sha256'
    $runtimeBefore = @(Get-PayloadRuntimeManifestLines $payloadManifest)
    $immutableBefore = Get-RefreshImmutableFileHashes $bundle
    $dependencyHashesBefore = ($original.Release.dependencyHashes | ConvertTo-Json -Depth 10 -Compress)

    $parent = Split-Path -Parent $bundle
    $leaf = Split-Path -Leaf $bundle
    $transactionId = [Guid]::NewGuid().ToString('N')
    $stage = Join-Path $parent ('.' + $leaf + '.app-refresh-stage-' + $transactionId)
    $rollback = Join-Path $parent ('.' + $leaf + '.app-refresh-rollback-' + $transactionId)
    if ([IO.Path]::GetPathRoot($stage) -ne [IO.Path]::GetPathRoot($application)) { throw '应用刷新 staging 与交付包不在同一卷，无法原子切换。' }
    $trustedFiles = @('payload\checksums.sha256', 'Install-System.exe', 'release.json', 'release-files.sha256', 'release-catalog.psd1')
    $rollbackApp = Join-Path $rollback 'app'
    $rollbackFiles = Join-Path $rollback 'files'
    $temporaryLauncherRelative = '.Install-System.refresh-' + $transactionId + '.exe'
    $temporaryLauncher = Join-Path $bundle $temporaryLauncherRelative
    $oldAppMoved = $false
    $newAppMoved = $false
    $trustedFilesBackedUp = $false
    $rollbackVerified = $false
    $success = $false

    try {
        Write-Step '构建 production standalone 应用到同卷 staging'
        [void](New-RefreshApplicationStage -ProjectRoot $project -StagePath $stage -ExpectedApplicationVersion $applicationVersion)

        # npm build 可能持续较久；提交前必须再次使用首次捕获的 catalog 锚点完整复核原包。
        Write-Step '提交前再次验证原包未在构建窗口中变化'
        $secondCheck = Assert-RefreshApplicationSourcePackage -Root $bundle -ExpectedCatalogSha256 $original.CatalogSha256
        if (-not (Test-FixedTimeHexEqual $secondCheck.PayloadManifestSha256 $original.PayloadManifestSha256)) {
            throw '应用构建期间原交付包 payload 锚点发生变化，拒绝提交。'
        }

        New-Item -ItemType Directory -Path $rollbackFiles -Force | Out-Null
        Set-BuildSnapshotAcl -Path $rollback
        foreach ($relative in $trustedFiles) {
            $source = Join-Path $bundle $relative
            $destination = Join-Path $rollbackFiles $relative
            $destinationParent = Split-Path -Parent $destination
            if (-not (Test-Path -LiteralPath $destinationParent -PathType Container)) { New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null }
            Copy-Item -LiteralPath $source -Destination $destination -Force
        }
        $trustedFilesBackedUp = $true

        Write-Step '原子切换完整 standalone app 目录'
        [IO.Directory]::Move($application, $rollbackApp)
        $oldAppMoved = $true
        [IO.Directory]::Move($stage, $application)
        $newAppMoved = $true

        $payloadShadow = Join-Path $rollback 'checksums.sha256.new'
        Write-PayloadChecksums -PayloadRoot $payload -DestinationPath $payloadShadow
        [IO.File]::Replace($payloadShadow, $payloadManifest, (Join-Path $rollback 'checksums.sha256.replace-backup'), $true)
        $runtimeAfterManifest = @(Get-PayloadRuntimeManifestLines $payloadManifest)
        if (($runtimeBefore -join "`n") -cne ($runtimeAfterManifest -join "`n")) { throw '应用刷新意外改变了 runtime 清单，已停止提交。' }

        Write-Step '仅重编并原子替换绑定新 payload 清单的 Install-System.exe'
        $internalPolicy = 'hash-pinned-unsigned-internal'
        $zeroPublisherSha256 = '0' * 64
        New-TrustedLauncher -Root $bundle -OutputRelativePath $temporaryLauncherRelative -ScriptRelativePath 'Install-System.ps1' -BoundRelativePaths @(
            'Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
            'launcher-policy.txt', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
            'client\launcher-policy.txt', 'payload\checksums.sha256'
        ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统安装（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
        [IO.File]::Replace($temporaryLauncher, (Join-Path $bundle 'Install-System.exe'), (Join-Path $rollback 'Install-System.exe.replace-backup'), $true)

        $releasePath = Join-Path $bundle 'release.json'
        $release = Get-Content -LiteralPath $releasePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $release.builtAt = (Get-Date).ToUniversalTime().ToString('o')
        $release.applicationVersion = $applicationVersion
        $releaseShadow = Join-Path $rollback 'release.json.new'
        [IO.File]::WriteAllText($releaseShadow, ($release | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($true)))
        [IO.File]::Replace($releaseShadow, $releasePath, (Join-Path $rollback 'release.json.replace-backup'), $true)

        $releaseFilesPath = Join-Path $bundle 'release-files.sha256'
        $releaseFilesShadow = Join-Path $rollback 'release-files.sha256.new'
        Write-ReleaseFileChecksums -Root $bundle -DestinationPath $releaseFilesShadow
        [IO.File]::Replace($releaseFilesShadow, $releaseFilesPath, (Join-Path $rollback 'release-files.sha256.replace-backup'), $true)

        $catalogPath = Join-Path $bundle 'release-catalog.psd1'
        $catalogShadow = Join-Path $rollback 'release-catalog.psd1.new'
        Write-ReleaseCatalog -Root $bundle -Certificate $null -TimestampUrl '' -DestinationPath $catalogShadow
        [IO.File]::Replace($catalogShadow, $catalogPath, (Join-Path $rollback 'release-catalog.psd1.replace-backup'), $true)

        Write-Step '最终复核刷新后的完整交付包和不变组件'
        $final = Assert-RefreshApplicationSourcePackage -Root $bundle
        if ([string]$final.Release.applicationVersion -ne $applicationVersion -or
            (($final.Release.dependencyHashes | ConvertTo-Json -Depth 10 -Compress) -cne $dependencyHashesBefore)) {
            throw '应用刷新改变了版本或 runtime 依赖哈希。'
        }
        Assert-RefreshImmutableFiles -Root $bundle -Expected $immutableBefore
        $runtimeFinal = @(Get-PayloadRuntimeManifestLines (Join-Path $bundle 'payload\checksums.sha256'))
        if (($runtimeBefore -join "`n") -cne ($runtimeFinal -join "`n")) { throw '应用刷新最终复核发现 runtime 内容发生变化。' }
        $success = $true
        Write-Ok "已在原交付包内刷新 standalone 应用：$bundle"
    } catch {
        $refreshFailure = $_
        $rollbackFailure = $null
        try {
            if ($newAppMoved -and (Test-Path -LiteralPath $application)) { Remove-Item -LiteralPath $application -Recurse -Force }
            if ($oldAppMoved -and (Test-Path -LiteralPath $rollbackApp -PathType Container)) { [IO.Directory]::Move($rollbackApp, $application) }
            if ($trustedFilesBackedUp) {
                foreach ($relative in $trustedFiles) { Copy-Item -LiteralPath (Join-Path $rollbackFiles $relative) -Destination (Join-Path $bundle $relative) -Force }
            }
            if ($oldAppMoved -or $trustedFilesBackedUp) {
                [void](Assert-RefreshApplicationSourcePackage -Root $bundle -ExpectedCatalogSha256 $original.CatalogSha256)
            }
            $rollbackVerified = $true
        } catch { $rollbackFailure = $_ }
        if ($rollbackFailure) {
            throw "应用刷新失败，且原包自动回滚复核失败；请保留 $rollback 并停止交付。刷新错误：$($refreshFailure.Exception.Message)；回滚错误：$($rollbackFailure.Exception.Message)"
        }
        throw $refreshFailure
    } finally {
        if (Test-Path -LiteralPath $temporaryLauncher) { Remove-Item -LiteralPath $temporaryLauncher -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
        if (($success -or $rollbackVerified) -and (Test-Path -LiteralPath $rollback)) { Remove-Item -LiteralPath $rollback -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function Get-RefreshOperationsImmutableFileHashes([string]$Root) {
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $excluded = @{
        'install-system.ps1' = $true
        'manage-system.ps1' = $true
        'lib/common.ps1' = $true
        'lib/hostsmapping.ps1' = $true
        'client/install-client.ps1' = $true
        'client/remove-client.ps1' = $true
        'client/hostsmapping.ps1' = $true
        'install-system.exe' = $true
        'manage-system.exe' = $true
        'maintenance-broker.exe' = $true
        'client/install-client.exe' = $true
        'client/remove-client.exe' = $true
        'release.json' = $true
        'release-files.sha256' = $true
        'release-catalog.psd1' = $true
    }
    $hashes = [ordered]@{}
    foreach ($file in Get-ChildItem -LiteralPath $rootFull -Recurse -Force -File | Sort-Object FullName) {
        if ($file.FullName.StartsWith((Join-Path $rootFull 'payload') + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
        $relative = $file.FullName.Substring($rootFull.Length).TrimStart('\').Replace('\', '/')
        if ($excluded.ContainsKey($relative.ToLowerInvariant())) { continue }
        $hashes[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    return $hashes
}

function Assert-RefreshOperationsImmutableFiles([string]$Root, [System.Collections.IDictionary]$Expected) {
    $actual = Get-RefreshOperationsImmutableFileHashes $Root
    if ($actual.Count -ne $Expected.Count) { throw '运维刷新修改了不应变化的交付文件数量。' }
    foreach ($relative in $Expected.Keys) {
        if (-not $actual.Contains($relative) -or -not (Test-FixedTimeHexEqual ([string]$actual[$relative]) ([string]$Expected[$relative]))) {
            throw "运维刷新修改了不应变化的交付文件：$relative"
        }
    }
}

function New-RefreshOperationsStage {
    param(
        [string]$ProjectRoot,
        [string]$BundleRoot,
        [string]$StagePath
    )
    if (Test-Path -LiteralPath $StagePath) { throw "运维刷新 staging 已存在：$StagePath" }
    $sourceInstall = Join-Path $ProjectRoot 'deploy\windows\Install-System.ps1'
    $sourceManage = Join-Path $ProjectRoot 'deploy\windows\Manage-System.ps1'
    $sourceCommon = Join-Path $ProjectRoot 'deploy\windows\lib\Common.ps1'
    $sourceHostsMapping = Join-Path $ProjectRoot 'deploy\windows\lib\HostsMapping.ps1'
    $sourceClientInstall = Join-Path $ProjectRoot 'deploy\windows\client\Install-Client.ps1'
    $sourceClientRemove = Join-Path $ProjectRoot 'deploy\windows\client\Remove-Client.ps1'
    foreach ($sourceFile in @($sourceInstall, $sourceManage, $sourceCommon, $sourceHostsMapping, $sourceClientInstall, $sourceClientRemove)) { Assert-NoReparsePath -Path $sourceFile -RequireLeaf }

    New-Item -ItemType Directory -Path $StagePath | Out-Null
    Set-BuildSnapshotAcl -Path $StagePath
    foreach ($relative in @(
        'Maintenance-Broker.ps1', 'launcher-policy.txt', 'client\launcher-policy.txt', 'payload\checksums.sha256'
    )) {
        $source = Join-Path $BundleRoot $relative
        $destination = Join-Path $StagePath $relative
        $destinationParent = Split-Path -Parent $destination
        if (-not (Test-Path -LiteralPath $destinationParent -PathType Container)) { New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null }
        Copy-Item -LiteralPath $source -Destination $destination -Force
    }
    Copy-Item -LiteralPath $sourceInstall -Destination (Join-Path $StagePath 'Install-System.ps1') -Force
    Copy-Item -LiteralPath $sourceManage -Destination (Join-Path $StagePath 'Manage-System.ps1') -Force
    foreach ($relativeDirectory in @('lib', 'client')) {
        $directory = Join-Path $StagePath $relativeDirectory
        if (-not (Test-Path -LiteralPath $directory -PathType Container)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    }
    Copy-Item -LiteralPath $sourceCommon -Destination (Join-Path $StagePath 'lib\Common.ps1') -Force
    Copy-Item -LiteralPath $sourceHostsMapping -Destination (Join-Path $StagePath 'lib\HostsMapping.ps1') -Force
    Copy-Item -LiteralPath $sourceHostsMapping -Destination (Join-Path $StagePath 'client\HostsMapping.ps1') -Force
    Copy-Item -LiteralPath $sourceClientInstall -Destination (Join-Path $StagePath 'client\Install-Client.ps1') -Force
    Copy-Item -LiteralPath $sourceClientRemove -Destination (Join-Path $StagePath 'client\Remove-Client.ps1') -Force
    Assert-NoReparseTree -Path $StagePath

    $internalPolicy = 'hash-pinned-unsigned-internal'
    $zeroPublisherSha256 = '0' * 64
    New-TrustedLauncher -Root $StagePath -OutputRelativePath 'Install-System.exe' -ScriptRelativePath 'Install-System.ps1' -BoundRelativePaths @(
        'Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
        'launcher-policy.txt', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
        'client\launcher-policy.txt', 'payload\checksums.sha256'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统安装（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    New-TrustedLauncher -Root $StagePath -OutputRelativePath 'Manage-System.exe' -ScriptRelativePath 'Manage-System.ps1' -BoundRelativePaths @(
        'Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1', 'launcher-policy.txt'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统运维中心（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    New-TrustedLauncher -Root $StagePath -OutputRelativePath 'Maintenance-Broker.exe' -ScriptRelativePath 'Maintenance-Broker.ps1' -BoundRelativePaths @(
        'Maintenance-Broker.ps1', 'lib\Common.ps1', 'launcher-policy.txt'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统本机维护 Broker（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy | Out-Null
    New-TrustedLauncher -Root (Join-Path $StagePath 'client') -OutputRelativePath 'Install-Client.exe' -ScriptRelativePath 'Install-Client.ps1' -BoundRelativePaths @(
        'Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt'
    ) -StageRelativePaths @('root.crt', 'root.crt.sha256', 'server-address.txt', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问安装（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    New-TrustedLauncher -Root (Join-Path $StagePath 'client') -OutputRelativePath 'Remove-Client.exe' -ScriptRelativePath 'Remove-Client.ps1' -BoundRelativePaths @(
        'Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt'
    ) -StageRelativePaths @('root.crt', 'root.crt.sha256', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问移除（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    Assert-NoReparseTree -Path $StagePath
    return $StagePath
}

function Invoke-RefreshOperationsOnly {
    param(
        [string]$BundleRoot,
        [string]$ProjectRoot
    )
    $bundle = [IO.Path]::GetFullPath($BundleRoot).TrimEnd('\')
    $project = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\')
    $bundlePrefix = $bundle + '\'
    $projectPrefix = $project + '\'
    if ($bundle.Equals($project, [StringComparison]::OrdinalIgnoreCase) -or
        $bundle.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase) -or
        $project.StartsWith($bundlePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw '运维刷新要求源码目录与交付包目录彼此独立，不能互为父子目录。'
    }

    Write-Step '完整验证待刷新的 Internal 离线交付包'
    $original = Assert-RefreshApplicationSourcePackage -Root $bundle
    $applicationVersion = [string]$original.Release.applicationVersion
    $sourceVersion = [string]((Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
    if ([string]::IsNullOrWhiteSpace($sourceVersion) -or $sourceVersion -ne $applicationVersion) {
        throw "源码版本与待刷新交付包不一致：源码=$sourceVersion，交付=$applicationVersion"
    }
    $payloadManifest = Join-Path $bundle 'payload\checksums.sha256'
    $payloadManifestBefore = (Get-FileHash -LiteralPath $payloadManifest -Algorithm SHA256).Hash.ToLowerInvariant()
    $immutableBefore = Get-RefreshOperationsImmutableFileHashes $bundle
    $dependencyHashesBefore = ($original.Release.dependencyHashes | ConvertTo-Json -Depth 10 -Compress)
    $operationSources = [ordered]@{
        'Install-System.ps1' = (Join-Path $project 'deploy\windows\Install-System.ps1')
        'Manage-System.ps1' = (Join-Path $project 'deploy\windows\Manage-System.ps1')
        'lib\Common.ps1' = (Join-Path $project 'deploy\windows\lib\Common.ps1')
        'lib\HostsMapping.ps1' = (Join-Path $project 'deploy\windows\lib\HostsMapping.ps1')
        'client\Install-Client.ps1' = (Join-Path $project 'deploy\windows\client\Install-Client.ps1')
        'client\Remove-Client.ps1' = (Join-Path $project 'deploy\windows\client\Remove-Client.ps1')
        'client\HostsMapping.ps1' = (Join-Path $project 'deploy\windows\lib\HostsMapping.ps1')
    }
    $operationSourceHashesBefore = [ordered]@{}
    foreach ($relative in $operationSources.Keys) {
        $sourcePath = [string]$operationSources[$relative]
        Assert-NoReparsePath -Path $sourcePath -RequireLeaf
        $operationSourceHashesBefore[$relative] = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
    }

    $parent = Split-Path -Parent $bundle
    $leaf = Split-Path -Leaf $bundle
    $transactionId = [Guid]::NewGuid().ToString('N')
    $stage = Join-Path $parent ('.' + $leaf + '.operations-refresh-stage-' + $transactionId)
    $rollback = Join-Path $parent ('.' + $leaf + '.operations-refresh-rollback-' + $transactionId)
    if ([IO.Path]::GetPathRoot($stage) -ne [IO.Path]::GetPathRoot($bundle)) { throw '运维刷新 staging 与交付包不在同一卷，无法原子替换。' }
    $changedFiles = @(
        'Install-System.ps1', 'Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
        'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
        'Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'client\Install-Client.exe',
        'client\Remove-Client.exe', 'release.json', 'release-files.sha256', 'release-catalog.psd1'
    )
    $rollbackFiles = Join-Path $rollback 'files'
    $replaceBackups = Join-Path $rollback 'replace-backups'
    $filesBackedUp = $false
    $mutationStarted = $false
    $rollbackVerified = $false
    $success = $false

    try {
        Write-Step '在同卷 staging 同步运维与访问脚本并仅重编五个绑定启动器'
        [void](New-RefreshOperationsStage -ProjectRoot $project -BundleRoot $bundle -StagePath $stage)

        Write-Step '提交前再次验证原包未在构建窗口中变化'
        $secondCheck = Assert-RefreshApplicationSourcePackage -Root $bundle -ExpectedCatalogSha256 $original.CatalogSha256
        if (-not (Test-FixedTimeHexEqual $secondCheck.PayloadManifestSha256 $original.PayloadManifestSha256)) {
            throw '运维构建期间原交付包 payload 锚点发生变化，拒绝提交。'
        }
        foreach ($relative in $operationSources.Keys) {
            $sourcePath = [string]$operationSources[$relative]
            Assert-NoReparsePath -Path $sourcePath -RequireLeaf
            $sourceHashNow = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
            $stagedHash = (Get-FileHash -LiteralPath (Join-Path $stage $relative) -Algorithm SHA256).Hash.ToLowerInvariant()
            if (-not (Test-FixedTimeHexEqual $sourceHashNow ([string]$operationSourceHashesBefore[$relative])) -or
                -not (Test-FixedTimeHexEqual $stagedHash ([string]$operationSourceHashesBefore[$relative]))) {
                throw "运维构建期间正式源码发生变化或 staging 快照不一致：$relative"
            }
        }

        New-Item -ItemType Directory -Path $rollbackFiles -Force | Out-Null
        New-Item -ItemType Directory -Path $replaceBackups -Force | Out-Null
        Set-BuildSnapshotAcl -Path $rollback
        foreach ($relative in $changedFiles) {
            $source = Join-Path $bundle $relative
            $destination = Join-Path $rollbackFiles $relative
            $destinationParent = Split-Path -Parent $destination
            if (-not (Test-Path -LiteralPath $destinationParent -PathType Container)) { New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null }
            Copy-Item -LiteralPath $source -Destination $destination -Force
        }
        $filesBackedUp = $true

        $mutationStarted = $true
        foreach ($relative in @(
            'Install-System.ps1', 'Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
            'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
            'Install-System.exe', 'Manage-System.exe', 'Maintenance-Broker.exe', 'client\Install-Client.exe', 'client\Remove-Client.exe'
        )) {
            $staged = Join-Path $stage $relative
            $target = Join-Path $bundle $relative
            $replaceBackup = Join-Path $replaceBackups ($relative.Replace('\', '_') + '.bak')
            [IO.File]::Replace($staged, $target, $replaceBackup, $true)
        }

        $releasePath = Join-Path $bundle 'release.json'
        $release = Get-Content -LiteralPath $releasePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $release.builtAt = (Get-Date).ToUniversalTime().ToString('o')
        $releaseShadow = Join-Path $rollback 'release.json.new'
        [IO.File]::WriteAllText($releaseShadow, ($release | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($true)))
        [IO.File]::Replace($releaseShadow, $releasePath, (Join-Path $replaceBackups 'release.json.bak'), $true)

        $releaseFilesPath = Join-Path $bundle 'release-files.sha256'
        $releaseFilesShadow = Join-Path $rollback 'release-files.sha256.new'
        Write-ReleaseFileChecksums -Root $bundle -DestinationPath $releaseFilesShadow
        [IO.File]::Replace($releaseFilesShadow, $releaseFilesPath, (Join-Path $replaceBackups 'release-files.sha256.bak'), $true)

        $catalogPath = Join-Path $bundle 'release-catalog.psd1'
        $catalogShadow = Join-Path $rollback 'release-catalog.psd1.new'
        Write-ReleaseCatalog -Root $bundle -Certificate $null -TimestampUrl '' -DestinationPath $catalogShadow
        [IO.File]::Replace($catalogShadow, $catalogPath, (Join-Path $replaceBackups 'release-catalog.psd1.bak'), $true)

        Write-Step '最终复核刷新后的完整交付包与 payload/runtime 不变性'
        $final = Assert-RefreshApplicationSourcePackage -Root $bundle
        $payloadManifestFinal = (Get-FileHash -LiteralPath $payloadManifest -Algorithm SHA256).Hash.ToLowerInvariant()
        if (-not (Test-FixedTimeHexEqual $payloadManifestFinal $payloadManifestBefore) -or
            [string]$final.Release.applicationVersion -ne $applicationVersion -or
            (($final.Release.dependencyHashes | ConvertTo-Json -Depth 10 -Compress) -cne $dependencyHashesBefore)) {
            throw '运维刷新改变了 payload、版本或 runtime 依赖哈希。'
        }
        Assert-RefreshOperationsImmutableFiles -Root $bundle -Expected $immutableBefore
        $success = $true
        Write-Ok "已在原交付包内刷新运维与访问脚本和五个绑定启动器：$bundle"
    } catch {
        $refreshFailure = $_
        $rollbackFailure = $null
        try {
            if ($mutationStarted -and $filesBackedUp) {
                foreach ($relative in $changedFiles) {
                    Copy-Item -LiteralPath (Join-Path $rollbackFiles $relative) -Destination (Join-Path $bundle $relative) -Force
                }
                [void](Assert-RefreshApplicationSourcePackage -Root $bundle -ExpectedCatalogSha256 $original.CatalogSha256)
            }
            $rollbackVerified = $true
        } catch { $rollbackFailure = $_ }
        if ($rollbackFailure) {
            throw "运维刷新失败，且原包自动回滚复核失败；请保留 $rollback 并停止交付。刷新错误：$($refreshFailure.Exception.Message)；回滚错误：$($rollbackFailure.Exception.Message)"
        }
        throw $refreshFailure
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
        if (($success -or $rollbackVerified) -and (Test-Path -LiteralPath $rollback)) { Remove-Item -LiteralPath $rollback -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function New-RecoveryBridgeInstallerScript([string]$SourcePath, [string]$DestinationPath, [string]$ExpectedPayloadManifestSha256) {
    $anchor = '$transactionIsRepair = ($stateWasComplete -and [bool]$Repair) -or $resumingRepair'
    $content = Get-Content -LiteralPath $SourcePath -Raw -Encoding UTF8
    if (([regex]::Matches($content, [regex]::Escape($anchor))).Count -ne 1) { throw '恢复桥接安装器源脚本缺少唯一状态机锚点，拒绝生成。' }
    $guard = @'
# 此脚本由恢复桥接构建器生成。它只能续装一个已校验、明确失败的旧内部事务；
# 不接受新装、完成态、其他版本或其他 payload，不能作为常规交付安装器使用。
$script:RecoveryBridgeExpectedPayloadManifestSha256 = '__EXPECTED_PAYLOAD_MANIFEST__'
if (-not $existingState -or $stateWasComplete) { throw '恢复桥接包只能用于已有且未完成的失败事务，拒绝新装或已完成系统。' }
$bridgeStatus = if ($existingStateObject.PSObject.Properties['status']) { [string]$existingStateObject.status } else { '' }
$bridgeTier = if ($existingStateObject.PSObject.Properties['releaseTier']) { [string]$existingStateObject.releaseTier } else { '' }
$bridgePolicy = if ($existingStateObject.PSObject.Properties['signaturePolicy']) { [string]$existingStateObject.signaturePolicy } else { '' }
$bridgePayload = if ($existingStateObject.PSObject.Properties['payloadManifestSha256']) { [string]$existingStateObject.payloadManifestSha256 } else { '' }
if ($bridgeStatus -ne 'failed' -or [string]$existingStateObject.applicationVersion -ne [string]$packageRelease.applicationVersion -or
    $bridgeTier -ne 'internal' -or $bridgePolicy -ne 'hash-pinned-unsigned-internal' -or
    -not (Test-FixedTimeHexEqual $bridgePayload $script:RecoveryBridgeExpectedPayloadManifestSha256) -or
    -not (Test-FixedTimeHexEqual $payloadManifestHash $script:RecoveryBridgeExpectedPayloadManifestSha256) -or
    [string]$packageRelease.releaseTier -ne 'internal' -or [string]$packageRelease.signaturePolicy -ne 'hash-pinned-unsigned-internal') {
    throw '恢复桥接包的失败事务、版本、内部策略或 payload 指纹不匹配，拒绝继续。'
}
'@
    $guard = $guard.Replace('__EXPECTED_PAYLOAD_MANIFEST__', $ExpectedPayloadManifestSha256.ToLowerInvariant())
    $content = $content.Replace($anchor, ($guard + "`r`n" + $anchor))
    [IO.File]::WriteAllText($DestinationPath, $content, (New-Object Text.UTF8Encoding($true)))
}

function New-RecoveryBridgePackage([string]$Output, [string]$SourcePackage, [string]$ExpectedPayloadManifestSha256, [string]$ProjectRoot) {
    Assert-NoReparseTree -Path $SourcePackage
    Set-BuildSnapshotAcl -Path $Output
    Copy-DirectoryContents -Source $SourcePackage -Destination $Output
    $release = Assert-RecoveryBridgeSourcePackage -Root $Output -ExpectedPayloadManifestSha256 $ExpectedPayloadManifestSha256
    $installerSource = Join-Path $ProjectRoot 'deploy\windows\Install-System.ps1'
    $installerTarget = Join-Path $Output 'Install-System.ps1'
    # 桥接包可以替换受绑定的安装逻辑，但绝不重建旧 payload。Install-System、
    # Manage-System 与 Broker 都会加载 lib\Common.ps1，因此必须一并带入当前
    # 受审计的共享信任检查，否则修复后的运维入口仍会使用旧 ACL 行为。
    $commonSource = Join-Path $ProjectRoot 'deploy\windows\lib\Common.ps1'
    $commonTarget = Join-Path $Output 'lib\Common.ps1'
    if (-not (Test-Path -LiteralPath $commonSource -PathType Leaf)) { throw '恢复桥接源缺少共享 Common.ps1。' }
    Copy-Item -LiteralPath $commonSource -Destination $commonTarget -Force
    $hostsMappingSource = Join-Path $ProjectRoot 'deploy\windows\lib\HostsMapping.ps1'
    $hostsMappingTarget = Join-Path $Output 'lib\HostsMapping.ps1'
    if (-not (Test-Path -LiteralPath $hostsMappingSource -PathType Leaf)) { throw '恢复桥接源缺少共享 HostsMapping.ps1。' }
    Copy-Item -LiteralPath $hostsMappingSource -Destination $hostsMappingTarget -Force
    Copy-Item -LiteralPath $hostsMappingSource -Destination (Join-Path $Output 'client\HostsMapping.ps1') -Force
    New-RecoveryBridgeInstallerScript -SourcePath $installerSource -DestinationPath $installerTarget -ExpectedPayloadManifestSha256 $ExpectedPayloadManifestSha256
    Assert-InstallerHttpsStartupReadiness -InstallerPath $installerTarget
    $notice = @"
智序企业管理系统一次性失败事务续装桥接包

本包仅可用于 payload 指纹 $($ExpectedPayloadManifestSha256.ToLowerInvariant())、版本 $([string]$release.applicationVersion) 的内部版失败事务。
它保留原 payload，不修改 install-state.json，不删除数据库、附件或密钥。
双击 Install-System.exe 后，如状态不是 failed、版本/策略/payload 不匹配，安装器会拒绝执行。
不得用于新装、已完成系统、其他电脑或常规客户交付。
"@
    [IO.File]::WriteAllText((Join-Path $Output 'RECOVERY-BRIDGE-READ-ME.txt'), $notice, (New-Object Text.UTF8Encoding($true)))
    $internalPolicy = 'hash-pinned-unsigned-internal'
    if ((Get-Content -LiteralPath (Join-Path $Output 'launcher-policy.txt') -Raw -Encoding UTF8).Trim() -ne $internalPolicy) { throw '恢复桥接源包启动器策略不正确。' }
    $zeroPublisherSha256 = ('00' * 32)
    New-TrustedLauncher -Root $Output -OutputRelativePath 'Install-System.exe' -ScriptRelativePath 'Install-System.ps1' -BoundRelativePaths @(
        'Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
        'launcher-policy.txt', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
        'client\launcher-policy.txt', 'payload\checksums.sha256'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统失败事务续装（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    # Common.ps1 was refreshed above.  Rebuild every launcher that binds it;
    # otherwise the recovery package would pass its top-level manifest but the
    # operational tools would correctly reject their stale embedded hash.
    New-TrustedLauncher -Root $Output -OutputRelativePath 'Manage-System.exe' -ScriptRelativePath 'Manage-System.ps1' -BoundRelativePaths @(
        'Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1', 'launcher-policy.txt'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统运维中心（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    New-TrustedLauncher -Root $Output -OutputRelativePath 'Maintenance-Broker.exe' -ScriptRelativePath 'Maintenance-Broker.ps1' -BoundRelativePaths @(
        'Maintenance-Broker.ps1', 'lib\Common.ps1', 'launcher-policy.txt'
    ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统本机维护 Broker（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy | Out-Null
    # HostsMapping.ps1 is client-side trusted code as well. Rebuild both client
    # launchers after replacing it so a bridge never carries an embedded old hash.
    New-TrustedLauncher -Root (Join-Path $Output 'client') -OutputRelativePath 'Install-Client.exe' -ScriptRelativePath 'Install-Client.ps1' -BoundRelativePaths @(
        'Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt'
    ) -StageRelativePaths @('root.crt', 'root.crt.sha256', 'server-address.txt', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问安装（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    New-TrustedLauncher -Root (Join-Path $Output 'client') -OutputRelativePath 'Remove-Client.exe' -ScriptRelativePath 'Remove-Client.ps1' -BoundRelativePaths @(
        'Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt'
    ) -StageRelativePaths @('root.crt', 'root.crt.sha256', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问移除（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage') | Out-Null
    Write-ReleaseFileChecksums $Output
    Write-ReleaseCatalog -Root $Output -Certificate $null -TimestampUrl ''
    [void](Assert-RecoveryBridgeSourcePackage -Root $Output -ExpectedPayloadManifestSha256 $ExpectedPayloadManifestSha256)
    $installedScript = Get-Content -LiteralPath $installerTarget -Raw -Encoding UTF8
    if ($installedScript -match 'System32\\curl\.exe|--cacert|--resolve' -or $installedScript -notmatch 'RecoveryBridgeExpectedPayloadManifestSha256' -or $installedScript -notmatch 'function Invoke-LocalNodeHttpsProbe') {
        throw '恢复桥接安装器未包含受限 Node.js HTTPS 修复，拒绝输出。'
    }
}

if ($RefreshApplicationOnly) {
    if ($ReleaseTier -ne 'Internal') { throw '-RefreshApplicationOnly 只允许用于 hash-pinned-unsigned-internal 内部交付包。' }
    if ($RefreshOperationsOnly -or -not [string]::IsNullOrWhiteSpace($RecoveryBridgeSourcePackage) -or -not [string]::IsNullOrWhiteSpace($RecoveryBridgeExpectedPayloadManifestSha256)) {
        throw '-RefreshApplicationOnly 与 RefreshOperationsOnly/RecoveryBridge 构建模式互斥。'
    }
    if (-not [string]::IsNullOrWhiteSpace($PublisherCertificateThumbprint) -or -not [string]::IsNullOrWhiteSpace($TimestampServer)) {
        throw '-RefreshApplicationOnly 不接受发布证书或时间戳；Formal 包必须走完整签名构建。'
    }
    foreach ($unusedRuntimeInput in @($NodeArchive, $PostgreSqlArchive, $CaddyExecutable, $WinSwExecutable, $NodeArchiveSha256, $PostgreSqlArchiveSha256, $CaddyExecutableSha256, $WinSwExecutableSha256)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$unusedRuntimeInput)) { throw '-RefreshApplicationOnly 不接受 runtime 输入，也不会读取、展开或替换 runtime。' }
    }
    Invoke-RefreshApplicationOnly -BundleRoot $OutputDirectory -ProjectRoot $ProjectRoot
    return
}

if ($RefreshOperationsOnly) {
    if ($ReleaseTier -ne 'Internal') { throw '-RefreshOperationsOnly 只允许用于 hash-pinned-unsigned-internal 内部交付包。' }
    if ($RefreshApplicationOnly -or -not [string]::IsNullOrWhiteSpace($RecoveryBridgeSourcePackage) -or -not [string]::IsNullOrWhiteSpace($RecoveryBridgeExpectedPayloadManifestSha256)) {
        throw '-RefreshOperationsOnly 与 RefreshApplicationOnly/RecoveryBridge 构建模式互斥。'
    }
    if (-not [string]::IsNullOrWhiteSpace($PublisherCertificateThumbprint) -or -not [string]::IsNullOrWhiteSpace($TimestampServer)) {
        throw '-RefreshOperationsOnly 不接受发布证书或时间戳；Formal 包必须走完整签名构建。'
    }
    foreach ($unusedRuntimeInput in @($NodeArchive, $PostgreSqlArchive, $CaddyExecutable, $WinSwExecutable, $NodeArchiveSha256, $PostgreSqlArchiveSha256, $CaddyExecutableSha256, $WinSwExecutableSha256)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$unusedRuntimeInput)) { throw '-RefreshOperationsOnly 不接受 runtime 输入，也不会读取、展开或替换 payload/runtime。' }
    }
    Invoke-RefreshOperationsOnly -BundleRoot $OutputDirectory -ProjectRoot $ProjectRoot
    return
}

$dependencySnapshot = $null
try {
Assert-File $NodeArchive 'Node.js Windows x64 ZIP'
Assert-File $PostgreSqlArchive 'PostgreSQL Windows x64 ZIP'
Assert-File $CaddyExecutable 'Caddy Windows x64 可执行文件'
Assert-File $WinSwExecutable 'WinSW x64 可执行文件'
foreach ($source in @($NodeArchive, $PostgreSqlArchive, $CaddyExecutable, $WinSwExecutable)) { Assert-NoReparsePath -Path $source -RequireLeaf }

# 外部下载目录只作为一次复制源。先固定到仅当前构建身份/SYSTEM/Administrators 可写的
# 本地快照，随后所有 hash、解压、复制和版本执行都只引用该副本，消除长时间 npm build 窗口。
$dependencySnapshot = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-dependency-snapshot-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dependencySnapshot | Out-Null
Set-BuildSnapshotAcl -Path $dependencySnapshot
$snapshotMap = [ordered]@{
    NodeArchive = @($NodeArchive, (Join-Path $dependencySnapshot 'node.zip'))
    PostgreSqlArchive = @($PostgreSqlArchive, (Join-Path $dependencySnapshot 'postgresql.zip'))
    CaddyExecutable = @($CaddyExecutable, (Join-Path $dependencySnapshot 'caddy.exe'))
    WinSwExecutable = @($WinSwExecutable, (Join-Path $dependencySnapshot 'winsw.exe'))
}
foreach ($item in $snapshotMap.Values) {
    Copy-Item -LiteralPath $item[0] -Destination $item[1]
    Assert-NoReparsePath -Path $item[1] -RequireLeaf
    Set-BuildSnapshotAcl -Path $item[1]
}
$NodeArchive = $snapshotMap.NodeArchive[1]
$PostgreSqlArchive = $snapshotMap.PostgreSqlArchive[1]
$CaddyExecutable = $snapshotMap.CaddyExecutable[1]
$WinSwExecutable = $snapshotMap.WinSwExecutable[1]

$formalDependencyHashes = $ReleaseTier -in @('Formal', 'Internal')
$verifiedDependencyHashes = [ordered]@{
    nodeArchiveSha256 = Assert-ExpectedSha256 -Path $NodeArchive -Expected $NodeArchiveSha256 -Label 'Node.js ZIP' -Required $formalDependencyHashes
    postgresqlArchiveSha256 = Assert-ExpectedSha256 -Path $PostgreSqlArchive -Expected $PostgreSqlArchiveSha256 -Label 'PostgreSQL ZIP' -Required $formalDependencyHashes
    caddyExecutableSha256 = Assert-ExpectedSha256 -Path $CaddyExecutable -Expected $CaddyExecutableSha256 -Label 'Caddy EXE' -Required $formalDependencyHashes
    winswExecutableSha256 = Assert-ExpectedSha256 -Path $WinSwExecutable -Expected $WinSwExecutableSha256 -Label 'WinSW EXE' -Required $formalDependencyHashes
}
if ($ReleaseTier -eq 'Formal' -and [string]::IsNullOrWhiteSpace($PublisherCertificateThumbprint)) {
    throw '正式交付包必须通过 -PublisherCertificateThumbprint 指定公司固定的代码签名证书。'
}
if ($ReleaseTier -eq 'Formal' -and [string]::IsNullOrWhiteSpace($TimestampServer)) {
    throw '正式交付包必须指定可信 TimestampServer；没有成功时间戳的签名不得交付。'
}
if ($ReleaseTier -eq 'Formal' -and $TimestampServer -notmatch '^http://[^\s]+$') { throw 'Windows PowerShell 5.1 的 Set-AuthenticodeSignature 时间戳服务必须使用 http:// URL；Formal 构建拒绝 https:// 或无效地址。' }
if ($ReleaseTier -eq 'Internal' -and (-not [string]::IsNullOrWhiteSpace($PublisherCertificateThumbprint) -or -not [string]::IsNullOrWhiteSpace($TimestampServer))) {
    throw 'Internal 是明确的未签名内部发布层级，不接受发布证书或时间戳参数；需要签名时请使用 Formal。'
}
$isRecoveryBridgeBuild = -not [string]::IsNullOrWhiteSpace($RecoveryBridgeSourcePackage)
if ($isRecoveryBridgeBuild -and $ReleaseTier -ne 'Internal') { throw '恢复桥接包只允许构建为 hash-pinned-unsigned-internal 内部版。' }
if ($isRecoveryBridgeBuild -and $RecoveryBridgeExpectedPayloadManifestSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '恢复桥接包必须显式提供原失败事务的 payload 清单 SHA-256。' }
if (-not $isRecoveryBridgeBuild -and -not [string]::IsNullOrWhiteSpace($RecoveryBridgeExpectedPayloadManifestSha256)) { throw 'RecoveryBridgeExpectedPayloadManifestSha256 只能与 RecoveryBridgeSourcePackage 一起使用。' }
$publisherCertificate = Get-PublisherCertificate $PublisherCertificateThumbprint

$output = Assert-EmptyOutput $OutputDirectory
if ($isRecoveryBridgeBuild) {
    Write-Step '构建仅限旧失败事务的一次性 HTTPS 续装桥接包'
    New-RecoveryBridgePackage -Output $output -SourcePackage $RecoveryBridgeSourcePackage -ExpectedPayloadManifestSha256 $RecoveryBridgeExpectedPayloadManifestSha256 -ProjectRoot $ProjectRoot
    Write-Ok "恢复桥接包已生成：$output"
    return
}
$payload = Join-Path $output 'payload'
$runtime = Join-Path $payload 'runtime'
$application = Join-Path $payload 'app'
New-Item -ItemType Directory -Path $runtime, $application -Force | Out-Null

Write-Step '以生产模式构建 Next.js standalone 应用'
$oldAppEnv = $env:APP_ENV
$oldDemoMode = $env:DEMO_MODE
try {
    $env:APP_ENV = 'production'
    $env:DEMO_MODE = 'false'
    Push-Location $ProjectRoot
    try { Invoke-Native -FilePath 'npm.cmd' -ArgumentList @('run', 'build') | Out-Null }
    finally { Pop-Location }
} finally {
    $env:APP_ENV = $oldAppEnv
    $env:DEMO_MODE = $oldDemoMode
}
$standalone = Join-Path (Join-Path $ProjectRoot '.next') 'standalone'
if (-not (Test-Path -LiteralPath (Join-Path $standalone 'server.js'))) { throw '未找到 .next\standalone\server.js，请先完成生产构建。' }
$standaloneEnv = Get-ChildItem -LiteralPath $standalone -Recurse -Force -File | Where-Object { $_.Name -like '.env*' } | Select-Object -First 1
if ($standaloneEnv) { throw 'standalone 构建内容中检测到 .env/.env.*。为防止开发数据库、密钥或初始密码进入客户包，构建已在复制前失败并且不会输出文件内容。请修复 prepare-standalone 后重试。' }
Copy-DirectoryContents -Source $standalone -Destination $application
$nextTarget = Join-Path $application '.next'
if (-not (Test-Path -LiteralPath $nextTarget)) { New-Item -ItemType Directory -Path $nextTarget | Out-Null }
Copy-Item -LiteralPath (Join-Path (Join-Path $ProjectRoot '.next') 'static') -Destination $nextTarget -Recurse -Force
if (Test-Path -LiteralPath (Join-Path $ProjectRoot 'public')) {
    Copy-Item -LiteralPath (Join-Path $ProjectRoot 'public') -Destination $application -Recurse -Force
}
if (-not (Test-Path -LiteralPath (Join-Path $application 'drizzle-postgres\meta\_journal.json') -PathType Leaf)) {
    throw 'standalone 发布内容缺少 Drizzle migration journal。请确认 prepare-standalone 已复制 drizzle-postgres 目录。'
}

# Next.js 的文件追踪可能把开发 .env 带入 standalone。发布包中一律删除并二次断言。
Get-ChildItem -LiteralPath $application -Recurse -Force -File |
    Where-Object { $_.Name -like '.env*' } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
$leakedEnv = Get-ChildItem -LiteralPath $application -Recurse -Force -File | Where-Object { $_.Name -like '.env*' } | Select-Object -First 1
if ($leakedEnv) { throw "检测到不应发布的环境文件：$($leakedEnv.FullName)" }

Write-Step '装入离线 Windows 运行时（不联网下载）'
Expand-Runtime -Archive $NodeArchive -Destination (Join-Path $runtime 'node') -SentinelRelativePath 'node.exe'
Expand-PostgreSqlRuntime -Archive $PostgreSqlArchive -Destination (Join-Path $runtime 'postgresql')
New-Item -ItemType Directory -Path (Join-Path $runtime 'caddy'), (Join-Path $runtime 'winsw') -Force | Out-Null
Copy-Item -LiteralPath $CaddyExecutable -Destination (Join-Path (Join-Path $runtime 'caddy') 'caddy.exe') -Force
Copy-Item -LiteralPath $WinSwExecutable -Destination (Join-Path (Join-Path $runtime 'winsw') 'WinSW-x64.exe') -Force

Assert-Version -Executable (Join-Path (Join-Path $runtime 'node') 'node.exe') -Arguments @('--version') -Pattern '^v(2[2-9]|[3-9][0-9])\.' -Label 'Node.js（要求 22+）'
Assert-Version -Executable (Join-Path (Join-Path (Join-Path $runtime 'postgresql') 'bin') 'postgres.exe') -Arguments @('--version') -Pattern 'PostgreSQL\)? (1[6-9]|[2-9][0-9])\.' -Label 'PostgreSQL（要求 16+）'
Assert-Version -Executable (Join-Path (Join-Path $runtime 'caddy') 'caddy.exe') -Arguments @('version') -Pattern '^v?2\.(1[0-9]|[2-9][0-9])\.' -Label 'Caddy（要求 2.10+，request_body 指令）'
Assert-CaddyRequestBodySupport -Executable (Join-Path (Join-Path $runtime 'caddy') 'caddy.exe')
$nodeExecutable = Join-Path (Join-Path $runtime 'node') 'node.exe'
$postgresExecutable = Join-Path (Join-Path (Join-Path $runtime 'postgresql') 'bin') 'postgres.exe'
$caddyRuntimeExecutable = Join-Path (Join-Path $runtime 'caddy') 'caddy.exe'
$winswRuntimeExecutable = Join-Path (Join-Path $runtime 'winsw') 'WinSW-x64.exe'
Assert-PeX64 $nodeExecutable 'Node.js'
Assert-PeX64 $postgresExecutable 'PostgreSQL'
Assert-PeX64 $caddyRuntimeExecutable 'Caddy'
Assert-PeX64 $winswRuntimeExecutable 'WinSW'
Assert-WinSwVersion -Executable $winswRuntimeExecutable

Write-Step '复制一键安装与运维入口'
    foreach ($name in @('Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'Install-System.cmd', 'Manage-System.cmd', '手机访问修复说明.txt')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $output $name) -Force
}
Assert-InstallerHttpsStartupReadiness -InstallerPath (Join-Path $output 'Install-System.ps1')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'lib') -Destination $output -Recurse -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'client') -Destination $output -Recurse -Force
$userGuideSource = Join-Path $ProjectRoot 'docs\user-guide.md'
if (-not (Test-Path -LiteralPath $userGuideSource -PathType Leaf)) {
    throw "客户交付包缺少使用说明书：$userGuideSource"
}
Copy-Item -LiteralPath $userGuideSource -Destination (Join-Path $output '智序企业管理系统-使用说明书.txt') -Force
# Client access packs run independently of the sealed server tree.  Keep the
# narrowly scoped hosts-mapping helper beside the client scripts so its hash or
# Authenticode binding is verified before any UAC-approved hosts-file mutation.
Copy-Item -LiteralPath (Join-Path $output 'lib\HostsMapping.ps1') -Destination (Join-Path $output 'client\HostsMapping.ps1') -Force

# Internal launchers bind this manifest at compile time, so it must exist before
# the native executables are produced. Formal/Test retain the same payload
# manifest semantics; the later release manifest also records its digest.
Write-Step '生成 payload SHA-256 完整性清单'
Write-PayloadChecksums $payload

$publisherSha256 = ''
$publisherDisplayName = ''
if ($ReleaseTier -eq 'Internal') {
    Write-Step '生成未签名但哈希绑定的内部使用 EXE 启动器'
    $internalPolicy = 'hash-pinned-unsigned-internal'
    $zeroPublisherSha256 = '0' * 64
    [IO.File]::WriteAllText((Join-Path $output 'launcher-policy.txt'), $internalPolicy, (New-Object Text.UTF8Encoding($false)))
    [IO.File]::WriteAllText((Join-Path $output 'client\launcher-policy.txt'), $internalPolicy, (New-Object Text.UTF8Encoding($false)))
    $launchers = @(
        (New-TrustedLauncher -Root $output -OutputRelativePath 'Install-System.exe' -ScriptRelativePath 'Install-System.ps1' -BoundRelativePaths @(
            'Install-System.ps1', 'Manage-System.ps1', 'Maintenance-Broker.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1',
            'launcher-policy.txt', 'client\Install-Client.ps1', 'client\Remove-Client.ps1', 'client\HostsMapping.ps1',
            'client\launcher-policy.txt', 'payload\checksums.sha256'
        ) -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统安装（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage')),
        (New-TrustedLauncher -Root $output -OutputRelativePath 'Manage-System.exe' -ScriptRelativePath 'Manage-System.ps1' -BoundRelativePaths @('Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1', 'launcher-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统运维中心（内部使用）' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage')),
        (New-TrustedLauncher -Root $output -OutputRelativePath 'Maintenance-Broker.exe' -ScriptRelativePath 'Maintenance-Broker.ps1' -BoundRelativePaths @('Maintenance-Broker.ps1', 'lib\Common.ps1', 'launcher-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序企业管理系统本机维护 Broker（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy),
        (New-TrustedLauncher -Root (Join-Path $output 'client') -OutputRelativePath 'Install-Client.exe' -ScriptRelativePath 'Install-Client.ps1' -BoundRelativePaths @('Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt') -StageRelativePaths @('root.crt', 'root.crt.sha256', 'server-address.txt', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问安装（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage')),
        (New-TrustedLauncher -Root (Join-Path $output 'client') -OutputRelativePath 'Remove-Client.exe' -ScriptRelativePath 'Remove-Client.ps1' -BoundRelativePaths @('Install-Client.ps1', 'Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt') -StageRelativePaths @('root.crt', 'root.crt.sha256', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $zeroPublisherSha256 -Label '智序员工访问移除（内部使用）' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy $internalPolicy -FixedArguments @('-AllowInternalPackage'))
    )
    foreach ($cmd in @('Install-System.cmd', 'Manage-System.cmd', 'client\安装员工访问.cmd', 'client\移除员工访问.cmd')) {
        $cmdPath = Join-Path $output $cmd
        if (Test-Path -LiteralPath $cmdPath) { Remove-Item -LiteralPath $cmdPath -Force }
    }
    Write-Warn 'Internal 包没有发布者身份签名；只可通过受控介质交付给明确互信的内部电脑，并应独立核对整包 SHA-256。'
} elseif ($publisherCertificate) {
    Write-Step '对交付脚本执行 Authenticode 签名'
    Set-ReleaseSignatures -Root $output -Certificate $publisherCertificate -TimestampUrl $TimestampServer
    $publisherPath = Join-Path $output 'publisher.cer'
    [IO.File]::WriteAllBytes($publisherPath, $publisherCertificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
    $publisherSha256 = Get-CertificateSha256 $publisherCertificate
    $publisherDisplayName = $publisherCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
    [IO.File]::WriteAllText((Join-Path $output 'publisher.cer.sha256'), $publisherSha256, (New-Object Text.UTF8Encoding($false)))
    Copy-Item -LiteralPath $publisherPath -Destination (Join-Path $output 'client\publisher.cer') -Force
    [IO.File]::WriteAllText((Join-Path $output 'client\publisher.cer.sha256'), $publisherSha256, (New-Object Text.UTF8Encoding($false)))
    if ($ReleaseTier -eq 'Formal') {
        Write-Step '生成并签名执行前可信启动器'
        [IO.File]::WriteAllText((Join-Path $output 'client\launcher-policy.txt'), 'authenticode-required', (New-Object Text.UTF8Encoding($false)))
        $launchers = @(
            (New-TrustedLauncher -Root $output -OutputRelativePath 'Install-System.exe' -ScriptRelativePath 'Install-System.ps1' -BoundRelativePaths @('Install-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1') -PublisherSha256 $publisherSha256 -Label '智序企业管理系统安装' -RequireAdministrator $true),
            (New-TrustedLauncher -Root $output -OutputRelativePath 'Manage-System.exe' -ScriptRelativePath 'Manage-System.ps1' -BoundRelativePaths @('Manage-System.ps1', 'lib\Common.ps1', 'lib\HostsMapping.ps1') -PublisherSha256 $publisherSha256 -Label '智序企业管理系统运维中心' -RequireAdministrator $true),
            (New-TrustedLauncher -Root $output -OutputRelativePath 'Maintenance-Broker.exe' -ScriptRelativePath 'Maintenance-Broker.ps1' -BoundRelativePaths @('Maintenance-Broker.ps1', 'lib\Common.ps1') -PublisherSha256 $publisherSha256 -Label '智序企业管理系统本机维护 Broker' -RequireAdministrator $false),
            (New-TrustedLauncher -Root (Join-Path $output 'client') -OutputRelativePath 'Install-Client.exe' -ScriptRelativePath 'Install-Client.ps1' -BoundRelativePaths @('Install-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt', 'publisher.cer', 'publisher.cer.sha256') -StageRelativePaths @('root.crt', 'root.crt.sha256', 'server-address.txt', 'hostname-mapping.json', 'signature-policy.txt', 'Remove-Client.ps1') -PublisherSha256 $publisherSha256 -Label '智序员工访问安装' -RequireAdministrator $false),
            (New-TrustedLauncher -Root (Join-Path $output 'client') -OutputRelativePath 'Remove-Client.exe' -ScriptRelativePath 'Remove-Client.ps1' -BoundRelativePaths @('Remove-Client.ps1', 'HostsMapping.ps1', 'launcher-policy.txt', 'publisher.cer', 'publisher.cer.sha256') -StageRelativePaths @('root.crt', 'root.crt.sha256', 'hostname-mapping.json', 'signature-policy.txt') -PublisherSha256 $publisherSha256 -Label '智序员工访问移除' -RequireAdministrator $false)
        )
        foreach ($launcher in $launchers) { Set-ExecutableSignature -Path $launcher -Certificate $publisherCertificate -TimestampUrl $TimestampServer }
        # Formal 的唯一双击入口是已签名 EXE；不交付可在验证前执行 Bypass 的 CMD。
        foreach ($cmd in @('Install-System.cmd', 'Manage-System.cmd', 'client\安装员工访问.cmd', 'client\移除员工访问.cmd')) {
            $cmdPath = Join-Path $output $cmd
            if (Test-Path -LiteralPath $cmdPath) { Remove-Item -LiteralPath $cmdPath -Force }
        }
    }
} elseif ($ReleaseTier -eq 'Test') {
    Write-Warn '当前生成的是未签名测试包，安装界面会明确警告；不得交付给客户生产使用。'
}

$release = [ordered]@{
    product = 'ZhiXuSystem'
    formatVersion = 1
    builtAt = (Get-Date).ToUniversalTime().ToString('o')
    applicationVersion = ((Get-Content -LiteralPath (Join-Path $ProjectRoot 'package.json') -Raw | ConvertFrom-Json).version)
    buildEnvironment = 'production'
    demoMode = $false
    releaseTier = $ReleaseTier.ToLowerInvariant()
    signaturePolicy = $(if ($ReleaseTier -eq 'Formal') { 'authenticode-required' } elseif ($ReleaseTier -eq 'Internal') { 'hash-pinned-unsigned-internal' } elseif ($publisherCertificate) { 'signed-test-only' } else { 'unsigned-test-only' })
    publisherCertificateSha256 = $publisherSha256
    publisherDisplayName = $publisherDisplayName
    dependencyHashes = $verifiedDependencyHashes
}
$release | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'release.json') -Encoding UTF8
Write-ReleaseFileChecksums $output
Write-ReleaseCatalog -Root $output -Certificate $publisherCertificate -TimestampUrl $TimestampServer
Write-Ok "离线交付包已生成：$output"
if ($publisherCertificate) {
    Write-Host "发布证书 SHA-256（必须通过独立渠道交付核对）：$publisherSha256" -ForegroundColor Yellow
}
Write-Host '请在一台干净的受支持 Windows 测试机上完成安装、备份、恢复和客户端证书验收后再交付。'
} finally {
    if ($dependencySnapshot -and (Test-Path -LiteralPath $dependencySnapshot)) { Remove-Item -LiteralPath $dependencySnapshot -Recurse -Force -ErrorAction SilentlyContinue }
}
