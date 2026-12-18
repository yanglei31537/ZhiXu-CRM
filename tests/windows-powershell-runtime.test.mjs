import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const windowsRoot = path.join(projectRoot, "deploy", "windows");
const isWindows = process.platform === "win32";
const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "", "Microsoft Visual Studio", "Installer", "vswhere.exe");
const hasVisualCpp = isWindows && existsSync(vswhere) && spawnSync(vswhere, [
  "-latest",
  "-products", "*",
  "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
  "-property", "installationPath",
], { encoding: "utf8", windowsHide: true }).stdout.trim().length > 0;

async function listPowerShellFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listPowerShellFiles(fullPath);
    return entry.isFile() && entry.name.toLowerCase().endsWith(".ps1") ? [fullPath] : [];
  }));
  return nested.flat().sort((left, right) => left.localeCompare(right, "en"));
}

function powerShellLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function windowsPowerShellTestEnvironment(source = process.env) {
  // The test runner may use a portable PowerShell 7. Its Utility module is
  // not compatible with Windows PowerShell 5.1 and shadows Get-FileHash when
  // PSModulePath is inherited through Node. Restrict only this test child to
  // the 5.1 built-in modules; never change the user's registry or environment.
  const environment = Object.fromEntries(Object.entries(source).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  environment.PSModulePath = path.win32.join(source.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  return environment;
}

function runWindowsPowerShell(script, sourceEnvironment = process.env) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return spawnSync(
    path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { encoding: "utf8", windowsHide: true, env: windowsPowerShellTestEnvironment(sourceEnvironment) },
  );
}

test("backup stages preserve long migration attachment paths in real Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
# Keep the fixture independent of the checkout depth. Preserve the full attachment
# path, including both 64-character keys, and exercise a near-limit staging path.
$work = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$relative = 'migration\\offline\\company-1\\' + ('a' * 64) + '\\' + ('b' * 64) + '.xlsx.metadata.json'
$fixtureName = 'b-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$projected = Join-Path (Join-Path $work $fixtureName) ('.b-' + ('0' * 16) + '\\storage\\' + $relative)
if ($projected.Length -gt 259) { throw 'Use a shorter process TEMP path for the Windows PowerShell 5.1 backup fixture.' }
$fixtureName += 'x' * [Math]::Max(0, 250 - $projected.Length)
$root = Join-Path $work $fixtureName
New-Item -ItemType Directory -Path $root | Out-Null
try {
  $ast = [Management.Automation.Language.Parser]::ParseFile(${powerShellLiteral(path.join(windowsRoot, 'Manage-System.ps1'))}, [ref]$null, [ref]$null)
  foreach ($name in @('Get-NewBackupStagePath', 'Assert-BackupStoragePathLengths', 'Flush-FileDurable', 'Compress-Directory')) {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if ($null -eq $definition) { throw "Missing function $name" }
    Invoke-Expression $definition.Extent.Text
  }
  $source = Join-Path $root 'source'
  $original = Join-Path $source $relative
  New-Item -ItemType Directory -Path (Split-Path -Parent $original) -Force | Out-Null
  [IO.File]::WriteAllText($original, '{"fixture":"attachment-metadata"}')
  $stage = Get-NewBackupStagePath -BackupRoot $root
  if ((Split-Path -Leaf $stage) -notmatch '^\\.b-[a-f0-9]{16}$') { throw 'Unexpected staging name.' }
  Assert-BackupStoragePathLengths -StorageRoot $source -Stage $stage
  $storage = Join-Path $stage 'storage'
  New-Item -ItemType Directory -Path $storage -Force | Out-Null
  Get-ChildItem -LiteralPath $source -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $storage -Recurse -Force }
  $copy = Join-Path $storage $relative
  if ($copy.Length -lt 250 -or $copy.Length -gt 259) { throw 'Expected a near-limit staged file path.' }
  if ((Get-FileHash -LiteralPath $original).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) { throw 'Copied metadata hash differs.' }
  $archive = Join-Path $root 'fixture.zip'
  Compress-Directory -Source $stage -Destination $archive
  $zip = [IO.Compression.ZipFile]::OpenRead($archive)
  try { if ($zip.Entries.Count -ne 1 -or -not $zip.Entries[0].FullName.EndsWith('.xlsx.metadata.json')) { throw 'Attachment missing from archive.' } }
  finally { $zip.Dispose() }
  $rejected = $false
  try { Assert-BackupStoragePathLengths -StorageRoot $source -Stage ($stage + ('x' * 100)) } catch { $rejected = $true }
  if (-not $rejected) { throw 'Oversized paths must fail before service downtime.' }
  [Console]::WriteLine('long-attachment-backup-ok')
} finally {
  $full = [IO.Path]::GetFullPath($root)
  if ([IO.Path]::GetDirectoryName($full) -ne $work.TrimEnd('\\') -or
      [IO.Path]::GetFileName($full) -ne $fixtureName -or $fixtureName -notmatch '^b-[a-f0-9]{8}x*$' -or
      ((Get-Item -LiteralPath $full -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Cleanup outside test workspace.' }
  Remove-Item -LiteralPath $full -Recurse -Force
}
`);
  assert.equal(result.status, 0, `Long attachment backup failed:\n${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /long-attachment-backup-ok/);
});

test("Windows PowerShell test children ignore inherited PowerShell 7 module paths without changing the parent", { skip: !isWindows }, () => {
  const original = process.env.PSModulePath;
  const fixture = { ...process.env, PSModulePath: "Z:\\not-a-runtime\\PowerShell7\\Modules", psmodulepath: "Z:\\another-incompatible-module-path" };
  const child = windowsPowerShellTestEnvironment(fixture);
  assert.equal(Object.keys(child).filter(key => key.toLowerCase() === "psmodulepath").length, 1);
  assert.equal(fixture.PSModulePath, "Z:\\not-a-runtime\\PowerShell7\\Modules");
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Expected Windows PowerShell 5.1.' }
$command = Get-Command Get-FileHash -ErrorAction Stop
if ($command.Source -ne 'Microsoft.PowerShell.Utility') { throw 'Unexpected hash command provider.' }
if (-not $command.Module.Path.StartsWith($PSHOME, [StringComparison]::OrdinalIgnoreCase)) { throw 'Hash helper came from a non-system module.' }
[Console]::WriteLine('isolated-built-in-module-ok')
`, fixture);
  assert.equal(result.status, 0, `5.1 built-in module isolation failed:\n${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /isolated-built-in-module-ok/);
  assert.equal(process.env.PSModulePath, original);
});

test("all Windows delivery scripts parse in Windows PowerShell 5.1 and retain a UTF-8 BOM", { skip: !isWindows }, async () => {
  const files = await listPowerShellFiles(windowsRoot);
  assert.ok(files.length >= 6, "expected the complete Windows delivery script set");

  for (const file of files) {
    const bytes = await readFile(file);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${file} must use UTF-8 BOM for Windows PowerShell 5.1`);
  }

  const fileArray = files.map(powerShellLiteral).join(",");
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$files = @(${fileArray})
$failed = $false
foreach ($file in $files) {
  $tokens = $null
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
  foreach ($error in @($errors)) {
    [Console]::Error.WriteLine(('{0}:{1}:{2}: {3}' -f $file, $error.Extent.StartLineNumber, $error.Extent.StartColumnNumber, $error.Message))
    $failed = $true
  }
}
if ($failed) { exit 1 }
exit 0
`);

  assert.equal(result.status, 0, `PowerShell 5.1 parser failed:\n${result.stderr}\n${result.stdout}`);
});

test("HostsMapping helper loads and validates zhixu metadata in the actual Windows PowerShell runtime", { skip: !isWindows }, () => {
  const helper = powerShellLiteral(path.join(windowsRoot, "lib", "HostsMapping.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
. ${helper}
if (-not (Test-ZhiXuLocalHostname 'zhixu') -or (Test-ZhiXuLocalHostname 'zhixu.example')) { throw 'hostname allowlist regression' }
$hostsPath = Get-ZhiXuHostsFilePath
if ($hostsPath -notmatch '^[A-Za-z]:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts$') { throw "unexpected hosts path: $hostsPath" }
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-host-metadata-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $metadata = Join-Path $root 'hostname-mapping.json'
  Write-ZhiXuNoHostsMappingMetadata -Path $metadata
  if ($null -ne (Read-ZhiXuHostsMappingMetadata -Path $metadata)) { throw 'mode=none did not remain null' }
  Write-ZhiXuHostsMappingMetadata -Path $metadata -Address '192.168.31.14'
  $mapping = Read-ZhiXuHostsMappingMetadata -Path $metadata
  if ($mapping.Hostname -ne 'zhixu' -or $mapping.Address -ne '192.168.31.14') { throw 'managed mapping JSON round-trip failed' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
`);

  assert.equal(result.status, 0, `Windows PowerShell HostsMapping runtime test failed:\n${result.stderr}\n${result.stdout}`);
});

test("Edge app-mode arguments are canonical and injection-safe in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const installer = powerShellLiteral(path.join(windowsRoot, "client", "Install-Client.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${installer}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Install-Client.ps1 did not parse.' }
foreach ($name in @('Assert-ZhiXuDesktopAppUrl', 'Get-ZhiXuEdgeAppArguments')) {
  $functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $functionAst) { throw "Missing $name." }
  Invoke-Expression $functionAst.Extent.Text
}
if ((Get-ZhiXuEdgeAppArguments 'https://zhixu/') -cne '--app=https://zhixu/') { throw 'local-name app argument mismatch' }
if ((Get-ZhiXuEdgeAppArguments 'https://192.168.31.14/') -cne '--app=https://192.168.31.14/') { throw 'private-IP app argument mismatch' }
foreach ($invalid in @('http://zhixu/', 'https://user@zhixu/', 'https://zhixu/?x=1', 'https://zhixu/#x', 'https://zhixu/path')) {
  $rejected = $false
  try { [void](Get-ZhiXuEdgeAppArguments $invalid) } catch { $rejected = $true }
  if (-not $rejected) { throw "unsafe desktop URL was accepted: $invalid" }
}
`);

  assert.equal(result.status, 0, `Windows PowerShell Edge app argument test failed:\n${result.stderr}\n${result.stdout}`);
});

test("desktop entry failure injection restores only this install's mutations in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const installer = powerShellLiteral(path.join(windowsRoot, "client", "Install-Client.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${installer}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Install-Client.ps1 did not parse.' }
foreach ($name in @('Get-ZhiXuFileSha256', 'Get-ZhiXuManagedEntrySnapshot', 'New-ZhiXuManagedEntryMutation', 'Restore-ZhiXuManagedEntryMutations')) {
  $functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $functionAst) { throw "Missing $name." }
  Invoke-Expression $functionAst.Extent.Text
}
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-client-entry-rollback-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $replaced = Join-Path $root 'replaced.lnk'
  $created = Join-Path $root 'created.lnk'
  $deleted = Join-Path $root 'deleted.url'
  [IO.File]::WriteAllText($replaced, 'customer-old-link')
  [IO.File]::WriteAllText($deleted, 'customer-old-url')
  $replacedSnapshot = Get-ZhiXuManagedEntrySnapshot $replaced
  $createdSnapshot = Get-ZhiXuManagedEntrySnapshot $created
  $deletedSnapshot = Get-ZhiXuManagedEntrySnapshot $deleted
  $mutations = New-Object System.Collections.Generic.List[object]

  # Simulate the first shortcut succeeding, a second new shortcut succeeding,
  # and an obsolete fallback being deleted before the next shortcut throws.
  [IO.File]::WriteAllText($replaced, 'zhixu-new-link')
  $mutations.Add((New-ZhiXuManagedEntryMutation $replacedSnapshot Write (Get-ZhiXuFileSha256 $replaced)))
  [IO.File]::WriteAllText($created, 'zhixu-created-link')
  $mutations.Add((New-ZhiXuManagedEntryMutation $createdSnapshot Write (Get-ZhiXuFileSha256 $created)))
  Remove-Item -LiteralPath $deleted -Force
  $mutations.Add((New-ZhiXuManagedEntryMutation $deletedSnapshot Delete))

  if (-not (Restore-ZhiXuManagedEntryMutations $mutations.ToArray())) { throw 'failure injection did not fully roll back' }
  if ([IO.File]::ReadAllText($replaced) -ne 'customer-old-link') { throw 'replaced customer shortcut was not restored' }
  if (Test-Path -LiteralPath $created) { throw 'new shortcut from failed install remains' }
  if ([IO.File]::ReadAllText($deleted) -ne 'customer-old-url') { throw 'deleted customer fallback was not restored' }

  # CAS guard: a file changed after this invocation wrote it belongs to the
  # concurrent actor and must not be overwritten by rollback.
  $concurrent = Join-Path $root 'concurrent.lnk'
  [IO.File]::WriteAllText($concurrent, 'customer-before')
  $concurrentSnapshot = Get-ZhiXuManagedEntrySnapshot $concurrent
  [IO.File]::WriteAllText($concurrent, 'zhixu-write')
  $concurrentMutation = New-ZhiXuManagedEntryMutation $concurrentSnapshot Write (Get-ZhiXuFileSha256 $concurrent)
  [IO.File]::WriteAllText($concurrent, 'customer-concurrent-change')
  if (Restore-ZhiXuManagedEntryMutations @($concurrentMutation)) { throw 'CAS conflict was incorrectly reported as restored' }
  if ([IO.File]::ReadAllText($concurrent) -ne 'customer-concurrent-change') { throw 'rollback overwrote concurrent customer state' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
`);

  assert.equal(result.status, 0, `Windows PowerShell desktop entry rollback test failed:\n${result.stderr}\n${result.stdout}`);
});

test("proxy bypass ownership is reversible and preserves unrelated HKCU tokens in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const helper = powerShellLiteral(path.join(windowsRoot, "lib", "HostsMapping.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
. ${helper}
$testRoot = 'HKCU:\\Software\\ZhiXuSystem-ProxyBypassTest-' + [Guid]::NewGuid().ToString('N')
$proxyPath = Join-Path $testRoot 'InternetSettingsFixture'
$ownershipPath = Join-Path $testRoot 'OwnershipFixture'
try {
  New-Item -Path $proxyPath -Force | Out-Null
  New-ItemProperty -Path $proxyPath -Name ProxyEnable -Value 1 -PropertyType DWord -Force | Out-Null
  New-ItemProperty -Path $proxyPath -Name ProxyOverride -Value 'customer.example' -PropertyType String -Force | Out-Null

  $first = Ensure-ZhiXuCurrentUserProxyBypass -Hostname zhixu -ProxySettingsPath $proxyPath -SkipWinInetRefresh
  if (-not $first.Changed -or @($first.AddedTokens).Count -ne 2) { throw 'fresh ensure did not report both owned tokens' }
  Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server -EnsureResult $first -OwnershipRegistryPath $ownershipPath | Out-Null

  $second = Ensure-ZhiXuCurrentUserProxyBypass -Hostname zhixu -ProxySettingsPath $proxyPath -SkipWinInetRefresh
  if ($second.Changed -or @($second.AddedTokens).Count -ne 0) { throw 'idempotent ensure claimed existing tokens' }
  Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client -EnsureResult $second -OwnershipRegistryPath $ownershipPath | Out-Null
  $shared = Read-ZhiXuProxyBypassOwnershipState -OwnershipRegistryPath $ownershipPath
  if (@($shared.Owners).Count -ne 2 -or $shared.Owners -notcontains 'Server' -or $shared.Owners -notcontains 'Client') { throw 'shared owners were not merged' }

  $clientRemoval = Remove-ZhiXuCurrentUserProxyBypassOwner -Owner Client -ProxySettingsPath $proxyPath -OwnershipRegistryPath $ownershipPath -SkipWinInetRefresh
  if (-not $clientRemoval.StateRetained -or $clientRemoval.Warning) { throw 'Client removal did not preserve Server ownership' }
  if ([string](Get-ItemProperty -LiteralPath $proxyPath).ProxyOverride -ne 'customer.example;zhixu;<local>') { throw 'Client removal changed shared proxy tokens' }

  Set-ItemProperty -LiteralPath $proxyPath -Name ProxyOverride -Value 'customer.example;ZHIXU;<LOCAL>;later.example'
  $serverRemoval = Remove-ZhiXuCurrentUserProxyBypassOwner -Owner Server -ProxySettingsPath $proxyPath -OwnershipRegistryPath $ownershipPath -SkipWinInetRefresh
  if ($serverRemoval.StateRetained -or $serverRemoval.Warning) { throw 'last owner did not release its state' }
  if ([string](Get-ItemProperty -LiteralPath $proxyPath).ProxyOverride -ne 'customer.example;later.example') { throw 'last owner removal did not preserve unrelated tokens' }
  if (Test-Path -LiteralPath $ownershipPath) { throw 'released ownership record remains' }

  # A token that existed before ZhiXu must never become product-owned.
  Set-ItemProperty -LiteralPath $proxyPath -Name ProxyOverride -Value 'customer.example;ZHIXU'
  $partial = Ensure-ZhiXuCurrentUserProxyBypass -Hostname zhixu -ProxySettingsPath $proxyPath -SkipWinInetRefresh
  if (@($partial.AddedTokens).Count -ne 1 -or [string]$partial.AddedTokens[0] -ne '<local>') { throw 'pre-existing zhixu token was incorrectly claimed' }
  Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server -EnsureResult $partial -OwnershipRegistryPath $ownershipPath | Out-Null
  Remove-ZhiXuCurrentUserProxyBypassOwner -Owner Server -ProxySettingsPath $proxyPath -OwnershipRegistryPath $ownershipPath -SkipWinInetRefresh | Out-Null
  if ([string](Get-ItemProperty -LiteralPath $proxyPath).ProxyOverride -ne 'customer.example;ZHIXU') { throw 'pre-existing zhixu token was removed' }

  # When both tokens already belong to the customer and no product record
  # exists, an install must not invent ownership.
  Set-ItemProperty -LiteralPath $proxyPath -Name ProxyOverride -Value 'zhixu;<local>;customer.example'
  $existing = Ensure-ZhiXuCurrentUserProxyBypass -Hostname zhixu -ProxySettingsPath $proxyPath -SkipWinInetRefresh
  $claim = Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client -EnsureResult $existing -OwnershipRegistryPath $ownershipPath
  if ($claim.Committed -or (Test-Path -LiteralPath $ownershipPath)) { throw 'pre-existing customer bypass tokens were claimed' }
} finally {
  if (Test-Path -LiteralPath $testRoot) { Remove-Item -LiteralPath $testRoot -Recurse -Force }
}
`);
  assert.equal(result.status, 0, `Windows PowerShell proxy ownership runtime test failed:\n${result.stderr}\n${result.stdout}`);
});

test("Get-DirectorySize treats an empty optional directory as zero in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const common = powerShellLiteral(path.join(windowsRoot, "lib", "Common.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
. ${common}
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-directory-size-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  if ((Get-DirectorySize $root) -ne 0) { throw 'empty directory did not report zero bytes' }
  [IO.File]::WriteAllBytes((Join-Path $root 'payload.bin'), [byte[]](1,2,3,4,5))
  if ((Get-DirectorySize $root) -ne 5) { throw 'non-empty directory size is wrong' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
`);

  assert.equal(result.status, 0, `Windows PowerShell Get-DirectorySize runtime test failed:\n${result.stderr}\n${result.stdout}`);
});

test("WinSW XML retargeting uses InnerText in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const manage = powerShellLiteral(path.join(windowsRoot, "Manage-System.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${manage}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Manage-System.ps1 did not parse.' }
$functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Set-AppServiceTarget' }, $true)
if ($null -eq $functionAst) { throw 'Missing Set-AppServiceTarget.' }
Invoke-Expression $functionAst.Extent.Text
function Set-RestrictedAcl { param($Path, $ServiceRead) }
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-winsw-xml-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $script:AppServiceName = 'ZhiXuApp'
  $paths = [pscustomobject]@{ AppServiceTools = $root }
  $xmlPath = Join-Path $root 'ZhiXuApp.xml'
  [IO.File]::WriteAllText($xmlPath, '<service><executable>old-node.exe</executable><workingdirectory>old-app</workingdirectory></service>', (New-Object Text.UTF8Encoding($false)))
  Set-AppServiceTarget -AppPath 'C:\new-app' -NodePath 'C:\new-node.exe'
  [xml]$updated = Get-Content -LiteralPath $xmlPath -Raw -Encoding UTF8
  if ([string]$updated.service.workingdirectory -ne 'C:\new-app' -or [string]$updated.service.executable -ne 'C:\new-node.exe') { throw 'WinSW XML target was not updated.' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
`);

  assert.equal(result.status, 0, `Windows PowerShell WinSW XML retarget test failed:\n${result.stderr}\n${result.stdout}`);
});

test("Caddy mobile-access preflight tolerates normal stderr notices and reports the actual Caddy exit code", {
  skip: !isWindows || !existsSync(path.join(projectRoot, "work", "delivery-deps", "go-caddy-tagged", "caddy.exe")),
  timeout: 90_000,
}, () => {
  const manage = powerShellLiteral(path.join(windowsRoot, "Manage-System.ps1"));
  const bundledCaddy = powerShellLiteral(path.join(projectRoot, "work", "delivery-deps", "go-caddy-tagged", "caddy.exe"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${manage}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Manage-System.ps1 did not parse.' }
$functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-MobileAccessCaddyCandidate' }, $true)
if ($null -eq $functionAst) { throw 'Missing Test-MobileAccessCaddyCandidate.' }
Invoke-Expression $functionAst.Extent.Text

# The function under test only needs these filesystem guards/ACL helpers for
# its isolated temporary Caddy directories. Keep the test focused on native
# stderr behavior rather than production ACL policy.
function Assert-NoReparsePath { param([string]$Path, [switch]$RequireLeaf, [switch]$RequireContainer) }
function Assert-NoReparseTree { param([string]$Path) }
function New-RestrictedDirectory {
  param([string]$Path)
  New-Item -ItemType Directory -Path $Path -Force
}
function Write-Warn { param([string]$Message) }

$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-caddy-preflight-' + [Guid]::NewGuid().ToString('N'))
try {
  $runtime = Join-Path $root 'runtime'
  $caddyHome = Join-Path $runtime 'caddy'
  $config = Join-Path $root 'config'
  $logs = Join-Path $root 'logs'
  New-Item -ItemType Directory -Path $caddyHome, $config, $logs | Out-Null
  Copy-Item -LiteralPath ${bundledCaddy} -Destination (Join-Path $caddyHome 'caddy.exe') -Force
  $caddy = Join-Path $caddyHome 'caddy.exe'
  $paths = [pscustomobject]@{ Runtime = $runtime; Config = $config; CaddyLogs = $logs }
  $liveLogPath = (Join-Path $logs 'access.log').Replace('\\', '/')

  # This intentionally non-formatted but valid Caddyfile makes the bundled
  # Caddy issue its harmless stderr formatting warning and still exit zero.
  $validCandidate = Join-Path $root 'valid.Caddyfile'
  $validContent = @"
https://zhixu, https://192.168.31.14 {
    tls internal
    log {
        output file $liveLogPath
    }
    respond "ok"
}
"@
  [IO.File]::WriteAllText($validCandidate, $validContent, (New-Object Text.UTF8Encoding($false)))

  $directData = Join-Path $root 'direct-data'
  $directConfig = Join-Path $root 'direct-config'
  $savedData = $env:XDG_DATA_HOME
  $savedConfig = $env:XDG_CONFIG_HOME
  $savedPreference = $ErrorActionPreference
  try {
    $env:XDG_DATA_HOME = $directData
    $env:XDG_CONFIG_HOME = $directConfig
    $ErrorActionPreference = 'Continue'
    $directOutput = (& $caddy 'adapt' '--config' $validCandidate '--adapter' 'caddyfile' '--validate' 2>&1 | Out-String).Trim()
    $directExitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $savedPreference
    $env:XDG_DATA_HOME = $savedData
    $env:XDG_CONFIG_HOME = $savedConfig
  }
  if ($directExitCode -ne 0 -or $directOutput -notmatch 'Caddyfile input is not formatted') {
    throw "Bundled Caddy fixture did not emit its expected harmless stderr warning (exit=$directExitCode): $directOutput"
  }

  # The production helper must perform the same command while the caller is
  # strict, without letting the warning become NativeCommandError.
  $ErrorActionPreference = 'Stop'
  Test-MobileAccessCaddyCandidate $validCandidate
  if ($ErrorActionPreference -ne 'Stop') { throw 'Candidate preflight did not restore ErrorActionPreference.' }

  # A real Caddy parse failure must not be swallowed: its native exit code and
  # useful tail must survive the stderr handling above.
  $invalidCandidate = Join-Path $root 'invalid.Caddyfile'
  $invalidContent = @"
https://zhixu, https://192.168.31.14 {
    log {
        output file $liveLogPath
    }
    definitely_not_a_caddy_directive
}
"@
  [IO.File]::WriteAllText($invalidCandidate, $invalidContent, (New-Object Text.UTF8Encoding($false)))
  $candidateFailure = $null
  try {
    Test-MobileAccessCaddyCandidate $invalidCandidate
  } catch {
    $candidateFailure = $_.Exception.Message
  }
  if ([string]::IsNullOrWhiteSpace($candidateFailure)) { throw 'Invalid Caddyfile was accepted.' }
  # Caddy's own stderr can be included in the captured diagnostic as a
  # NativeCommandError record. What matters is that the helper continues past
  # that record, captures $LASTEXITCODE, and raises its own bounded error.
  if ($candidateFailure -notmatch '新的 HTTPS 配置未通过 Caddy 适配校验' -or
      $candidateFailure -notmatch '退出码 1' -or $candidateFailure -notmatch 'unrecognized directive') {
    throw "Candidate preflight did not preserve Caddy's real nonzero exit code and error tail: $candidateFailure"
  }
  if ($ErrorActionPreference -ne 'Stop') { throw 'Candidate preflight did not restore ErrorActionPreference after a real Caddy failure.' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `Windows PowerShell Caddy mobile-access preflight regression failed:\n${result.stderr}\n${result.stdout}`);
});

test("mobile HTTPS Node probe converts expected stderr into a retryable error in Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const manage = powerShellLiteral(path.join(windowsRoot, "Manage-System.ps1"));
  const currentNode = powerShellLiteral(process.execPath);
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${manage}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Manage-System.ps1 did not parse.' }
foreach ($name in @('Invoke-MobileAccessHttpsProbe', 'Wait-MobileAccessHttpsReady')) {
  $functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $functionAst) { throw "Missing $name." }
  Invoke-Expression $functionAst.Extent.Text
}

# The batch launcher delegates to the actual Node runtime and deliberately
# produces the ECONNREFUSED stderr that Node emits while Caddy is not yet
# listening.  It lets this regression remain non-invasive even if a real
# Caddy service happens to own 127.0.0.1:443 on the test machine.
function Set-RestrictedAcl { param([string]$Path) }
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-node-probe-' + [Guid]::NewGuid().ToString('N'))
try {
  $logs = Join-Path $root 'logs'
  New-Item -ItemType Directory -Path $logs -Force | Out-Null
  $paths = [pscustomobject]@{ Logs = $logs }
  $certificate = Join-Path $root 'root.crt'
  [IO.File]::WriteAllText($certificate, 'fixture root', (New-Object Text.UTF8Encoding($false)))
  $attemptLog = Join-Path $root 'attempts.txt'
  $nodeUnavailable = Join-Path $root 'node-caddy-unavailable.cmd'
  $nodeExecutable = ${currentNode}
  $fixture = @"
@echo off
>> "$attemptLog" echo probe
"$nodeExecutable" --no-warnings -e "process.stderr.write('connect ECONNREFUSED 127.0.0.1:443'); process.exit(1)"
exit /b %ERRORLEVEL%
"@
  [IO.File]::WriteAllText($nodeUnavailable, $fixture, (New-Object Text.UTF8Encoding($false)))

  $directFailure = $null
  try {
    Invoke-MobileAccessHttpsProbe -NodePath $nodeUnavailable -RootCertificatePath $certificate -ServerAddress 'zhixu'
    throw 'The unavailable Caddy probe unexpectedly succeeded.'
  } catch {
    if ($_.Exception.Message -eq 'The unavailable Caddy probe unexpectedly succeeded.') { throw }
    $directFailure = $_
  }
  if ($null -eq $directFailure) { throw 'Unavailable Caddy probe did not throw.' }
  $directMessage = [string]$directFailure.Exception.Message
  if ($directMessage -notmatch 'Node\\.js HTTPS 探测失败' -or $directMessage -notmatch 'ECONNREFUSED 127\\.0\\.0\\.1:443') {
    throw "Node stderr was not converted into the controlled HTTPS probe error: $directMessage"
  }
  if ([string]$directFailure.FullyQualifiedErrorId -match 'NativeCommandError' -or $directMessage -match 'NativeCommandError') {
    throw "Expected a controlled probe failure, received NativeCommandError: $directMessage"
  }
  if ($ErrorActionPreference -ne 'Stop') { throw 'Node probe changed the caller ErrorActionPreference.' }

  # Use a deterministic clock and no-op sleep so the real retry wrapper makes
  # two attempts without making the test wait for its production retry delay.
  $script:clockCalls = 0
  $script:retrySleeps = 0
  $script:clockBase = [DateTime]::UtcNow
  function Get-Date {
    $script:clockCalls++
    if ($script:clockCalls -le 3) { return $script:clockBase }
    return $script:clockBase.AddSeconds(60)
  }
  function Start-Sleep { param([int]$Milliseconds) $script:retrySleeps++ }
  $waitFailure = $null
  try {
    Wait-MobileAccessHttpsReady -NodePath $nodeUnavailable -RootCertificatePath $certificate -ServerAddress 'zhixu' -TimeoutSeconds 1
    throw 'Retry wrapper unexpectedly accepted an unavailable Caddy endpoint.'
  } catch {
    if ($_.Exception.Message -eq 'Retry wrapper unexpectedly accepted an unavailable Caddy endpoint.') { throw }
    $waitFailure = $_
  } finally {
    Remove-Item -LiteralPath Function:\Get-Date -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath Function:\Start-Sleep -Force -ErrorAction SilentlyContinue
  }
  if ($null -eq $waitFailure) { throw 'Retry wrapper did not surface an unavailable endpoint.' }
  $waitMessage = [string]$waitFailure.Exception.Message
  if ($waitMessage -notmatch 'HTTPS 地址 zhixu' -or $waitMessage -notmatch 'Node\\.js HTTPS 探测失败' -or $waitMessage -match 'NativeCommandError') {
    throw "Retry wrapper did not retain the controlled probe error: $waitMessage"
  }
  if ($script:retrySleeps -ne 1) { throw "Retry wrapper did not perform exactly one retry delay: $($script:retrySleeps)" }
  $attempts = if (Test-Path -LiteralPath $attemptLog) { @((Get-Content -LiteralPath $attemptLog)) } else { @() }
  if ($attempts.Count -lt 3) { throw "Expected one direct probe plus at least two retry attempts, got $($attempts.Count)." }
  if ($ErrorActionPreference -ne 'Stop') { throw 'Retry wrapper changed the caller ErrorActionPreference.' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `Windows PowerShell mobile HTTPS Node probe regression failed:\n${result.stderr}\n${result.stdout}`);
});

test("Build-OfflineBundle resolves its default project root after PowerShell 5.1 parameter binding", { skip: !isWindows }, () => {
  const buildScript = powerShellLiteral(path.join(windowsRoot, "Build-OfflineBundle.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-project-root-binding-' + [Guid]::NewGuid().ToString('N'))
$output = Join-Path $root 'untouched-output'
$missingNode = Join-Path $root 'missing-node.zip'
$missingPostgres = Join-Path $root 'missing-postgresql.zip'
$missingCaddy = Join-Path $root 'missing-caddy.exe'
$missingWinSw = Join-Path $root 'missing-winsw.exe'
$knownProjectRoot = ${powerShellLiteral(projectRoot)}

try {
  & ${buildScript} -OutputDirectory $output -NodeArchive $missingNode -PostgreSqlArchive $missingPostgres -CaddyExecutable $missingCaddy -WinSwExecutable $missingWinSw -ReleaseTier Test
  throw 'Default ProjectRoot invocation unexpectedly succeeded.'
} catch {
  if ($_.Exception.Message -eq 'Default ProjectRoot invocation unexpectedly succeeded.') { throw }
  if ($_.Exception.Message -notmatch 'Node.js Windows x64 ZIP') {
    throw "Default ProjectRoot was not resolved from the script directory: $($_.Exception.Message)"
  }
}
if (Test-Path -LiteralPath $output) { throw 'ProjectRoot regression check created the output directory.' }

try {
  & ${buildScript} -ProjectRoot $knownProjectRoot -OutputDirectory $output -NodeArchive $missingNode -PostgreSqlArchive $missingPostgres -CaddyExecutable $missingCaddy -WinSwExecutable $missingWinSw -ReleaseTier Test
  throw 'Valid explicit ProjectRoot invocation unexpectedly succeeded.'
} catch {
  if ($_.Exception.Message -eq 'Valid explicit ProjectRoot invocation unexpectedly succeeded.') { throw }
  if ($_.Exception.Message -notmatch 'Node.js Windows x64 ZIP') {
    throw "Valid explicit ProjectRoot was not accepted: $($_.Exception.Message)"
  }
}
if (Test-Path -LiteralPath $output) { throw 'Valid explicit ProjectRoot check created the output directory.' }

$invalidProjectRoot = Join-Path $root 'missing-project-root'
try {
  & ${buildScript} -ProjectRoot $invalidProjectRoot -OutputDirectory $output -NodeArchive $missingNode -PostgreSqlArchive $missingPostgres -CaddyExecutable $missingCaddy -WinSwExecutable $missingWinSw -ReleaseTier Test
  throw 'Invalid explicit ProjectRoot invocation unexpectedly succeeded.'
} catch {
  if ($_.Exception.Message -eq 'Invalid explicit ProjectRoot invocation unexpectedly succeeded.') { throw }
  if ($_.Exception.Message -notmatch '项目根目录不存在或不可访问' -or $_.Exception.Message -notlike "*$invalidProjectRoot*") {
    throw "Explicit ProjectRoot was not validated before build work: $($_.Exception.Message)"
  }
}
if (Test-Path -LiteralPath $output) { throw 'Invalid explicit ProjectRoot check created the output directory.' }
exit 0
`);

  assert.equal(result.status, 0, `PowerShell 5.1 ProjectRoot binding regression failed:\n${result.stderr}\n${result.stdout}`);
});

test("PostgreSQL runtime extraction allowlists server files and skips EDB GUI deep paths", { skip: !isWindows }, () => {
  const buildScript = powerShellLiteral(path.join(windowsRoot, "Build-OfflineBundle.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${buildScript}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Build-OfflineBundle.ps1 did not parse.' }
$functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Expand-PostgreSqlRuntime' }, $true)
if ($null -eq $functionAst) { throw 'Missing Expand-PostgreSqlRuntime.' }
Invoke-Expression $functionAst.Extent.Text

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Add-ZipFixtureEntry([IO.Compression.ZipArchive]$Zip, [string]$Name, [string]$Value) {
  $entry = $Zip.CreateEntry($Name, [IO.Compression.CompressionLevel]::Fastest)
  $stream = $entry.Open()
  try {
    $writer = New-Object IO.StreamWriter($stream, (New-Object Text.UTF8Encoding($false)))
    try { $writer.Write($Value); $writer.Flush() }
    finally { $writer.Dispose() }
  } finally { $stream.Dispose() }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-postgresql-runtime-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $archive = Join-Path $root 'edb-fixture.zip'
  $zip = [IO.Compression.ZipFile]::Open($archive, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($required in @(
      'bin/initdb.exe', 'bin/postgres.exe', 'bin/pg_ctl.exe', 'bin/pg_isready.exe',
      'bin/psql.exe', 'bin/createdb.exe', 'bin/pg_dump.exe', 'bin/pg_restore.exe',
      'lib/plpgsql.dll', 'share/postgresql.conf.sample', 'share/extension/plpgsql.control'
    )) { Add-ZipFixtureEntry -Zip $zip -Name ('pgsql/' + $required) -Value ('runtime:' + $required) }
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/server_license.txt' -Value 'server license fixture'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/commandlinetools_3rd_party_licenses.txt' -Value 'cli license fixture'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/bin/stackbuilder.exe' -Value 'must not ship'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/bin/wxbase3210u_vc_x64_custom.dll' -Value 'must not ship'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/lib/wxbase32u.lib' -Value 'must not ship'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/StackBuilder/share/i18n/zh_CN/StackBuilder.mo' -Value 'must not ship'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/doc/src/sgml/html/admin.html' -Value 'must not ship'
    Add-ZipFixtureEntry -Zip $zip -Name 'pgsql/include/server/postgres.h' -Value 'must not ship'
    $deepPath = 'pgsql/pgAdmin 4/' + ((1..18 | ForEach-Object { 'react-dependency-segment' }) -join '/') + '/ignored.js'
    if ($deepPath.Length -le 260) { throw 'Deep-path fixture is not long enough to exercise the regression.' }
    Add-ZipFixtureEntry -Zip $zip -Name $deepPath -Value 'must not ship'
  } finally { $zip.Dispose() }

  $destination = Join-Path $root 'runtime'
  Expand-PostgreSqlRuntime -Archive $archive -Destination $destination
  foreach ($required in @(
    'bin\\initdb.exe', 'bin\\postgres.exe', 'bin\\pg_ctl.exe', 'bin\\pg_isready.exe',
    'bin\\psql.exe', 'bin\\createdb.exe', 'bin\\pg_dump.exe', 'bin\\pg_restore.exe',
    'lib\\plpgsql.dll', 'share\\postgresql.conf.sample', 'share\\extension\\plpgsql.control',
    'server_license.txt', 'commandlinetools_3rd_party_licenses.txt'
  )) {
    if (-not (Test-Path -LiteralPath (Join-Path $destination $required) -PathType Leaf)) { throw "Allowlisted PostgreSQL file was not extracted: $required" }
  }
  foreach ($forbidden in @('pgAdmin 4', 'StackBuilder', 'doc', 'include', 'bin\\stackbuilder.exe', 'bin\\wxbase3210u_vc_x64_custom.dll', 'lib\\wxbase32u.lib')) {
    if (Test-Path -LiteralPath (Join-Path $destination $forbidden)) { throw "Forbidden EDB GUI/development content was extracted: $forbidden" }
  }

  $unsafeArchive = Join-Path $root 'unsafe-fixture.zip'
  $unsafeZip = [IO.Compression.ZipFile]::Open($unsafeArchive, [IO.Compression.ZipArchiveMode]::Create)
  try {
    Add-ZipFixtureEntry -Zip $unsafeZip -Name 'pgsql/bin/initdb.exe' -Value 'sentinel'
    Add-ZipFixtureEntry -Zip $unsafeZip -Name 'pgsql/pgAdmin 4/../../escape.txt' -Value 'escape'
  } finally { $unsafeZip.Dispose() }
  $unsafeDestination = Join-Path $root 'unsafe-runtime'
  try {
    Expand-PostgreSqlRuntime -Archive $unsafeArchive -Destination $unsafeDestination
    throw 'Unsafe PostgreSQL ZIP path was accepted.'
  } catch {
    if ($_.Exception.Message -eq 'Unsafe PostgreSQL ZIP path was accepted.' -or $_.Exception.Message -notmatch '不安全的 Windows 路径') { throw }
  }
  if ((Test-Path -LiteralPath $unsafeDestination) -or (Test-Path -LiteralPath (Join-Path $root 'escape.txt'))) { throw 'Rejected traversal fixture wrote files.' }

  $duplicateArchive = Join-Path $root 'duplicate-sentinel.zip'
  $duplicateZip = [IO.Compression.ZipFile]::Open($duplicateArchive, [IO.Compression.ZipArchiveMode]::Create)
  try {
    Add-ZipFixtureEntry -Zip $duplicateZip -Name 'pgsql/bin/initdb.exe' -Value 'one'
    Add-ZipFixtureEntry -Zip $duplicateZip -Name 'other/bin/initdb.exe' -Value 'two'
  } finally { $duplicateZip.Dispose() }
  try {
    Expand-PostgreSqlRuntime -Archive $duplicateArchive -Destination (Join-Path $root 'duplicate-runtime')
    throw 'Duplicate PostgreSQL sentinel was accepted.'
  } catch {
    if ($_.Exception.Message -eq 'Duplicate PostgreSQL sentinel was accepted.' -or $_.Exception.Message -notmatch '唯一定位') { throw }
  }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `PowerShell 5.1 PostgreSQL runtime extraction failed:\n${result.stderr}\n${result.stdout}`);
});

test("WinSW 2.12 is validated from PE version resources without launching the executable", { skip: !isWindows }, () => {
  const buildScript = powerShellLiteral(path.join(windowsRoot, "Build-OfflineBundle.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${buildScript}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Build-OfflineBundle.ps1 did not parse.' }
$functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Assert-WinSwVersion' }, $true)
if ($null -eq $functionAst) { throw 'Missing Assert-WinSwVersion.' }
Invoke-Expression $functionAst.Extent.Text

$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-winsw-version-' + [Guid]::NewGuid().ToString('N'))
$oldMarker = $env:ZHIXU_WINSW_VERSION_TEST_MARKER
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $markerPath = Join-Path $root 'executed.marker'
  $env:ZHIXU_WINSW_VERSION_TEST_MARKER = $markerPath
  $validPath = Join-Path $root 'valid.exe'
  $validSource = @'
using System;
using System.IO;
using System.Reflection;
[assembly: AssemblyVersion("2.12.7.0")]
[assembly: AssemblyFileVersion("2.12.7.0")]
[assembly: AssemblyInformationalVersion("2.12.7+unit.test")]
[assembly: AssemblyProduct("Windows Service Wrapper")]
namespace WinSwVersionValid {
  public static class Program {
    public static int Main(string[] args) {
      File.WriteAllText(Environment.GetEnvironmentVariable("ZHIXU_WINSW_VERSION_TEST_MARKER"), "executed");
      return 91;
    }
  }
}
'@
  Add-Type -TypeDefinition $validSource -Language CSharp -OutputAssembly $validPath -OutputType ConsoleApplication
  Assert-WinSwVersion -Executable $validPath
  if (Test-Path -LiteralPath $markerPath) { throw 'WinSW version validation executed the candidate binary.' }

  $wrongMinorPath = Join-Path $root 'wrong-minor.exe'
  $wrongMinorSource = @'
using System;
using System.Reflection;
[assembly: AssemblyVersion("2.13.0.0")]
[assembly: AssemblyFileVersion("2.13.0.0")]
[assembly: AssemblyInformationalVersion("2.13.0")]
[assembly: AssemblyProduct("Windows Service Wrapper")]
namespace WinSwVersionWrongMinor { public static class Program { public static int Main(string[] args) { return 0; } } }
'@
  Add-Type -TypeDefinition $wrongMinorSource -Language CSharp -OutputAssembly $wrongMinorPath -OutputType ConsoleApplication
  try {
    Assert-WinSwVersion -Executable $wrongMinorPath
    throw 'WinSW 2.13 fixture was accepted.'
  } catch {
    if ($_.Exception.Message -eq 'WinSW 2.13 fixture was accepted.') { throw }
  }

  $inconsistentPath = Join-Path $root 'inconsistent.exe'
  $inconsistentSource = @'
using System;
using System.Reflection;
[assembly: AssemblyVersion("2.12.3.0")]
[assembly: AssemblyFileVersion("2.12.3.0")]
[assembly: AssemblyInformationalVersion("2.13.0")]
[assembly: AssemblyProduct("Windows Service Wrapper")]
namespace WinSwVersionInconsistent { public static class Program { public static int Main(string[] args) { return 0; } } }
'@
  Add-Type -TypeDefinition $inconsistentSource -Language CSharp -OutputAssembly $inconsistentPath -OutputType ConsoleApplication
  try {
    Assert-WinSwVersion -Executable $inconsistentPath
    throw 'Inconsistent WinSW PE version resources were accepted.'
  } catch {
    if ($_.Exception.Message -eq 'Inconsistent WinSW PE version resources were accepted.') { throw }
  }
} finally {
  $env:ZHIXU_WINSW_VERSION_TEST_MARKER = $oldMarker
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `WinSW PE version validation failed:\n${result.stderr}\n${result.stdout}`);
});

test("backup manifest HMAC is stable across Windows cultures, JSON round-trips, and detects tampering", { skip: !isWindows }, () => {
  const common = powerShellLiteral(path.join(windowsRoot, "lib", "Common.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
. ${common}
$key = 'unit-test-key-do-not-use'
$manifest = [ordered]@{
  product = 'ZhiXuSystem'
  formatVersion = 2
  applicationVersion = '1.0.0'
  payloadManifestSha256 = ('a' * 64)
  postgresMajor = '17'
  encryptionKeyFingerprint = ('b' * 64)
  databaseSha256 = ('c' * 64)
  files = @(
    [ordered]@{ path = 'attachments/İ.txt'; sha256 = ('d' * 64) },
    [ordered]@{ path = 'attachments/I.txt'; sha256 = ('e' * 64) },
    [ordered]@{ path = 'attachments/ä.txt'; sha256 = ('f' * 64) }
  )
}
$hashes = New-Object System.Collections.Generic.List[string]
foreach ($cultureName in @('en-US', 'zh-CN', 'tr-TR', 'sv-SE')) {
  $culture = [Globalization.CultureInfo]::GetCultureInfo($cultureName)
  [Threading.Thread]::CurrentThread.CurrentCulture = $culture
  [Threading.Thread]::CurrentThread.CurrentUICulture = $culture
  $hashes.Add((Get-BackupManifestHmac -Key $key -Manifest $manifest))
}
if (@($hashes | Select-Object -Unique).Count -ne 1) { [Console]::Error.WriteLine('HMAC changed with CurrentCulture.'); exit 2 }
$roundTrip = ($manifest | ConvertTo-Json -Depth 8) | ConvertFrom-Json
$roundHash = Get-BackupManifestHmac -Key $key -Manifest $roundTrip
if ($roundHash -ne $hashes[0]) { [Console]::Error.WriteLine('HMAC changed after JSON round-trip.'); exit 3 }
$roundTrip.files[0].sha256 = ('0' * 64)
if ((Get-BackupManifestHmac -Key $key -Manifest $roundTrip) -eq $roundHash) { [Console]::Error.WriteLine('HMAC did not detect manifest tampering.'); exit 4 }
exit 0
`);

  assert.equal(result.status, 0, `PowerShell 5.1 HMAC test failed:\n${result.stderr}\n${result.stdout}`);
});

test("atomic JSON and desktop shortcut replacement works on Windows PowerShell 5.1", { skip: !isWindows }, () => {
  const common = powerShellLiteral(path.join(windowsRoot, "lib", "Common.ps1"));
  const installScript = powerShellLiteral(path.join(windowsRoot, "Install-System.ps1"));
  const manageScript = powerShellLiteral(path.join(windowsRoot, "Manage-System.ps1"));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
. ${common}
# Isolate File.Replace behavior from elevated production ACL operations while executing the real writer.
function Set-RestrictedAcl { param([string]$Path) }
$root = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-atomic-smoke-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $statePath = Join-Path $root 'install-state.json'
  Write-JsonAtomic -Path $statePath -Value ([ordered]@{ phase = 'first'; revision = 1 })
  Write-JsonAtomic -Path $statePath -Value ([ordered]@{ phase = 'second'; revision = 2 })
  $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$state.phase -ne 'second' -or [int]$state.revision -ne 2) { throw 'Write-JsonAtomic repeated replacement did not persist the second value.' }
  if (Get-ChildItem -LiteralPath $root -Filter '*.replace-backup' -Force | Select-Object -First 1) { throw 'Write-JsonAtomic left a replacement backup behind.' }

  $tokens = $null
  $errors = $null
  $commonAst = [Management.Automation.Language.Parser]::ParseFile(${common}, [ref]$tokens, [ref]$errors)
  $jsonWriterAst = $commonAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Write-JsonAtomic' }, $true)
  if ($null -eq $jsonWriterAst -or -not $jsonWriterAst.Extent.Text.Contains('[IO.FileOptions]::WriteThrough') -or -not $jsonWriterAst.Extent.Text.Contains('.Flush($true)')) { throw 'Write-JsonAtomic lost its durable WriteThrough/Flush(true) contract.' }
  if ($jsonWriterAst.Extent.Text.Contains('[IO.File]::Replace($temporary, $Path, $null')) { throw 'Write-JsonAtomic passed a null File.Replace backup path.' }

  $tokens = $null
  $errors = $null
  $manageAst = [Management.Automation.Language.Parser]::ParseFile(${manageScript}, [ref]$tokens, [ref]$errors)
  foreach ($name in @('Flush-FileDurable', 'Compress-Directory')) {
    $functionAst = $manageAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if ($null -eq $functionAst) { throw "Missing durable archive helper: $name" }
    Invoke-Expression $functionAst.Extent.Text
  }
  $compressAst = $manageAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Compress-Directory' }, $true)
  if ($compressAst.Extent.Text -notmatch 'OpenRead' -or $compressAst.Extent.Text -notmatch 'Flush-FileDurable') { throw 'Compress-Directory lost ZIP validation or durable flush.' }
  $manageSource = Get-Content -LiteralPath ${manageScript} -Raw -Encoding UTF8
  if ([regex]::Matches($manageSource, [regex]::Escape('Flush-FileDurable -Path $target')).Count -lt 2) { throw 'Final business/recovery archives are not durably flushed after their final move.' }
  $zipSource = Join-Path $root 'zip-source'
  New-Item -ItemType Directory -Path $zipSource | Out-Null
  [IO.File]::WriteAllText((Join-Path $zipSource 'probe.txt'), ('durable-archive-' * 1024), (New-Object Text.UTF8Encoding($false)))
  $stagedZip = Join-Path $root 'staged.zip'
  $finalZip = Join-Path $root 'final.zip'
  Compress-Directory -Source $zipSource -Destination $stagedZip
  Move-Item -LiteralPath $stagedZip -Destination $finalZip
  Flush-FileDurable -Path $finalZip
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($finalZip)
  try { if ($zip.Entries.Count -ne 1 -or [string]$zip.Entries[0].FullName -ne 'probe.txt') { throw 'Durably flushed ZIP did not reopen with the expected entry.' } }
  finally { $zip.Dispose() }

  $desktop = Join-Path $root 'desktop'
  $toolsOne = Join-Path $root 'tools-one'
  $toolsTwo = Join-Path $root 'tools-two'
  New-Item -ItemType Directory -Path $desktop, $toolsOne, $toolsTwo | Out-Null
  [IO.File]::WriteAllBytes((Join-Path $toolsOne 'Manage-System.exe'), [byte[]](0))
  [IO.File]::WriteAllBytes((Join-Path $toolsTwo 'Manage-System.exe'), [byte[]](0))

  $nativePolicyAst = $manageAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-NativeLauncherPolicy' }, $true)
  if ($null -eq $nativePolicyAst) { throw 'Missing native-launcher policy helper.' }
  Invoke-Expression $nativePolicyAst.Extent.Text

  foreach ($definitionSpec in @(
    @(${installScript}, 'Set-InitialManagementShortcut'),
    @(${manageScript}, 'Set-ManagementShortcut')
  )) {
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile([string]$definitionSpec[0], [ref]$tokens, [ref]$errors)
    if (@($errors).Count -ne 0) { throw "Shortcut source did not parse: $($definitionSpec[0])" }
    $name = [string]$definitionSpec[1]
    $functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if ($null -eq $functionAst) { throw "Missing shortcut helper: $name" }
    $desktopLiteral = "'" + $desktop.Replace("'", "''") + "'"
    $definition = $functionAst.Extent.Text.Replace("[Environment]::GetFolderPath('CommonDesktopDirectory')", $desktopLiteral)
    Invoke-Expression $definition
  }

  Set-InitialManagementShortcut -Entry (Join-Path $toolsOne 'Manage-System.exe') -WorkingDirectory $toolsOne
  Set-InitialManagementShortcut -Entry (Join-Path $toolsTwo 'Manage-System.exe') -WorkingDirectory $toolsTwo
  Set-ManagementShortcut -ToolsPath $toolsOne -SignaturePolicy 'authenticode-required'
  Set-ManagementShortcut -ToolsPath $toolsTwo -SignaturePolicy 'authenticode-required'
  $shortcutPath = Join-Path $desktop '智序系统运维中心.lnk'
  $shell = New-Object -ComObject WScript.Shell
  try {
    $shortcut = $shell.CreateShortcut($shortcutPath)
    if (-not ([IO.Path]::GetFullPath([string]$shortcut.TargetPath)).Equals([IO.Path]::GetFullPath((Join-Path $toolsTwo 'Manage-System.exe')), [StringComparison]::OrdinalIgnoreCase)) { throw 'Repeated shortcut replacement retained the old target.' }
    if (-not ([IO.Path]::GetFullPath([string]$shortcut.WorkingDirectory)).Equals([IO.Path]::GetFullPath($toolsTwo), [StringComparison]::OrdinalIgnoreCase)) { throw 'Repeated shortcut replacement retained the old working directory.' }
  } finally {
    if ($shortcut) { [Runtime.InteropServices.Marshal]::ReleaseComObject($shortcut) | Out-Null; $shortcut = $null }
    if ($shell) { [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null; $shell = $null }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
  }
  if (Get-ChildItem -LiteralPath $desktop -Filter '*.replace-backup' -Force | Select-Object -First 1) { throw 'Shortcut replacement left a backup behind.' }
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `PowerShell 5.1 atomic replacement test failed:\n${result.stderr}\n${result.stdout}`);
});

test("the actual Formal and Internal native launchers compile and pass import, sidecar, and hash-binding audits", { skip: !hasVisualCpp, timeout: 180_000 }, () => {
  const buildScript = path.join(windowsRoot, "Build-OfflineBundle.ps1");
  const windowsRootExpression = powerShellLiteral(powerShellLiteral(windowsRoot));
  const result = runWindowsPowerShell(`
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${powerShellLiteral(buildScript)}, [ref]$tokens, [ref]$errors)
if (@($errors).Count -ne 0) { throw 'Build-OfflineBundle.ps1 did not parse.' }
$functionNames = @(
  'ConvertTo-NativeString',
  'ConvertTo-NativeByteList',
  'Get-VcVars64Path',
  'Invoke-VcCommand',
  'Assert-NativeLauncherImports',
  'Test-NativeLauncherSidecarResistance',
  'New-TrustedLauncher'
)
foreach ($name in $functionNames) {
  $functionAst = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if ($null -eq $functionAst) { throw "Missing build helper: $name" }
  $definition = $functionAst.Extent.Text
  if ($name -eq 'New-TrustedLauncher') { $definition = $definition.Replace('$PSScriptRoot', ${windowsRootExpression}) }
  Invoke-Expression $definition
}
$smokeRoot = Join-Path ([IO.Path]::GetTempPath()) ('zhixu-native-smoke-' + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path (Join-Path $smokeRoot 'lib') -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $smokeRoot 'Smoke.ps1'), ('exit 0' + [Environment]::NewLine), (New-Object Text.UTF8Encoding($true)))
  [IO.File]::WriteAllText((Join-Path $smokeRoot 'lib\\Common.ps1'), ('Set-StrictMode -Version Latest' + [Environment]::NewLine), (New-Object Text.UTF8Encoding($true)))
  $launcher = New-TrustedLauncher -Root $smokeRoot -OutputRelativePath 'Smoke.exe' -ScriptRelativePath 'Smoke.ps1' -BoundRelativePaths @('Smoke.ps1', 'lib\\Common.ps1') -PublisherSha256 ('0' * 64) -Label 'ZhiXu native smoke test' -RequireAdministrator $false
  if (-not (Test-Path -LiteralPath $launcher -PathType Leaf) -or (Get-Item -LiteralPath $launcher).Length -lt 8192) { throw 'Native launcher smoke output is missing.' }

  $internalScript = @'
param([switch]$AllowInternalPackage)
if (-not $AllowInternalPackage) { exit 11 }
if ($env:ZHIXU_LAUNCHER_POLICY -cne 'hash-pinned-unsigned-internal') { exit 12 }
exit 0
'@
  [IO.File]::WriteAllText((Join-Path $smokeRoot 'Internal.ps1'), $internalScript, (New-Object Text.UTF8Encoding($true)))
  [IO.File]::WriteAllText((Join-Path $smokeRoot 'launcher-policy.txt'), 'hash-pinned-unsigned-internal', (New-Object Text.UTF8Encoding($false)))
  $internal = New-TrustedLauncher -Root $smokeRoot -OutputRelativePath 'Internal.exe' -ScriptRelativePath 'Internal.ps1' -BoundRelativePaths @('Internal.ps1', 'launcher-policy.txt') -PublisherSha256 ('0' * 64) -Label 'ZhiXu unsigned internal smoke test' -RequireAdministrator $false -RequireAuthenticodeSelf $false -LauncherPolicy 'hash-pinned-unsigned-internal' -FixedArguments @('-AllowInternalPackage')
  $adminInternal = New-TrustedLauncher -Root $smokeRoot -OutputRelativePath 'Admin-Internal.exe' -ScriptRelativePath 'Internal.ps1' -BoundRelativePaths @('Internal.ps1', 'launcher-policy.txt') -PublisherSha256 ('0' * 64) -Label 'ZhiXu unsigned internal admin manifest smoke test' -RequireAdministrator $true -RequireAuthenticodeSelf $false -LauncherPolicy 'hash-pinned-unsigned-internal' -FixedArguments @('-AllowInternalPackage')
  if (-not (Test-Path -LiteralPath $adminInternal -PathType Leaf)) { throw 'Internal requireAdministrator launcher did not compile.' }
  $oldNoUi = $env:ZHIXU_LAUNCHER_AUDIT_NO_UI
  try {
    $env:ZHIXU_LAUNCHER_AUDIT_NO_UI = '1'
    $process = Start-Process -FilePath $internal -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Internal fixed-policy launcher failed with exit code $($process.ExitCode)." }
    [IO.File]::AppendAllText((Join-Path $smokeRoot 'Internal.ps1'), '# tampered', (New-Object Text.UTF8Encoding($false)))
    $tampered = Start-Process -FilePath $internal -Wait -PassThru
    if ($tampered.ExitCode -ne 1) { throw "Internal launcher did not fail closed after script tampering (exit $($tampered.ExitCode))." }
  } finally { $env:ZHIXU_LAUNCHER_AUDIT_NO_UI = $oldNoUi }
} finally {
  if (Test-Path -LiteralPath $smokeRoot) { Remove-Item -LiteralPath $smokeRoot -Recurse -Force }
}
exit 0
`);

  assert.equal(result.status, 0, `Native launcher helper failed:\n${result.stderr}\n${result.stdout}`);
});
