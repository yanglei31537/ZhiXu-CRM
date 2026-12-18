import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { inspectMigrationIntegrity } from "./migration-integrity.mjs";

// Read-only acceptance evidence; never resets or seeds the user's database.
const root = fileURLToPath(new URL("../", import.meta.url));
process.loadEnvFile(join(root, ".env.local"));
const url = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || url.port !== "55432") throw new Error("Only development PostgreSQL 55432 is allowed");
const pool = new pg.Pool({ connectionString: url.href, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN READ ONLY");
  const migrations = (await client.query("SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at,id")).rows;
  const journal = JSON.parse(await readFile(join(root, "drizzle-postgres/meta/_journal.json"), "utf8"));
  const latest = journal.entries.at(-1).tag;
  const expectedHash = createHash("sha256").update(await readFile(join(root, "drizzle-postgres", latest + ".sql"))).digest("hex");
  const sourceHashes = new Map(await Promise.all(journal.entries.map(async entry => [entry.tag, createHash("sha256").update(await readFile(join(root, "drizzle-postgres", entry.tag + ".sql"))).digest("hex")])));
  const integrity = inspectMigrationIntegrity(journal.entries, migrations, sourceHashes);
  const counts = {};
  for (const table of ["customers", "orders", "company_departments", "employees", "inventory_openings", "inventory_stocktakes", "purchase_order_closures", "production_material_returns", "production_material_return_lines", "operation_request_fences", "sales_stock_reservations", "sales_stock_reservation_events"]) {
    counts[table] = (await client.query(`SELECT COUNT(*)::integer AS count FROM ${table} WHERE company_id=$1`, [50])).rows[0].count;
  }
  const hashMatches = migrations.at(-1)?.hash === expectedHash;
  console.log(JSON.stringify({ migrationCount: migrations.length, expectedMigrationCount: journal.entries.length, latest, hashMatches, migrationHistoryIntegrity: integrity, company50Counts: counts }, null, 2));
  if (!hashMatches || !integrity.valid || migrations.length !== journal.entries.length) process.exitCode = 1;
} finally {
  await client.query("ROLLBACK").catch(() => undefined);
  client.release();
  await pool.end();
}
