import pg from "pg";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const url = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || url.port !== "55432") throw new Error("Local development only");
const pool = new pg.Pool({ connectionString: url.href, max: 1 });
try {
  const triggers = await pool.query("SELECT t.tgname,c.relname,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relname LIKE 'production%' ORDER BY c.relname,t.tgname");
  const migrations = await pool.query("SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at");
  const sql = await readFile(new URL("../drizzle-postgres/0039_production_material_flow.sql", import.meta.url), "utf8");
  const hash = createHash("sha256").update(sql).digest("hex");
  const journal = JSON.parse(await readFile(new URL("../drizzle-postgres/meta/_journal.json", import.meta.url), "utf8"));
  const mismatches = [];
  for (const entry of journal.entries) {
    const applied = migrations.rows.find(row => String(row.created_at) === String(entry.when));
    if (!applied) continue;
    const source = await readFile(new URL(`../drizzle-postgres/${entry.tag}.sql`, import.meta.url), "utf8");
    const expected = createHash("sha256").update(source).digest("hex");
    if (applied.hash !== expected) mismatches.push({ tag: entry.tag, appliedHash: applied.hash, sourceHash: expected });
  }
  const purchaseRows = (await pool.query("SELECT (SELECT count(*) FROM purchase_orders) AS orders,(SELECT count(*) FROM purchase_receipt_lines) AS receipt_lines,(SELECT count(*) FROM production_boms) AS boms,(SELECT count(*) FROM production_work_orders) AS work_orders")).rows[0];
  console.log(JSON.stringify({ triggers: triggers.rows, migrationCount: migrations.rows.length, migration39: migrations.rows[39], source39Hash: hash, lastMigration: migrations.rows.at(-1), mismatches, purchaseRows }, null, 2));
} finally { await pool.end(); }
