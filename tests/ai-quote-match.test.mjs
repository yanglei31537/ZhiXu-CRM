import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { matchQuoteProducts, includeQuoteSelections, matchWarehouseLines, quotePreview } = await import("../lib/ai-quote-match.ts");

const quote = lines => ({
  kind: "quotations.create", revision: 1, status: "draft", query: "KH-1",
  fields: { lines: lines.map(product => ({ product, quantity: "3", batchNumber: "" })) },
});

test("quotation matches exact active SKUs in a single company; duplicate names and name/code collisions stay unresolved", async () => {
  const products = [
    [1, 1, "active", "P1", "钢丝"],
    [1, 2, "active", "P2", "钢丝"],
    [1, 3, "active", "P3", "铜丝"],
    [1, 4, "active", "P4", "P3"],
    [1, 5, "archived", "P5", "铝丝"],
    [2, 6, "active", "P6", "铜丝"],
    [1, 7, "active", "P7", "P7"],
  ];
  let calls = 0;
  const db = { prepare(sql) {
    calls++;
    assert.equal((sql.match(/p.company_id=\?/g) || []).length, 2);
    assert.equal((sql.match(/p.status='active'/g) || []).length, 2);
    assert.match(sql, /p.code=w.term.* UNION .*p.name=w.term/);
    assert.match(sql, /GROUP BY term HAVING COUNT\(\*\)=1/);
    assert.doesNotMatch(sql, /LIKE|LIMIT/i);
    return { bind(terms, companyId, secondCompanyId) {
      assert.equal(companyId, 1); assert.equal(secondCompanyId, 1);
      const results = JSON.parse(terms).flatMap(term => {
        const matching = products.filter(([tenant, , status, code, name]) =>
          tenant === companyId && status === "active" && (name === term || code === term));
        return matching.length === 1 ? [{ term, id: matching[0][1] }] : [];
      });
      return { all: async () => ({ results }) };
    } };
  } };
  const draft = quote(["P1", "钢丝", "P3", "铜丝", "P5", "P6", "P7", "铜", "", "P1"]);
  draft.fields.lines[1].unitPrice = "9.60";
  const matched = await matchQuoteProducts(db, 1, draft);
  assert.equal(calls, 1);
  assert.deepEqual(matched.lines.map(item => item.id), [1, 0, 0, 3, 0, 0, 7, 0, 0, 1]);
  assert.equal(matched.lines[1].quantity, "3");
  assert.equal(matched.lines[1].unitPrice, "9.60");
  assert.equal(matched.lines[0].unitPrice, "");
  assert.equal(matched.fields.lines[1].product, "钢丝");
  assert.equal(draft.lines, undefined);
});

test("matching never repopulates manually deleted rows, changes existing selections or mutates a receipt", async () => {
  const original = quote(["P1"]);
  for (const changed of [{ lines: [] }, { lines: [{ id: 22, quantity: "5" }] }, { status: "posted" }, { kind: "warehouse.ship" }]) {
    const draft = { ...original, ...changed };
    assert.equal(await matchQuoteProducts({}, 1, draft), draft);
  }
});

test("saved choices outside first 100 results are independently rechecked and prepended without duplication", async () => {
  const draft = { ...quote([]), customerId: 999, lines: [{ id: 25 }, { id: 401 }, { id: 300 }, { id: 401 }, { id: 0 }] };
  const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
  const options = { customers: page, products: page, units: [{ id: 88 }], opportunities: [] };
  const db = { prepare(sql) {
    if (sql.includes("FROM products")) {
      assert.match(sql, /company_id=\? AND status='active' AND id IN/);
      return { bind(tenant, ids) {
        assert.equal(tenant, 97); assert.deepEqual(JSON.parse(ids), [401, 300]);
        return { all: async () => ({ results: [{ id: 401, name: "螺栓", code: "P401", specification: "M5", unit: "只" }] }) };
      } };
    }
    assert.match(sql, /g.company_id=c.company_id.*c.company_id=\? AND c.id=\?.*c.status!='archived' AND g.status!='archived'/);
    return { bind(tenant, id) {
      assert.equal(tenant, 97); assert.equal(id, 999);
      return { first: async () => ({ id: 999, name: "客户九", code: "KH-999" }) };
    } };
  } };
  const result = await includeQuoteSelections(db, 97, draft, options);
  assert.equal(result.customers[0].id, 999);
  assert.equal(result.products[0].id, 401);
  assert.equal(result.products[0].specification, "M5");
  assert.equal(result.products.length, 101);
  assert.equal(result.products.some(item => item.id === 300), false);
  assert.equal(result.units, options.units);
  assert.equal(options.products.length, 100);
  assert.equal(await includeQuoteSelections({}, 97, { ...draft, status: "posted" }, options), options);
});

test("exact amount preview rounds each item before adding, and hides totals when any field is invalid", () => {
  const lines = [{ quantity: "1", unitPrice: "0.005" }, { quantity: "1", unitPrice: "0.005" }];
  assert.equal(quotePreview(lines, "0.13").totals.amountIncludingTax, "0.02");
  assert.deepEqual(quotePreview([{ quantity: "3", unitPrice: "11.30" }], "0.13").totals,
    { amountIncludingTax: "33.90", amountExcludingTax: "30.00", taxAmount: "3.90" });
  assert.equal(quotePreview(lines).totals, undefined);
  assert.match(quotePreview(lines, "13").error, /税率/);
  const bad = quotePreview([lines[0], { quantity: "1" }], "0.13");
  assert.match(bad.error, /第 2 行/);
  assert.equal(bad.totals, undefined);
});

test("warehouse quantities and batches require a unique mapping in both directions", () => {
  const targets = [{ id: 11, productCode: "A", productName: "钢丝" }, { id: 12, productCode: "B", productName: "钢丝" }];
  const line = { product: "钢丝", quantity: "5", batchNumber: "B-2" };
  assert.deepEqual(matchWarehouseLines(targets, [line]).map(item => item.quantity), ["", ""]);
  assert.deepEqual(matchWarehouseLines(targets, [{ ...line, product: "A" }, { ...line, product: "A" }]).map(item => item.batchNumber), ["", ""]);
  assert.deepEqual(matchWarehouseLines(targets, [{ ...line, product: "B" }]), [
    { id: 11, quantity: "", batchNumber: "" }, { id: 12, quantity: "5", batchNumber: "B-2" },
  ]);
});
