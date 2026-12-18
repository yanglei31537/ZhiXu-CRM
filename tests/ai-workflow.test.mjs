import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { canReadAiResult, executeAiWorkflow, PlanError } = await import("../lib/ai-workflow.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { AuthError } = await import("../lib/auth.ts");

const permissions = ["customers.read", "orders.read", "crm.read", "customers.write"];
const companyId = 81;
const customers = [{ customerCode: "MOCK-01", customer: "样例甲" }, { customerCode: "MOCK-02", customer: "样例乙" }];
const followUp = query => ({ capability: "crm.followup", query, fields: { activityKind: "task", subject: "电话回访" } });

// Execute the real plan and binding logic against a synthetic read-only recorder.
function scenario(answers = [], granted = permissions, revoked = "") {
  const reads = [], checks = [];
  const connection = {
    async query(sql, params) {
      if (/^(BEGIN|COMMIT|ROLLBACK|SET )/.test(sql)) return { rows: [] };
      assert.match(sql, /^SELECT /);
      assert.equal(params[0], companyId);
      assert.ok(reads.length < answers.length, "unexpected database call");
      reads.push({ sql, params });
      return { rows: answers[reads.length - 1] };
    },
    release() {},
  };
  const db = new PostgresDatabase({ ...connection, connect: async () => connection });
  const scope = {
    companyId, userId: 25, permissions: granted,
    async authorize(permission) {
      checks.push(permission);
      if (!granted.includes(permission) || permission === revoked) throw new AuthError("权限已变化", 403, "revoked");
    },
  };
  return { reads, checks, run: (plan, previous) => executeAiWorkflow(db, scope, plan, previous) };
}

test("a ranking supplies the customer code for a second read and a review-only follow-up", async () => {
  const { run, reads, checks } = scenario([
    [{ ...customers[0], sum_amount: "1250.12" }], [{ ...customers[0], subject: "样例跟进" }], [{ id: 17 }],
  ]);
  const result = await run({
    steps: [
      { dataset: "orders", groupBy: ["customerCode", "customer"], metrics: [{ op: "sum", field: "amount" }],
        sort: { field: "sum_amount", direction: "desc" }, limit: 1 },
      { dataset: "activities", filters: [{ field: "customerCode", op: "eq", value: "$1.customerCode" }], limit: 2 },
    ], action: followUp("$1.customerCode"),
  });
  assert.equal(result.status, "completed");
  assert.equal(result.cards.length, 2);
  assert.match(result.text, /1250\.12/);
  assert.match(result.text, /样例跟进/);
  assert.deepEqual(reads[1].params, [companyId, "MOCK-01", 3]);
  assert.deepEqual(reads[2].params, [companyId, "MOCK-01", "MOCK-01"]);
  assert.equal(result.draft.status, "draft");
  assert.equal(result.draft.customerId, 17);
  assert.equal(result.draft.fields.subject, "电话回访");
  assert.deepEqual(new Set(result.requiredPermissions), new Set(permissions));
  assert.ok(checks.filter(p => p === "customers.read").length >= 3);
});

test("an explicit row on the last card of a previous turn stays bound to that turn's read permissions", async () => {
  const previous = await scenario([[{ count: "2" }], customers]).run({
    steps: [{ dataset: "orders", metrics: [{ op: "count" }] }, { dataset: "customers" }],
  });
  const { run, checks, reads } = scenario([[{ id: 29 }]]);
  const result = await run({ steps: [], action: followUp("$last.2.customerCode") }, previous);
  assert.equal(result.draft.query, "MOCK-02");
  assert.equal(result.draft.customerId, 29);
  assert.deepEqual(reads[0].params, [companyId, "MOCK-02", "MOCK-02"]);
  assert.ok(checks.includes("orders.read"));
  assert.equal(canReadAiResult(result, permissions), true);
  assert.equal(canReadAiResult(result, permissions.filter(p => p !== "orders.read")), false);
});

test("no match, ambiguous matches and missing rows or fields stop the draft before customer lookup", async () => {
  for (const [rows, query] of [
    [[], "$1.customerCode"], [customers, "$1.customerCode"], [customers, "$1.3.customerCode"],
    [customers, "$2.customerCode"], [customers, "$1.1.productCode"],
  ]) {
    const { run, reads } = scenario([rows]);
    const result = await run({ steps: [{ dataset: "customers" }], action: followUp(query) });
    assert.equal(result.status, "needs_input");
    assert.equal(result.cards.length, 1);
    assert.equal(result.draft, undefined);
    assert.equal(reads.length, 1);
  }
});

test("a page size of one does not disambiguate customers now or on a later turn", async () => {
  const matches = customers.map(c => ({ ...c, customer: "同名样例" }));
  const steps = [{ dataset: "customers", filters: [{ field: "customer", op: "eq", value: "同名样例" }], limit: 1 }];
  for (const ref of ["$1.customerCode", "$1.1.customerCode"]) {
    const result = await scenario([matches]).run({ steps, action: followUp(ref) });
    assert.equal(result.status, "needs_input");
    assert.equal(result.cards[0].truncated, true);
    assert.equal(result.cards[0].rows.length, 1);
    assert.equal(result.draft, undefined);
    const next = await scenario().run({ steps: [], action: followUp("$last.customerCode") }, result);
    assert.equal(next.status, "needs_input");
    assert.equal(next.draft, undefined);
  }

  const visible = await scenario([matches]).run({ steps: [{ dataset: "customers" }], action: followUp("$1.1.customerCode") });
  assert.equal(visible.status, "needs_input");
  assert.equal(visible.draft, undefined);
  const chosen = await scenario([[{ id: 42 }]]).run({ steps: [], action: followUp("$last.2.customerCode") }, visible);
  assert.equal(chosen.draft.customerId, 42);
  assert.equal(chosen.draft.query, "MOCK-02");
});

test("the lookahead row detects ties without revealing its fields or rounding away a one-cent lead", async () => {
  const steps = [{ dataset: "orders", groupBy: ["customerCode", "customer"], metrics: [{ op: "sum", field: "amount" }],
    sort: { field: "sum_amount", direction: "desc" }, limit: 1 }];
  const first = { ...customers[0], sum_amount: "9100000000000000.10" };
  const second = { ...customers[1], sum_amount: "9100000000000000.1" };
  const tied = await scenario([[first, second]]).run({ steps, action: followUp("$1.customerCode") });
  assert.equal(tied.status, "needs_input");
  assert.equal(tied.cards[0].firstRank, "tied");
  assert.match(tied.text, /并列/);
  assert.equal(tied.draft, undefined);
  assert.doesNotMatch(JSON.stringify(tied), /MOCK-02|样例乙/);
  const replay = await scenario().run({ steps: [], action: followUp("$last.1.customerCode") }, tied);
  assert.equal(replay.status, "needs_input");
  const winner = await scenario([[first, { ...second, sum_amount: "9100000000000000.09" }], [{ id: 10 }]])
    .run({ steps, action: followUp("$1.customerCode") });
  assert.equal(winner.cards[0].firstRank, "unique");
  assert.equal(winner.draft.customerId, 10);
});

test("a stale or nonunique customer cannot silently become a bound follow-up", async () => {
  for (const match of [[], [{ id: 10 }, { id: 11 }]]) {
    const result = await scenario([[customers[0]], match]).run({
      steps: [{ dataset: "customers" }], action: followUp("$1.customer"),
    });
    assert.equal(result.status, "needs_input");
    assert.equal(result.draft, undefined);
  }
});

test("a missing finance permission and an intervening write revocation cannot reach the protected tool", async () => {
  const denied = scenario();
  await assert.rejects(denied.run({ steps: [{ dataset: "receivables" }] }), { status: 403 });
  assert.equal(denied.reads.length, 0);
  const late = scenario([[customers[0]]], permissions, "customers.write");
  await assert.rejects(late.run({ steps: [{ dataset: "customers" }], action: followUp("$1.customerCode") }), { status: 403 });
  assert.equal(late.reads.length, 1);
});

test("a revoked previous card can neither be displayed nor used as a reference", async () => {
  const prior = await scenario([[customers[0]]]).run({ steps: [{ dataset: "orders" }] });
  const reduced = permissions.filter(p => p !== "orders.read");
  assert.equal(canReadAiResult(prior, reduced), false);
  const next = scenario([], reduced);
  const plan = { steps: [], action: followUp("$last.customerCode") };
  const result = await next.run(plan, prior);
  assert.equal(result.status, "needs_input");
  assert.equal(result.draft, undefined);
  assert.doesNotMatch(result.text, /MOCK-01|样例甲/);
  const stale = scenario([], permissions, "orders.read");
  await assert.rejects(stale.run(plan, prior), { status: 403 });
  assert.equal(stale.reads.length, 0);
});

test("period comparisons preserve cents beyond Number precision, including different scales", async () => {
  const steps = ["2026-10", "2026-11"].map(value => ({
    dataset: "orders", filters: [{ field: "month", op: "eq", value }], metrics: [{ op: "sum", field: "amount" }],
  }));
  for (const [before, after, expected] of [
    ["9100000000000000.1", "9100000000000000.11", /多 0\.01/],
    ["9100000000000000.11", "9100000000000000.10", /少 0\.01/],
    ["1234567.0", "1234567.00", /相同/],
  ]) {
    const result = await scenario([[{ sum_amount: before }], [{ sum_amount: after }]]).run({ steps });
    assert.match(result.text, expected);
  }
});

test("tool boundaries reject unknown operations, model IDs, unlisted references and oversized plans", async () => {
  const { run, reads } = scenario();
  for (const plan of [
    { steps: Array(5).fill({ dataset: "customers" }) },
    { steps: [{ dataset: "customers", sql: "custom" }] },
    { steps: [{ dataset: "customers", companyId: 99 }] },
    { steps: [], action: { ...followUp("MOCK-01"), fields: { customerId: 17 } } },
    { steps: [], action: followUp("$1.taxNumber") },
    { steps: [], action: { capability: "customers.search", query: "MOCK-01" } },
    { steps: [], action: { capability: "customers.delete", query: "MOCK-01" } },
    { importCustomers: true, confirm: true },
  ]) await assert.rejects(run(plan), PlanError, JSON.stringify(plan));
  assert.equal(reads.length, 0);
});
