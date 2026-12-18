import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

function functionBody(script, name) {
  const start = script.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `missing PowerShell function ${name}`);
  const next = script.indexOf("\nfunction ", start + 10);
  return script.slice(start, next === -1 ? script.length : next);
}

function assertBefore(text, first, second, message) {
  const firstIndex = text.indexOf(first);
  const secondIndex = text.indexOf(second);
  assert.notEqual(firstIndex, -1, `missing first marker: ${first}`);
  assert.notEqual(secondIndex, -1, `missing second marker: ${second}`);
  assert.ok(firstIndex < secondIndex, message ?? `${first} must occur before ${second}`);
}

test("delivery PowerShell scripts retain a UTF-8 BOM for Windows PowerShell 5.1", async () => {
  const paths = [
    "deploy/windows/Build-OfflineBundle.ps1",
    "deploy/windows/Install-System.ps1",
    "deploy/windows/Manage-System.ps1",
    "deploy/windows/lib/Common.ps1",
  ];

  for (const path of paths) {
    const bytes = await readFile(new URL(path, root));
    assert.ok(bytes.length >= 3, path + " must not be empty");
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf],
      path + " must start with the UTF-8 BOM required by Windows PowerShell 5.1");
  }
});

test("customer delivery bundle includes the versioned end-user guide", async () => {
  const build = await source("deploy/windows/Build-OfflineBundle.ps1");
  const guide = await source("docs/user-guide.md");

  assert.match(build, /docs\\user-guide\.md/);
  assert.match(build, /智序企业管理系统-使用说明书\.txt/);
  assert.match(guide, /客户档案与组织归属/);
  assert.match(guide, /归属订单/);
  assert.match(guide, /正式交付包默认保持空白/);
});

test("server IP pinning requires router reservation and has a DHCP rollback guard", async () => {
  const manage = await source("deploy/windows/Manage-System.ps1");
  const pin = functionBody(manage, "Fix-ServerIpv4");
  const restore = functionBody(manage, "Restore-ServerDhcp");
  const scheduleRollback = functionBody(manage, "New-NetworkRollbackTask");

  assert.match(manage, /'FixServerIp', 'RestoreDhcp'/);
  assert.match(pin, /RESERVE \{0\}/,
    "the administrator must explicitly confirm that the router has reserved/excluded the address");
  assert.match(pin, /New-NetworkRollbackTask \$rollbackToken/);
  assert.match(pin, /Invoke-WithSystemOperationLock[\s\S]*New-NetworkRollbackTask[\s\S]*Invoke-WithSystemOperationLock[\s\S]*Confirm-NetworkRollbackKept/,
    "the operation lock must cover the mutation and the final keep action, but not the 3-minute confirmation wait");
  assert.match(pin, /source=static/);
  assert.match(pin, /store=persistent/);
  assert.match(pin, /Confirm-NetworkRollbackKept \$rollbackToken/);
  assert.match(pin, /Wait-ForStaticIpv4Readback/,
    "the address must reach Preferred/manual state before the administrator is asked to retain it");
  assert.match(pin, /Set-DnsClientServerAddress/,
    "the existing DNS list must be retained without overwriting DNS registration policy");
  assert.doesNotMatch(pin, /Refresh-ClientPackHostnameMapping/,
    "pinning the current lease must not make unrelated hosts or employee-package mutations");
  assert.match(scheduleRollback, /-Action RestoreDhcp/);
  assert.match(scheduleRollback, /-UserId 'SYSTEM'/);
  assert.match(scheduleRollback, /AddMinutes\(3\)/);
  assert.match(scheduleRollback, /\$PSScriptRoot/,
    "the rollback task must use the currently executing, upgrade-safe tools directory");
  assert.match(scheduleRollback, /Actions[\s\S]*Principal[\s\S]*StartWhenAvailable/,
    "the newly registered rollback task must be read back and validated before any network mutation");
  assert.match(restore, /source=dhcp/);
  assert.match(restore, /ExpectedRollbackToken/);
  assert.match(restore, /interfaceGuid/,
    "rollback must identify both the adapter GUID and MAC instead of a reusable interface index");
  assert.match(restore, /ipconfig[\s\S]*\/renew[\s\S]*adapter\[0\]\.Name/,
    "rollback must renew only the validated server adapter, not every VPN or virtual adapter");
  assert.match(restore, /keepConfirmed/,
    "a running scheduled task must not undo an IP setting after the admin has retained it");
  assert.doesNotMatch(pin, /New-NetIPAddress/,
    "converting a currently leased address with New-NetIPAddress is not deterministic");
  assert.doesNotMatch(manage, /'FixServerIp' \{ Invoke-ManagedOperation/,
    "the scheduled rollback must not be blocked while the interactive KEEP prompt is open");
  assert.match(manage, /\$isScheduledNetworkRollback[\s\S]*Assert-NetworkRollbackInstallation[\s\S]*Restore-ServerDhcp/,
    "the emergency rollback must bypass unrelated business-operation locks while still validating the sealed installation");
});

test("formal Windows bundles have a signed, timestamped bootstrap trust boundary", async () => {
  const [build, launcher] = await Promise.all([
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/bootstrap/TrustedLauncher.cpp"),
  ]);

  assert.match(build, /\[string\]\$ReleaseTier = 'Formal'/);
  assert.match(build, /ReleaseTier -eq 'Formal'.*TimestampServer/s);
  assert.match(build, /TimeStamperCertificate/);
  assert.match(build, /bootstrap\\TrustedLauncher\.cpp/);
  assert.match(build, /cl\.exe[^\r\n]+\/MT[^\r\n]+\/guard:cf/);
  assert.match(build, /Assert-NativeLauncherImports/);
  assert.match(build, /Test-NativeLauncherSidecarResistance/);
  assert.match(build, /launcher-audit\.manifest[\s\S]+asInvoker/);
  assert.match(build, /New-TrustedLauncher[\s\S]*Install-System\.exe/);
  assert.match(build, /New-TrustedLauncher[\s\S]*Manage-System\.exe/);
  assert.match(build, /launcher-policy\.txt/);
  assert.match(build, /Remove-Item[\s\S]*Install-System\.cmd/);
  assert.match(build, /Caddy（要求 2\.10\+/);
  assert.match(build, /--config[\s\S]*validate|validate[\s\S]*--config/);
  assert.match(build, /function Assert-WinSwVersion[\s\S]*FileVersionInfo[\s\S]*FileMajorPart[\s\S]*ProductMajorPart/);
  assert.match(build, /Assert-WinSwVersion -Executable \$winswRuntimeExecutable/);
  assert.doesNotMatch(build, /Assert-Version -Executable \$winswRuntimeExecutable[\s\S]*@\('version'\)/,
    "WinSW version detection must not launch an unconfigured service wrapper");

  assertBefore(launcher, "SetDefaultDllDirectories", "LoadApis(api)",
    "System32-only DLL search must be active before security libraries load");
  assert.match(launcher, /LoadLibraryExW\(path, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32\)/);
  assert.match(launcher, /WinVerifyTrust/);
  assert.match(launcher, /kPublisherSha256/);
  assert.match(launcher, /FILE_FLAG_OPEN_REPARSE_POINT/);
  assert.match(launcher, /FILE_SHARE_READ/,
    "the launcher must keep non-write/non-delete handles until PowerShell exits");
  assert.match(launcher, /kBoundFilePreparationAttempts = 20/,
    "brief endpoint-protection sharing races must be retried without weakening hash checks");
  assert.match(launcher, /while \(locks\.size\(\) > rootLockCount\)[\s\S]*Sleep\(250\)/,
    "a failed attempt must release only transient source locks before retrying");
  assert.match(launcher, /OpenLockedDirectory\(root\)[\s\S]*CanonicalDosPath\(finalRoot\)/,
    "a non-admin employee launcher must lock its readable client-access root without requiring access to the protected product parent");
  assert.match(launcher, /static bool LockRelativeDirectories[\s\S]*IsUnderRoot\(finalDirectory, finalRoot\)/,
    "all bound child directories must still be locked and resolved beneath the final launcher root");
  assert.match(launcher, /OpenLockedSource[\s\S]*LockRelativeDirectories\(canonicalRoot, finalRoot, relative, locks\)/,
    "every bound source must take the locked relative-directory path");
  assert.doesNotMatch(launcher, /LockPathComponents/,
    "a client launcher must not enumerate sealed ancestor directories just to launch its bound files");
  assert.match(launcher, /WaitForSingleObject\(process\.hProcess, INFINITE\)/);
  assert.doesNotMatch(launcher, /GetTempPathW|NewStageDirectory/,
    "elevated launchers must execute the verified locked source, not a user TEMP copy");
});

test("internal Windows bundles are a distinct hash-pinned unsigned EXE tier", async () => {
  const [build, launcher, install] = await Promise.all([
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/bootstrap/TrustedLauncher.cpp"),
    source("deploy/windows/Install-System.ps1"),
  ]);
  const nativeBuilder = functionBody(build, "New-TrustedLauncher");

  assert.match(build, /ValidateSet\('Test', 'Internal', 'Formal'\)/);
  assert.match(build, /\$ReleaseTier -in @\('Formal', 'Internal'\)/,
    "Internal dependencies must require independently supplied hashes");
  assert.match(build, /ReleaseTier -eq 'Internal'[\s\S]*不接受发布证书或时间戳参数/);
  assert.match(build, /\$internalPolicy = 'hash-pinned-unsigned-internal'/);
  assert.match(build, /signaturePolicy = .*ReleaseTier -eq 'Internal'.*'hash-pinned-unsigned-internal'/);
  for (const executable of [
    "Install-System.exe",
    "Manage-System.exe",
    "Maintenance-Broker.exe",
    "Install-Client.exe",
    "Remove-Client.exe",
  ]) {
    assert.match(build, new RegExp(`New-TrustedLauncher[\\s\\S]*?${executable.replace(".", "\\.")}`));
  }
  assert.match(build, /Install-System\.exe'[\s\S]*?-RequireAuthenticodeSelf \$false[\s\S]*?-FixedArguments @\('-AllowInternalPackage'\)/);
  assert.match(build, /Manage-System\.exe'[\s\S]*?-RequireAuthenticodeSelf \$false[\s\S]*?-FixedArguments @\('-AllowInternalPackage'\)/);
  assert.match(build, /Maintenance-Broker\.exe'[\s\S]*?-RequireAuthenticodeSelf \$false[\s\S]*?-LauncherPolicy \$internalPolicy\)/);
  assert.match(build, /Install-Client\.exe'[\s\S]*?-FixedArguments @\('-AllowInternalPackage'\)/);
  assert.match(build, /Remove-Client\.exe'[\s\S]*?-FixedArguments @\('-AllowInternalPackage'\)/);
  assert.match(build, /payload\\checksums\.sha256/);
  assert.match(build, /launcher-policy\.txt/);
  assert.match(build, /foreach \(\$cmd in @\('Install-System\.cmd', 'Manage-System\.cmd', 'client\\安装员工访问\.cmd', 'client\\移除员工访问\.cmd'\)\)/);

  assert.match(nativeBuilder, /LauncherPolicy -eq 'authenticode-required'\) -ne \$RequireAuthenticodeSelf/);
  assert.match(nativeBuilder, /\^-\[A-Za-z\]\[A-Za-z0-9\]\{0,63\}\$/);
  assert.match(launcher, /#define ZHIXU_REQUIRE_AUTHENTICODE_SELF __REQUIRE_AUTHENTICODE_SELF__/);
  assert.match(launcher, /#if ZHIXU_REQUIRE_AUTHENTICODE_SELF[\s\S]*if \(!VerifySelf/,
    "Formal self-verification must remain fail-closed and may only be disabled at compile time");
  assertBefore(launcher, "if (*kFixedArguments)", "const wchar_t* tail = commandLineTail",
    "compile-time fixed switches must precede caller-controlled arguments");
  assert.match(launcher, /SetEnvironmentVariableW\(L"ZHIXU_LAUNCHER_POLICY", kLauncherPolicy\)/);
  assert.match(launcher, /SetDefaultDllDirectories\(LOAD_LIBRARY_SEARCH_SYSTEM32\)/);
  assert.match(launcher, /FILE_FLAG_OPEN_REPARSE_POINT/);
  assert.match(launcher, /HashFileHandle/);
  assert.match(install, /Start-Process -FilePath \(Join-Path \$paths\.Tools 'Manage-System\.exe'\)[\s\S]*?-Wait -PassThru/,
    "the GUI recovery launcher must be awaited before the installer marks itself complete");
  assert.match(install, /-Action ExportRecovery -InstallRoot "' \+ \$InstallRoot \+ '" -NonInteractive -InternalLockHeld/,
    "recovery export must receive its complete non-interactive argument set");
});

test("internal bundles can refresh only the standalone application without repacking runtimes", async () => {
  const build = await source("deploy/windows/Build-OfflineBundle.ps1");
  const refresh = functionBody(build, "Invoke-RefreshApplicationOnly");
  const stage = functionBody(build, "New-RefreshApplicationStage");

  assert.match(build, /\[switch\]\$RefreshApplicationOnly/);
  assert.match(build, /if \(\$RefreshApplicationOnly\)[\s\S]*ReleaseTier -ne 'Internal'[\s\S]*RecoveryBridge[\s\S]*互斥/);
  assert.match(build, /RefreshApplicationOnly 不接受 runtime 输入/);
  assertBefore(build, "if ($RefreshApplicationOnly)", "Assert-File $NodeArchive",
    "application refresh must return before dependency validation and snapshots");

  assert.doesNotMatch(refresh, /Expand-Runtime|Expand-PostgreSqlRuntime|Assert-WinSwVersion|Assert-CaddyRequestBodySupport/);
  assert.match(refresh, /源码目录与交付包目录彼此独立/);
  assert.match(stage, /APP_ENV = 'production'[\s\S]*DEMO_MODE = 'false'[\s\S]*npm\.cmd[\s\S]*@\('run', 'build'\)/);
  assert.match(stage, /\.next\\standalone\\server\.js|standalone 'server\.js'/);
  assert.match(stage, /drizzle-postgres\\meta\\_journal\.json/);
  assert.match(stage, /\.next\\static/);
  assert.match(stage, /\.env/);
  assert.match(stage, /Assert-NoReparseTree -Path \$StagePath/);
  assert.doesNotMatch(refresh, /\[IO\.Path\]::GetTempPath\(\)/,
    "application staging and rollback must remain beside the bundle on the same volume");

  assertBefore(refresh, "完整验证待刷新的 Internal 离线交付包", "New-RefreshApplicationStage",
    "the original bundle must be fully verified before npm build");
  assertBefore(refresh, "ExpectedCatalogSha256 $original.CatalogSha256", "[IO.Directory]::Move($application, $rollbackApp)",
    "the original catalog anchor must be rechecked immediately before mutation");
  assert.match(refresh, /\[IO\.Directory\]::Move\(\$application, \$rollbackApp\)[\s\S]*\[IO\.Directory\]::Move\(\$stage, \$application\)/,
    "the complete app tree must be swapped instead of overlaid");
  assert.doesNotMatch(refresh, /Copy-(?:DirectoryContents|Item)[^\r\n]*Destination \$application/,
    "an overlay copy could retain stale Next.js hashed chunks");

  assert.equal((refresh.match(/New-TrustedLauncher/g) ?? []).length, 1);
  assert.match(refresh, /New-TrustedLauncher[\s\S]*ScriptRelativePath 'Install-System\.ps1'[\s\S]*payload\\checksums\.sha256/);
  assert.doesNotMatch(refresh, /OutputRelativePath '(?:Manage-System|Maintenance-Broker|Install-Client|Remove-Client)\.exe'/);
  assert.match(refresh, /\[IO\.File\]::Replace\(\$temporaryLauncher, \(Join-Path \$bundle 'Install-System\.exe'\)/);
  assert.match(refresh, /Write-PayloadChecksums[\s\S]*Write-ReleaseFileChecksums[\s\S]*Write-ReleaseCatalog/);
  assert.match(build, /function Write-PayloadChecksums[\s\S]*DestinationPath/);
  assert.match(build, /function Write-ReleaseFileChecksums[\s\S]*DestinationPath/);
  assert.match(build, /function Write-ReleaseCatalog[\s\S]*DestinationPath/);

  assert.match(refresh, /runtimeBefore[\s\S]*runtimeAfterManifest[\s\S]*runtimeFinal/);
  assert.match(refresh, /dependencyHashesBefore[\s\S]*dependencyHashes[\s\S]*runtime 依赖哈希/);
  assert.match(refresh, /Assert-RefreshImmutableFiles/,
    "every non-app, non-manifest delivery file must retain its original SHA-256");
  assertBefore(refresh, "Write-ReleaseCatalog", "$final = Assert-RefreshApplicationSourcePackage",
    "the refreshed catalog must be fully verified before transaction cleanup");
  assert.match(refresh, /catch \{[\s\S]*Remove-Item -LiteralPath \$application[\s\S]*Directory\]::Move\(\$rollbackApp, \$application\)[\s\S]*ExpectedCatalogSha256 \$original\.CatalogSha256/,
    "a failed refresh must restore and reverify the original package");
  assertBefore(refresh, "$final = Assert-RefreshApplicationSourcePackage", "Remove-Item -LiteralPath $rollback -Recurse",
    "rollback material must remain available until final verification succeeds");
});

test("internal bundles can transactionally refresh only operational scripts and bound launchers", async () => {
  const build = await source("deploy/windows/Build-OfflineBundle.ps1");
  const refresh = functionBody(build, "Invoke-RefreshOperationsOnly");
  const stage = functionBody(build, "New-RefreshOperationsStage");
  const immutable = functionBody(build, "Get-RefreshOperationsImmutableFileHashes");

  assert.match(build, /\[switch\]\$RefreshOperationsOnly/);
  assert.match(build, /if \(\$RefreshOperationsOnly\)[\s\S]*ReleaseTier -ne 'Internal'[\s\S]*RefreshApplicationOnly\/RecoveryBridge[\s\S]*互斥/);
  assert.match(build, /RefreshOperationsOnly 不接受 runtime 输入/);
  assertBefore(build, "if ($RefreshOperationsOnly)", "Assert-File $NodeArchive",
    "operations refresh must return before dependency validation and snapshots");

  assert.doesNotMatch(refresh, /npm\.cmd|Write-PayloadChecksums|Expand-Runtime|Expand-PostgreSqlRuntime/);
  assert.match(refresh, /源码目录与交付包目录彼此独立/);
  assert.match(refresh, /operations-refresh-stage/);
  assert.match(refresh, /GetPathRoot\(\$stage\)[\s\S]*GetPathRoot\(\$bundle\)/,
    "staging must remain on the package volume");
  assert.match(stage, /deploy\\windows\\Manage-System\.ps1/);
  assert.match(stage, /deploy\\windows\\lib\\Common\.ps1/);
  assert.match(stage, /deploy\\windows\\lib\\HostsMapping\.ps1/);
  assert.match(stage, /deploy\\windows\\client\\Install-Client\.ps1/);
  assert.match(stage, /deploy\\windows\\client\\Remove-Client\.ps1/);
  assert.match(stage, /Assert-NoReparsePath -Path \$sourceFile -RequireLeaf/);
  assert.equal((stage.match(/New-TrustedLauncher/g) ?? []).length, 5);
  assert.match(stage, /OutputRelativePath 'Install-System\.exe'/);
  assert.match(stage, /OutputRelativePath 'Manage-System\.exe'/);
  assert.match(stage, /OutputRelativePath 'Maintenance-Broker\.exe'/);
  assert.match(stage, /OutputRelativePath 'Install-Client\.exe'[\s\S]*BoundRelativePaths @\([\s\S]*'Install-Client\.ps1', 'Remove-Client\.ps1', 'HostsMapping\.ps1', 'launcher-policy\.txt'[\s\S]*StageRelativePaths @\('root\.crt', 'root\.crt\.sha256', 'server-address\.txt', 'hostname-mapping\.json', 'signature-policy\.txt'\)[\s\S]*FixedArguments @\('-AllowInternalPackage'\)/,
    "operations refresh must rebuild the client installer with the complete internal binding and fixed policy argument");
  assert.match(stage, /OutputRelativePath 'Remove-Client\.exe'[\s\S]*BoundRelativePaths @\([\s\S]*'Install-Client\.ps1', 'Remove-Client\.ps1', 'HostsMapping\.ps1', 'launcher-policy\.txt'[\s\S]*StageRelativePaths @\('root\.crt', 'root\.crt\.sha256', 'hostname-mapping\.json', 'signature-policy\.txt'\)[\s\S]*FixedArguments @\('-AllowInternalPackage'\)/,
    "operations refresh must rebuild the client remover with the complete internal binding and fixed policy argument");

  assertBefore(refresh, "完整验证待刷新的 Internal 离线交付包", "New-RefreshOperationsStage",
    "the original package must be fully verified before staging launchers");
  assertBefore(refresh, "ExpectedCatalogSha256 $original.CatalogSha256", "$mutationStarted = $true",
    "the catalog anchor must be rechecked immediately before mutation");
  assert.match(refresh, /operationSources = \[ordered\]@\{[\s\S]*lib\\HostsMapping\.ps1[\s\S]*client\\Install-Client\.ps1[\s\S]*client\\Remove-Client\.ps1[\s\S]*client\\HostsMapping\.ps1/,
    "all four proxy-ownership scripts must be source-hashed and staged from formal source");
  assert.match(refresh, /changedFiles = @\([\s\S]*Manage-System\.ps1[\s\S]*lib\\Common\.ps1[\s\S]*lib\\HostsMapping\.ps1[\s\S]*client\\Install-Client\.ps1[\s\S]*client\\Remove-Client\.ps1[\s\S]*client\\HostsMapping\.ps1[\s\S]*Install-System\.exe[\s\S]*Manage-System\.exe[\s\S]*Maintenance-Broker\.exe[\s\S]*client\\Install-Client\.exe[\s\S]*client\\Remove-Client\.exe/);
  assert.match(refresh, /\[IO\.File\]::Replace\(\$staged, \$target, \$replaceBackup, \$true\)/);
  assert.match(refresh, /Write-ReleaseFileChecksums[\s\S]*Write-ReleaseCatalog/);
  assert.match(refresh, /payloadManifestBefore[\s\S]*payloadManifestFinal[\s\S]*runtime 依赖哈希/);
  assert.match(immutable, /'client\/install-client\.ps1'[\s\S]*'client\/remove-client\.ps1'[\s\S]*'client\/hostsmapping\.ps1'[\s\S]*'client\/install-client\.exe'[\s\S]*'client\/remove-client\.exe'/,
    "only the explicitly refreshed client scripts and bound launchers may leave the immutable set");
  assert.doesNotMatch(immutable, /StartsWith\([^\r\n]*(?:client|runtime|application)/,
    "operations refresh must not broadly exempt client, runtime, or application trees");
  assert.match(refresh, /Assert-RefreshOperationsImmutableFiles/);
  assert.match(refresh, /catch \{[\s\S]*Copy-Item[\s\S]*ExpectedCatalogSha256 \$original\.CatalogSha256/,
    "a failed operations refresh must restore and fully reverify the original package");
  assertBefore(refresh, "$final = Assert-RefreshApplicationSourcePackage", "Remove-Item -LiteralPath $rollback -Recurse",
    "rollback material must survive until final whole-package verification succeeds");
});

test("failed internal installs can use a constrained payload-preserving recovery bridge", async () => {
  const build = await source("deploy/windows/Build-OfflineBundle.ps1");
  const bridge = functionBody(build, "New-RecoveryBridgePackage");
  const guard = functionBody(build, "New-RecoveryBridgeInstallerScript");
  const verify = functionBody(build, "Assert-RecoveryBridgeSourcePackage");

  assert.match(build, /RecoveryBridgeSourcePackage/);
  assert.match(build, /RecoveryBridgeExpectedPayloadManifestSha256/);
  assert.match(build, /恢复桥接包只允许构建为 hash-pinned-unsigned-internal 内部版/);
  assert.match(build, /构建仅限旧失败事务的一次性 HTTPS 续装桥接包/);
  assert.match(verify, /Assert-NoReparseTree -Path \$Root/);
  assert.match(verify, /payload 指纹与明确指定的旧事务不一致/);
  assert.match(verify, /payload 包含未列入清单的文件或重复条目/);
  assert.match(verify, /发布目录锚点校验失败/);
  assert.match(bridge, /Copy-DirectoryContents -Source \$SourcePackage -Destination \$Output/,
    "the bridge must copy the old payload instead of rebuilding it");
  assert.match(bridge, /deploy\\windows\\lib\\Common\.ps1[\s\S]*Copy-Item -LiteralPath \$commonSource -Destination \$commonTarget -Force/,
    "the bridge must carry the current shared trust checks alongside the replacement installer");
  assert.match(bridge, /Assert-RecoveryBridgeSourcePackage -Root \$Output/,
    "the copied old package must be fully checked before and after bridge assembly");
  assert.match(bridge, /New-TrustedLauncher[\s\S]*Install-System\.exe[\s\S]*-FixedArguments @\('-AllowInternalPackage'\)/,
    "the replacement installer must remain hash-pinned behind the internal EXE launcher");
  assert.match(bridge, /Common\.ps1 was refreshed[\s\S]*New-TrustedLauncher[\s\S]*Manage-System\.exe[\s\S]*lib\\Common\.ps1/,
    "a bridge that refreshes Common.ps1 must rebuild Manage-System.exe with the current embedded hash");
  assert.match(bridge, /New-TrustedLauncher[\s\S]*Maintenance-Broker\.exe[\s\S]*lib\\Common\.ps1/,
    "a bridge that refreshes Common.ps1 must rebuild Maintenance-Broker.exe with the current embedded hash");
  assert.match(guard, /\$bridgeStatus -ne 'failed'/);
  assert.match(guard, /RecoveryBridgeExpectedPayloadManifestSha256/);
  assert.match(guard, /拒绝新装或已完成系统/);
  assert.match(bridge, /deploy\\windows\\Install-System\.ps1/);
  assert.match(build, /function Invoke-LocalNodeHttpsProbe/,
    "the bridge source must carry the Node/OpenSSL TLS acceptance fix");
  assert.match(build, /function Assert-InstallerHttpsStartupReadiness/,
    "the builder must reject a staged installer without the Caddy 443 readiness retry");
  assert.match(bridge, /Assert-InstallerHttpsStartupReadiness -InstallerPath \$installerTarget/,
    "the bridge must verify its actual staged installer, not merely the source file");
});

test("trusted install-state checks tolerate only the sealed LocalSystem broker journal", async () => {
  const common = await source("deploy/windows/lib/Common.ps1");
  const treeCheck = functionBody(common, "Assert-NoReparseTree");
  const journalParent = functionBody(common, "Assert-SealedSystemJournalParent");
  const trustedState = functionBody(common, "Assert-TrustedExistingInstallState");

  assert.match(treeCheck, /\[string\[\]\]\$OpaqueDirectories = @\(\)/);
  assert.match(treeCheck, /不透明目录越出受检树/,
    "opaque paths must remain below the trusted tree");
  assert.match(treeCheck, /\[IO\.Directory\]::EnumerateFileSystemEntries/,
    "enumeration must not materialize a SYSTEM-only child through the PowerShell provider");
  assertBefore(treeCheck, "opaque.Contains", "Get-Item -LiteralPath $itemPath",
    "the exact opaque name must be skipped before any child metadata read");
  assert.match(journalParent, /NT SERVICE\\\$script:AppServiceName/);
  assert.match(journalParent, /应用服务对密封 journal 父目录拥有写入权限/,
    "a writable maintenance parent cannot authorize the opaque journal exception");
  assert.match(trustedState, /Join-Path \$maintenanceRoot 'system-journal'/);
  assert.match(trustedState, /Assert-SealedSystemJournalParent -Path \$maintenanceRoot/,
    "the maintenance parent must be ACL-checked before sealed-journal traversal");
  assert.match(trustedState, /Assert-NoReparseTree -Path \$Root -OpaqueDirectories @\(\$systemJournal\)/,
    "only the exact SYSTEM-only broker journal may be skipped during an elevated repair");
});

test("service stop tolerates only a WinSW error that has already reached Stopped", async () => {
  const common = await source("deploy/windows/lib/Common.ps1");
  const stop = functionBody(common, "Stop-ServiceSafe");

  assert.match(stop, /try \{[\s\S]*Stop-Service -Name \$Name -Force[\s\S]*\} catch \{/);
  assert.match(stop, /\$stopFailure = \$_[\s\S]*Wait-ServiceState -Name \$Name -State 'Stopped' -TimeoutSeconds 15[\s\S]*catch \{ throw \$stopFailure \}/,
    "a transient WinSW stop error must allow StopPending to reach Stopped within a bound");
  assert.doesNotMatch(stop, /SilentlyContinue/,
    "service stop errors must never be suppressed without checking the terminal state");
});

test("operational services use immediate Automatic startup and recover non-crash failures", async () => {
  const [common, install, manage] = await Promise.all([
    source("deploy/windows/lib/Common.ps1"),
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/Manage-System.ps1"),
  ]);
  const resilience = functionBody(common, "Configure-OperationalServiceResilience");
  const installWeb = functionBody(install, "Set-InstallWebServiceStartup");
  const installBroker = functionBody(install, "Set-InstallBrokerStartup");
  const manageStartup = functionBody(manage, "Set-WebServiceStartup");
  const manageDemand = manageStartup.slice(manageStartup.indexOf("# Maintenance transactions"));

  assert.ok(resilience.includes("sc.exe config $Name start= auto"));
  assert.ok(resilience.includes("$delayedProperty -and [int]$delayedProperty.Value -ne 0"));
  assert.ok(resilience.includes("New-ItemProperty -LiteralPath $registryPath -Name DelayedAutoStart -PropertyType DWord -Value 0"),
    "a stale delayed-auto flag must be cleared before readback");
  assert.ok(resilience.includes("[string]$serviceInfo.StartMode -ne 'Auto' -or ($delayedProperty -and [int]$delayedProperty.Value -ne 0)"),
    "normal Automatic readback must accept a missing/zero delayed flag and reject a non-zero flag");
  assert.ok(resilience.includes("sc.exe failure $Name reset= 86400 actions= restart/5000/restart/15000/restart/60000"));
  assert.ok(resilience.includes("sc.exe failureflag $Name 1"));
  assert.ok(resilience.includes("[int]$serviceRegistry.FailureActionsOnNonCrashFailures -ne 1"));
  assert.ok(resilience.includes("@($serviceRegistry.DependOnService) -contains $DependencyName"));

  assert.ok(installWeb.includes("Configure-OperationalServiceResilience -Name $script:AppServiceName -DependencyName $script:PostgresServiceName"));
  assert.ok(installWeb.includes("Configure-OperationalServiceResilience -Name $script:CaddyServiceName -DependencyName $script:AppServiceName"));
  assert.ok(installWeb.includes("start= demand"));
  assert.ok(installBroker.includes("Configure-OperationalServiceResilience -Name $script:MaintenanceBrokerServiceName"));
  assert.ok(installBroker.includes("start= demand"));
  assertBefore(install, "Set-InstallPhase 'complete' 'complete'", "Set-InstallWebServiceStartup $true",
    "a fresh install must remain demand-start until the complete state is durable");
  assertBefore(install, "Set-InstallPhase 'complete' 'complete'", "Set-InstallBrokerStartup $true",
    "the broker must remain demand-start until the complete state is durable");

  assert.ok(manageStartup.includes("Configure-OperationalServiceResilience -Name $script:AppServiceName -DependencyName $script:PostgresServiceName"));
  assert.ok(manageStartup.includes("Configure-OperationalServiceResilience -Name $script:CaddyServiceName -DependencyName $script:AppServiceName"));
  assert.ok(manageStartup.includes("Configure-OperationalServiceResilience -Name $script:MaintenanceBrokerServiceName"));
  assert.ok(manageDemand.includes("@($script:AppServiceName, $script:CaddyServiceName)"));
  assert.ok(manageDemand.includes("start= demand"));
  assert.ok(!manageDemand.includes("MaintenanceBrokerServiceName"),
    "maintenance demand mode must not silently change the broker lifecycle");
  assert.ok(functionBody(manage, "Start-System").includes("Set-WebServiceStartup $true"),
    "Start-System must migrate existing delayed-start installations");
  assert.ok(functionBody(manage, "Reset-SafePreparingMaintenance").includes("Set-WebServiceStartup $true"),
    "successful upgrade/recovery completion must migrate existing services");
  assert.ok(!install.includes("delayed-auto"));
  assert.ok(!manage.includes("delayed-auto"));
});
test("formal employee access cannot downgrade policy and verifies CA and URL out of band", async () => {
  const [installClient, removeClient, build] = await Promise.all([
    source("deploy/windows/client/Install-Client.ps1"),
    source("deploy/windows/client/Remove-Client.ps1"),
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/Maintenance-Broker.ps1"),
  ]);

  assert.match(build, /BoundRelativePaths @\('Install-Client\.ps1', 'HostsMapping\.ps1', 'launcher-policy\.txt', 'publisher\.cer', 'publisher\.cer\.sha256'\)/);
  assert.match(installClient, /动态策略与(?:签名)?启动器绑定策略不一致|动态签名策略与签名启动器绑定策略不一致/);
  assert.match(installClient, /Read-Host '请输入管理员[\s\S]*内部 CA SHA-256/);
  assert.match(installClient, /Read-Host '请输入管理员[\s\S]*完整 HTTPS 地址/);
  assert.match(installClient, /\[IO\.File\]::ReadAllBytes\(\$rootCertificate\)/);
  assert.match(installClient, /X509Certificate2 -ArgumentList \(,\$rootCertificateBytes\)/);
  assertBefore(installClient, "ExpectedCaSha256", "X509Store('Root', 'CurrentUser')",
    "independent CA and URL checks must happen before changing the trust store");
  assert.match(removeClient, /launcher-policy\.txt/);
  assert.match(removeClient, /\$policy -eq 'authenticode-required'[\s\S]*launcherPolicyFile[\s\S]*-ne 'authenticode-required'/);
  assert.match(removeClient, /\[IO\.File\]::ReadAllBytes\(\$rootCertificate\)/);
  assert.match(removeClient, /X509Certificate2 -ArgumentList \(,\$rootCertificateBytes\)/);
});

test("employee access installs a safe Edge app-mode desktop client with a browser fallback", async () => {
  const [installClient, removeClient, packageJson] = await Promise.all([
    source("deploy/windows/client/Install-Client.ps1"),
    source("deploy/windows/client/Remove-Client.ps1"),
    source("package.json"),
  ]);
  const urlGuard = functionBody(installClient, "Assert-ZhiXuDesktopAppUrl");
  const edgeResolver = functionBody(installClient, "Resolve-ZhiXuMicrosoftEdgePath");
  const edgeShortcut = functionBody(installClient, "New-ZhiXuEdgeAppShortcut");
  const entrySnapshot = functionBody(installClient, "Get-ZhiXuManagedEntrySnapshot");
  const entryRollback = functionBody(installClient, "Restore-ZhiXuManagedEntryMutations");

  assert.match(urlGuard, /Scheme -ne 'https'[\s\S]*Port -ne 443[\s\S]*UserInfo[\s\S]*Query[\s\S]*Fragment[\s\S]*AbsolutePath -ne '\/'/,
    "desktop launch arguments must only use the already constrained root HTTPS URL");
  assert.match(urlGuard, /-match '\[\\s"\]'/,
    "desktop launch arguments must reject whitespace and quote injection");
  assert.match(installClient, /return "--app=\$safeUrl"/,
    "the desktop client must use Edge app mode without an address bar or tabs");
  assert.match(edgeResolver, /RegistryView\]::Registry64[\s\S]*RegistryView\]::Registry32/);
  assert.match(edgeResolver, /ProgramFiles\(x86\)[\s\S]*ProgramFiles[\s\S]*LOCALAPPDATA[\s\S]*Get-Command 'msedge\.exe'/,
    "Edge discovery must not depend on one hard-coded installation path");
  assert.match(edgeResolver, /Get-AuthenticodeSignature[\s\S]*O=Microsoft Corporation/,
    "a path named msedge.exe is insufficient without a valid Microsoft signature");
  assert.match(edgeShortcut, /WScript\.Shell[\s\S]*TargetPath = \$EdgePath[\s\S]*Arguments = \$arguments/);
  assert.doesNotMatch(edgeShortcut, /powershell|cmd\.exe|Start-Process/,
    "the shortcut must launch Edge directly rather than adding another command parser");
  assert.match(installClient, /GetFolderPath\('Desktop'\)[\s\S]*GetFolderPath\('Programs'\)/,
    "the desktop client must be available from both the desktop and Start menu");
  assert.match(installClient, /未检测到由 Microsoft 签名的 Edge[\s\S]*普通浏览器入口[\s\S]*重新运行员工访问包/,
    "an Edge-less workstation needs an explicit, usable fallback and repair path");
  assert.match(removeClient, /GetFolderPath\('Programs'\)/,
    "removal must locate the current user's Start menu rather than a fixed profile path");
  assert.match(removeClient, /智序桌面版\.lnk[\s\S]*智序企业管理系统\.url/,
    "removal must clean both app-mode and fallback entries");
  assert.match(removeClient, /\$startMenuDirectory[\s\S]*Get-ChildItem[\s\S]*Count -eq 0[\s\S]*Remove-Item/,
    "removal must remove only an empty product Start-menu directory");
  assert.match(entrySnapshot, /ReparsePoint[\s\S]*ReadAllBytes[\s\S]*Sha256 = Get-ZhiXuFileSha256/,
    "pre-existing entries must be snapshotted as ordinary files before replacement");
  assert.match(entryRollback, /Kind -eq 'Write'[\s\S]*Get-ZhiXuFileSha256 \$path[\s\S]*ExpectedSha256/,
    "rollback must use compare-and-swap and never overwrite a concurrently changed entry");
  assert.match(entryRollback, /snapshot\.Existed[\s\S]*WriteAllBytes[\s\S]*SetAttributes[\s\S]*Remove-Item/,
    "rollback must restore replaced entries and remove only newly created entries");
  assert.match(entryRollback, /Kind -eq 'Delete'[\s\S]*Test-Path[\s\S]*拒绝覆盖并发状态[\s\S]*WriteAllBytes/,
    "rollback must restore a deleted old entry only while its path remains untouched");
  const transactionMarker = installClient.indexOf("$shortcutMutations = New-Object");
  const transactionTry = installClient.indexOf("try {", transactionMarker);
  const shellFolderLookup = installClient.indexOf("$desktop = [Environment]::GetFolderPath('Desktop')", transactionMarker);
  assert.ok(transactionMarker >= 0 && transactionTry > transactionMarker && shellFolderLookup > transactionTry,
    "the shortcut transaction catch must begin before resolving Desktop and Programs shell folders");
  const transactionCatch = installClient.slice(installClient.indexOf("} catch {", shellFolderLookup));
  assert.match(transactionCatch, /Restore-ZhiXuManagedEntryMutations/);
  assert.match(transactionCatch, /if \(\$certificateAdded\)[\s\S]*X509Store\('Root', 'CurrentUser'\)[\s\S]*Certificates[\s\S]*Remove/,
    "shortcut failure may remove only the root certificate added by this invocation");
  assert.match(transactionCatch, /\$hostsMapping -and \$mappingApplied[\s\S]*Operation Restore/,
    "shortcut failure must restore only the mapping changed by this invocation");
  assert.match(transactionCatch, /\$proxyBypassRollback[\s\S]*\.Changed[\s\S]*Restore-ZhiXuCurrentUserProxyBypass/,
    "shortcut failure must CAS-restore only this invocation's proxy additions");
  assert.match(transactionCatch, /-not \$startMenuDirectoryExisted[\s\S]*Get-ChildItem[\s\S]*Count -eq 0/,
    "rollback may remove only an empty Start-menu directory created by this invocation");
  assert.equal(Object.hasOwn(JSON.parse(packageJson).dependencies, "electron"), false,
    "the lightweight desktop entry must not ship Electron or a second application runtime");
});

test("fresh Windows delivery defaults to a constrained zhixu hosts mode with UAC-only client mutation", async () => {
  const [install, manage, installClient, removeClient, mapping, build, broker] = await Promise.all([
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/Manage-System.ps1"),
    source("deploy/windows/client/Install-Client.ps1"),
    source("deploy/windows/client/Remove-Client.ps1"),
    source("deploy/windows/lib/HostsMapping.ps1"),
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/Maintenance-Broker.ps1"),
  ]);
  const clientExport = functionBody(install, "Export-ClientAccessPack");
  const clientRefresh = functionBody(manage, "Refresh-ClientPackHostnameMapping");
  const managedClientExport = functionBody(manage, "Export-ClientPack");
  const managedSet = functionBody(mapping, "Set-ZhiXuManagedHostsMapping");
  const restore = functionBody(mapping, "Restore-ZhiXuManagedHostsMapping");
  const proxyBypass = functionBody(mapping, "Ensure-ZhiXuCurrentUserProxyBypass");
  const proxyCommit = functionBody(mapping, "Commit-ZhiXuCurrentUserProxyBypassOwnership");
  const proxyRelease = functionBody(mapping, "Remove-ZhiXuCurrentUserProxyBypassOwner");
  const interactiveProxyBypass = functionBody(manage, "Ensure-ZhiXuInteractiveUserLocalHostnameProxyBypass");

  assert.match(install, /\[switch\]\$UseLocalHostname/);
  assert.match(install, /\[switch\]\$UseDirectServerAddress/);
  assert.match(install, /\$UseLocalHostname -and \$UseDirectServerAddress/,
    "an existing direct-IP installation must have an explicit, non-ambiguous zhixu migration switch");
  assert.match(install, /Fresh delivery defaults to a memorable local name/);
  assert.match(install, /-not \$preExistingState/,
    "a fresh install must not fall back to its current Wi-Fi address as the visible URL");
  assert.match(install, /\$ServerAddress = 'zhixu'/);
  assert.match(install, /Get-PreferredIPv4Address/);
  assert.match(install, /Set-ZhiXuManagedHostsMapping -Hostname 'zhixu'/);
  assert.match(install, /Ensure-ZhiXuCurrentUserProxyBypass -Hostname 'zhixu'/,
    "the server installer must prevent a configured local HTTP proxy from intercepting the local-only hostname");
  assert.match(install, /-not \$NonInteractive -and \[Environment\]::UserInteractive[\s\S]*Test-ZhiXuCurrentUserProxyBypassOwnershipAllowed/,
    "non-interactive and service installs must not write a service profile's HKCU");
  assert.match(install, /Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server -EnsureResult \$script:ZhiXuProxyBypassEnsureResult/);
  assertBefore(install, "complete 后 HTTPS 产品就绪验收未通过", "Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server",
    "the server owner must be committed only after final HTTPS readiness validation");
  assert.match(install, /ZhiXuProxyBypassRollbackExpected = \$null[\s\S]*ZhiXuProxyBypassRollbackPrevious = \$null[\s\S]*ZhiXuProxyBypassEnsureResult = \$null/,
    "a successful server commit must symmetrically clear all in-memory proxy rollback state");
  assert.match(interactiveProxyBypass, /\$NonInteractive -or -not \[Environment\]::UserInteractive/,
    "server lifecycle repair must only target an interactive user's HKCU profile");
  assert.match(interactiveProxyBypass, /'S-1-5-18', 'S-1-5-19', 'S-1-5-20'/,
    "server lifecycle repair must never write a built-in service identity's HKCU profile");
  assert.match(interactiveProxyBypass, /localHostnameMode[\s\S]*Test-ZhiXuLocalHostname[\s\S]*Ensure-ZhiXuCurrentUserProxyBypass -Hostname 'zhixu'/,
    "interactive maintenance must restore the proxy bypass only for a managed zhixu local-hostname installation");
  assert.match(interactiveProxyBypass, /Ensure-ZhiXuCurrentUserProxyBypass[\s\S]*Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Server/,
    "a successful interactive proxy repair must persist Server ownership");
  assert.match(interactiveProxyBypass, /catch \{[\s\S]*Restore-ZhiXuCurrentUserProxyBypass/,
    "an ownership-commit failure must CAS-rollback only that repair's in-memory mutation");
  assert.match(interactiveProxyBypass, /catch \{[\s\S]*Write-Warn/,
    "proxy-bypass repair failure must remain a warning and must not abort a business maintenance transaction");
  assert.match(manage, /\$proxyBypassLifecycleActions = @\('Menu', 'Status', 'Start', 'Restart', 'Upgrade', 'Recover', 'Open'\)/,
    "safe interactive lifecycle entries must reassert the current user's zhixu proxy bypass");
  assertBefore(manage,
    "if ($proxyBypassLifecycleActions -contains $Action) { Ensure-ZhiXuInteractiveUserLocalHostnameProxyBypass }",
    "switch ($Action)",
    "the interactive proxy bypass must be repaired before the main action dispatch");
  assert.doesNotMatch(broker, /Ensure-ZhiXuCurrentUserProxyBypass/,
    "the LocalSystem maintenance broker must not mutate a service profile's HKCU proxy settings");
  assert.match(install, /Restore-ZhiXuManagedHostsMapping -ExpectedCurrentAddress/,
    "failed server validation must restore an existing managed mapping, not only delete a new one");
  assert.match(clientExport, /'HostsMapping\.ps1'/);
  assert.match(clientExport, /Write-ZhiXuHostsMappingMetadata/);
  assert.match(clientExport, /Write-ZhiXuNoHostsMappingMetadata/);
  assert.match(clientRefresh, /Get-PreferredIPv4Address/);
  assert.match(manage, /function Set-StateProperty\(\$Object, \[string\]\$Name, \$Value\)/,
    "the management script must define its own state-property helper before refreshing client metadata");
  assert.match(clientRefresh, /Set-StateProperty \$state 'localHostnameIPv4'/,
    "the refreshed hostname address must be persisted in install state");
  assert.match(clientRefresh, /Set-ZhiXuManagedHostsMapping -Hostname 'zhixu'/,
    "ExportClient must refresh the server and new client package after a DHCP address change");
  assert.match(clientRefresh, /\$existingMappingAddress = Get-ZhiXuManagedHostsMappingAddress/,
    "an unchanged managed hostname mapping must be detected without opening hosts for write");
  assert.match(clientRefresh, /if \(\$existingMappingAddress -ne \$currentAddress\) \{[\s\S]*Set-ZhiXuManagedHostsMapping/,
    "hosts must only be mutated when the managed server address actually changed");
  assert.match(managedClientExport, /原员工访问包已保留；本次将导出到新目录/,
    "a repeated default export must preserve the prior employee package instead of failing or overwriting it");
  assert.match(managedClientExport, /Get-Date -Format 'yyyyMMdd-HHmmss'/,
    "a repeated default export must receive a unique timestamped sibling directory");
  assert.match(managedClientExport, /if \(Test-Path -LiteralPath \$destinationFull\) \{ throw "目标已存在，拒绝覆盖：\$destinationFull" \}/,
    "an explicitly chosen destination must remain non-overwritable");
  assert.match(managedSet, /Assert-NoUnmanagedZhiXuHostsEntry/,
    "a customer-owned zhixu entry must never be silently overwritten");
  assert.match(mapping, /\$tokens\[\$tokenIndex\]\.Equals\('zhixu'/,
    "unmanaged aliases and inline-comment-stripped host entries must be detected");
  assert.match(mapping, /TrimEnd\('\\'\)/);
  assert.match(mapping, /StartsWith\(\$root \+ '\\'/,
    "the Windows hosts path guard must use a single path separator");
  assert.match(restore, /\$currentBlock\.Address -ne \$ExpectedCurrentAddress/);
  assert.match(installClient, /Start-Process -FilePath \$launcher -ArgumentList \$argument -Verb RunAs/,
    "machine-wide hosts mutation must use normal Windows UAC rather than a bypass");
  assert.match(installClient, /Test-ZhiXuClientHostnameEndpoint/);
  assert.match(mapping, /function Ensure-ZhiXuCurrentUserProxyBypass/);
  assert.match(mapping, /ProxyOverride/);
  assert.match(proxyBypass, /\$requiredEntries = @\(\$hostname, '<local>'\)/,
    "the local-name proxy exception must use Windows' <local> token so Chromium bypasses a configured proxy");
  assert.match(proxyBypass, /\$missingEntries/,
    "an existing zhixu exception must still gain <local> rather than being treated as fully configured");
  assert.match(proxyBypass, /AddedTokens = \[string\[\]\]@\(\$missingEntries\)/,
    "ensure must report exactly the tokens added by this invocation");
  assert.match(mapping, /HKCU:\\Software\\ZhiXuSystem\\ProxyBypass/);
  assert.match(mapping, /formatVersion = 1[\s\S]*SID =[\s\S]*hostname = 'zhixu'[\s\S]*AddedTokens =[\s\S]*Owners =/,
    "durable ownership must bind its schema, Windows SID, fixed hostname, tokens, and owners");
  assert.match(proxyCommit, /\$null -eq \$state -and \$newTokens\.Count -eq 0[\s\S]*Reason = 'nothing-added'/,
    "an install must not claim customer-owned tokens when it added nothing and no product state exists");
  assert.match(proxyCommit, /\$state\.AddedTokens[\s\S]*\$state\.Owners[\s\S]*\$owners \+= \$Owner/,
    "Server and Client must merge with existing ownership rather than overwrite it");
  assert.match(proxyRelease, /remainingOwners[\s\S]*Count -gt 0[\s\S]*Write-ZhiXuProxyBypassOwnershipState/,
    "one owner uninstall must retain tokens while another owner remains");
  assert.match(proxyRelease, /\$state\.AddedTokens[\s\S]*OrdinalIgnoreCase[\s\S]*\$kept -join ';'/,
    "the last owner must remove only recorded tokens, case-insensitively");
  assert.match(proxyRelease, /StateRetained = \$true; Warning =/,
    "registry write failures must fail safe by retaining ownership state and reporting a warning");
  assert.doesNotMatch(mapping, /ProxyEnable[^\r\n]*-Value\s+0|ProxyOverride[^\r\n]*PreviousOverride[^\r\n]*Remove-ZhiXuCurrentUserProxyBypassOwner/,
    "ownership cleanup must neither disable the proxy nor restore an obsolete whole override string");
  assert.match(installClient, /Ensure-ZhiXuCurrentUserProxyBypass -Hostname \$hostsMapping\.Hostname/,
    "the employee access package must bypass a configured local HTTP proxy for zhixu");
  assert.match(installClient, /Restore-ZhiXuCurrentUserProxyBypass/,
    "a failed employee access install must restore only its own proxy-bypass mutation");
  assert.match(installClient, /Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client -EnsureResult \$proxyBypassRollback/);
  assertBefore(installClient, "New-ZhiXuEdgeAppShortcut -Path $startMenuAppShortcut", "Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client",
    "Client ownership must be committed only after the Edge desktop and Start-menu shortcuts are written");
  assertBefore(installClient, "New-ZhiXuBrowserFallbackShortcut -Path $legacyStartMenuShortcut", "Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client",
    "Client ownership must be committed only after the fallback desktop and Start-menu shortcuts are written");
  assertBefore(installClient, "Invoke-RestMethod -Uri $readyUri.AbsoluteUri", "Commit-ZhiXuCurrentUserProxyBypassOwnership -Owner Client",
    "Client ownership must be committed only after certificate-backed readiness succeeds");
  assert.match(installClient, /Restore-ZhiXuClientHostsMappingRollback/,
    "later per-user CA/SAN/ready failure must request restoration of the prior mapping");
  assert.match(removeClient, /RemoveHostMapping/);
  assert.match(removeClient, /Remove-ZhiXuCurrentUserProxyBypassOwner -Owner Client/);
  assert.match(removeClient, /proxyBypassRelease\.Warning[\s\S]*Write-Warning/,
    "normal employee uninstall must surface fail-safe ownership cleanup warnings");
  assert.match(removeClient, /受控 zhixu hosts 映射已保留/,
    "ordinary per-user removal must not disrupt other employees on the same PC");
  assert.match(build, /'HostsMapping\.ps1', 'launcher-policy\.txt'\) -StageRelativePaths @\('root\.crt', 'root\.crt\.sha256', 'server-address\.txt', 'hostname-mapping\.json'/,
    "both signed and internal client launchers must lock the dynamic mapping metadata and bind its helper");
});

test("mobile direct access is a transactional dual-HTTPS configuration, not a broad firewall bypass", async () => {
  const [install, manage] = await Promise.all([
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/Manage-System.ps1"),
  ]);
  const caddy = functionBody(install, "Write-Caddyfile");
  const mobileCaddy = functionBody(manage, "Get-MobileAccessCaddyfileContent");
  const candidateCheck = functionBody(manage, "Test-MobileAccessCaddyCandidate");
  const failureDiagnostic = functionBody(manage, "New-MobileAccessFailureDiagnostic");
  const diagnosticWriter = functionBody(manage, "Write-MobileAccessFailureDiagnostic");
  const trustedOrigins = functionBody(manage, "Set-AppServiceTrustedOrigins");
  const firewall = functionBody(manage, "Get-MobileAccessFirewallSnapshot");
  const enableFirewall = functionBody(manage, "Enable-MobileAccessFirewall");
  const configure = functionBody(manage, "Configure-MobileAccess");
  const restore = functionBody(manage, "Restore-MobileAccessTransaction");
  const probe = functionBody(manage, "Invoke-MobileAccessHttpsProbe");

  assert.match(caddy, /\[string\[\]\]\$Addresses/,
    "the installer must support more than one HTTPS address in one Caddy site");
  assert.match(caddy, /\$siteAddresses = \(@\(\$validatedAddresses \| ForEach-Object \{ "https:\/\/\$_" \}\) -join ', '\)/);
  assert.match(install, /\$httpsEndpoints = @\('zhixu', \$localHostnameMappingAddress\)/,
    "a fresh local-name installation must issue a certificate for both the memorable name and the private IP");
  assert.match(install, /\$trustedOrigins = \(@\(\$httpsEndpoints \| ForEach-Object \{ "https:\/\/\$_" \}\) -join ','\)/,
    "application CSRF origins must include every HTTPS endpoint");
  assert.match(install, /foreach \(\$httpsEndpoint in \$httpsEndpoints\)[\s\S]*Wait-LocalNodeHttpsProbe/,
    "installation must SAN-check every advertised endpoint");
  assert.match(install, /\$allowPublicNetworkEffective[\s\S]*existingStateObject\.allowPublicNetwork/,
    "an explicit Public-profile choice must persist across Repair instead of being silently removed");

  assert.match(manage, /'ConfigureMobileAccess'/);
  assert.match(manage, /'18' \{ Invoke-WithSystemOperationLock \{ Configure-MobileAccess \} \}/,
    "the mobile action must run under the normal product mutex, never a desktop helper script");
  assert.match(mobileCaddy, /https:\/\/\$_/);
  assert.match(mobileCaddy, /tls internal/);
  assert.match(candidateCheck, /\$startInfo\.Arguments = \('adapt --config "\{0\}" --adapter caddyfile --validate'/,
    "a candidate must be adapted and JSON-validated before the live service is restarted");
  assert.doesNotMatch(candidateCheck, /\bvalidate\s+--config\b/,
    "a live migration must not run the full `caddy validate` provisioning pass during its no-mutation candidate preflight");
  assert.match(candidateCheck, /\$env:XDG_DATA_HOME = \$preflightData/,
    "candidate adaptation must isolate its temporary internal CA from the live employee-trusted CA");
  assert.match(candidateCheck, /\$env:XDG_CONFIG_HOME = \$preflightConfig/);
  assert.match(candidateCheck, /New-RestrictedDirectory -Path \$preflightLogs/);
  assert.match(candidateCheck, /\$candidateContent\.Replace\(\$liveLogPath, \$preflightLogPath\)/,
    "preflight must not open a historical production access.log while validating a disposable candidate");
  assert.match(candidateCheck, /\$startInfo\.RedirectStandardOutput = \$true[\s\S]*\$startInfo\.RedirectStandardError = \$true[\s\S]*ReadToEndAsync\(\)[\s\S]*\$exitCode = \$process\.ExitCode/,
    "normal Caddy stderr notices must be captured outside PowerShell's native-command error stream and judged only by the real exit code");
  assert.doesNotMatch(candidateCheck, /2>&1|\$LASTEXITCODE/,
    "the preflight must not use PowerShell's native-command redirection path that promotes harmless Caddy notices to errors");
  assert.match(candidateCheck, /Assert-NoReparseTree -Path \$preflightRoot[\s\S]*Remove-Item -LiteralPath \$preflightRoot -Recurse -Force/,
    "the isolated candidate CA/log material must be cleaned without following a reparse point");
  assert.match(candidateCheck, /\$output\.Substring\(\$output\.Length - 1400\)/,
    "when Caddy emits JSON startup logs before the error, report the tail rather than hiding the real failure reason");
  assert.match(failureDiagnostic, /CommonDesktopDirectory/);
  assert.match(failureDiagnostic, /Set-RestrictedAcl -Path \$path -UsersRead/,
    "a mobile-access failure report must be readable without weakening the protected product directories");
  assert.match(diagnosticWriter, /Protect-MaintenanceEventText/,
    "the public failure report must redact credentials and secrets");
  assert.match(trustedOrigins, /SelectNodes\('\/service\/env\[@name="AUTH_TRUSTED_ORIGINS"\]'\)/,
    "the frozen WinSW environment must be updated in addition to production.env");
  assert.match(trustedOrigins, /SetAttribute\('value', \$TrustedOrigins\)/);
  assert.match(trustedOrigins, /Write-MobileAccessFileAtomic[\s\S]*ServiceRead @\(\$script:AppServiceName\)/);
  assert.match(firewall, /Protocol -ne 'TCP'[\s\S]*LocalPort -ne '443'/);
  assert.match(firewall, /expectedProgram/);
  assert.match(firewall, /remoteAddresses -contains 'Any'/,
    "a pre-existing broad rule must fail closed");
  assert.match(enableFirewall, /\$targetProfiles = @\('Domain', 'Private', 'Public'\)/);
  assert.match(enableFirewall, /RemoteAddress 'LocalSubnet'/,
    "a newly created rule must remain LAN-only");
  assert.doesNotMatch(enableFirewall, /RemoteAddress 'Any'/);
  assert.match(configure, /New-MobileAccessTransaction/);
  assert.match(configure, /New-MobileAccessFailureDiagnostic/);
  assert.match(configure, /失败诊断：\$diagnosticPath/,
    "the user must receive the public desktop diagnostic path when configuration fails");
  assertBefore(configure, "Set-MobileAccessServiceAcl", "Set-MobileAccessCaddyConfiguration",
    "the transaction must restore canonical service ACLs before the candidate Caddy preflight touches configured runtime modules");
  assertBefore(configure, "Assert-MobileAccessRootCertificateConsistency", "Set-MobileAccessCaddyConfiguration",
    "the live Caddy root must match the employee package before a service restart can issue certificates");
  assert.match(configure, /Set-MobileAccessCaddyConfiguration[\s\S]*Write-KeyValueFile[\s\S]*Set-AppServiceTrustedOrigins/,
    "Caddy, persistent env, and WinSW env must move together before service restart");
  assert.match(configure, /foreach \(\$httpsEndpoint in @\(\$endpoint\.Endpoints\)\)[\s\S]*Wait-MobileAccessHttpsReady/);
  assert.match(configure, /Enable-MobileAccessFirewall \$firewallBefore/,
    "network access must be opened only after both local TLS endpoints validate");
  assert.match(configure, /catch \{[\s\S]*Restore-MobileAccessTransaction \$transaction/,
    "a failed migration must restore the old configuration");
  assert.match(restore, /install-state\.json/);
  assert.match(restore, /Set-NetFirewallRule -Profile \$profiles/);
  assert.match(probe, /tls\.checkServerIdentity\(address, certificate\)/,
    "acceptance cannot use skip-certificate verification");
  assert.match(probe, /rejectUnauthorized: true/);
  assert.match(probe, /\$startInfo\.RedirectStandardOutput = \$true[\s\S]*\$startInfo\.RedirectStandardError = \$true[\s\S]*ReadToEndAsync\(\)[\s\S]*\$exitCode = \$process\.ExitCode/,
    "a transient Node HTTPS-probe stderr must be captured as a retryable probe result, not promoted by PowerShell");
  assert.doesNotMatch(probe, /2>&1|\$LASTEXITCODE/,
    "the readiness retry path must not use PowerShell native-command stderr redirection");
});

test("business backups are authenticated before any production restore", async () => {
  const [manage, common, install] = await Promise.all([
    source("deploy/windows/Manage-System.ps1"),
    source("deploy/windows/lib/Common.ps1"),
    source("deploy/windows/Install-System.ps1"),
  ]);
  const backup = functionBody(manage, "New-SystemBackup");
  const validate = functionBody(manage, "Assert-ExpandedBackup");
  const restore = functionBody(manage, "Restore-SystemBackup");
  const upgrade = functionBody(manage, "Install-OfflineUpgrade");
  const disasterImport = functionBody(install, "Import-BusinessBackupForRecovery");

  assert.match(common, /function Get-BackupManifestHmac/);
  assert.match(common, /function Test-FixedTimeHexEqual/);
  assert.match(common, /fileLines\.Sort\(\[StringComparer\]::Ordinal\)/);
  assert.match(backup, /formatVersion = 2/);
  assert.match(backup, /manifestHmacSha256.*Get-BackupManifestHmac/);
  assert.match(backup, /Write-ArchiveHashHandoff/);
  assert.match(backup, /\$caddyWasRunning = \$null -ne \$caddyService -and \$caddyService\.Status -eq 'Running'/,
    "backup must remember whether the dependent HTTPS service was running");
  assert.match(backup, /if \(\$caddyWasRunning\) \{ Start-ServiceSafe \$script:CaddyServiceName \}/,
    "backup must restore HTTPS after Windows stops it with the application dependency");
  assertBefore(backup, "$caddyWasRunning =", "Stop-ServiceSafe $script:AppServiceName",
    "the HTTPS state must be captured before stopping the application");
  assertBefore(backup, "Start-ServiceSafe $script:AppServiceName", "Start-ServiceSafe $script:CaddyServiceName",
    "the application must become ready before the HTTPS dependency is restored");
  assertBefore(backup, "Wait-HttpOk -Uri 'http://127.0.0.1:3000/api/ready'", "Start-ServiceSafe $script:CaddyServiceName",
    "HTTPS must not be restored until the application readiness check passes");
  assert.match(backup, /finally \{\s*# Temporary-file cleanup[\s\S]*try \{[\s\S]*Remove-Item -LiteralPath \$stage[\s\S]*\} finally \{[\s\S]*Start-ServiceSafe \$script:AppServiceName[\s\S]*Start-ServiceSafe \$script:CaddyServiceName/,
    "staging cleanup failures must still enter the service-recovery finally block");
  assertBefore(restore, "Stop-ServiceSafe $script:CaddyServiceName", "New-SystemBackup -RequestedPath $null -Quiet -AllowMaintenance",
    "restore maintenance must isolate HTTPS before taking its protection backup");
  assertBefore(upgrade, "Stop-ServiceSafe $script:CaddyServiceName", "New-SystemBackup -RequestedPath $null -Quiet -AllowMaintenance",
    "upgrade maintenance must isolate HTTPS before taking its protection backup");
  assert.match(validate, /BACKUP_INTEGRITY_KEY/);
  assert.match(validate, /Test-FixedTimeHexEqual/);
  assert.match(validate, /-not \$AllowLegacyBackup/,
    "legacy unauthenticated backups must be rejected by default");
  assertBefore(restore, "Assert-ExpandedBackup", "pg_restore",
    "HMAC and file hashes must be verified before pg_restore");
  assertBefore(disasterImport, "Get-BackupManifestHmac", "pg_restore",
    "disaster recovery must authenticate the archive before database import");
  assert.match(install, /ExpectedRecoveryKeyPackageSha256/);
  assert.match(install, /ExpectedBusinessBackupSha256/);
  assert.match(manage, /protectedAnchors[\s\S]*lastUpgradeBackup[\s\S]*maintenanceBackup/);
});

test("restore, upgrade, and rollback use crash-recoverable journals and atomic operational switching", async () => {
  const manage = await source("deploy/windows/Manage-System.ps1");
  const restore = functionBody(manage, "Restore-SystemBackup");
  const upgrade = functionBody(manage, "Install-OfflineUpgrade");
  const retarget = functionBody(manage, "Set-AppServiceTarget");
  const retargetBroker = functionBody(manage, "Set-MaintenanceBrokerTarget");
  const recoverFailedUpgrade = functionBody(manage, "Recover-FailedUpgrade");

  assert.match(restore, /restore-preparing[\s\S]*restore-in-progress/);
  assert.match(upgrade, /upgrade-preparing[\s\S]*upgrade-in-progress/);
  assert.match(manage, /function Recover-InterruptedRestore/);
  assert.match(manage, /function Recover-InterruptedUpgrade/);
  assert.match(manage, /function Recover-InterruptedRollback/);
  assert.match(manage, /UseArchiveAsRecoveryAnchor/);
  assert.match(manage, /function Reset-SafePreparingMaintenance/);
  assert.match(manage, /currentToolsPath/);
  assert.match(manage, /previousToolsPath/);
  assert.match(manage, /Update-ClientTemplateFromPackage/);
  assert.match(manage, /Set-OperationalTasksTarget/);
  assert.match(manage, /\[IO\.File\]::Replace\(\$temporary, \$shortcutPath/);
  assert.match(retarget, /\[IO\.File\]::Replace|Write-XmlAtomic|WriteAllText[\s\S]*Move-Item|\.xml\.tmp/,
    "WinSW target changes must use an atomic file replacement");
  assert.match(retarget, /SelectSingleNode\('\/service\/workingdirectory'\)\.InnerText = \$AppPath[\s\S]*SelectSingleNode\('\/service\/executable'\)\.InnerText = \$NodePath/,
    "WinSW application XML nodes must be mutated through InnerText on Windows PowerShell 5.1");
  assert.match(retargetBroker, /SelectSingleNode\('\/service\/executable'\)\.InnerText = \$entry[\s\S]*SelectSingleNode\('\/service\/arguments'\)\.InnerText = \$arguments[\s\S]*SelectSingleNode\('\/service\/workingdirectory'\)\.InnerText = \$ToolsPath/,
    "WinSW broker XML nodes must be mutated through InnerText on Windows PowerShell 5.1");
  assert.match(upgrade, /maintenanceStatus = 'recovery-required'/);
  assert.match(recoverFailedUpgrade, /status -ne 'recovery-required'[\s\S]*maintenanceBackup[\s\S]*Restore-SystemBackup[\s\S]*Reset-SafePreparingMaintenance/,
    "a failed upgrade must have an explicit, backup-anchored recovery path");
});

test("Windows deployment constrains network, archives, web writes, and service startup", async () => {
  const [install, manage, common, build] = await Promise.all([
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/Manage-System.ps1"),
    source("deploy/windows/lib/Common.ps1"),
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/Maintenance-Broker.ps1"),
  ]);

  assert.match(install, /networkStart/);
  assert.match(install, /networkEnd/);
  assert.match(install, /完整落在同一个 RFC1918 私网块/);
  assert.match(common, /MaxTotalUncompressedBytes/);
  assert.match(common, /MaxCompressionRatio/);
  assert.match(common, /ZipFile\]::OpenRead/);
  assert.match(common, /function New-RestrictedDirectory/);
  assert.match(common, /\[IO\.Directory\]::CreateDirectory\(\$full, \$security\)/);
  assert.match(common, /GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)/);
  assert.doesNotMatch(common, /\$security\.Owner/);
  assert.match(common, /\$serverSkus = @\(7, 8\)/);
  assert.doesNotMatch(common, /\$serverSkus = @\([^\r\n]*(?:12|13)/);
  assert.match(common, /\$homeSkus = @\(98, 99, 100, 101\)/,
    "Windows 11 Home/Core editions must remain installable for the Internal family-company deployment");
  assert.match(common, /\$eligibleWorkstationSkus = @\(4, 27, 48, 49, 98, 99, 100, 101, 161, 162\)/);
  assert.match(common, /检测到 Windows 11 Home/,
    "Home installs must warn about the reduced BitLocker and policy baseline");
  assert.match(install, /max_size 22MB/);
  assert.match(build, /max_size 22MB/);
  assert.match(install, /CaddyRuntimeConfig/);
  assert.match(install, /Set-RestrictedAcl -Path \$paths\.CaddyConfig -ServiceRead/);
  assert.match(install, /Set-RestrictedAcl -Path \$paths\.CaddyRuntimeConfig -ServiceModify/);
  assert.match(install, /function Invoke-LocalNodeHttpsProbe/,
    "HTTPS acceptance must use the supplied Node.js runtime rather than depend on Windows curl/Schannel");
  assert.match(install, /eventcreate\.exe[\s\S]*\/SO ZhiXuSystemInstaller/,
    "GUI-launcher install failures must leave a bounded Windows Application event for diagnosis");
  assert.match(install, /api\[_-\]\?key[\s\S]*<redacted>/,
    "the installer event must redact common credential-bearing failure fragments");
  assert.match(manage, /trap \{[\s\S]*eventcreate\.exe[\s\S]*\/SO ZhiXuSystemMaintenance/,
    "GUI-launcher maintenance failures must leave a bounded Windows Application event for diagnosis");
  assert.match(manage, /function Protect-MaintenanceEventText[\s\S]*authorization[\s\S]*<redacted>/,
    "maintenance failure events must redact common credential-bearing fragments");
  assert.match(install, /function Write-InstallDiagnosticProgress[\s\S]*ZHIXU_INSTALL_DIAGNOSTIC/,
    "support-only install progress must be explicitly opt-in");
  assert.match(install, /payload-integrity:begin[\s\S]*payload-integrity:complete:/,
    "opt-in diagnostics must distinguish the payload hash and enumeration phases");
  const finalHttpsProbe = functionBody(install, "Wait-LocalNodeHttpsProbe");
  assert.match(finalHttpsProbe, /AddSeconds\(\[Math\]::Max\(5, \$TimeoutSeconds\)\)/,
    "the final HTTPS readiness probe must use a bounded startup deadline");
  assert.match(finalHttpsProbe, /Start-Sleep -Milliseconds 500/,
    "the final HTTPS readiness probe must wait briefly for Caddy to bind 443");
  assert.match(finalHttpsProbe, /return Invoke-LocalNodeHttpsProbe[\s\S]*?-Mode 'ready'/,
    "the retry wrapper must preserve the Node/SAN/CA HTTPS probe");
  const initialHttpsStart = install.indexOf("Write-Step '验收 HTTPS 证书 SAN、内部 CA 链和产品就绪端点'");
  const initialHttpsEnd = install.indexOf("Set-InstallPhase 'https-readiness-verified'", initialHttpsStart);
  const initialHttpsBlock = install.slice(initialHttpsStart, initialHttpsEnd);
  assert.match(initialHttpsBlock, /\$httpsProbe = Wait-LocalNodeHttpsProbe/,
    "the first Caddy HTTPS probe must also wait for 443 to bind");
  assert.doesNotMatch(initialHttpsBlock, /\$httpsProbe = Invoke-LocalNodeHttpsProbe/,
    "the first Caddy HTTPS probe must not race the service startup");
  assert.match(install, /Start-ServiceSafe \$script:CaddyServiceName\s+foreach \(\$httpsEndpoint in \$httpsEndpoints\) \{\s+\$finalHttpsProbe = Wait-LocalNodeHttpsProbe/,
    "the final Caddy probe must occur after its service is started and must cover every HTTPS endpoint");
  assertBefore(install,
    "$finalHttpsProbe = Wait-LocalNodeHttpsProbe",
    "if ([int]$finalHttpsProbe.statusCode -ne 200)",
    "the final HTTPS status/body assertions must run after Caddy's bounded readiness retry");
  assert.match(install, /tls\.checkServerIdentity\(address, certificate\)/,
    "the local HTTPS probe must validate the requested server address against the certificate SAN");
  assert.match(install, /servername: address/,
    "the local HTTPS probe must send SNI for IP-literal Caddy sites while retaining exact SAN validation");
  assert.doesNotMatch(install, /if \(!isIp\) options\.servername = address/,
    "IP-literal Caddy sites must not silently omit their required SNI name");
  assert.match(install, /rejectUnauthorized: true/);
  assert.match(install, /-Mode 'oversize'[\s\S]*-BodyBytes 24117248/,
    "the HTTPS probe must retain the request size limit acceptance check");
  assert.match(install, /Origin: `https:\/\/\$\{address\}`[\s\S]*"Content-Length": String\(bodyBytes\)/,
    "the oversized acceptance request must include the expected same-origin header so Caddy, not CSRF rejection, evaluates its body limit");
  assert.match(install, /complete 后 HTTPS 就绪端点未返回有效 JSON[\s\S]*complete 后 HTTPS 产品就绪验收未通过/,
    "the post-activation HTTPS probe must still verify the ready/database response body");
  assert.doesNotMatch(install, /System32\\curl\.exe/,
    "Windows curl/Schannel must not be the single HTTPS validation dependency");
  assert.match(install, /\[IO\.Directory\]::Move\(\$script:BootstrapRootStage, \$paths\.Root\)/);
  assert.match(install, /Set-RestrictedAcl -Path \$paths\.Tools -UsersRead/);
  assert.match(install, /Set-RestrictedAcl -Path \$paths\.Versions -ServiceRead @\(\$script:AppServiceName\)/,
    "the app service must be able to lstat the versions parent while resolving server.js");
  const appServiceInstall = install.slice(install.indexOf("Write-Step '安装 Node.js 应用 Windows 服务'"));
  assertBefore(appServiceInstall,
    "Set-RestrictedAcl -Path $paths.Versions -ServiceRead @($script:AppServiceName)",
    "Start-ServiceSafe $script:AppServiceName",
    "the versions traversal ACL must exist before the first Node.js service start");
  assertBefore(install, "Set-InstallWebServiceStartup $false", "Set-InstallWebServiceStartup $true",
    "web services must stay demand-start until installation readiness succeeds");
});

test("first-login handover is readable from the public desktop without weakening product ACLs", async () => {
  const [install, docs] = await Promise.all([
    source("deploy/windows/Install-System.ps1"),
    source("docs/windows-delivery.md"),
  ]);
  const handoverPath = functionBody(install, "Get-InitialCredentialHandoverPath");
  const handoverWriter = functionBody(install, "Write-InitialCredentialFile");

  assert.match(handoverPath, /CommonDesktopDirectory/);
  assert.match(handoverPath, /Assert-NoReparsePath -Path \$commonDesktop -RequireContainer/);
  assert.match(handoverWriter, /普通本机用户可直接查看/);
  assert.match(handoverWriter, /修改成功后会立即失效/);
  assert.match(handoverWriter, /Assert-NoReparsePath -Path \$Path -RequireLeaf/,
    "a public-desktop handover file must not follow a pre-placed link");
  assert.doesNotMatch(handoverWriter, /icacls\.exe/,
    "the handover file must retain the ordinary public-desktop inherited ACL");
  assert.doesNotMatch(install, /Join-Path \$paths\.Root '首次登录信息\.txt'/,
    "temporary administrator credentials must not be written under the sealed installation root");
  assert.match(install, /\$initialCredentialHandoverPath = Get-InitialCredentialHandoverPath/);
  assert.match(docs, /C:\\Users\\Public\\Desktop\\智序企业管理系统-首次登录信息\.txt/);
});

test("formal installs retain only signed EXE operational entry points", async () => {
  const install = await source("deploy/windows/Install-System.ps1");
  assert.match(install, /\$nativeLauncherPackage = \$formalPackage -or \$internalPackage/);
  assert.match(install, /if \(\$nativeLauncherPackage\)[\s\S]*Manage-System\.exe/);
  assert.match(install, /\$clientFiles \+= @\('Install-Client\.exe', 'Remove-Client\.exe', 'launcher-policy\.txt'\)/);
  assert.match(install, /Manage-System\.exe[\s\S]*-Action Backup/);
  assert.match(install, /Manage-System\.exe[\s\S]*-Action Cleanup/);
});
