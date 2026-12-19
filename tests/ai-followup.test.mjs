import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { checkFollowup, postFollowup } = await import("../lib/ai-followup.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { businessToday } = await import("../lib/business-date.ts");

const today = businessToday();
const day = delta => new Date(Date.parse(today) + delta * 86400000).toISOString().slice(0, 10);
const actor = { id: 12, displayName: "模拟员工" };
const company = 70;
const requestId = "ai-mock-request";
const note = { activityKind: "call", subject: "沟通样品", content: "已收到样品", businessDate: today };
const next = { nextSubject: "回访样品", nextContent: "确定使用效果", nextDueDate: day(2) };
const draft = fields => ({ kind: "crm.followup", status: "draft", revision: 2, query: "", customerId: 80, fields });
const pair = draft({ ...note, ...next });

// A synthetic driver keeps the real PostgreSQL adapter's nesting, CRM field
// checks, idempotency fingerprints and audit paths in the test. No actual pool.
function recorder({ failTask = false, archived = false } = {}) {
  let committed = { activities: [], receipts: [], versions: [], audits: [] }, pending;
  const calls = [];
  function rows(sql, p) {
    calls.push(sql);
    if (sql === "BEGIN") { assert.equal(pending, undefined); pending = structuredClone(committed); return []; }
    if (sql === "COMMIT") { committed = pending; pending = undefined; return []; }
    if (sql === "ROLLBACK") { pending = undefined; return []; }
    const state = pending ?? committed;
    if (sql.startsWith("SELECT id FROM companies")) {
      assert.match(sql, /FOR UPDATE/);
      assert.ok(pending);
      return [{ id: p[0] }];
    }
    if (sql.startsWith("SELECT request_id FROM crm_mutation_requests")) {
      return state.receipts.filter(r => r.company_id === p[0] && [p[1], p[2]].includes(r.request_id));
    }
    if (sql.startsWith("SELECT request_hash,actor_user_id")) {
      return state.receipts.filter(r => r.company_id === p[0] && r.request_id === p[1]);
    }
    if (sql.startsWith("SELECT id FROM customers")) {
      assert.match(sql, /company_id=\$2 AND status!='archived'/);
      return archived ? [] : [{ id: p[0] }];
    }
    if (sql.includes("FROM custom_field_definitions")) {
      assert.ok(pending);
      assert.deepEqual(p, [company,"activity"]);
      assert.match(sql,/company_id=\$1 AND entity_type=\$2/);
      return [];
    }
    if (sql.startsWith("SELECT cm.user_id")) return [{ user_id: p[1] }];
    if (sql.startsWith("SELECT id FROM crm_activities")) {
      assert.match(sql, /company_id=\$1 AND customer_id=\$2 AND owner_user_id=\$3 AND status='active'/);
      const matches = state.activities.filter(a => a.company_id === p[0] && a.customer_id === p[1] && a.owner_user_id === p[2] && a.status === "active");
      if (sql.includes("kind='task'")) {
        assert.match(sql, /task_status='open' AND due_date=\$4::date/);
        return matches.filter(a => a.kind === "task" && a.task_status === "open" && a.due_date === p[3] && a.subject.toLowerCase() === p[4].toLowerCase());
      }
      assert.match(sql, /kind=\$4 AND occurred_date=\$5::date AND subject=\$6 AND content=\$7/);
      return matches.filter(a => a.kind === p[3] && a.occurred_date === p[4] && a.subject === p[5] && a.content === p[6]);
    }
    if (sql.startsWith("INSERT INTO crm_activities")) {
      assert.ok(pending);
      const keys = sql.match(/crm_activities \(([^)]+)\)/)[1].split(",");
      const row = { id: 101 + state.activities.length, revision: 1, status: "active", ...Object.fromEntries(keys.map((k, i) => [k, p[i]])) };
      if (failTask && row.kind === "task") throw new Error("simulated second write failure");
      state.activities.push(row);
      return [row];
    }
    if (sql.startsWith("INSERT INTO crm_record_versions")) { state.versions.push(p); return []; }
    if (sql.startsWith("INSERT INTO audit_logs")) { state.audits.push(p); return []; }
    if (sql.startsWith("SELECT r.*")) return state.activities.filter(a => a.company_id === p[0] && a.id === p[1]);
    if (sql.startsWith("SELECT v.revision")) return [];
    if (sql.startsWith("INSERT INTO crm_mutation_requests")) {
      state.receipts.push({ company_id: p[0], request_id: p[1], request_hash: p[2], actor_user_id: p[3], response_json: JSON.parse(p[8]) });
      return [];
    }
    assert.fail("Unexpected SQL in synthetic recorder: " + sql);
  }
  const client = { async query(sql, params) { return { rows: rows(sql, params) }; }, release() {} };
  const db = new PostgresDatabase({ ...client, connect: async () => client });
  const post = (d = pair, id = requestId) => db.transaction(tx => postFollowup(tx, company, actor, d, id));
  const preview = (d = pair) => checkFollowup(db, company, actor.id, d);
  return { db, calls, post, preview, state: () => committed };
}

test("preview is read-only; both CRM activities, receipts, versions and audits share one outer transaction", async () => {
  const { calls, post, preview, state } = recorder();
  assert.deepEqual(await preview(), []);
  assert.ok(calls.every(sql => sql.startsWith("SELECT") && !sql.includes("FOR UPDATE")));
  calls.length = 0;
  const receipt = await post();
  assert.match(receipt, /#101.*#102/);
  assert.ok(receipt.includes(next.nextDueDate));
  assert.deepEqual(calls.filter(sql => ["BEGIN", "COMMIT"].includes(sql)), ["BEGIN", "COMMIT"]);
  assert.match(calls[1], /FROM companies .*FOR UPDATE/);
  assert.ok(calls.indexOf("BEGIN") < calls.findIndex(q => q.startsWith("SELECT id FROM crm_activities")));
  const { activities, receipts, versions, audits } = state();
  assert.deepEqual(activities.map(a => [a.customer_id, a.owner_user_id, a.kind, a.task_status, a.due_date]), [
    [80, actor.id, "call", "done", null], [80, actor.id, "task", "open", next.nextDueDate],
  ]);
  assert.equal(activities[1].subject, next.nextSubject);
  assert.equal(activities[1].content, next.nextContent);
  assert.equal(versions.length, 2);
  assert.equal(audits.length, 2);
  assert.deepEqual(receipts.map(r => r.request_id), [requestId, requestId + "-next"]);
});

test("replaying an identical pair returns both IDs, but an altered body, actor or pair size is refused", async () => {
  const { post, db, state } = recorder();
  const receipt = await post();
  assert.equal(await post(), receipt);
  await assert.rejects(post(draft({ ...pair.fields, nextContent: "不同内容" })), { code: "crm_request_conflict" });
  await assert.rejects(postFollowup(db, company, { ...actor, id: 55 }, pair, requestId), { code: "crm_request_conflict" });
  await assert.rejects(post(draft(note)), { code: "ai_followup_replay_conflict" });
  assert.equal(state().activities.length, 2);
  assert.equal(state().audits.length, 2);
});

test("failure creating the task rolls back the earlier note, version, audit and receipt", async () => {
  const { post, state, calls } = recorder({ failTask: true });
  await assert.rejects(post(), /simulated second write failure/);
  assert.ok(calls.some(sql => sql.startsWith("INSERT INTO crm_mutation_requests")));
  assert.equal(calls.at(-1), "ROLLBACK");
  assert.deepEqual(state(), { activities: [], receipts: [], versions: [], audits: [] });
});

test("confirmation rechecks open tasks by due day and identical notes by occurrence, even with a new message ID", async () => {
  const { db, post, preview, state } = recorder();
  assert.deepEqual(await preview(), []);
  await post();
  assert.equal((await preview()).length, 2);
  await assert.rejects(post(pair, "ai-new-message"), { code: "ai_followup_duplicate" });
  const onlyTaskConflict = draft({ ...pair.fields, content: "另一次沟通", nextContent: "改动提醒正文" });
  assert.match((await preview(onlyTaskConflict)).join(""), /未完成待办/);
  await assert.rejects(post(onlyTaskConflict, "ai-another-message"), { status: 409 });
  assert.equal(state().activities.length, 2);
  assert.deepEqual(await checkFollowup(db, company, 91, pair), []);
  assert.deepEqual(await checkFollowup(db, 71, actor.id, pair), []);
  assert.deepEqual(await preview({ ...pair, customerId: 88 }), []);
});

test("missing fields, future communication and invalid callback dates prevent either insert", async () => {
  const { post, preview, calls } = recorder();
  for (const [change, message] of [
    [{ content: "   " }, /跟进内容/], [{ subject: "" }, /跟进主题/], [{ activityKind: "task", dueDate: today }, /不能再追加/],
    [{ businessDate: "" }, /业务日期/], [{ businessDate: day(1) }, /未来日期/], [{ nextSubject: "" }, /回访主题/],
    [{ nextDueDate: "" }, /回访截止日期/], [{ nextDueDate: "2026-02-29" }, /回访截止日期/],
    [{ nextDueDate: day(-1) }, /早于/], [{ businessDate: day(-3), nextDueDate: day(-1) }, /已过/],
  ]) {
    const item = draft({ ...pair.fields, ...change });
    assert.match((await preview(item)).join(""), message);
    await assert.rejects(post(item), { code: "ai_followup_invalid" });
  }
  await assert.rejects(post({ ...pair, customerId: undefined }), /请选择跟进客户/);
  await assert.rejects(post(pair, "short"), /请求编号/);
  assert.equal(calls.some(sql => sql.startsWith("INSERT")), false);
});

test("legacy standalone notes and tasks remain independent and an archived customer is rejected", async () => {
  const { post, state } = recorder();
  await post(draft({ ...note, content: "" }));
  await post(draft({ ...note, activityKind: "task", dueDate: today }), "ai-task-only");
  assert.deepEqual(state().activities.map(a => a.kind), ["call", "task"]);
  const inactive = recorder({ archived: true });
  assert.match((await inactive.preview()).join(""), /未归档客户/);
  await assert.rejects(inactive.post(), { code: "crm_customer_invalid" });
});
