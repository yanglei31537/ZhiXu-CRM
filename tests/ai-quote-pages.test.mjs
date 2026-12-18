import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { getQuotations } = await import("../lib/quotation-service.ts");
const { readAiBusinessOptions } = await import("../lib/ai-business-service.ts");
const { mergeQuoteCandidates } = await import("../lib/ai-quote-match.ts");

const items = Array.from({ length: 105 }, (_, index) => ({
  id: index + 1, code: "P" + String(index + 1).padStart(3, "0"), name: "同名配件", specification: "规格" + (index + 1),
  unit: "只", tax_rate: "0.13",
}));
const selected = { id: 101, quantity: "3", unitPrice: "11.30", batchNumber: "" };
const draft = { kind: "quotations.create", status: "draft", revision: 1, query: "", fields: {}, lines: [selected] };
const scope = { companyId: 8, userId: 7, authorize: async () => {} };

// Record parameters and simulate just the four reads this workflow uses. Never connect to a database.
function recorder(catalog = items) {
  const reads = [];
  const db = { prepare(sql) {
    return { bind(...params) {
      reads.push({ sql, params });
      if (sql.includes("FROM ai_tasks")) {
        assert.deepEqual(params, ["task-id", 8, 7]);
        return { first: async () => ({ result_json: { draft } }) };
      }
      assert.equal(params[0], 8);
      if (sql.includes("FROM customers")) return { all: async () => ({ results: [] }) };
      assert.match(sql, /FROM products WHERE company_id=\? AND status='active'/);
      if (sql.includes("jsonb_array_elements_text")) {
        const wanted = JSON.parse(params[1]);
        return { all: async () => ({ results: catalog.filter(item => wanted.includes(item.id)) }) };
      }
      const paged = sql.includes("LIMIT ? OFFSET ?");
      const offset = paged ? params.at(-1) : 0;
      const limit = paged ? params.at(-2) : 100;
      return { all: async () => ({ results: catalog.slice(offset, offset + limit) }) };
    } };
  } };
  return { db, reads };
}

test("AI quotation pages expose all 105 homonyms and preserve previously selected items without inflating the page", async () => {
  const { db, reads } = recorder();
  const all = [];
  for (let index = 1; index <= 4; index++) {
    const params = new URLSearchParams({ productQuery: "同名配件" });
    if (index > 1) params.set("productPage", String(index));
    const { options, draft: returned } = await readAiBusinessOptions(db, scope, "task-id", params);
    const count = index === 4 ? 15 : 30;
    assert.deepEqual(options.productPage, { page: index, query: "同名配件", count, hasMore: index < 4 });
    const ids = options.products.map(item => item.id);
    all.push(...ids.slice(0, count));
    assert.equal(ids.filter(id => id === 101).length, 1);
    assert.deepEqual(returned.lines, [selected]);
  }
  assert.deepEqual(all, items.map(item => item.id));
  const pages = reads.filter(entry => entry.sql.includes("LIMIT ? OFFSET ?"));
  assert.deepEqual(pages.map(entry => entry.params.slice(-2)), [[31, 0], [31, 30], [31, 60], [31, 90]]);
  assert.equal(reads.some(entry => entry.sql.includes("COUNT(")), false);
});

test("only opt-in pages prioritize exact codes, use stable ordering and escape wildcard characters", async () => {
  const { db, reads } = recorder();
  const params = new URLSearchParams({ optionsOnly: "1", productPage: "1", productQuery: " X%_A\\B " });
  await getQuotations(db, 8, params);
  const product = reads.at(-1);
  assert.match(product.sql, /ORDER BY CASE WHEN code=\? THEN 0 WHEN UPPER\(code\)=UPPER\(\?\) THEN 1 ELSE 2 END,code,id LIMIT \? OFFSET \?/);
  assert.deepEqual(product.params.slice(-4), ["X%_A\\B", "X%_A\\B", 31, 0]);
  assert.equal(product.params[2], "%X\\%\\_A\\\\B%");
  assert.equal(product.sql.includes("X%_A"), false);
  params.delete("productPage");
  const regular = await getQuotations(db, 8, params);
  assert.match(reads.at(-1).sql, /ORDER BY code,id LIMIT 100/);
  assert.equal(regular.options.products.length, 100);
  assert.equal("productPage" in regular.options, false);
});

test("empty results and exact page boundaries do not create a next page, invalid page numbers are refused", async () => {
  for (const n of [0, 30, 31]) {
    const { db } = recorder(items.slice(0, n));
    const params = new URLSearchParams({ optionsOnly: "1", productPage: "1" });
    const { options } = await getQuotations(db, 8, params);
    assert.equal(options.productPage.hasMore, n === 31);
    assert.equal(options.products.length, Math.min(30, n));
  }
  for (const page of ["0", "-1", "1.5", "infinite", "1000001"]) {
    await assert.rejects(getQuotations({}, 8, new URLSearchParams({ optionsOnly: "1", productPage: page })), /商品页码/);
  }
});

test("a new results page retains unsaved selections and drops old unselected or no-longer-active saved choices", () => {
  const current = Object.freeze([Object.freeze({ ...selected }), { id: 25 }, { id: 30 }, { id: 3 }]);
  const incoming = items.slice(30, 60);
  const previous = [items[100], items[24], items[29], items[2], items[79]];
  const next = mergeQuoteCandidates(incoming, previous, current, [{ id: 30 }]);
  assert.deepEqual(next.slice(30).map(item => item.id), [101, 25, 3]);
  assert.deepEqual(current[0], selected);
  const returned = mergeQuoteCandidates(items.slice(90), next, current, [{ id: 30 }]);
  assert.equal(returned.filter(item => item.id === 101).length, 1);
  assert.equal(returned.some(item => item.id === 30 || item.id === 80), false);
});
