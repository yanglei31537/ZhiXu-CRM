import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as crypto from "node:crypto";
import ts from "typescript";
import { csvCell } from "../lib/csv.ts";

const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
class AuthError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
const quotation = {}, exports = {};
const deps = { "node:crypto": crypto, "./auth": { AuthError }, "./csv": { csvCell }, "./enterprise-api-security": { safeAuditJson: JSON.stringify }, "./business-date": {} };
vm.runInNewContext(compile(await readFile(new URL("../lib/quotation-output.ts", import.meta.url), "utf8")), { exports: quotation, require: name => deps[name] });
const source = await readFile(new URL("../lib/inventory-opening-output.ts", import.meta.url), "utf8");
vm.runInNewContext(compile(source), { exports, URLSearchParams, Buffer, Date, require: name => name === "./quotation-output" ? quotation : deps[name] });
const header = { id: 7, openingNumber: "OP7", revision: 3, status: "reversed", cutoffDate: "2026-01-01", costBasis: "book_cost", sourceAmount: "99999999999999.99", inventoryCostAmount: "99999999999999.994999999999", roundingDifference: "-0.004999999999", documentId: 8, reversalDocumentId: 10, correctsOpeningId: 5, corrections: "12/OP12/draft", sourceProjectId: "MIG1", sourceProjectRevision: 9 };
const line = { id: 13, lineNumber: 1, productCode: "00123", productName: "精密中文商品", unit: "件", quantity: "99999999999999.999999", unitCost: "0.000001", sourceAmount: "100000000.00", inventoryCostAmount: "99999999.999999999999", roundingDifference: "0.000000000001", sourceRecordId: 15, sourceRecordRevision: 4, documentLineId: 19 };
const document = { companyId: 1, companyName: "测试公司", mode: "detail", filters: { q: "", status: "", warehouseId: 0 }, headers: [header], lines: [line], snapshotHash: "b".repeat(64), generatedAt: "2026-11-06T00:00:00.000Z" };
test("strict output params distinguish list filters from exact selected detail revision", () => {
  assert.equal(exports.parseOpeningOutput(new URLSearchParams("companyId=1&q=%25&status=reversed&warehouseId=6")).q, "%");
  assert.equal(exports.parseOpeningOutput(new URLSearchParams("companyId=1&id=7&revision=3&format=html")).revision, 3);
  for (const q of ["companyId=1&format=html", "companyId=1&id=7", "companyId=1&id=7&revision=3&q=", "companyId=1&revision=3", "companyId=1&status=constructor", "companyId=1&format=pdf", "companyId=1&page=1", "companyId=1&companyId=2", "companyId=9007199254740992", "companyId=1&q=" + "x".repeat(121)]) assert.throws(() => exports.parseOpeningOutput(new URLSearchParams(q)), error => error.code === "opening_output_input_invalid");
});
test("CSV has BOM, exact original decimal strings, full trace and formula escaping", () => {
  const csv = exports.renderOpeningCsv({ ...document, headers: [{ ...header, reason: ' \t=HYPERLINK("evil")' }], lines: [{ ...line, productName: "@bad" }] });
  assert.equal(csv.charCodeAt(0), 0xfeff); assert.ok(csv.includes(line.quantity)); assert.ok(csv.includes(header.inventoryCostAmount)); assert.ok(csv.includes('"\'@bad"')); assert.ok(csv.includes("' \t=HYPERLINK"));
  for (const label of ["冲销库存单据ID", "更正原期初单ID", "来源项目版本", "来源记录版本", "承接库存单据明细ID", "舍入差额"]) assert.ok(csv.includes(label));
  assert.ok(csv.includes("book_cost")); assert.ok(csv.includes("非") || csv.includes("不是")); assert.ok(csv.includes("\r\n"));
});
test("HTML print escapes all free text with hash-CSP, no scripts/network, full 500 lines printable", () => {
  const unsafe = '<script>alert("bad")</script><img src=x onerror=evil()>', html = exports.renderOpeningHtml({ ...document, companyName: unsafe, headers: [{ ...header, reason: unsafe }], lines: Array.from({ length: 500 }, (_, i) => ({ ...line, lineNumber: i + 1, productName: unsafe })) });
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script\b|<img\b|<iframe\b|<link\b/i); assert.ok(html.includes("<td>500</td>"));
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1]; assert.ok(exports.OPENING_OUTPUT_CSP.includes(crypto.createHash("sha256").update(css).digest("base64"))); assert.match(css, /thead\{display:table-header-group\}/); assert.doesNotMatch(css, /url\(|@import|overflow:hidden/);
  assert.match(html, /不会自动打印/); assert.match(html, /非总账记账凭证/); assert.match(html, /已冲销单不代表现存库存/);
});

test("A4 print places a compact three-column summary and exact totals before the detail table", () => {
  const html = exports.renderOpeningHtml(document), tableStart = html.indexOf('<table aria-label="库存期初商品明细">');
  const prefix = html.slice(html.indexOf("<main>"), tableStart), css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.equal((prefix.match(/class="meta-item"/g) ?? []).length, 6);
  assert.ok(prefix.includes('aria-label="期初成本汇总"'));
  for (const amount of [header.sourceAmount, header.inventoryCostAmount, header.roundingDifference]) assert.ok(prefix.includes(amount));
  assert.doesNotMatch(prefix, /来源迁移项目ID|冲销库存单据ID|制单时间|更正原期初单ID/);
  assert.match(css, /\.meta-grid\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(css, /@page\{size:A4 landscape;margin:12mm\}/);
  assert.match(css, /thead\{display:table-header-group\}/);
  assert.match(html, /class="continuation"[\s\S]*?OP7[\s\S]*?V3[\s\S]*?2026-01-01/);
  assert.doesNotMatch(html, /\sstyle=/, "column widths must live in the hash-authorized stylesheet, not blocked inline attributes");
  assert.equal([...css.matchAll(/\.col-\d+\{width:(\d+)%\}/g)].reduce((sum, match) => sum + Number(match[1]), 0), 100);
});

test("print hides blank optional metadata without losing existing source, reversal or correction provenance", () => {
  const complete = { ...header, warehouseId: 4, warehouseCode: "WAREHOUSE-LONG-" + "X".repeat(80), warehouseName: "原仓库", lineCount: 1, batchManaged: "是", documentNumber: "ADJ8", documentDate: "2026-01-01", reversalDocumentNumber: "REV10", reversalDocumentDate: "2026-02-02", correctsOpeningNumber: "OP5", createdBy: "制单人", createdAt: "2026-01-02T08:00:00+08:00", approvedBy: "审核人", approvedAt: "2026-01-03T08:00:00+08:00", cancelReason: null, reverseReason: "依据原账冲销更正", reason: "源账库存承接依据" };
  const html = exports.renderOpeningHtml({ ...document, headers: [complete], lines: [{ ...line, productId: 17, batchNumber: "BATCH-LONG-" + "9".repeat(100), zeroCostReason: "原账的零成本依据" }] });
  for (const key of ["sourceProjectId", "sourceProjectRevision", "documentId", "documentNumber", "documentDate", "reversalDocumentId", "reversalDocumentNumber", "reversalDocumentDate", "correctsOpeningId", "correctsOpeningNumber", "corrections", "reverseReason", "createdBy", "createdAt", "approvedBy", "approvedAt"]) assert.ok(html.includes(`data-field="${key}"`), key);
  assert.doesNotMatch(html, /data-field="cancelReason"/);
  assert.ok(html.indexOf('aria-label="来源与关联单据"') > html.indexOf("</table>"));
  assert.ok(html.includes(complete.warehouseCode)); assert.ok(html.includes(line.quantity)); assert.ok(html.includes(line.unitCost)); assert.ok(html.includes(line.inventoryCostAmount));
  for (const value of ["商品 ID 17", "期初明细 ID 13", "来源记录 ID：15", "来源版本：4", "承接库存行 ID：19", "原账的零成本依据"]) assert.ok(html.includes(value), value);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1]; assert.match(css, /overflow-wrap:anywhere/); assert.match(css, /\.line-group\{break-inside:avoid;page-break-inside:avoid\}/); assert.doesNotMatch(css, /text-overflow:ellipsis|line-clamp|overflow:hidden|max-height:/);
});

test("blank provenance does not add a second row under every product, while CSV keeps all columns", () => {
  const plain = { ...line, sourceRecordId: null, sourceRecordRevision: null, documentLineId: null, zeroCostReason: "" };
  const html = exports.renderOpeningHtml({ ...document, lines: [plain] });
  assert.doesNotMatch(html, /<tr class="line-trace">/);
  const csv = exports.renderOpeningCsv({ ...document, lines: [plain] });
  for (const label of ["来源迁移记录ID", "来源记录版本", "承接库存单据明细ID", "零成本依据", "取消原因", "审核时间"]) assert.ok(csv.includes(label), label);
});
test("empty list returns headers and service bounds/audit are explicit without rewriting stock", () => {
  assert.equal(exports.renderOpeningCsv({ ...document, mode: "list", headers: [], lines: [] }).split("\r\n").length, 2);
  assert.match(source, /REPEATABLE READ/); assert.match(source, /snapshotHash/); assert.match(source, /actualPrintingConfirmed: false, generalLedgerPosted: false/); assert.doesNotMatch(source, /UPDATE inventory_|INSERT INTO inventory_/);
  const route = readFile(new URL("../app/api/inventory/opening/output/route.ts", import.meta.url), "utf8"); return route.then(text => { assert.match(text, /"inventory.read"/); assert.match(text, /"reports.export"/); assert.match(text, /noStore/); assert.match(text, /X-Opening-Revision/); });
});
