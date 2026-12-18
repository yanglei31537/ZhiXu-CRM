import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import test from "node:test";
const out = await import("../lib/purchase-receipts-output.ts");
const { purchaseReceiptOutputUrl } = await import("../lib/purchase-receipts-output-model.ts");
const parse = extra => out.parsePurchaseReceiptOutput(new URLSearchParams({ companyId: "7", ...extra }));
const header = { id: 8, document_number: "PR8", document_id: 12, document_status: "posted", business_date: "2026-02-01", purchase_order_id: 3, order_number: "PO3", order_status: "closed", supplier_id: 2, supplier_name: "当前供应商", supplier_status: "inactive", warehouse_name: "当前仓库", warehouse_status: "active", line_count: 1, amount_excluding_tax: "0.33", tax_amount: "0.05", amount_including_tax: "0.38", return_state: "partial", return_count: 1, returned_net: "0.17", returned_tax: "0.03", returned_gross: "0.20", notes: "原收货备注", created_by: "当前姓名" };
const line = { id: 14, receipt_id: 8, receipt_line_id: 14, purchase_order_line_id: 4, product_id: 99, product_code: "00012", product_name: "历史商品", unit: "件", quantity: "1.000000", unit_price: "0.333333", tax_rate: "0.130000", amount_excluding_tax: "0.33", tax_amount: "0.05", amount_including_tax: "0.38", batch_number: "B1", business_date: "2026-02-01", returned_quantity: "0.500000", net_received_quantity: "0.500000", inventory_document_id: 12, inventory_document_line_id: 13 };
const returned = { ...line, id: 16, return_id: 17, return_number: "RET17", business_date: "2026-04-01", quantity: "0.500000", amount_excluding_tax: "0.17", tax_amount: "0.03", amount_including_tax: "0.20", notes: "退货核对依据", inventory_document_id: 18, inventory_document_line_id: 19 };
const document = { companyId: 7, companyName: "当前公司", scope: "detail", receiptId: 8, filters: { dateTo: "2026-02-28" }, receipts: [header], lines: [line], returns: [returned], snapshotHash: "b".repeat(64), generatedAt: "2026-11-06T00:00:00.000Z" };

test("output parser shares receipt filters and rejects pages, ambiguity, duplicate keys and unsupported sections", () => {
  const parsed = parse({ q: "A%_", dateFrom: "2015-01-01", dateTo: "2026-02-28", supplierId: "2", warehouseId: "3", purchaseOrderId: "4", returnState: "partial", scope: "detail" });
  assert.equal(parsed.query.q, "A%_"); assert.equal(parsed.query.dateFrom, "2015-01-01"); assert.equal(parsed.query.returnState, "partial"); assert.equal(parsed.scope, "detail");
  assert.equal(parse({ id: "8", format: "html" }).scope, "detail");
  for (const extra of [{ id: "8", scope: "summary" }, { format: "html" }, { scope: "invalid" }, { page: "1" }, { id: "8", q: "x" }, { revision: "1" }, { format: "pdf" }, { section: "bills" }, { dateTo: "2026-02-30" }, { supplierQuery: "a" }, { returnState: "" }]) assert.throws(() => parse(extra), e => e.status === 400);
  assert.throws(() => out.parsePurchaseReceiptOutput(new URLSearchParams("companyId=7&companyId=8")));
});

test("browser URL uses only applied filters, never page or empty strict parameters", () => {
  const uri = new URL(purchaseReceiptOutputUrl(7, { filters: { q: " A%_ ", dateFrom: "", supplierId: null, warehouseId: "9", returnState: "" } }, "summary", "csv"), "http://local");
  assert.equal(uri.pathname, "/api/purchasing/receipts/output"); assert.equal(uri.searchParams.get("q"), "A%_"); assert.equal(uri.searchParams.get("warehouseId"), "9"); assert.equal(uri.searchParams.has("dateFrom"), false); assert.equal(uri.searchParams.has("page"), false);
});

test("CSV preserves stored tax, decimal precision and separate current returns rather than recomputing original", () => {
  const csv = out.renderPurchaseReceiptCsv(document);
  assert.equal(csv.charCodeAt(0), 0xfeff); assert.equal(csv.split("\r\n").length, 4);
  for (const text of ["原收货行", "生成时当前已登记退货行", "0.333333", "0.05", "0.38", "0.03", "0.20", "2026-04-01", "receipt_business_date", "不代表当前库存、应付余额"]) assert.ok(csv.includes(text), text);
  assert.ok(csv.includes("原商品编码")); assert.ok(csv.includes("00012"));
});

test("all CSV strings including leading whitespace are protected against formula injection", () => {
  const csv = out.renderPurchaseReceiptCsv({ ...document, companyName: "@evil", lines: [{ ...line, product_name: ' \t=HYPERLINK("evil")' }], returns: [] });
  assert.ok(csv.includes('"\'@evil"')); assert.ok(csv.includes("' \t=HYPERLINK")); assert.ok(csv.includes('""evil""'));
});

test("summary has distinct original and return amounts and empty lists still produce headers", () => {
  const summary = { ...document, scope: "summary", receiptId: null, lines: [], returns: [] };
  const csv = out.renderPurchaseReceiptCsv(summary); assert.ok(csv.includes("原收货含税金额")); assert.ok(csv.includes("当前退货含税金额")); assert.ok(csv.includes('"0.38"')); assert.ok(csv.includes('"0.20"'));
  assert.equal(out.renderPurchaseReceiptCsv({ ...summary, receipts: [] }).split("\r\n").length, 2);
});

test("print is escaped A4 with all original and return rows, current names and truthful generation notice", () => {
  const unsafe = '<script>alert("x")</script><img src="x">';
  const html = out.renderPurchaseReceiptHtml({ ...document, companyName: unsafe, receipts: [{ ...header, notes: unsafe }], lines: Array.from({ length: 100 }, (_, i) => ({ ...line, id: i + 1, product_name: unsafe })), returns: Array.from({ length: 201 }, (_, i) => ({ ...returned, return_number: `RET-${i}`, notes: unsafe })) });
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script\b|<img\b|<iframe\b|<link\b/i); assert.ok(html.includes("RET-200")); assert.ok(html.includes("共 100 行")); assert.ok(html.includes("已停用"));
  for (const text of ["当前公司资料", "原收货金额", "不代表已实际打印", "不是历史签章原件", "生成时当前退货情况"]) assert.ok(html.includes(text), text);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1]; assert.match(css, /A4 landscape/); assert.match(css, /thead\{display:table-header-group\}/); assert.ok(out.PURCHASE_RECEIPT_OUTPUT_CSP.includes(createHash("sha256").update(css).digest("base64"))); assert.doesNotMatch(css, /url\(|@import|overflow:hidden/); assert.doesNotMatch(html, /\sstyle=/);
});

test("UTF-8 byte guard refuses an entire oversized file rather than returning partial rows", () => {
  assert.throws(() => out.renderPurchaseReceiptCsv({ ...document, lines: [{ ...line, product_name: "汉".repeat(3_000_000) }] }), e => e.status === 413 && e.code === "purchase_receipt_output_size_limit");
});

test("print uses receiving business Chinese status labels without changing CSV status codes", () => {
  const html = out.renderPurchaseReceiptHtml(document);
  assert.ok(html.includes("库存单状态 已过账")); assert.ok(html.includes("当前状态 剩余采购已结束"));
  assert.doesNotMatch(html, /库存单状态 posted|当前状态 closed/);
  for (const [code, label] of Object.entries({ draft: "草稿", approved: "已审核", partial_received: "部分收货", received: "已收齐", cancelled: "已取消", closed: "剩余采购已结束" })) {
    assert.ok(out.renderPurchaseReceiptHtml({ ...document, receipts: [{ ...header, order_status: code }] }).includes(`当前状态 ${label}`));
  }
  const csv = out.renderPurchaseReceiptCsv({ ...document, scope: "summary" });
  assert.ok(csv.includes('"posted"')); assert.ok(csv.includes('"closed"'));
  const unknown = out.renderPurchaseReceiptHtml({ ...document, receipts: [{ ...header, document_status: "<script>" }] });
  assert.ok(unknown.includes("未知状态（&lt;script&gt;）")); assert.doesNotMatch(unknown, /<script>/);
});

test("service requires all three permissions before touching DB and never requires financial read", async () => {
  const permissions = ["suppliers.read", "inventory.read", "reports.export"], db = { transaction() { throw new Error("permitted-no-query-test"); } };
  for (const missing of permissions) await assert.rejects(out.generatePurchaseReceiptOutput(db, parse(), { id: 1, displayName: "tester" }, permissions.filter(x => x !== missing)), e => e.status === 403);
  await assert.rejects(out.generatePurchaseReceiptOutput(db, parse(), { id: 1, displayName: "tester" }, permissions), /permitted-no-query-test/);
});

test("service rejects document or original-plus-return row overflow before detail reads or success audit", async () => {
  async function rejectWith(headers, aggregates, code, query = { scope: "detail" }) {
    const visited = [];
    const db = { transaction: callback => callback({ prepare(sql) {
      visited.push(sql);
      const statement = { bind() { return statement; }, async run() { return {}; }, async first() { return { name: "限额验证" }; }, async all() {
        if (sql.startsWith("SELECT r.id,r.business_date")) return { results: headers };
        if (sql.includes("AS return_count")) return { results: aggregates };
        throw new Error("unexpected detail read");
      } }; return statement;
    } }) };
    await assert.rejects(out.generatePurchaseReceiptOutput(db, parse(query), { id: 1, displayName: "tester" }, ["suppliers.read", "inventory.read", "reports.export"]), e => e.status === 413 && e.code === code);
    assert.ok(!visited.some(sql => sql.includes("INSERT INTO audit_logs") || sql.startsWith("SELECT l.id,")));
  }
  await rejectWith(Array.from({ length: 5001 }, (_, i) => ({ ...header, id: i + 1 })), [], "purchase_receipt_output_document_limit", {});
  await rejectWith(Array.from({ length: 201 }, (_, i) => ({ ...header, id: i + 1, line_count: 100 })), [], "purchase_receipt_output_row_limit");
  await rejectWith([header], [{ receipt_id: 8, return_line_count: 20000 }], "purchase_receipt_output_row_limit");
});

test("broken receipt source rows cannot silently turn into an incomplete file or success audit", async () => {
  const writes = [];
  const db = { transaction: callback => callback({ prepare(sql) {
    const statement = { bind() { return statement; }, async run() { if (sql.startsWith("INSERT")) writes.push(sql); return {}; }, async first() { return { name: "来源核对" }; }, async all() {
      return { results: sql.startsWith("SELECT r.id,r.business_date") ? [header] : [] };
    } }; return statement;
  } }) };
  await assert.rejects(out.generatePurchaseReceiptOutput(db, parse({ id: "8" }), { id: 1, displayName: "tester" }, ["suppliers.read", "inventory.read", "reports.export"]), e => e.status === 409 && e.code === "purchase_receipt_output_snapshot_invalid");
  assert.deepEqual(writes, []);
});

test("route and query retain same receipt filter scope, atomic audit, no financial payload or business mutation", async () => {
  const source = await readFile(new URL("../lib/purchase-receipts-output.ts", import.meta.url), "utf8"), route = await readFile(new URL("../app/api/purchasing/receipts/output/route.ts", import.meta.url), "utf8");
  assert.match(source, /purchaseReceiptReadScope\(q\)/); assert.match(source, /REPEATABLE READ/); assert.match(source, /returnsBasis: "current_at_generation"/); assert.match(source, /actualPrintingConfirmed: false, financialLedgerIncluded: false/);
  assert.doesNotMatch(source, /FROM settlement_|JOIN settlement_|INSERT INTO inventory_|UPDATE purchase_|DELETE FROM/);
  for (const permission of ["suppliers.read", "inventory.read", "reports.export"]) assert.ok(route.includes(`"${permission}"`));
  assert.match(route, /noStore\(jsonError\(error\)\)/); assert.match(route, /sandbox allow-modals/);
});
