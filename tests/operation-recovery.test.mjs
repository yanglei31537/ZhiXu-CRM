import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { parseOperationRecoveryInput, assertOperationNotStopped } = await import("../lib/operation-recovery-service.ts");
const { readOperationRecoveryRequest } = await import("../lib/operation-recovery-http.ts");
const input = (extra = {}) => ({ companyId: 7, module: "settlements", requestId: "request-123", action: "lookup", ...extra });
const jsonRequest = (body, headers = {}) => new Request("http://localhost/api/operation-recovery", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("recovery has two operations and never accepts a business payload or another actor", () => {
  assert.deepEqual(parseOperationRecoveryInput(input()), input());
  assert.deepEqual(parseOperationRecoveryInput(input({ action: "stop", module: "sales_fulfillment" })), input({ action: "stop", module: "sales_fulfillment" }));
  assert.deepEqual(parseOperationRecoveryInput(input({ module: "warehouse_locations" })), input({ module: "warehouse_locations" }));
  for (const value of [input({ actorId: 3 }), input({ amount: "25" }), input({ lines: [] }), input({ sourceId: 5 }), input({ action: "pay" }), input({ module: "orders" }), input({ requestId: "short" }), input({ requestId: "x".repeat(101) }), input({ requestId: "request ' DROP" }), input({ companyId: 0 }), null, []]) assert.throws(() => parseOperationRecoveryInput(value));
});

test("JSON reader enforces media type, UTF8, advertised and actual streamed length", async () => {
  assert.deepEqual(await readOperationRecoveryRequest(jsonRequest(input())), input());
  for (const [request, status] of [[jsonRequest(input(), { "content-type": "text/plain" }), 415], [jsonRequest("{"), 400], [jsonRequest(input(), { "content-length": "invalid" }), 400], [jsonRequest(input(), { "content-length": "4097" }), 413], [jsonRequest(" ".repeat(4097), { "content-length": "1" }), 413]]) await assert.rejects(readOperationRecoveryRequest(request), error => error.status === status);
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0xff])); controller.close(); } });
  await assert.rejects(readOperationRecoveryRequest(new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" })), error => error.code === "invalid_json");
});

test("pre-migration original mutations continue while installed actor-scoped stops are enforced", async () => {
  const calls = [];
  const db = (available, stopped) => ({ prepare(sql) { calls.push(sql); return { first: async () => ({ available }), bind: (...values) => ({ first: async () => { calls.push(values); return stopped ? { id: 1 } : null; } }) }; } });
  await assertOperationNotStopped(db(false, true), 7, 9, "settlements", "request-123");
  assert.equal(calls.length, 1); calls.length = 0;
  await assert.rejects(assertOperationNotStopped(db(true, true), 7, 9, "settlements", "request-123"), error => error.code === "operation_request_stopped" && error.status === 409);
  assert.deepEqual(calls.at(-1), [7, "settlements", 9, "request-123"]);
  await assertOperationNotStopped(db(true, false), 7, 9, "settlements", "request-123");
});

test("both business services replay success before fence check before first business mutation", async () => {
  for (const file of ["sales-fulfillment-service.ts", "settlement-service.ts"]) {
    const text = await readFile(new URL(`../lib/${file}`, import.meta.url), "utf8");
    const replay = text.indexOf("replayed: true"), stop = text.indexOf("await assertOperationNotStopped"), company = text.indexOf("const company =", stop);
    assert.ok(replay > 0 && replay < stop && stop < company);
  }
});

test("candidate schema adds terminal actor scope and protects existing success receipts without rewriting them", async () => {
  const sql = await readFile(new URL("../drizzle-postgres/0058_operation_request_recovery.sql", import.meta.url), "utf8");
  assert.match(sql, /company_id,module,actor_user_id,request_id/);
  assert.match(sql, /ACCESS EXCLUSIVE MODE NOWAIT/);
  for (const table of ["operation_request_fences", "sales_fulfillment_requests", "settlement_requests"]) {
    assert.match(sql, new RegExp(`CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE`));
    assert.match(sql, new RegExp(`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE`));
  }
  assert.doesNotMatch(sql, /UPDATE\s+(?:sales_fulfillment_requests|settlement_requests)\s+SET/i);
});

test("recovery permissions use only authenticated active company membership and never a submitted actor", async () => {
  const service = await readFile(new URL("../lib/operation-recovery-service.ts", import.meta.url), "utf8");
  const http = await readFile(new URL("../lib/operation-recovery-http.ts", import.meta.url), "utf8");
  assert.match(service, /m\.company_id=\? AND m\.user_id=\?/); assert.match(service, /m\.status='active' AND c\.status='active' AND u\.status='active'/);
  assert.match(http, /requireMutationOrigin\(request\)/); assert.match(http, /requireUser\(request\)/); assert.match(http, /noStore\(jsonError\(error\)\)/);
  assert.doesNotMatch(service, /body\.actor|payload\.actor|DELETE FROM|UPDATE settlement|UPDATE sales_/);
});
