import assert from "node:assert/strict";
import test from "node:test";
import { compactOrderAuditDetail, diffOrderItemSnapshots, historyDecimalKey, loadOrderAuditSummaries, orderHistoryPage } from "../lib/order-item-history.ts";

const item = (id, patch = {}) => ({ id, lineNumber: id, productCode: `P${id}`, productName: "商品", quantity: "1.2345", unit: "件", unitPrice: "100.0000", amountExcludingTax: "123.45", taxAmount: "0.00", amountIncludingTax: "123.45", taxRate: "0.000000", sourceDocumentId: "SOURCE-1", sourceRowNumber: id + 1, ...patch });
const errorCode = code => error => error.code === code;

test("decimal semantics compare exact values across source formatting without losing long quantities", () => {
  for (const [left, right] of [["1.0000", 1], ["0.130000", 0.13], ["00123.4500", "1.2345e2"], ["0.000", "-0"]]) assert.equal(historyDecimalKey(left), historyDecimalKey(right));
  assert.notEqual(historyDecimalKey("999999999999.9999"), historyDecimalKey("999999999999.9998"));
  for (const bad of [Infinity, NaN, {}, "1e999", "", "garbage"]) assert.throws(() => historyDecimalKey(bad), errorCode("history_snapshot_unavailable"));
});

test("stable IDs match reordered snapshots and only semantic field differences are returned", () => {
  const before = [item(1), item(2)], after = [item(2, { quantity: 1.2345, unitPrice: 100 }), item(1, { specification: "新规格", secretApiKey: "not-public" })];
  const changes = diffOrderItemSnapshots(before, after);
  assert.equal(changes.length, 1); assert.equal(changes[0].key, "item:1"); assert.equal(changes[0].kind, "changed");
  assert.deepEqual(changes[0].changedFields, ["specification"]); assert.equal(changes[0].after.specification, "新规格"); assert.equal(changes[0].after.secretApiKey, undefined);
  assert.equal(changes[0].sourceRowNumber, 2); assert.equal(changes[0].sourceDocumentId, "SOURCE-1");
});

test("legacy fallback requires unique line numbers and never substitutes one valid ID for another", () => {
  const legacy = item(1, { id: undefined }), current = item(22, { lineNumber: 1, sourceRowNumber: 2, productCode: "P1" });
  assert.equal(diffOrderItemSnapshots([legacy], [current]).length, 0);
  const replaced = diffOrderItemSnapshots([item(1)], [item(2, { lineNumber: 1 })]);
  assert.deepEqual(replaced.map(change => change.kind), ["removed", "added"]);
  const moved = diffOrderItemSnapshots([item(1, { id: null }), item(2)], [item(2, { lineNumber: 1, sourceRowNumber: 2 })]);
  assert.equal(moved.length, 2); assert.equal(moved.find(change => change.key === "item:2").kind, "changed");
  for (const pair of [ [[item(1), item(1)], [item(1)]], [[legacy, legacy], [current]], [[{ productName: "unknown" }], []] ]) assert.throws(() => diffOrderItemSnapshots(...pair), errorCode("history_snapshot_ambiguous"));
});

test("5000-row snapshot renders only the changed last row and all-changed pages honor exact requested page", () => {
  const before = Array.from({ length: 5000 }, (_, i) => item(i + 1));
  const one = before.map(row => ({ ...row })); one[4999].specification = "最后一行";
  let result = orderHistoryPage({ beforeItems: before, afterItems: one, previousRevision: 1, nextRevision: 2 }, new URLSearchParams());
  assert.equal(result.total, 1); assert.equal(result.changes[0].lineNumber, 5000); assert.equal(result.page, 1); assert.equal(result.nextRevision, 2);
  const all = before.map(row => ({ ...row, specification: "全部更正" }));
  result = orderHistoryPage({ beforeItems: before, afterItems: all }, new URLSearchParams("page=250&pageSize=20"));
  assert.equal(result.total, 5000); assert.equal(result.page, 250); assert.equal(result.changes.length, 20); assert.equal(result.changes[0].lineNumber, 4981);
  assert.throws(() => orderHistoryPage({ beforeItems: before, afterItems: all }, new URLSearchParams("page=251&pageSize=20")), errorCode("invalid_history_page"));
});

test("missing snapshots, over-limit histories and invalid page controls fail explicitly", () => {
  for (const detail of [null, "broken", {}, { beforeItems: [] }, { beforeItems: {}, afterItems: [] }]) assert.throws(() => orderHistoryPage(detail, new URLSearchParams()), errorCode("history_snapshot_unavailable"));
  assert.throws(() => diffOrderItemSnapshots(Array.from({ length: 5001 }, (_, i) => item(i + 1)), []), errorCode("history_snapshot_too_large"));
  for (const query of ["page=0", "page=-1", "page=2", "page=1.5", "pageSize=5000", "pageSize=21"]) assert.throws(() => orderHistoryPage({ beforeItems: [], afterItems: [] }, new URLSearchParams(query)), errorCode("invalid_history_page"));
  assert.equal(orderHistoryPage({ beforeItems: [], afterItems: [] }, new URLSearchParams()).total, 0);
});

test("audit summary is allowlisted and never exposes item arrays or arbitrary header/payload fields", () => {
  const result = compactOrderAuditDetail({ reason: "更正", changedFields: ["items", "arbitrarySecret"], before: { customerId: 1, secret: "hidden" }, after: { customerId: 2 }, beforeItems: [item(1)], afterItems: [item(2)], itemChangesAvailable: true, beforeItemCount: 1, afterItemCount: 1, previousRevision: 1, nextRevision: 2, arbitrary: "hidden" });
  assert.equal(result.beforeItems, undefined); assert.equal(result.afterItems, undefined); assert.equal(result.before.secret, undefined); assert.equal(result.arbitrary, undefined);
  assert.deepEqual(result.changedFields, ["items"]); assert.equal(result.itemChangesAvailable, true); assert.equal(result.beforeItemCount, 1);
  assert.equal(compactOrderAuditDetail("broken").detailUnavailableReason, "invalid_history_json");
});

test("PG14 legacy fallback isolates bad JSON, preserves valid summaries and caps concurrent row projections at four", async () => {
  let running = 0, peak = 0, queries = 0;
  const db = { prepare(sql) { let values = []; const statement = {
    bind(...args) { values = args; return statement; },
    async first() {
      if (sql.includes("server_version_num")) return { version: 140000 };
      queries++; running++; peak = Math.max(peak, running); await new Promise(resolve => setTimeout(resolve, 4)); running--;
      if (values[0] === 3) throw Object.assign(new Error("malformed secret payload"), { code: "22P02" });
      return { detail_json: { reason: "valid", before: { status: "stored" }, after: { status: "completed" }, itemChangesAvailable: true, beforeItemCount: 5000, afterItemCount: 5000 } };
    },
    async all() { return { results: Array.from({ length: 51 }, (_, i) => ({ id: i + 1, actor: "a" })) }; },
  }; return statement; } };
  const result = await loadOrderAuditSummaries(db, 1, 2, null);
  assert.equal(result.results.length, 51); assert.equal(queries, 50); assert.equal(peak, 4);
  assert.equal(result.results[2].detail_json.detailUnavailableReason, "invalid_history_json");
  assert.equal(result.results[3].detail_json.beforeItemCount, 5000); assert.equal(result.results[3].detail_json.before.status, "stored");
});

test("PG14 fallback does not swallow unrelated database failures", async () => {
  const db = { prepare(sql) { const statement = { bind() { return statement; }, async first() { if (sql.includes("server_version_num")) return { version: 150000 }; throw Object.assign(new Error("unavailable"), { code: "08006" }); }, async all() { return { results: [{ id: 1 }] }; } }; return statement; } };
  await assert.rejects(loadOrderAuditSummaries(db, 1, 1, null), error => error.code === "08006");
});
