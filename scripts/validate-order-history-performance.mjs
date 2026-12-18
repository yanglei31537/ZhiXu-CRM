import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-order-history-performance")) throw new Error("Explicit isolated performance validation required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_orderperf_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_orderperf_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false;
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  await pool.query("INSERT INTO companies(id,name,tax_number) VALUES (1,'性能隔离甲','TESTCOMPANY0000001'),(2,'性能隔离乙','TESTCOMPANY0000002')");
  await pool.query("INSERT INTO customer_groups(id,company_id,code,name) VALUES (1,1,'G1','性能客户集团甲'),(2,2,'G2','性能客户集团乙')");
  await pool.query("INSERT INTO customers(id,company_id,customer_group_id,code,name) SELECT n,CASE WHEN n<=10 THEN 1 ELSE 2 END,CASE WHEN n<=10 THEN 1 ELSE 2 END,'C-'||n,'性能主体'||n FROM generate_series(1,20) n");
  await pool.query(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,customer_order_number,order_date,status,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT CASE WHEN n<=60000 THEN 1 ELSE 2 END,'PERF-'||n,CASE WHEN n<=60000 THEN 1 ELSE 2 END,
      CASE WHEN n<=60000 THEN 1+(n%10) ELSE 11+(n%10) END,'CUSTOMER-'||n,DATE '2010-01-01'+(n%3650),
      CASE WHEN n%997=0 THEN 'exception' WHEN n%4=0 THEN 'cancelled' WHEN n%4=1 THEN 'completed' WHEN n%4=2 THEN 'stored' ELSE 'pending_review' END,
      100,13,113,0.13 FROM generate_series(1,120000) n`);
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT o.company_id,o.id,n,'SKU-'||n,'性能明细'||n,1,50,50,6.5,56.5,0.13 FROM orders o CROSS JOIN generate_series(1,2) n`);
  await pool.query("ANALYZE orders; ANALYZE order_items; ANALYZE customers; ANALYZE customer_groups; ANALYZE inventory_returns;");
  console.log("Seeded isolated fixture: 120000 orders, 240000 detail rows, 2 companies, 20 customers, 10 historical years");

  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { getOrderList } = await import("../lib/order-list-service.ts");
  const walk = node => [node, ...(node.Plans ?? []).flatMap(walk)];
  const results = [];
  for (const scenario of [
    { name: "company_first_page", params: {}, expectedIndex: "orders_company_date_id_idx" },
    { name: "company_later_page", params: { page: "40" }, expectedIndex: "orders_company_date_id_idx" },
    { name: "customer_history", params: { customerId: "3" }, expectedIndex: "orders_company_customer_date_id_idx" },
    { name: "rare_exception_status", params: { status: "exception" }, expectedIndex: "orders_company_status_date_id_idx" },
    { name: "business_date_window", params: { dateFrom: "2018-01-01", dateTo: "2018-12-31" }, expectedIndex: "orders_company_date_id_idx" },
  ]) {
    const client = await pool.connect(), captured = [];
    let response;
    try {
      await client.query("BEGIN");
      const executor = { query: (sql, values) => { if (/^SELECT|^WITH/i.test(sql)) captured.push({ sql, values }); return client.query(sql, values); } };
      response = await getOrderList(new PostgresDatabase(pool, executor, true), 1, new URLSearchParams({ companyId: "1", includeCancelled: "1", pageSize: "20", ...scenario.params }));
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    assert.equal(response.orders.length, 20); assert.ok(response.orders.every(row => Number(row.company_id) === 1 && row.items.length === 2));
    const pageQuery = captured.find(query => query.sql.includes("ORDER BY o.order_date DESC,o.id DESC LIMIT"));
    const itemQuery = captured.find(query => query.sql.includes("FROM order_items i LEFT JOIN LATERAL"));
    const countQuery = captured.find(query => query.sql.includes("COUNT(*)::integer AS all_count"));
    assert.ok(pageQuery && itemQuery && countQuery);
    assert.equal(itemQuery.values.length, 21, "detail query binds one company plus only the 20 current order IDs");
    const explain = async query => (await pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query.sql}`, query.values)).rows[0]["QUERY PLAN"][0];
    const pagePlan = await explain(pageQuery), itemPlan = await explain(itemQuery), countPlan = await explain(countQuery);
    const pageNodes = walk(pagePlan.Plan), itemNodes = walk(itemPlan.Plan);
    assert.ok(pageNodes.some(node => node["Index Name"] === scenario.expectedIndex), `${scenario.name}: expected index ${scenario.expectedIndex}`);
    assert.ok(!pageNodes.some(node => node["Relation Name"] === "orders" && node["Node Type"].includes("Seq Scan")), "page retrieval must use an order index");
    assert.ok(!itemNodes.some(node => node["Relation Name"] === "order_items" && node["Node Type"].includes("Seq Scan")), "current page details must not scan all history items");
    assert.equal(itemPlan.Plan["Actual Rows"], 40);
    const detailRowsVisited = itemNodes.filter(node => node["Relation Name"] === "order_items").reduce((sum, node) => sum + (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"], 0);
    assert.ok(detailRowsVisited <= 80, "detail fetch should visit only the small current page, never all 240000 rows");
    const summary = { scenario: scenario.name, total: response.total, index: scenario.expectedIndex, pageMs: pagePlan["Execution Time"], countMs: countPlan["Execution Time"], detailsMs: itemPlan["Execution Time"], detailRowsReturned: itemPlan.Plan["Actual Rows"], detailRowsVisited, countsMayScanMatchingHeaders: true };
    results.push(summary); console.log(`PASS ${JSON.stringify(summary)}`);
  }
  console.log(JSON.stringify({ status: "PASS", scenarios: results.length, fixtureOrders: 120000, fixtureItems: 240000, userBusinessDataTouched: false, scope: "Actual production list SQL; totals still count matching order headers; OFFSET later pages are not constant-time" }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated order history performance database"); }
  await admin.end();
}
