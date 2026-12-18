import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as crypto from "node:crypto";
import ts from "typescript";
import * as dates from "../lib/business-date.ts";
import { csvCell } from "../lib/csv.ts";

class AuthError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
const source = await readFile(new URL("../lib/quotation-output.ts", import.meta.url), "utf8");
const exports = {};
const dependencies = { "node:crypto": crypto, "./auth": { AuthError }, "./business-date": dates, "./csv": { csvCell }, "./enterprise-api-security": { safeAuditJson: JSON.stringify } };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, { exports, URLSearchParams, Buffer, Date, Intl, require: name => { assert.ok(dependencies[name], name); return dependencies[name]; } });
const line = { lineNumber: 1, productCode: "00123", productName: "中文商品", specification: "规格 A", unit: "件", quantity: "3.0000", unitPrice: "113.0000", taxRate: "0.130000", amountExcludingTax: "300.00", taxAmount: "39.00", amountIncludingTax: "339.00", notes: "" };
const quote = { id: 17, revision: 2, quoteNumber: "QT-001", customerName: "原客户", customerGroupName: "原集团", orgUnitName: "原部门", quoteDate: "2025-01-01", validUntil: "2025-01-31", status: "approved", notes: "条款", createdBy: "制单人", approvedBy: "审核人", amountExcludingTax: "300.00", taxAmount: "39.00", amountIncludingTax: "339.00", lines: [line] };
const document = { quote, company: { name: "当前公司", taxNumber: "TESTPUBLIC00000011", address: "当前地址", phone: "123" }, currentRevision: 3, currentStatus: "cancelled", snapshotHash: "a".repeat(64), snapshotCreatedAt: "2025-01-01T10:00:00Z", generatedAt: "2026-01-01T10:00:00Z", expired: true };

test("output input requires an exact saved revision, bounded ids, one value per parameter and a known format", () => {
  assert.equal(exports.parseQuotationOutput(new URLSearchParams("companyId=1&id=17&revision=2")).format, "html");
  for (const query of ["companyId=1&id=17", "companyId=1&id=17&revision=0", "companyId=1&id=1e2&revision=2", "companyId=1&id=17&revision=2&revision=3", "companyId=1&id=17&revision=2&format=pdf", "companyId=1&id=17&revision=2&customerId=4", "companyId=9007199254740992&id=17&revision=2"]) {
    assert.throws(() => exports.parseQuotationOutput(new URLSearchParams(query)), error => error.code === "quotation_output_input_invalid");
  }
});
test("version snapshots are validated exactly and original decimal strings are not recomputed", () => {
  const result = exports.validateQuotationSnapshot(quote, 17, 2);
  assert.equal(result.lines[0].unitPrice, "113.0000"); assert.equal(result.taxAmount, "39.00");
  for (const input of [null, { ...quote, revision: 1 }, { ...quote, id: 19 }, { ...quote, lines: [] }, { ...quote, status: "constructor" }, { ...quote, lines: Array(201).fill(line) },
    { ...quote, taxAmount: "40.00" }, { ...quote, amountIncludingTax: "339.001" }, { ...quote, lines: [{ ...line, lineNumber: 2 }] }, { ...quote, lines: [{ ...line, quantity: "3e2" }] }, { ...quote, lines: [{ ...line, taxAmount: "<script>" }] }]) {
    assert.throws(() => exports.validateQuotationSnapshot(input, 17, 2), error => error.code === "quotation_output_snapshot_invalid");
  }
});
test("HTML escapes all descriptive values, loads no remote assets or scripts and uses hash-authorized CSS", () => {
  const malicious = '<script>alert("x")</script><img src=https://evil.invalid/x onerror=alert(1)>&\'';
  const html = exports.renderQuotationHtml({ ...document, quote: { ...quote, quoteNumber: malicious, customerName: malicious, orgUnitName: malicious, notes: malicious, lines: [{ ...line, productName: malicious, specification: malicious, notes: malicious }] }, company: { ...document.company, name: malicious, address: malicious } });
  assert.ok(html.includes("&lt;script&gt;"));
  assert.doesNotMatch(html, /<script\b|<img\b|<iframe\b|<link\b|<a\b/i);
  assert.doesNotMatch((html.match(/<[^>]+>/g) || []).join(""), /\son\w+=|\sstyle=/i);
  assert.equal((html.match(/<style>/g) || []).length, 1);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.ok(exports.QUOTATION_OUTPUT_CSP.includes(`'sha256-${crypto.createHash("sha256").update(css).digest("base64")}'`));
  assert.match(exports.QUOTATION_OUTPUT_CSP, /script-src 'none'/); assert.doesNotMatch(css, /url\(|@import/);
});
test("historical status, expiry and current company provenance are explicit without claiming delivery or printing", () => {
  const html = exports.renderQuotationHtml(document);
  for (const text of ["保存版本 v2：已批准", "当前最新 v3：已作废", "已过有效期", "此为历史版本", "当前公司资料", "不代表历史抬头", "不是原始签章文件", "不保证用户已实际打印"]) assert.ok(html.includes(text), text);
  assert.ok(exports.renderQuotationHtml({ ...document, quote: { ...quote, status: "draft" } }).includes("未经批准"));
});
test("CSV is a single-document 200-line-capable BOM export with formula neutralization and original amounts", () => {
  const csv = exports.renderQuotationCsv({ ...document, quote: { ...quote, customerName: " =HYPERLINK(\"evil\")", lines: [{ ...line, productCode: "@SUM(A1)", notes: "第一行\n第二行\"" }] } });
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes('"\' =HYPERLINK(""evil"")"')); assert.ok(csv.includes('"\'@SUM(A1)"'));
  assert.ok(csv.includes('"113.0000","13%","300.00","39.00","339.00"'));
  assert.ok(csv.includes('"第一行\n第二行"""')); assert.ok(csv.endsWith("\r\n"));
});
test("A4 output retains all 200 lines with repeatable headers and page-break-safe rows rather than clipping a scroll box", () => {
  const html = exports.renderQuotationHtml({ ...document, quote: { ...quote, lines: Array.from({ length: 200 }, (_, index) => ({ ...line, lineNumber: index + 1 })) } });
  assert.equal((html.match(/class="quote-line"/g) || []).length, 200);
  assert.match(html, /@page\{size:A4 portrait/); assert.match(html, /thead\{display:table-header-group/);
  assert.match(html, /page-break-inside:avoid/); assert.doesNotMatch(html, /overflow:(?:hidden|auto)|max-height:/);
});
test("route gates both permissions and hardened headers; version lookup never falls back to current quotation detail", async () => {
  const route = await readFile(new URL("../app/api/quotations/document/route.ts", import.meta.url), "utf8");
  assert.match(route, /requireCompanyPermission\(request, input.companyId, "orders.read"\)/);
  assert.match(route, /requireCompanyPermission\(request, input.companyId, "reports.export"\)/);
  for (const header of ["Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "Cross-Origin-Resource-Policy", "X-Quotation-Revision"]) assert.ok(route.includes(header));
  assert.match(route, /sandbox allow-modals/); assert.match(route, /noStore\(new Response/);
  assert.match(source, /v.company_id=\? AND v.quotation_id=\? AND v.revision=\?/);
  assert.match(source, /REPEATABLE READ/); assert.doesNotMatch(source, /getQuotation\(|FROM sales_quotation_lines/);
  assert.match(source, /actualPrintingConfirmed: false/);
});
test("output actions retain immutable identity, do not submit enclosing forms and never call automatic print", async () => {
  const ui = await readFile(new URL("../app/components/QuotationOutputActions.tsx", import.meta.url), "utf8");
  for (const text of ["quotationId", "revision", 'if (!canExport) return null', 'type="button"', 'rel="noopener noreferrer"', 'target="_blank"', 'X-Quotation-Revision', '导出本单明细', '打印预览']) assert.ok(ui.includes(text));
  assert.match(ui, /AbortController/); assert.match(ui, /controller.current\?\.abort\(\)/);
  assert.doesNotMatch(ui, /window\.print|全部匹配|已送达|已打印/);
});
