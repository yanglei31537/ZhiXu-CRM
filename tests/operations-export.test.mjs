import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const { csvCell } = await import("../lib/csv.ts");
const { parseOperationsExport, operationsExportPermissions, OPERATIONS_EXPORT_LIMITS } = await import("../lib/operations-export.ts");

test("shared CSV serializer preserves Chinese quotes/newlines and neutralizes formulas", () => {
  assert.equal(csvCell('客户,"一部"\n办公室'), '"客户,""一部""\n办公室"');
  for (const text of ["=SUM(1,2)", " +cmd", "\t@SUM(A1)", "-1+2", "\r\n=1"]) assert.ok(csvCell(text).startsWith('"\''));
  assert.equal(csvCell("0010123456789"), '"0010123456789"');
});

test("export parser accepts only genuine module filters and strict dates", () => {
  const base = { companyId: 1, module: "purchasing", format: "summary", q: "供应商", dateFrom: "2010-01-01", dateTo: "2026-01-31", status: "approved" };
  assert.equal(parseOperationsExport(base).status, "approved");
  for (const patch of [{ companyId: 0 }, { dateFrom: "2026-02-30" }, { dateFrom: "2027-01-01" }, { status: "hidden" }, { page: 1 }, { module: "sales-fulfillment", status: "approved" }, { direction: "payable" }]) assert.throws(() => parseOperationsExport({ ...base, ...patch }));
  assert.equal(parseOperationsExport({ companyId: 1, module: "settlements", format: "detail", status: "refund_due", direction: "receivable" }).status, "refund_due");
});

test("exports require report read and export plus original module visibility", () => {
  for (const name of ["purchasing", "sales-fulfillment", "settlements", "returns"]) {
    const permissions = operationsExportPermissions(name);
    assert.ok(permissions.includes("reports.export")); assert.ok(permissions.includes("reports.read"));
  }
  assert.ok(operationsExportPermissions("purchasing").includes("suppliers.read"));
  assert.ok(operationsExportPermissions("sales-fulfillment").includes("orders.read"));
  assert.ok(operationsExportPermissions("returns", "sales_return").includes("orders.read"));
  assert.ok(!operationsExportPermissions("returns", "sales_return").includes("suppliers.read"));
  assert.ok(operationsExportPermissions("returns", "purchase_return").includes("suppliers.read"));
  assert.equal(OPERATIONS_EXPORT_LIMITS.documents, 5000); assert.equal(OPERATIONS_EXPORT_LIMITS.rows, 20000);
});

test("all four independent modules expose scoped export and old report shares csvCell", async () => {
  for (const name of ["PurchasingPage", "SalesFulfillmentPage", "SettlementsPage", "ReturnsPage"]) {
    const text = await readFile(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8");
    assert.match(text, /<OperationsExportButton companyId=\{companyId\}/); assert.match(text, /filters=\{\{ q: query/);
  }
  const oldReport = await readFile(new URL("../app/api/reports/export/route.ts", import.meta.url), "utf8");
  assert.match(oldReport, /import \{ csvCell \} from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/csv"/);
  const button = await readFile(new URL("../app/components/OperationsExportButton.tsx", import.meta.url), "utf8");
  assert.match(button, /5,000笔单据、20,000行明细或8MiB/);
  assert.match(button, /日期可能超出主单日期范围/);
  assert.match(button, /role="alert"/);
});

test("sales export labels historical order modes and never derives present fulfillment from their original quantities", async () => {
  const source = await readFile(new URL("../lib/operations-export.ts", import.meta.url), "utf8");
  assert.match(source, /CASE WHEN o\.migration_mode<>'live' THEN 'historical'/);
  assert.match(source, /CASE WHEN o\.migration_mode='live' THEN quantities\.shipped::text ELSE '—' END AS fulfilled/);
  assert.match(source, /CASE WHEN o\.migration_mode='live' THEN \(quantities\.quantity-quantities\.shipped\)::text ELSE '—' END AS remaining/);
  assert.match(source, /历史销售订单行（仅归档，不参与发货）/);
  assert.match(source, /'fulfilled',CASE WHEN s\.migration_mode='live' THEN shipped\.quantity::text ELSE '—' END/);
  assert.match(source, /'remaining',CASE WHEN s\.migration_mode='live' THEN \(i\.quantity-shipped\.quantity\)::text ELSE '—' END/);
  assert.match(source, /\["migration_mode", "订单业务模式"\]/);
  assert.match(source, /\["fulfillment_status", "履约进度代码"\]/);
});
