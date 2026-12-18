/** Read-only upgrade evidence. Prints counts and hashes, never records, credentials or connection strings. */
import pg from "pg";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

process.loadEnvFile(fileURLToPath(new URL("../.env.local", import.meta.url)));
if (process.argv.slice(2).some(arg => arg !== "--warehouse-locations-upgrade-evidence")) throw new Error("Unsupported fingerprint option");
const locationUpgrade = process.argv.includes("--warehouse-locations-upgrade-evidence");
const excludedTables = locationUpgrade ? ["audit_logs", "warehouse_locations", "warehouse_location_versions", "warehouse_location_requests"] : ["audit_logs", "sales_stock_reservations", "sales_stock_reservation_events"];
const url = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || url.port !== "55432") throw new Error("Only development PostgreSQL 55432 is allowed");
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const names = (await client.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind='r' AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='company_id' AND NOT a.attisdropped)
    AND c.relname<>ALL($1::text[]) ORDER BY c.relname`, [excludedTables])).rows.map(row => row.relname);
  const tables = {};
  for (const name of names) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error("Unexpected table identifier");
    // 0060 adds only transaction metadata to old sales rows; business fields must stay identical.
    tables[name] = (await client.query(`SELECT count(*)::integer AS count,md5(COALESCE(string_agg(payload,'' ORDER BY payload),'')) AS hash
      FROM (SELECT (to_jsonb(t)-'creation_transaction_id')::text AS payload FROM public."${name}" t) rows`)).rows[0];
  }
  const reserved = (await client.query("SELECT count(*)::integer AS nonzero FROM inventory_balances WHERE quantity_reserved<>0")).rows[0].nonzero;
  console.log(JSON.stringify({ readonly: true, excludedTables, tableCount: names.length, hash: createHash("sha256").update(JSON.stringify(tables)).digest("hex"), nonzeroReservedBalances: reserved, tables }));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
