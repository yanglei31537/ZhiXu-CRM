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

test("maintenance broker protocol is fixed, authenticated, expiring, and networkless", async () => {
  const broker = await source("deploy/windows/Maintenance-Broker.ps1");
  assert.match(broker, /MaximumRequestBytes = 8192/);
  assert.match(broker, /MaximumRequestLifetimeSeconds = 300/);
  assert.match(broker, /AllowedActions = @\('diagnostics\.export', 'dns\.flush', 'stack\.start', 'stack\.restart'\)/);
  assert.match(broker, /ExpectedRequestProperties = @\('action', 'expiresAt', 'hmacSha256', 'issuedAt', 'requestId', 'version'\)/);
  assert.match(broker, /HMACSHA256/);
  assert.match(broker, /Test-FixedTimeHexEqual/);
  assert.match(broker, /"\{0\}`n\{1\}`n\{2\}`n\{3\}`n\{4\}"/);
  assert.match(broker, /invalid_lifetime/);
  assert.match(broker, /expired_request/);
  assert.doesNotMatch(broker, /HttpListener|TcpListener|NamedPipeServerStream|Start-Process|Invoke-Expression|cmd\.exe/i);
  assert.doesNotMatch(broker, /Read-KeyValueFile|production\.env|DATABASE_URL|pg_dump|pg_restore|psql\.exe/i);
});

test("broker responses and heartbeat use exact HMAC schemas", async () => {
  const broker = await source("deploy/windows/Maintenance-Broker.ps1");
  const response = functionBody(broker, "New-Response");
  const heartbeat = functionBody(broker, "Write-BrokerHeartbeat");
  assert.match(response, /version = 1; requestId = \$RequestId; action = \$Action; status = \$Status; code = \$Code/);
  assert.match(response, /completedAt = .*hmacSha256 = ''/s);
  assert.match(response, /Get-ResponseHmac/);
  assert.doesNotMatch(response, /message|details/i);
  assert.match(broker, /"\{0\}`n\{1\}`n\{2\}`n\{3\}`n\{4\}`n\{5\}"/);
  assert.match(heartbeat, /brokerId = 'zhixu-maintenance-broker'/);
  assert.match(heartbeat, /generatedAt = .*expiresAt = .*hmacSha256 = ''/s);
  assert.match(heartbeat, /broker-heartbeat\.json/);
  assert.match(heartbeat, /"\{0\}`n\{1\}`n\{2\}`n\{3\}"/);
});

test("broker keeps an append-only SYSTEM journal and permanent idempotency state", async () => {
  const broker = await source("deploy/windows/Maintenance-Broker.ps1");
  const acl = functionBody(broker, "Set-SystemOnlyAcl");
  const append = functionBody(broker, "Append-SystemJournalEvent");
  const save = functionBody(broker, "Save-BrokerJournal");
  assert.match(acl, /S-1-5-18/);
  assert.doesNotMatch(acl, /S-1-5-32-544|ServiceRead|ServiceModify/);
  assert.match(append, /broker-journal-.*yyyy-MM.*\.jsonl/s);
  assert.match(append, /FileMode\]::Append/);
  assert.match(append, /FileOptions\]::WriteThrough/);
  assert.match(broker, /Find-JournalRecord/);
  assert.match(broker, /interrupted_operation/);
  assert.doesNotMatch(save, /Remove-Item|AddDays|5000|Select-Object -Last/);
});

test("stack actions only control app and HTTPS services and fail closed around database or maintenance", async () => {
  const broker = await source("deploy/windows/Maintenance-Broker.ps1");
  const operational = functionBody(broker, "Assert-OperationalInstallation");
  const start = functionBody(broker, "Invoke-StackStart");
  const restart = functionBody(broker, "Invoke-StackRestart");
  assert.match(operational, /Assert-TrustedExistingInstallState/);
  assert.match(operational, /Assert-SystemBootstrapMarker/);
  assert.match(operational, /maintenanceStatus/);
  assert.match(operational, /Assert-ServiceImagePath/);
  assert.match(start, /Assert-PostgresAlreadyRunning/);
  assert.match(restart, /Assert-PostgresAlreadyRunning/);
  assert.match(restart, /RestartCooldownSeconds/);
  assert.match(restart, /Stop-ServiceSafe \$script:CaddyServiceName/);
  assert.match(restart, /Stop-ServiceSafe \$script:AppServiceName/);
  assert.doesNotMatch(`${start}\n${restart}`, /(?:Start|Stop|Restart)-Service(?:Safe)?\s+\$script:PostgresServiceName/);
  assert.doesNotMatch(`${start}\n${restart}`, /sc\.exe|Set-Service|Win32_Service/);
});

test("diagnostics use a fixed protected path and never include production configuration", async () => {
  const broker = await source("deploy/windows/Maintenance-Broker.ps1");
  const diagnostics = functionBody(broker, "Invoke-DiagnosticsExport");
  assert.match(diagnostics, /MaintenanceDiagnostics/);
  assert.match(diagnostics, /'diagnostics-' \+ \$RequestId \+ '\.zip'/);
  assert.match(diagnostics, /Set-RestrictedAcl -Path \$target/);
  assert.match(diagnostics, /Protect-BrokerText/);
  assert.match(diagnostics, /@\(\$paths\.MaintenanceBrokerLogs\)/);
  assert.doesNotMatch(diagnostics, /RequestedOutput|OutputPath|production\.env|Read-KeyValueFile|DbData|PostgresLogs|\$paths\.AppLogs|\$paths\.CaddyLogs/);
});

test("installer preserves app least privilege and provisions the broker queue and LocalSystem service", async () => {
  const [install, common, build, manage] = await Promise.all([
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/lib/Common.ps1"),
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/Manage-System.ps1"),
  ]);
  assert.match(common, /MaintenanceInbox = Join-Path .*'inbox'/);
  assert.match(common, /MaintenanceResponses = Join-Path .*'responses'/);
  assert.match(install, /Set-RestrictedAcl -Path \$Paths\.MaintenanceInbox -ServiceModify @\(\$script:AppServiceName\)/);
  assert.match(install, /Set-RestrictedAcl -Path \$Paths\.MaintenanceResponses -ServiceRead @\(\$script:AppServiceName\)/);
  assert.match(install, /Set-RestrictedAcl -Path \$Paths\.MaintenanceProcessing(?!.*Service)/);
  assert.match(install, /MAINTENANCE_BROKER_QUEUE_DIR/);
  assert.match(install, /MAINTENANCE_BROKER_QUEUE_KEY/);
  assert.match(install, /obj= LocalSystem/);
  assert.match(install, /StartName -notin @\('LocalSystem', 'NT AUTHORITY\\SYSTEM'\)/);
  assert.match(functionBody(install, "Install-WinSwService"), /Set-ServiceVirtualAccount \$ServiceName/);
  assert.match(build, /Maintenance-Broker\.ps1/);
  assert.match(build, /New-TrustedLauncher[\s\S]*Maintenance-Broker\.exe/);
  assert.match(manage, /ZhiXuMaintenanceBroker\.exe/);
  assert.match(manage, /uninstall/);
});

test("formal build, install, and upgrade sign, verify, and carry the broker entry", async () => {
  const [build, install, manage] = await Promise.all([
    source("deploy/windows/Build-OfflineBundle.ps1"),
    source("deploy/windows/Install-System.ps1"),
    source("deploy/windows/Manage-System.ps1"),
  ]);
  assert.match(functionBody(build, "Set-ReleaseSignatures"), /Maintenance-Broker\.ps1/);
  for (const text of [install, manage]) {
    assert.match(text, /Maintenance-Broker\.ps1/);
    assert.match(text, /Maintenance-Broker\.exe/);
    assert.match(text, /Assert-AuthenticodeFile/);
  }
  assert.match(manage, /function Set-MaintenanceBrokerTarget/);
  assert.match(manage, /Copy-Item[\s\S]*Maintenance-Broker\.ps1[\s\S]*\$newTools/);
  assert.match(manage, /Set-MaintenanceBrokerTarget -ToolsPath \$ToolsPath/);
});

test("test bundle double-click launchers explicitly opt into test-package policy", async () => {
  const [installCmd, manageCmd] = await Promise.all([
    source("deploy/windows/Install-System.cmd"),
    source("deploy/windows/Manage-System.cmd"),
  ]);
  for (const command of [installCmd, manageCmd]) {
    assert.match(command, /-AllowTestPackage/);
  }
});
