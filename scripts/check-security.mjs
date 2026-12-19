import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Keep an explicit list. This check takes no target URL, credentials or database.
const suites = [
  "auth-security",
  "module-permission-boundaries",
  "employee-access",
  "account-avatar",
  "assistant-media",
  "assistant-office",
  "assistant-text",
  "warehouse-finance-permissions",
  "warehouse-locations-http",
  "runtime-error-presentation",
  "ai-service-routing",
  "email-security",
  "windows-delivery",
  "company-connection",
  "company-desktop-runtime",
  "server-network",
  "docs-version",
  "security-capacity",
];
const env = { NODE_ENV: "test", APP_ENV: "test", DEMO_MODE: "false", NEXT_TELEMETRY_DISABLED: "1" };
for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "TZ"]) {
  if (process.env[key]) env[key] = process.env[key];
}
const result = spawnSync(process.execPath, [
  "--experimental-strip-types", "--test", "--test-concurrency=2",
  ...suites.map(name => "tests/" + name + ".test.mjs"),
], {
  cwd: fileURLToPath(new URL("../", import.meta.url)),
  stdio: "inherit", windowsHide: true, env,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
