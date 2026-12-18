import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../lib/settlement-sources.ts", import.meta.url), "utf8"), exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, {
  exports, URLSearchParams, require: name => name === "./auth" ? { AuthError: class extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } } } : { settlementCreditSql: "credits" },
});
const parse = query => exports.parseSettlementSourcesQuery(new URLSearchParams(query));
test("source options are independently paged per business source and preserve exact selected identity", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(parse("companyId=7&sourceType=sales_order"))), { companyId: 7, sourceType: "sales_order", customerId: null, id: null, q: "", page: 1, pageSize: 20 });
  assert.equal(parse("companyId=7&sourceType=sales_order&id=1001&customerId=5").id, 1001);
  assert.equal(parse("companyId=7&sourceType=purchase_receipt&page=15&pageSize=100").page, 15);
});
for (const bad of ["sourceType=sales_order", "companyId=7&sourceType=order", "companyId=7&sourceType=sales_order&companyId=8", "companyId=7&sourceType=purchase_receipt&customerId=2", "companyId=7&sourceType=sales_order&id=1&page=1", "companyId=7&sourceType=sales_order&pageSize=101", "companyId=7&sourceType=sales_order&q=%00", "companyId=7&sourceType=sales_order&unknown=1"]) test(`invalid source options reject ${bad}`, () => { assert.throws(() => parse(bad), error => error.code === "settlement_sources_query_invalid"); });
test("source search treats percent underscore and backslash literally", () => {
  assert.equal(exports.settlementSourceLike("a%_\\b"), "%a\\%\\_\\\\b%");
});
test("source reads require financial permission before opening transaction", async () => {
  await assert.rejects(exports.getSettlementSources({ transaction() { assert.fail("permission must be first"); } }, parse("companyId=7&sourceType=sales_order"), []), error => error.status === 403);
});
test("source options reuse credits, restrict live sources and never write business facts", () => {
  assert.match(source, /REPEATABLE READ READ ONLY/); assert.match(source, /settlementCreditSql/);
  assert.match(source, /o.migration_mode='live'/); assert.match(source, /d.status='posted'/);
  assert.match(source, /selected AS MATERIALIZED/); assert.doesNotMatch(source, /INSERT INTO|UPDATE\s+(?:orders|settlement)|DELETE FROM/);
});
test("receipt totals are aggregated only after selecting a page, not in the count source", () => {
  const sourceSql = source.slice(source.indexOf("const source = sales"), source.indexOf("const values = sales"));
  assert.match(sourceSql, /EXISTS\(SELECT 1 FROM purchase_receipt_lines[\s\S]+amount_including_tax>0/);
  assert.doesNotMatch(sourceSql, /SUM\(/);
  assert.match(source, /FROM selected \$\{sourceTotals\}/);
  assert.match(source, /l\.receipt_id=selected\.id AND l\.company_id=selected\.company_id/);
});
