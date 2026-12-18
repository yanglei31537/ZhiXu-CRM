import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { createAiAssistantGraph } = await import("../lib/ai-assistant-graph.ts");
const { availableAiCapabilities, parseAiIntent } = await import("../lib/ai-assistant-registry.ts");

const input = overrides => ({ text: "查一下 A102 的库存", module: "dashboard", capability: null, pending: null, history: [], ...overrides });
const card = { title: "库存", columns: [], rows: [{ code: "A102" }], source: "库存余额", observedAt: "2026-11-09T00:00:00Z", truncated: false };

test("natural language routes only to a registered capability and rechecks authorization", async () => {
  const authorized = []; let query;
  const graph = createAiAssistantGraph({ understand: async () => ({ capability: "inventory.search", query: "A102" }), authorize: async id => { authorized.push(id); }, execute: async intent => { query = intent; return card; } });
  const result = (await graph.invoke({ input: input() })).result;
  assert.deepEqual(query, { capability: "inventory.search", query: "A102" });
  assert.deepEqual(authorized, ["inventory.search", "inventory.search"]);
  assert.equal(result.mode, "model"); assert.equal(result.status, "completed");
});

test("missing input pauses without executing, and persisted pending resumes in a fresh graph", async () => {
  let executions = 0;
  const deps = { understand: async () => ({ capability: "customers.search", query: "" }), authorize: async () => {}, execute: async intent => { executions++; assert.equal(intent.query, "宏达"); return card; } };
  const first = (await createAiAssistantGraph(deps).invoke({ input: input({ text: "查客户" }) })).result;
  assert.equal(first.status, "needs_input"); assert.equal(executions, 0);
  const second = (await createAiAssistantGraph(deps).invoke({ input: input({ text: "宏达", pending: { capability: first.capability } }) })).result;
  assert.equal(second.status, "completed"); assert.equal(executions, 1);
});

test("direct queries work without model credentials", async () => {
  const graph = createAiAssistantGraph({ understand: async () => { throw new Error("model must not run"); }, authorize: async () => {}, execute: async () => card });
  const result = (await graph.invoke({ input: input({ text: "A102", capability: "inventory.search" }) })).result;
  assert.equal(result.mode, "direct");
});

test("unauthorized capabilities never reach the query executor", async () => {
  let executed = false;
  const graph = createAiAssistantGraph({ understand: async () => ({ capability: "inventory.search", query: "A102" }), authorize: async () => { throw new Error("denied"); }, execute: async () => { executed = true; return card; } });
  await assert.rejects(graph.invoke({ input: input() }), /denied/); assert.equal(executed, false);
});

test("unsupported writes return an explicit capability boundary", async () => {
  const graph = createAiAssistantGraph({ understand: async () => ({ capability: null, query: "" }), authorize: async () => { throw new Error("unexpected authorization"); }, execute: async () => { throw new Error("unexpected write"); } });
  const result = (await graph.invoke({ input: input({ text: "给宏达发货 500 个" }) })).result;
  assert.equal(result.status, "unsupported"); assert.equal(result.card, undefined);
});

test("model output cannot supply SQL, arbitrary tools, IDs or oversized search text", () => {
  for (const value of [null, [], { capability: "inventory.search", query: "A", sql: "DELETE FROM orders" }, { capability: "ship", query: "A" }, { capability: "orders.search", query: "a".repeat(121) }, { capability: "orders.search", query: 1 }, { query: "A" }]) assert.throws(() => parseAiIntent(value));
});

test("capability discovery requires every business permission", () => {
  assert.deepEqual(availableAiCapabilities(["inventory.read"]).map(item => item.id), []);
  assert.deepEqual(availableAiCapabilities(["customers.read"]).map(item => item.id), ["customers.search"]);
});

test("new invocations do not reuse a previous result or skip a query", async () => {
  let executions = 0;
  const graph = createAiAssistantGraph({ understand: async () => ({ capability: "inventory.search", query: "A102" }), authorize: async () => {}, execute: async () => { executions++; return card; } });
  await graph.invoke({ input: input() }); await graph.invoke({ input: input() });
  assert.equal(executions, 2);
});
