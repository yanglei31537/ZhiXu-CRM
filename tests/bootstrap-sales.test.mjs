import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import pg from "pg";

const text = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(await text("lib/bootstrap-sales.ts"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, { exports });
const parameterized = query => { let count = 0; return query.replaceAll("?", () => `$${++count}`); };

test("dashboard and reports count confirmed orders, not pending/exception/cancelled documents", async () => {
  const [route, reports] = await Promise.all([text("app/api/bootstrap/route.ts"), text("app/api/reports/route.ts")]);
  assert.match(route, /businessToday\(\)\.slice\(0, 7\)/);
  assert.match(route, /BOOTSTRAP_ORDER_SUMMARY_SQL/);
  assert.match(route, /Asia\/Shanghai/);
  assert.doesNotMatch(route, /date\('now'\)/);
  assert.match(reports, /o\.status IN \('stored','completed'\)/);
  assert.match(route, /Cache-Control.*private, no-store/);
});

test("workbench uses the same module registry and supplier/personnel have independent domains", async () => {
  const page = await text("app/page.tsx");
  assert.match(page, /workbenchShortcutCatalog: WorkbenchShortcut\[\] = navGroups/);
  assert.match(page, /id: "hr", label: "人事"/);
  assert.match(page, /section === "suppliers".*can\("suppliers.read"\).*view="suppliers"/);
  assert.match(page, /section === "products".*can\("products.read"\).*view="products"/);
  assert.doesNotMatch(page, /label: "商品与供应商"/);
});

test("real SQL preserves tenant scope, return business period, net invoice amount and zero/negative months", { skip: !process.env.DATABASE_URL }, async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    // Connection-local shadow tables only. No user business row is created or altered.
    await client.query(`CREATE TEMP TABLE orders(id integer,company_id integer,status text,order_date text,amount_including_tax numeric(18,2),tax_amount numeric(18,2),invoice_status text,migration_mode text DEFAULT 'live') ON COMMIT DROP;
      CREATE TEMP TABLE inventory_returns(company_id integer,order_id integer,kind text,business_date text,amount_including_tax numeric(18,2),tax_amount numeric(18,2),financial_status text) ON COMMIT DROP;
      INSERT INTO orders(id,company_id,status,order_date,amount_including_tax,tax_amount,invoice_status) VALUES
      (1,1,'stored','2026-10-10',100.01,13.01,'pending'),(2,1,'completed','2026-11-03',200.02,26.02,'pending'),
      (3,1,'pending_review','2026-11-03',900,90,'pending'),(4,1,'exception','2026-11-03',800,80,'pending'),
      (5,1,'cancelled','2026-11-03',700,70,'pending'),(6,2,'stored','2026-11-03',999,99,'pending'),
      (7,1,'stored','2026-11-04',50,5,'issued'),(8,1,'stored','2026-11-05',30,3,'pending');
      INSERT INTO inventory_returns VALUES
      (1,1,'sales_return','2026-11-06',20.01,2.01,'processed'),(1,2,'sales_return','2026-11-06',40.02,4.02,'processed'),
      (1,8,'sales_return','2026-11-06',30,3,'processed'),(2,6,'sales_return','2026-11-06',999,99,'processed'),
      (1,2,'purchase_return','2026-11-06',10,1,'processed'),(1,1,'sales_return','2026-12-01',10,1,'processed')`);
    const summary = (await client.query(parameterized(exports.BOOTSTRAP_ORDER_SUMMARY_SQL), [1, "2026-11"])).rows[0];
    assert.equal(summary.month_sales, "280.02"); assert.equal(summary.month_order_count, "3");
    assert.equal(summary.month_returned_sales, "90.03"); assert.equal(summary.month_net_sales, "189.99");
    assert.equal(summary.month_net_tax, "24.99");
    // Pending net is all-time and excludes full returns and already issued invoices.
    assert.equal(summary.pending_invoice_amount, "230.00"); assert.equal(summary.pending_invoice_count, "2");
    const months = (await client.query(parameterized(exports.BOOTSTRAP_MONTHLY_SALES_SQL), [1])).rows;
    assert.deepEqual(months.map(row => row.month), ["2026-10", "2026-11", "2026-12"]);
    assert.equal(months[1].net_sales, "189.99"); assert.equal(months[2].net_sales, "-10.00");
    const empty = (await client.query(parameterized(exports.BOOTSTRAP_ORDER_SUMMARY_SQL), [3, "2026-11"])).rows[0];
    assert.equal(Number(empty.month_sales), 0); assert.equal(Number(empty.pending_invoice_count), 0);
  } finally { await client.query("ROLLBACK").catch(() => {}); await client.end(); }
});
