import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { migrationConflicts } = await import("../lib/migration-workspace-lookups.ts");

function item(id, code, externalKey, decision = "create") {
  return { id, entity: "product", normalized: { code }, externalKey, decision };
}

test("product scope and keys are bound for each batch, including the short final batch", async () => {
  const rows = Array.from({ length: 501 }, (_, n) => item(n + 1, " c" + n, " X'" + n + " "));
  const sizes = [];
  const db = new PostgresDatabase({
    async query(sql, [company, provider, body, entity, ...filters]) {
      assert.deepEqual([company, provider, entity], [33, "legacy", "product"]);
      assert.doesNotMatch(sql, /X'\d/);
      const inputs = JSON.parse(body);
      const keys = inputs.map(i => i.external_key);
      assert.deepEqual(filters, [...keys, ...keys, ...inputs.map(i => i.code)]);
      sizes.push(inputs.length);
      return { rows: inputs, rowCount: inputs.length };
    },
  });
  const result = await migrationConflicts(db, 33, { source_provider: " LeGaCy " }, rows);
  assert.deepEqual(sizes, [500, 1]);
  assert.equal(result.size, 501);
});

// A session's temporary clones keep the real expression indexes. Autovacuum
// cannot refresh their statistics between fixture creation and EXPLAIN.
test("product checks do not rescan a growing source per input when statistics lag behind", {
  skip: process.env.ZHIXU_TEST_MIGRATION !== "1", timeout: 60000,
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && /^\/(zx_migration2|test_repeat_migration)$/.test(url.pathname));
  assert.ok(process.env.STORAGE_DRIVER === "local" && process.env.LOCAL_STORAGE_PATH && process.env.MIGRATIONS_PATH);
  const runtime = await import("../db/runtime.ts");
  await runtime.ensureDatabase();
  const pool = runtime.getPostgresPool();
  const client = await pool.connect();
  t.after(async () => {
    try { await client.query("ROLLBACK"); } finally { client.release(); await pool.end(); }
  });
  await client.query("BEGIN");
  for (const table of ["products", "migration_entity_links", "product_external_codes"]) {
    await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
  }
  const insertProducts = (from, to) => client.query(`INSERT INTO products(id,company_id,code,name)
    SELECT n,1,' p'||n||' ','test' FROM generate_series($1::int,$2::int) n`, [from, to]);
  await insertProducts(1, 17000);
  await client.query("ANALYZE products");
  await insertProducts(17001, 20000);
  await client.query(`INSERT INTO migration_entity_links(id,company_id,source_provider,entity_type,external_key,local_entity_id,record_id)
    SELECT id,1,' Legacy ','product',' k'||id||' ',id,id FROM products`);
  await client.query(`INSERT INTO product_external_codes(id,company_id,product_id,source_system,external_code)
    SELECT id,1,id,' Legacy ',' k'||id||' ' FROM products`);
  await client.query("INSERT INTO products(id,company_id,code,name) VALUES(20001,2,'P20001','other')");
  await client.query(`INSERT INTO migration_entity_links(id,company_id,source_provider,entity_type,external_key,local_entity_id,record_id) VALUES
    (20001,2,'legacy','product','K20001',20001,20001), (20002,1,'other','product','K20001',1,20002),
    (20003,1,'legacy','customer','K20001',2,20003), (20004,1,'legacy','product','link',3,20004)`);
  await client.query(`INSERT INTO product_external_codes(id,company_id,product_id,source_system,external_code) VALUES
    (20001,2,20001,'legacy','K20001'), (20002,1,1,'other','K20001'), (20003,1,4,'legacy','alias')`);

  let plan;
  const db = new PostgresDatabase(pool, {
    async query(sql, args) {
      const result = await client.query("EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) " + sql, args);
      plan = result.rows[0]["QUERY PLAN"][0].Plan;
      return client.query(sql, args);
    },
  }, true);
  const inputs = Array.from({ length: 500 }, (_, i) => item(i + 1, "P" + (20001 + i), "K" + (20001 + i)));
  const check = async () => {
    const result = await migrationConflicts(db, 1, { source_provider: " LEGACY " }, inputs);
    assert.equal(result.size, 500);
    const visit = node => {
      // Do not set machine-dependent wall-clock thresholds or require one
      // particular index. Both a single scan and bounded index probes are OK.
      for (const field of ["Rows Removed by Join Filter", "Rows Removed by Filter"]) {
        assert.ok((node[field] ?? 0) * node["Actual Loops"] <= 500 * 500, "unbounded candidate comparisons");
      }
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan);
    return result;
  };
  const empty = await check();
  for (const [id, value] of empty) {
    assert.deepEqual(value, { record_id: id, code_exists: false, link_target: null, alias_target: null, tax_exists: false });
  }
  inputs[0] = item(1, " P1 ", " k2 ", "reuse");
  inputs[1] = item(2, "P1", "alias");
  inputs[2] = item(3, "P20001", "link");
  inputs[3] = item(4, "P20000", "K20000");
  const mixed = await check();
  const flags = id => {
    const row = mixed.get(id);
    return [row.code_exists, row.link_target, row.alias_target];
  };
  assert.deepEqual(flags(1), [true, 2, 2]);
  assert.deepEqual(flags(2), [true, null, 4]);
  assert.deepEqual(flags(3), [false, 3, null]);
  assert.deepEqual(flags(4), [true, 20000, 20000]);
  await client.query("ANALYZE product_external_codes");
  assert.deepEqual(await check(), mixed);
  await client.query("ANALYZE migration_entity_links");
  assert.deepEqual(await check(), mixed);
});
