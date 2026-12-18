import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { queryDaily } = await import("../lib/ai-daily.ts");
const { businessToday } = await import("../lib/business-date.ts");

// Exercise the actual adapter, parameter translation and DTO with a fake client.
// The SQL invariants below do not claim to execute a PostgreSQL query.
function simulation(output = []) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (!sql.startsWith("WITH ")) return { rows: [] };
      if (output instanceof Error) throw output;
      return { rows: output };
    },
    release() { calls.push({ sql: "RELEASE" }); },
  };
  return { calls, db: new PostgresDatabase({ connect: async () => client }) };
}

const customer = {
  code: "C-001", name: "练习客户", due_date: null, overdue_days: null, last_follow_date: null,
  follow_days: null, last_order_date: "2026-02-05", total_amount: "9007199254740993.01",
};

test("one company-scoped, time-limited read uses the current user and Shanghai business date", async () => {
  const { calls, db } = simulation();
  const card = await queryDaily(db, 81, 27);
  assert.deepEqual(card.rows, []);
  assert.equal(card.truncated, false);
  assert.deepEqual(calls.map(c => c.sql.startsWith("WITH ") ? "READ" : c.sql), [
    "BEGIN", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SET LOCAL statement_timeout='10s'", "READ", "COMMIT", "RELEASE",
  ]);
  const { sql, params } = calls[3];
  assert.deepEqual(params, [81, 27, businessToday(new Date(card.observedAt)), 11]);
  assert.ok(card.source.includes(params[2]));
  assert.match(sql, /\$1::integer AS company_id, \$2::integer AS user_id, \$3::date AS today/);
  for (const alias of ["a", "o", "c"]) assert.ok(sql.includes("JOIN scope s ON s.company_id=" + alias + ".company_id"));
  assert.doesNotMatch(sql, /\b(?:INSERT|DELETE|UPDATE|MERGE|contact_phone|tax_number|content)\b/i);
});

test("query separates due ownership from all open tasks, excludes today's follow-ups and preaggregates sales", async () => {
  const { db, calls } = simulation();
  await queryDaily(db, 42, 7);
  const sql = calls[3].sql.replace(/\s+/g, " ");
  assert.match(sql, /MIN\(a.due_date\) FILTER \(WHERE a.kind='task' AND a.task_status='open' AND a.owner_user_id=s.user_id AND a.due_date<=s.today\)/);
  assert.match(sql, /BOOL_OR\(a.kind='task' AND a.task_status='open' AND a.owner_user_id IS DISTINCT FROM s.user_id\) AS other_task/);
  assert.match(sql, /MAX\(a.occurred_date\) FILTER \(WHERE a.kind<>'task' AND a.occurred_date<=s.today\)/);
  assert.match(sql, /a.status='active' AND a.customer_id IS NOT NULL AND NOT EXISTS \(SELECT 1 FROM customer_inbox_messages im WHERE im.company_id=a.company_id AND im.activity_id=a.id\) GROUP BY a.company_id, a.customer_id/);
  assert.match(sql, /o.status IN \('stored','completed'\) AND o.order_date<=s.today GROUP BY o.company_id, o.customer_id/);
  assert.match(sql, /c.status<>'archived' AND a.other_task IS NOT TRUE AND \(a.last_follow IS NULL OR a.last_follow<s.today\)/);
  assert.match(sql, /a.my_due IS NOT NULL OR \(a.has_task IS NOT TRUE AND o.last_order IS NOT NULL\)/);
  assert.match(sql, /ORDER BY a.my_due ASC NULLS LAST, a.last_follow ASC NULLS FIRST, o.last_order DESC NULLS LAST, c.code, c.id LIMIT \$4$/);
});

test("due reasons, exact gross cents and customer codes are usable even with no order or duplicate names", async () => {
  const { db } = simulation([
    { ...customer, due_date: "2026-02-01", overdue_days: 5, total_amount: null, last_order_date: null, content: "hidden" },
    { ...customer, code: "C-002", due_date: "2026-02-06", overdue_days: 0 },
  ]);
  const card = await queryDaily(db, 42, 7);
  const [overdue, due] = card.rows;
  assert.match(overdue.reason, /我的待办已逾期 5 天/);
  assert.equal(overdue.dueDate, "2026-02-01");
  assert.equal(overdue.lastOrderDate, "");
  assert.equal(overdue.totalAmount, "");
  assert.equal(due.totalAmount, "9007199254740993.01");
  assert.match(due.reason, /今天到期/);
  assert.equal(due.customer, overdue.customer);
  assert.notEqual(due.customerCode, overdue.customerCode);
  assert.deepEqual(card.columns.slice(0, 3).map(c => c.key), ["customer", "reason", "suggestion"]);
  assert.deepEqual(Object.keys(overdue), card.columns.map(c => c.key));
  assert.ok(card.rows.every(row => Object.values(row).every(v => typeof v === "string")));
  assert.ok(!JSON.stringify(card).includes("hidden"));
});

test("company opportunities use the last recorded follow-up and order, with no assumed lifecycle", async () => {
  const { db } = simulation([
    customer,
    { ...customer, code: "C-002", last_follow_date: "2026-02-02", follow_days: 4 },
    { ...customer, code: "C-003", last_follow_date: "2026-02-05", follow_days: 1 },
  ]);
  const { rows } = await queryDaily(db, 42, 7);
  assert.match(rows[0].reason, /暂无跟进记录/);
  assert.match(rows[1].reason, /距上次跟进 4 天/);
  assert.match(rows[1].suggestion, /新增的订单/);
  assert.match(rows[2].suggestion, /上次沟通/);
  assert.doesNotMatch(JSON.stringify(rows), /流失|复购周期|逾期/);
});

test("the eleventh row sets the flag but its contents are never returned", async () => {
  for (const length of [10, 11]) {
    const { db } = simulation(Array.from({ length }, (_, i) => ({ ...customer, code: "ROW-" + (i + 1) })));
    const card = await queryDaily(db, 1, 9);
    assert.equal(card.rows.length, 10);
    assert.equal(card.truncated, length === 11);
    assert.ok(!JSON.stringify(card).includes("ROW-11"));
  }
});

test("invalid identity never opens a transaction and read failures roll back", async () => {
  const { db, calls } = simulation(new Error("simulated timeout"));
  for (const [company, user] of [[0, 1], [1, -1], [1, "2"], [2.5, 3], [NaN, 7]]) {
    await assert.rejects(queryDaily(db, company, user), /编号无效/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(queryDaily(db, 1, 2), /simulated timeout/);
  assert.deepEqual(calls.slice(-2).map(c => c.sql), ["ROLLBACK", "RELEASE"]);
});
