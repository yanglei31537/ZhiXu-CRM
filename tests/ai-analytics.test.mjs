import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { analyticsCatalog, analyticsPermissions, runAnalytics } = await import("../lib/ai-analytics.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");

// Real binding and SQL translation, simulated connection only. No runtime credentials or database.
function database(rows = []) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: sql.startsWith("SELECT") ? rows : [] };
    },
    release() {},
  };
  const db = new PostgresDatabase({ connect: async () => client });
  return { calls, db };
}

const orderRanking = {
  dataset: "orders",
  filters: [{ field: "date", op: "gte", value: "2026-12-01" }, { field: "amount", op: "lt", value: "5000.30" }],
  groupBy: ["customerCode", "customer"],
  metrics: [{ op: "sum", field: "amount" }, { op: "count" }],
  sort: { field: "sum_amount", direction: "desc" },
  limit: 1,
};

test("analytics discovery and execution require each dataset's full business permissions", () => {
  const rules = {
    customerHealth: ["customers.read", "crm.read", "orders.read"],
    customers: ["customers.read"], orders: ["orders.read", "customers.read"], products: ["products.read"],
    inventory: ["inventory.read", "products.read"], activities: ["crm.read", "customers.read"],
    receivables: ["finance.read", "orders.read", "customers.read"],
  };
  for (const [dataset, permissions] of Object.entries(rules)) {
    const pattern = new RegExp(`^${dataset} `, "m");
    assert.deepEqual(analyticsPermissions({ dataset }), permissions);
    assert.match(analyticsCatalog(permissions), pattern);
    for (const drop of permissions) assert.doesNotMatch(analyticsCatalog(permissions.filter(p => p !== drop)), pattern);
  }
  assert.equal(analyticsCatalog(["company.read", "warehouse.read"]), "");
  assert.doesNotMatch(analyticsCatalog(["inventory.read", "products.read"]), /amount|credit|cost|price|taxNumber/i);
});

test("every analytics source is company-bound inside one time-limited, read-only transaction", async () => {
  for (const dataset of ["customers", "customerHealth", "orders", "products", "inventory", "activities", "receivables"]) {
    const { db, calls } = database();
    const card = await runAnalytics(db, 17, { dataset });
    assert.equal(calls.length, 5);
    assert.equal(calls[0].sql, "BEGIN");
    assert.match(calls[1].sql, /REPEATABLE READ READ ONLY/);
    assert.match(calls[2].sql, /SET LOCAL statement_timeout='10s'/);
    assert.match(calls[3].sql, /WHERE \w+\.company_id=\$1/);
    assert.match(calls[3].sql, /LIMIT \$2$/);
    assert.deepEqual(calls[3].params, [17, 21]);
    assert.doesNotMatch(calls[3].sql, /average_cost|bank_account|contact_phone|password|token/i);
    assert.equal(calls[4].sql, "COMMIT");
    assert.ok(card.source && card.observedAt);
    assert.deepEqual(card.rows, []);
    assert.equal(card.truncated, false);
  }
});

test("numeric ranking groups the entire filtered set, preserving exact decimals and stable group ties", async () => {
  const row = { customerCode: "001", customer: "模拟公司", sum_amount: "9100000000000000.23", count: "2" };
  const { db, calls } = database([{ ...row, internal: "not for the card" }, {}]);
  const card = await runAnalytics(db, 7, orderRanking);
  const { sql, params } = calls[3];
  assert.match(sql, /SUM\(o.amount_including_tax\)/);
  assert.match(sql, /h.status!='cancelled'/);
  assert.match(sql, /o.order_date >= \$2::date AND o.amount_including_tax < \$3::numeric/);
  assert.match(sql, /GROUP BY c.code, c.name ORDER BY SUM\(o.amount_including_tax\) DESC NULLS LAST, c.code, c.name LIMIT \$4$/);
  assert.deepEqual(params, [7, "2026-12-01", "5000.30", 2]);
  assert.deepEqual(card.columns.map(c => c.key), Object.keys(row));
  assert.deepEqual(card.rows, [row]);
  assert.equal(card.truncated, true);
  assert.match(card.source, /订单日期≥2026-12-01 且 含税金额<5000.30 · 按客户编码、客户分组 · 按含税金额合计降序 · 最多展示 1 条/);
});

test("keyword punctuation and escaped wildcards stay in a bound value, blank checks use actual nulls and blanks", async () => {
  const { db, calls } = database([{ customerCode: "C1", status: "needs_update", taxNumber: null }]);
  const card = await runAnalytics(db, 12, { dataset: "customers", filters: [
    { field: "customer", op: "contains", value: "甲%_!?" },
    { field: "taxNumber", op: "empty" },
    { field: "status", op: "eq", value: "待补全" },
  ] });
  const { sql, params } = calls[3];
  assert.doesNotMatch(sql, /甲/);
  assert.match(sql, /c.name ILIKE \$2 ESCAPE '!'/);
  assert.match(sql, /NULLIF\(btrim\(c.tax_number\),''\) IS NULL/);
  assert.deepEqual(params, [12, "%甲!%!_!!?%", "needs_update", 21]);
  assert.equal(card.rows[0].status, "待补全");
  assert.equal(card.rows[0].taxNumber, "");
  assert.match(card.source, /客户包含“甲%_!\?” 且 税号为空 且 状态=待补全/);
});

test("settlements follow signed cash movements, allocated credits and current outstanding bills", async () => {
  const { db, calls } = database();
  await runAnalytics(db, 2, {
    dataset: "receivables", filters: [{ field: "overdueDays", op: "gt", value: "30" }],
    groupBy: ["customerCode"], metrics: [{ op: "sum", field: "remaining" }],
  });
  const { sql, params } = calls[3];
  assert.match(sql, /b\.direction='receivable' AND b\.status='open'/);
  assert.match(sql, /p\.event_type IN \('payment','refund_reversal'\)/);
  assert.match(sql, /ca\.company_id=b\.company_id/);
  assert.match(sql, /GREATEST\(t\.amount-t\.credit-t\.paid,0\)/);
  assert.match(sql, /r\.remaining>0 AND r\.due_date IS NOT NULL/);
  assert.match(sql, /AT TIME ZONE 'Asia\/Shanghai'/);
  assert.deepEqual(params, [2, "30", 21]);
});

test("date, numeric and record aggregates remain composable", async () => {
  const { db, calls } = database();
  const card = await runAnalytics(db, 3, {
    dataset: "orders", groupBy: ["customerCode"], metrics: [
      { op: "min", field: "date" }, { op: "max", field: "date" },
      { op: "avg", field: "netAmount" }, { op: "sum", field: "unshipped" }, { op: "count" },
    ],
  });
  assert.deepEqual(card.columns.map(c => c.key), ["customerCode", "min_date", "max_date", "avg_netAmount", "sum_unshipped", "count"]);
  assert.match(calls[3].sql, /o\.migration_mode='live' AND o\.status IN \('stored','completed'\)/);
  assert.match(calls[3].sql, /s\.company_id=h\.company_id AND s\.order_id=h\.id/);
});

test("malformed, oversized, unrecognized and unauthorized fields fail before opening a transaction", async () => {
  const { db, calls } = database();
  const invalid = [
    { dataset: "constructor" }, { dataset: "inventory", groupBy: ["averageCost"] },
    { companyId: 5 }, { fields: ["customer"] }, { sql: "" },
    { limit: 0 }, { limit: 21 }, { limit: 1.2 }, { limit: "10" },
    { filters: null }, { filters: Array(9).fill({ field: "customer", op: "empty" }) },
    { filters: [{ field: "customer", op: "contains", value: "x".repeat(121) }] },
    { filters: [{ field: "amount", op: "gte", value: "1e2" }] },
    { filters: [{ field: "date", op: "eq", value: "2025-02-29" }] },
    { filters: [{ field: "amount", op: "contains", value: "10" }] },
    { filters: [{ field: "status", op: "eq", value: "unknown" }] },
    { filters: [{ field: "customer", op: "empty", value: "misleading" }] },
    { filters: [{ field: "companyId", op: "eq", value: "7" }] },
    { filters: [{ field: "customer", op: "eq", value: "A", alternate: "B" }] },
    { groupBy: ["__proto__"] }, { groupBy: ["customer", "customer"] },
    { metrics: [{ op: "avg", field: "customer" }] }, { metrics: [{ op: "sum", field: "date" }] },
    { metrics: [{ op: "count" }, { op: "count" }] }, { metrics: [{ op: "custom" }] },
    { sort: { field: "date", direction: "desc" } }, { sort: { field: "count", direction: "random" } },
  ];
  for (const patch of invalid) {
    const spec = { ...orderRanking, ...patch };
    assert.throws(() => analyticsPermissions(spec));
    await assert.rejects(runAnalytics(db, 3, spec));
  }
  await assert.rejects(runAnalytics(db, 0, orderRanking));
  assert.equal(calls.length, 0);
});

test("customer health preaggregates valid business activity and includes never-contacted customers", async () => {
  const { db, calls } = database();
  const card = await runAnalytics(db, 4, {
    dataset: "customerHealth",
    filters: [
      { field: "daysSinceOrder", op: "gte", value: "60" },
      { field: "lastFollowDate", op: "empty" },
    ],
    sort: { field: "totalAmount", direction: "desc" }, limit: 5,
  });
  const { sql, params } = calls[3];
  assert.match(sql, /k\.company_id=\$1 AND k\.status!='archived'/);
  assert.match(sql, /o\.status IN \('stored','completed'\) AND o\.order_date<=/);
  assert.match(sql, /a\.kind!='task' AND a\.occurred_date<=/);
  assert.match(sql, /a\.kind='task' AND a\.task_status='open'/);
  assert.match(sql, /GROUP BY o\.company_id,o\.customer_id/);
  assert.match(sql, /GROUP BY a\.company_id,a\.customer_id/);
  assert.match(sql, /LEFT JOIN sales s ON s\.company_id=k\.company_id AND s\.customer_id=k\.id/);
  assert.match(sql, /LEFT JOIN follow f ON f\.company_id=k\.company_id AND f\.customer_id=k\.id/);
  assert.match(sql, /AT TIME ZONE 'Asia\/Shanghai'\)::date-c\.last_order\) >= \$2::numeric AND c\.last_follow IS NULL/);
  assert.deepEqual(params, [4, "60", 6]);
  assert.match(card.source, /未复购天数≥60 且 最近跟进日为空 · 按累计含税金额降序 · 最多展示 5 条/);
});
