import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
async function load(path, dependencies = {}) { const code = ts.transpileModule(await readFile(new URL(`../${path}`, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText; const exports = {}; vm.runInNewContext(code, { exports, Date, Intl, require: name => { assert.ok(dependencies[name]); return dependencies[name]; } }); return exports; }
const dates = await load("lib/business-date.ts");
const { quotationLine, quotationRate, quotationTotals, quotationDate } = await load("lib/quotation-input.ts", { "./business-date": dates });
test("inclusive quotation calculation rounds each line to cents without binary floats", () => {
  const line = quotationLine("3", "113", "0.13");
  assert.equal(line.amountIncludingTax, "339.00"); assert.equal(line.amountExcludingTax, "300.00"); assert.equal(line.taxAmount, "39.00");
  assert.equal(quotationLine("0.0001", "150", "0.13").amountIncludingTax, "0.02");
  assert.equal(quotationLine("1", "999999999999.99", "0").amountIncludingTax, "999999999999.99");
});
test("quotation precision and bounds match real order decimal storage", () => {
  for (const args of [["0", "1", "0"], ["1", "0", "0"], ["-1", "2", "0"], ["1e2", "1", "0"], ["1.00001", "1", "0"], ["1", "1.00001", "0"], ["1", "1", "1.000001"], ["999999999999", "2", "0"]]) assert.throws(() => quotationLine(...args));
  assert.equal(quotationRate("0.13"), "0.130000"); assert.throws(() => quotationRate("13"));
});
test("totals sum rounded lines and reject oversized or empty quotations", () => {
  const a = quotationLine("1", "0.005", "0"), b = quotationLine("1", "0.005", "0");
  assert.equal(quotationTotals([a, b]).amountIncludingTax, "0.02");
  assert.throws(() => quotationTotals([])); assert.throws(() => quotationTotals(Array(201).fill(a)));
  assert.throws(() => quotationTotals([quotationLine("1", "999999999999.99", "0"), a]));
});
test("quote dates reject invalid calendar dates and old epoch values", () => {
  assert.equal(quotationDate("2024-02-29", "日期"), "2024-02-29");
  for (const value of ["2023-02-29", "1899-01-01", "", "2026-1-1"]) assert.throws(() => quotationDate(value, "日期"));
});
test("quotation conversion explicitly writes orders while no stock, cash, or invoice mutation occurs", async () => {
  const source = await readFile(new URL("../lib/quotation-service.ts", import.meta.url), "utf8");
  assert.match(source, /INSERT INTO orders\(/); assert.match(source, /INSERT INTO order_items\(/);
  assert.match(source, /sales_quotation_requests/); assert.match(source, /sales_quotation_versions/);
  assert.doesNotMatch(source, /(?:INSERT INTO|UPDATE|DELETE FROM) (?:inventory_movements|inventory_balances|payments|cash_entries|invoices)\b/);
  const route = await readFile(new URL("../app/api/quotations/route.ts", import.meta.url), "utf8");
  assert.match(route, /permissions.includes\("records.correct"\)/); assert.match(route, /"orders.write"/); assert.match(route, /requireMutationOrigin/);
});

test("quotation HTTP receipts distinguish first creation from replay and reject malformed JSON before business writes", async () => {
  const source = await readFile(new URL("../lib/quotation-service.ts", import.meta.url), "utf8");
  assert.match(source, /const response = \{ ok: true, quotation: quote, replayed: false \}/);
  assert.match(source, /Number\(previous.actor_user_id\) !== actor.id/);
  const route = await readFile(new URL("../app/api/quotations/route.ts", import.meta.url), "utf8");
  assert.match(route, /body.action === "create" && !result.replayed \? 201 : 200/);
  assert.match(route, /code: "invalid_json".*status: 400/);
  for (const code of ["quotation_reference_conflict", "quotation_duplicate_conflict", "quotation_amount_out_of_range"]) assert.ok(route.includes(`code: "${code}"`));
});
