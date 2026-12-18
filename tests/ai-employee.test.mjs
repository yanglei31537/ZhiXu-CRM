import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { latestFollowup, retireDraft, reviseFollowup, ReviewNeeded, selectFollowupCustomer } = await import("../lib/ai-employee.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { AuthError } = await import("../lib/auth.ts");
const { businessToday } = await import("../lib/business-date.ts");

const today = businessToday();
const date = offset => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
const conversation = "mock-conversation";
const ref = { taskId: "mock-source", card: 1, row: 1 };
const customer = { id: 14, companyId: 8, code: "TEST-02", name: "模拟客户", status: "active" };
const scope = denied => ({
  companyId: 8, userId: 77, checks: [],
  async authorize(permission) {
    this.checks.push(permission);
    if (permission === denied) throw new AuthError("权限已变化", 403, "revoked");
  },
});
const card = rows => ({ columns: Object.keys(rows[0]).map(key => ({ key, label: key })), rows, truncated: false });
const customerCard = card([{ customerCode: customer.code, customer: customer.name }]);
const source = { status: "completed", capability: "crm.today", mode: "direct", card: customerCard, requiredPermissions: ["finance.read"] };
function followup(patch = {}) {
  return {
    status: "completed", capability: "crm.followup", mode: "model", requiredPermissions: ["orders.read"],
    draft: {
      kind: "crm.followup", status: "draft", revision: 3, customerId: customer.id, query: customer.code,
      fields: { activityKind: "call", subject: "确认进度", content: "已沟通", businessDate: date(-1), nextSubject: "回访", nextDueDate: date(2) },
      ...patch,
    },
  };
}
const prior = result => latestFollowup({ id: ref.taskId, result_json: result });

// Use the real binding adapter with synthetic rows. A scoped SELECT must lock
// the matching task before an UPDATE is accepted by this test double.
function fixture(result = source, customers = [customer], status = "completed") {
  const calls = [], writes = [];
  let locked = false;
  const db = new PostgresDatabase({
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT result_json FROM ai_tasks")) {
        assert.match(sql, /WHERE id=\$1 AND conversation_id=\$2 AND company_id=\$3 AND user_id=\$4 AND status='completed'/);
        const [taskId, conversationId, companyId, userId] = params;
        if (taskId !== ref.taskId || conversationId !== conversation || companyId !== 8 || userId !== 77 || status !== "completed") return { rows: [] };
        locked = sql.includes("FOR UPDATE");
        return { rows: [{ result_json: structuredClone(result) }] };
      }
      if (sql.startsWith("SELECT id FROM customers")) {
        assert.match(sql, /WHERE company_id=\$1 AND code=\$2 AND name=\$3 AND status!='archived' LIMIT 2/);
        return { rows: customers.filter(c => c.companyId === params[0] && c.code === params[1] && c.name === params[2] && c.status !== "archived") };
      }
      assert.match(sql, /^UPDATE ai_tasks SET result_json=/);
      assert.equal(locked, true);
      assert.equal(params[1], ref.taskId);
      writes.push(JSON.parse(params[0]));
      return { rows: [], rowCount: 1 };
    },
  });
  return { db, calls, writes };
}

test("selection belongs to the current company, employee and conversation and a completed source task", async () => {
  for (const [identity, chat, id, status] of [
    [{ companyId: 9 }, conversation, ref.taskId], [{ userId: 78 }, conversation, ref.taskId],
    [{}, "another-chat", ref.taskId], [{}, conversation, "another-task"], [{}, conversation, ref.taskId, "running"],
  ]) {
    const { db, calls } = fixture(source, [customer], status);
    await assert.rejects(selectFollowupCustomer(db, { ...scope(), ...identity }, chat, { ...ref, taskId: id }), ReviewNeeded);
    assert.equal(calls.length, 1);
  }
});

test("selection resolves the exact visible row and rechecks source and follow-up permissions", async () => {
  const actor = scope();
  const multi = { ...source, cards: [customerCard, card([
    { customer: "其他", customerCode: "TEST-01" }, { customer: customer.name, customerCode: customer.code },
  ])] };
  const { db, calls } = fixture(multi);
  const selected = await selectFollowupCustomer(db, actor, conversation, { ...ref, card: 2, row: 2 });
  assert.equal(selected.id, customer.id);
  assert.deepEqual(calls[1].params, [8, customer.code, customer.name]);
  assert.deepEqual(new Set(selected.required), new Set(["orders.read", "finance.read", "customers.read", "crm.read", "customers.write"]));
  assert.deepEqual(actor.checks, selected.required);
  for (const permission of selected.required) {
    const denied = fixture(multi);
    await assert.rejects(selectFollowupCustomer(denied.db, scope(permission), conversation, ref), { status: 403 });
    assert.equal(denied.calls.length, 1);
  }
  const search = fixture({ ...source, capability: "customers.search", card: card([{ code: customer.code, name: customer.name }]) });
  assert.equal((await selectFollowupCustomer(search.db, scope(), conversation, ref)).id, customer.id);
});

test("old customer names or codes, archived or nonunique matches and missing rows require fresh selection", async () => {
  for (const records of [
    [{ ...customer, name: "已更名" }], [{ ...customer, code: "TEST-03" }], [{ ...customer, status: "archived" }],
    [{ ...customer, companyId: 9 }], [customer, { ...customer, id: 16 }], [],
  ]) {
    await assert.rejects(selectFollowupCustomer(fixture(source, records).db, scope(), conversation, ref), ReviewNeeded);
  }
  for (const bad of [{ ...ref, card: 2 }, { ...ref, row: 2 }, { ...ref, row: 0 }]) {
    const { db, calls } = fixture();
    await assert.rejects(selectFollowupCustomer(db, scope(), conversation, bad), ReviewNeeded);
    assert.equal(calls.length, 1);
  }
});

test("revision creates a fresh draft retaining the customer, the unmodified fields and original permission requirements", async () => {
  const original = followup(), copy = structuredClone(original);
  const actor = scope();
  const result = await reviseFollowup(actor, prior(original), { subject: " 重新确认 ", businessDate: today, nextDueDate: date(3), nextContent: "看进度" });
  assert.equal(result.replacesTaskId, ref.taskId);
  assert.equal(result.draft.revision, 1);
  assert.equal(result.draft.status, "draft");
  assert.equal(result.draft.customerId, original.draft.customerId);
  assert.equal(result.draft.query, original.draft.query);
  assert.deepEqual(result.draft.fields, { ...original.draft.fields, subject: "重新确认", businessDate: today, nextDueDate: date(3), nextContent: "看进度" });
  assert.deepEqual(original, copy);
  assert.deepEqual(new Set(actor.checks), new Set(["orders.read", "customers.read", "crm.read", "customers.write"]));
  assert.deepEqual(result.requiredPermissions, actor.checks);
  for (const permission of actor.checks) {
    await assert.rejects(reviseFollowup(scope(permission), prior(original), { content: "新内容" }), { status: 403 });
  }
});

test("edits cannot change customer identity, record type, receipt, approval, or switch a standalone task to a note", async () => {
  const original = followup();
  for (const patch of [
    {}, { subject: " " }, { content: "x".repeat(2001) }, { customerId: 99 }, { query: "TEST-03" },
    { activityKind: "task" }, { kind: "customers.create" }, { status: "posted" }, { receipt: "已办理" },
    { dueDate: date(1) }, { revision: 15 }, { subject: "符合", approval: true }, { lines: [] },
  ]) await assert.rejects(reviseFollowup(scope(), prior(original), patch), ReviewNeeded);
  const task = followup({ fields: { subject: "任务", activityKind: "task", businessDate: today, dueDate: date(1) } });
  const result = await reviseFollowup(scope(), prior(task), { subject: "改期", dueDate: date(2) });
  assert.equal(result.draft.fields.dueDate, date(2));
  await assert.rejects(reviseFollowup(scope(), prior(task), { nextSubject: "额外任务" }), ReviewNeeded);
});

test("invalid or future activity dates and expired or reversed callback dates cannot replace a draft", async () => {
  const original = followup();
  for (const patch of [
    { businessDate: "" }, { businessDate: "2023-02-29" }, { businessDate: "1899-12-31" }, { businessDate: date(1) },
    { nextDueDate: date(-1) }, { nextDueDate: date(-2) }, { nextDueDate: "2024-13-01" },
  ]) await assert.rejects(reviseFollowup(scope(), prior(original), patch), ReviewNeeded, JSON.stringify(patch));
  const note = followup({ fields: { activityKind: "note", businessDate: today, subject: "新沟通" } });
  await assert.rejects(reviseFollowup(scope(), prior(note), { nextDueDate: date(1) }), ReviewNeeded);
});

test("retirement locks the owned task, removes only its draft, and preserves its cards and permission evidence", async () => {
  const old = { ...followup(), cards: [customerCard] };
  const { db, calls, writes } = fixture(old);
  assert.equal(await retireDraft(db, scope(), conversation, prior(old)), true);
  assert.match(calls[0].sql, /FOR UPDATE/);
  assert.deepEqual(calls[0].params, [ref.taskId, conversation, 8, 77]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].superseded, true);
  assert.equal(writes[0].draft, undefined);
  assert.deepEqual(writes[0].cards, old.cards);
  assert.deepEqual(writes[0].requiredPermissions, old.requiredPermissions);
});

test("an intervening edit, a posted receipt, another task kind or a request from another user prevents retirement", async () => {
  const old = prior(followup());
  const posted = followup({ status: "posted", receipt: "原回执" });
  assert.equal(prior(posted), undefined);
  assert.equal(prior(followup({ kind: "customers.create" })), undefined);
  await assert.rejects(reviseFollowup(scope(), undefined, { subject: "补充" }), ReviewNeeded);
  await assert.rejects(reviseFollowup(scope(), { ...old, draft: posted.draft, result: posted }, { subject: "补充" }), ReviewNeeded);
  for (const [current, identity] of [
    [followup({ revision: old.draft.revision + 1 })], [posted], [followup({ kind: "customers.create" })],
    [{ ...followup(), draft: undefined }], [followup(), { userId: 79 }],
  ]) {
    const { db, writes } = fixture(current);
    assert.equal(await retireDraft(db, { ...scope(), ...identity }, conversation, old), false);
    assert.equal(writes.length, 0);
  }
  assert.equal(posted.draft.receipt, "原回执");
});

test("a correction retry recovers only the original unposted revision in the same conversation and rechecks access", async () => {
  const { resolveFollowup } = await import("../lib/ai-employee.ts");
  const original = followup();
  const retry = {
    id: "mock-clarification", status: "needs_input",
    result_json: { status: "needs_input", mode: "model", capability: null, retryFollowup: { id: ref.taskId, revision: 3 } },
  };
  const { db, calls } = fixture(original);
  const direct = { id: ref.taskId, result_json: original };
  assert.deepEqual(await resolveFollowup(db, scope(), conversation, direct), prior(original));
  assert.equal(await resolveFollowup(db, scope(), conversation), undefined);
  assert.equal(await resolveFollowup(db, scope(), conversation, { ...retry, result_json: { status: "needs_input", text: "无关回复" } }), undefined);
  assert.equal(calls.length, 0);
  const restored = await resolveFollowup(db, scope(), conversation, retry);
  assert.deepEqual(restored, prior(original));
  assert.deepEqual(calls[0].params, [ref.taskId, conversation, 8, 77]);
  await assert.rejects(reviseFollowup(scope("orders.read"), restored, { nextDueDate: date(3) }), { status: 403 });
  const revised = await reviseFollowup(scope(), restored, { nextDueDate: date(3) });
  assert.equal(revised.replacesTaskId, ref.taskId);
  assert.equal(revised.draft.fields.nextDueDate, date(3));
  for (const [current, chat, identity] of [
    [followup({ revision: 4 }), conversation], [followup({ status: "posted", receipt: "已完成" }), conversation],
    [original, "another-chat"], [original, conversation, { userId: 79 }], [original, conversation, { companyId: 9 }],
  ]) {
    const stale = fixture(current);
    assert.equal(await resolveFollowup(stale.db, { ...scope(), ...identity }, chat, retry), undefined);
    assert.equal(stale.writes.length, 0);
  }
});

test("an independent task cannot be rescheduled into the past but can be moved to today", async () => {
  const task = followup({ fields: { activityKind: "task", subject: "电话确认", businessDate: date(-3), dueDate: date(1) } });
  await assert.rejects(reviseFollowup(scope(), prior(task), { dueDate: date(-1) }), ReviewNeeded);
  assert.equal(task.draft.fields.dueDate, date(1));
  const result = await reviseFollowup(scope(), prior(task), { dueDate: today });
  assert.equal(result.draft.fields.dueDate, today);
});

test("model-written CRM notes use verifiable words from the current employee; tasks and corrections keep their own text", async () => {
  const { groundFollowup } = await import("../lib/ai-employee.ts");
  const message = "今天电话里谈了预算，还需确认。明天提醒我再联系。";
  const input = followup();
  input.draft.fields.content = "预算还需确认，未承诺下单";
  const output = groundFollowup(input, message);
  assert.equal(output.draft.fields.content, message);
  assert.equal(output.draft.fields.nextSubject, "回访");
  assert.equal(groundFollowup(input, "过长".repeat(1001)).draft.fields.content, "");
  input.draft.fields.content = "今天电话里谈了预算，还需确认。";
  assert.equal(groundFollowup(input, message), input);
  input.replacesTaskId = "prior";
  assert.equal(groundFollowup(input, "回访改到后天"), input);
  const task = followup({fields:{activityKind:"task",content:"再联系"}});
  assert.equal(groundFollowup(task, "明天回访"), task);
});

test("only the model's explicit today aliases in draft date fields resolve to the CRM business day", async () => {
  const { parseAiIntent } = await import("../lib/ai-assistant-registry.ts");
  const parsed = parseAiIntent({capability:"quotations.create",query:"today",fields:{businessDate:"today",validUntil:"2027-01-15",notes:"today"}});
  assert.equal(parsed.fields.businessDate, today);
  assert.equal(parsed.fields.validUntil, "2027-01-15");
  assert.equal(parsed.fields.notes, "today");
  assert.equal(parsed.query, "today");
  const corrected = await reviseFollowup(scope(), prior(followup()), {nextDueDate:"今天"});
  assert.equal(corrected.draft.fields.nextDueDate,today);
  await assert.rejects(reviseFollowup(scope(), prior(followup()), {nextDueDate:"过几天"}), ReviewNeeded);
});
