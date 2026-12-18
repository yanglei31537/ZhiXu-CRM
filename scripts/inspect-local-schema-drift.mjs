/** Compare local development schema with a freshly migrated disposable database. */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-schema-comparison")) throw new Error("Requires isolated comparison confirmation");
const url = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "55432") throw new Error("Local development only");
const name = `zhixu_validation_schema_${randomUUID().replaceAll("-", "")}`;
if (!/^zhixu_validation_schema_[a-f0-9]{32}$/.test(name)) throw new Error("Invalid disposable database name");
const local = new pg.Pool({ connectionString: url.href, max: 1 });
let expected;
let created = false;
const catalog = `
 SELECT 'column' AS kind,c.relname||'.'||a.attname AS key,format_type(a.atttypid,a.atttypmod)||' NOT NULL='||a.attnotnull::text||' DEFAULT='||COALESCE(pg_get_expr(d.adbin,d.adrelid),'') AS definition
 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
 UNION ALL
 SELECT 'constraint',c.relname||'.'||x.conname,pg_get_constraintdef(x.oid)
 FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
 UNION ALL
 SELECT 'trigger',c.relname||'.'||t.tgname,pg_get_triggerdef(t.oid)
 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal
 UNION ALL
 SELECT 'index',tablename||'.'||indexname,indexdef FROM pg_indexes WHERE schemaname='public'
 ORDER BY kind,key`;
try {
  await local.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(url.href); target.pathname = `/${name}`;
  expected = new pg.Pool({ connectionString: target.href, max: 1 });
  await migrate(drizzle(expected), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const actualRows = (await local.query(catalog)).rows;
  const expectedRows = (await expected.query(catalog)).rows;
  const actual = new Map(actualRows.map(r => [`${r.kind}:${r.key}`, r]));
  const differences = [];
  for (const row of expectedRows) {
    const key = `${row.kind}:${row.key}`, existing = actual.get(key);
    if (!existing || row.definition !== existing.definition) differences.push({ ...row, actual: existing?.definition ?? null });
    actual.delete(key);
  }
  console.log(JSON.stringify({ actualObjects: actualRows.length, expectedObjects: expectedRows.length, differences, extra: [...actual.values()] }, null, 2));
} finally {
  await expected?.end();
  if (created) {
    await local.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]);
    await local.query(`DROP DATABASE "${name}"`);
  }
  await local.end();
}
