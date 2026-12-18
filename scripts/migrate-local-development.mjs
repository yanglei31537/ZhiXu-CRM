import { mkdir, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const allowedArguments = new Set(["--confirm-local-development", "--backup-only"]);
if (!process.argv.includes("--confirm-local-development") || process.argv.slice(2).some(arg => !allowedArguments.has(arg))) throw new Error("Requires --confirm-local-development, optionally --backup-only; never use for a delivered production installation");
const root = fileURLToPath(new URL("../", import.meta.url));
process.loadEnvFile(join(root, ".env.local"));
const url = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || url.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const directory = join(root, "work", "local-validation-backups");
await mkdir(directory, { recursive: true });
const backup = join(directory, `before-development-migrations-${new Date().toISOString().replaceAll(/[:.]/g, "-")}.dump`);
const executable = join(process.env.LOCALAPPDATA, "ZhiXuDev", "PostgreSQLRuntime", "bin", "pg_dump.exe");
const result = spawnSync(executable, ["--host", url.hostname, "--port", url.port, "--username", decodeURIComponent(url.username), "--dbname", decodeURIComponent(url.pathname.slice(1)), "--format=custom", "--file", backup], {
  windowsHide: true, encoding: "utf8", env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: "10" },
});
if (result.status !== 0) throw new Error(`Backup failed; migrations NOT executed (${result.error?.message ?? result.stderr.trim()})`);
if ((await stat(backup)).size < 1000) throw new Error("Backup is unexpectedly small; migrations NOT executed");
console.log(`Backup saved: ${backup}`);
if (process.argv.includes("--backup-only")) { console.log("Backup only: migration journal and database were not modified"); process.exit(0); }
const pool = new pg.Pool({ connectionString: url.href, max: 1 });
const client = await pool.connect();
try {
  await client.query("SELECT pg_advisory_lock(hashtext('system-management-drizzle-migrations-v1'))");
  await migrate(drizzle(client), { migrationsFolder: join(root, "drizzle-postgres") });
  console.log(`Migrations applied: ${(await client.query("SELECT COUNT(*)::integer AS count FROM drizzle.__drizzle_migrations")).rows[0].count}; existing business data retained`);
} finally {
  await client.query("SELECT pg_advisory_unlock(hashtext('system-management-drizzle-migrations-v1'))").catch(() => undefined);
  client.release(); await pool.end();
}
