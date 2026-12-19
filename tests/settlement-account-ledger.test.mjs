import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import * as icons from "lucide-react";
import { seedAccountLedgerPreview } from "../scripts/seed-account-ledger-preview.mjs";

const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8");
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
function module(source, imports = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(compile(source), { exports, Date, Intl, URLSearchParams, Buffer, Error, ...globals, require: key => { assert.ok(key in imports, `unexpected import ${key}`); return imports[key]; } });
  return exports;
}
const business = module(await read("lib/business-date.ts"));
const model = module(await read("lib/settlement-account-ledger-model.ts"));
const csv = module(await read("lib/csv.ts"));
const navigation = module(await read("lib/business-source-navigation.ts"));
class AuthError extends Error { constructor(message, status, code) { super(message); Object.assign(this, { status, code }); } }
const service = module(await read("lib/settlement-account-ledger.ts"), {
  "./auth": { AuthError }, "./business-date": business, "./csv": csv, "./settlement-account-ledger-model": model,
  "./enterprise-api-security": { positiveInteger(value) { if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new AuthError("invalid id", 400); return Number(value); } },
  "./settlement-return-service": { settlementSignedSql: "CASE WHEN p.event_type IN ('payment','refund_reversal') THEN p.amount ELSE -p.amount END" },
});
const baseQuery = "companyId=1&accountId=2";
const input = service.parseAccountLedgerInput(new URLSearchParams(baseQuery));
const row = { id: 1, businessDate: "2025-01-01", eventType: "payment", billId: 3, billNumber: "AR3", direction: "receivable", sourceType: "sales_order", sourceId: 4, sourceInventoryDocumentId: null, sourceNumber: "SO4", partyName: "客户", amount: "10.00", inflow: "10.00", outflow: "0.00", netMovement: "10.00", recordedBalance: "10.00", reversalOfId: null, reversed: false, reference: "", notes: "", reason: "", createdBy: "员工", createdAt: "2025-01-02 00:00:00" };
const payload = { account: { id: 2, code: "BANK", name: "银行登记账户", accountType: "bank", currency: "CNY", status: "active" }, filters: { dateFrom: "", dateTo: "" }, total: 1, page: 1, pageSize: 20, summary: { openingBalance: "0.00", inflow: "10.00", outflow: "0.00", netMovement: "10.00", closingBalance: "10.00", basis: "recorded_events_only" }, rows: [row] };
const expected = { accountId: 2, dateFrom: "", dateTo: "", page: 1, pageSize: 20 };
const clean = value => JSON.parse(JSON.stringify(value));

test("query parser rejects ambiguous, unknown, invalid calendar and unbounded page inputs", () => {
  assert.deepEqual(clean(input), { companyId: 1, accountId: 2, dateFrom: "", dateTo: "", page: 1, pageSize: 20 });
  for (const suffix of ["&accountId=3", "&warehouseId=1", "&page=0", "&page=1000001", "&pageSize=1000", "&dateFrom=2025-02-30", "&dateFrom=2025-02-01&dateTo=2025-01-01"]) assert.throws(() => service.parseAccountLedgerInput(new URLSearchParams(baseQuery + suffix)), error => error.status === 400);
  assert.throws(() => service.parseAccountLedgerInput(new URLSearchParams(baseQuery + "&page=1"), true));
  assert.equal(service.parseAccountLedgerInput(new URLSearchParams(baseQuery + "&dateFrom=2024-02-29&pageSize=100")).dateFrom, "2024-02-29");
});
test("decimal display never passes high precision money through Number", () => {
  assert.equal(model.accountLedgerMoney("999999999999999999999999.99"), "999,999,999,999,999,999,999,999.99");
  assert.equal(model.accountLedgerMoney("-12345.67"), "-12,345.67");
  assert.match(model.accountLedgerEventLabel({ direction: "receivable", eventType: "reversal" }), /收入冲减/);
  assert.match(model.accountLedgerEventLabel({ direction: "payable", eventType: "refund_reversal" }), /收入冲减/);
  assert.match(model.accountLedgerEventLabel({ direction: "receivable", eventType: "refund_reversal" }), /支出冲减/);
});
test("response contract refuses malformed JSON, mismatched query, numeric money and unsorted pages", () => {
  assert.equal(model.checkedAccountLedger(payload, expected), payload);
  for (const value of [null, {}, { ...payload, account: { ...payload.account, id: 99 } }, { ...payload, page: 2 }, { ...payload, filters: { dateFrom: "2025-01-01", dateTo: "" } }, { ...payload, summary: { ...payload.summary, closingBalance: 10 } }, { ...payload, rows: [] }, { ...payload, rows: [{ ...row, amount: "NaN" }] }, { ...payload, total: 2, rows: [{ ...row, id: 2 }, row] }]) assert.throws(() => model.checkedAccountLedger(value, expected), /不完整|查询不符/);
});
function mockDb({ total = 1, notes = "", account = true } = {}) {
  const calls = [], audit = [];
  const db = { transaction: async fn => fn(db), prepare(sql) {
    calls.push(sql); let args;
    return { bind(...values) { args = values; return this; }, async run() { if (sql.includes("INSERT INTO audit_logs")) audit.push(args); return {}; }, async first() {
      if (sql.startsWith("SELECT id,code")) return account ? { id: 2, code: "BANK", name: "账户", account_type: "bank", currency: "CNY", status: "active" } : null;
      return { total, opening_balance: "0.00", inflow: "10.00", outflow: "0.00", net_movement: "10.00", closing_balance: "10.00" };
    }, async all() { return { results: total ? [{ id: 1, day: row.businessDate, event_type: "payment", bill_id: 3, bill_number: "AR3", direction: "receivable", source_type: "sales_order", source_id: 4, source_number: "SO4", party_name: "=SUM(1,2)", amount: "10.00", inflow_text: "10.00", outflow_text: "0.00", net_text: "10.00", balance_text: "10.00", notes, created_by: "员工", timestamp: row.createdAt, reversed: false }] : [] }; } };
  } }; return { db, calls, audit };
}
test("export rejects excessive event count before selecting rows or writing audit", async () => {
  const m = mockDb({ total: 20001 });
  await assert.rejects(service.exportAccountLedger(m.db, input, { id: 1, displayName: "审查" }), error => error.status === 413 && error.code === "account_ledger_export_limit");
  assert.equal(m.audit.length, 0); assert.ok(!m.calls.some(sql => sql.includes("FROM ordered")));
});
test("export rejects 8MiB overflow instead of truncating or auditing a successful file", async () => {
  const m = mockDb({ notes: "x".repeat(8 * 1024 * 1024) });
  await assert.rejects(service.exportAccountLedger(m.db, input, { id: 1, displayName: "审查" }), error => error.status === 413 && error.code === "account_ledger_export_size_limit");
  assert.equal(m.audit.length, 0);
});
test("empty export has BOM, all headers and balance rows, audit counts events only", async () => {
  const m = mockDb({ total: 0 }), result = await service.exportAccountLedger(m.db, input, { id: 1, displayName: "审查" });
  assert.equal(result.csv.charCodeAt(0), 0xfeff); assert.match(result.csv, /期前系统登记余额/); assert.match(result.csv, /期末系统登记余额/); assert.match(result.csv, /非银行余额/);
  assert.equal(result.csv.trimEnd().split("\r\n").length, 3); assert.equal(JSON.parse(m.audit[0][4]).rowCount, 0);
  assert.equal(m.calls[0], "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
});

const uiSource = await read("app/components/AccountLedgerDialog.tsx");
function harness(fetch, clickFailure = false) {
  let cursor = 0, nextTimer = 1;
  const slots = [], pending = [], timers = new Map(), downloads = [], guards = [], cleanup = [];
  const react = { ...React, useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; }, useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; }, useEffect(effect, deps) { const i = cursor++, old = slots[i]; if (!old || deps.some((v, n) => v !== old.deps[n])) pending.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: effect(), effect: true }; }); } };
  const table = props => React.createElement("table", props);
  const loaded = module(uiSource + "\nexport const TestLedger = Ledger;", { react, "react/jsx-runtime": jsx, "lucide-react": icons, "./ModalLayer": { default: ({ children }) => React.createElement("div", null, children) }, "./BusinessFields": { BusinessValues: () => null }, "./ConfigurableDataTable": { default: table }, "./useDialogDismissGuard": { useDialogDismissGuard(options) { guards.push(options); return { captureProps: {}, requestClose() { if (!options.busy) options.onClose(); } }; } }, "../../lib/business-date": business, "../../lib/settlement-account-ledger-model": model, "../../lib/business-source-navigation": navigation, "./AccountLedgerDialog.module.css": { default: new Proxy({}, { get: (_t, k) => String(k) }) } }, {
    fetch, AbortController, window: { setTimeout(fn, delay) { const id = nextTimer++; timers.set(id, { fn, delay }); return id; }, clearTimeout(id) { timers.delete(id); } }, URL: { createObjectURL() { return "blob:test"; }, revokeObjectURL() { cleanup.push("url"); } }, document: { body: { appendChild() {} }, createElement() { const a = { click() { if (clickFailure) throw new Error("download blocked"); downloads.push(a.download); }, remove() { cleanup.push("anchor"); } }; return a; } },
  });
  const props = { companyId: 1, accountId: 2, permissions: ["finance.read", "reports.export", "orders.read"], onClose() {}, onOpenBill() {}, onOpenSource() {} };
  return { props, table, downloads, guards, cleanup, runTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(t => t.fn()); }, render(p = props) { cursor = 0; return loaded.TestLedger(p); }, async flush() { pending.splice(0).forEach(fn => fn()); for (const [id, timer] of timers) if (timer.delay === 0) { timers.delete(id); timer.fn(); } for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); }, unmount() { slots.filter(s => s?.effect).forEach(s => s.cleanup?.()); } };
}
const nodes = tree => !tree || typeof tree !== "object" ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)];
const words = tree => typeof tree === "string" ? tree : Array.isArray(tree) ? tree.map(words).join("") : tree?.props ? words(tree.props.children) : "";
const find = (tree, type, check = () => true) => { const node = nodes(tree).find(n => n.type === type && check(n.props)); assert.ok(node, `missing ${String(type)}`); return node; };
const btn = (tree, label) => find(tree, "button", p => words(p.children).includes(label));
const ok = value => ({ ok: true, status: 200, json: async () => value });
const event = { preventDefault() {} };
test("dialog malformed success stays an inline error and cannot export", async () => {
  const h = harness(async () => ok({})); h.render(); await h.flush(); const tree = h.render();
  assert.match(words(tree), /服务器返回的资金流水不完整/); assert.equal(btn(tree, "导出范围内全部流水").props.disabled, true); h.unmount();
});
test("read-only permissions make no unauthorized query or export affordance", async () => {
  let calls = 0; const h = harness(async () => { calls++; return ok(payload); });
  const props = { ...h.props, permissions: [] }; h.render(props); await h.flush(); const tree = h.render(props);
  assert.equal(calls, 0); assert.match(words(tree), /没有查看资金流水的权限/); assert.ok(!words(tree).includes("导出范围内全部流水")); h.unmount();
});
test("filter changes abort stale responses and keep date draft separate from applied export", async () => {
  const pending = []; const h = harness((url, options) => new Promise(resolve => pending.push({ url, options, resolve })));
  h.render(); await h.flush(); let tree = h.render();
  find(tree, "input", p => p.type === "date").props.onChange({ target: { value: "2025-01-01" } }); tree = h.render();
  assert.equal(pending.length, 1); find(tree, "form").props.onSubmit(event); h.render(); await h.flush();
  assert.equal(pending[0].options.signal.aborted, true); assert.match(pending[1].url, /dateFrom=2025-01-01/);
  pending[1].resolve(ok({ ...payload, filters: { dateFrom: "2025-01-01", dateTo: "" } })); await h.flush();
  pending[0].resolve(ok({ ...payload, account: { ...payload.account, name: "旧响应" } })); await h.flush(); tree = h.render();
  assert.ok(!words(tree).includes("旧响应")); assert.equal(find(tree, h.table).props.rows.length, 1); h.unmount();
});
test("export uses applied range without page, synchronous lock prevents duplicate POST and busy blocks dismissal", async () => {
  let resolvePost; const calls = []; let closed = 0;
  const h = harness(async (url, options) => { calls.push({ url, options }); return options.method === "POST" ? new Promise(resolve => { resolvePost = resolve; }) : ok(payload); });
  h.props.onClose = () => closed++; h.render(); await h.flush(); let tree = h.render();
  find(tree, "input", p => p.type === "date").props.onChange({ target: { value: "2025-01-01" } }); tree = h.render();
  const click = btn(tree, "导出范围内全部流水").props.onClick; click(); click(); find(tree, "button", p => p["aria-label"] === "关闭账户流水").props.onClick(); assert.equal(closed, 0); tree = h.render();
  assert.equal(calls.filter(c => c.options.method === "POST").length, 1); const url = new URL(calls.at(-1).url, "http://localhost"); assert.equal(url.searchParams.get("dateFrom"), ""); assert.equal(url.searchParams.has("page"), false);
  find(tree, "button", p => p["aria-label"] === "关闭账户流水").props.onClick(); assert.equal(closed, 0); assert.equal(h.guards.at(-1).busy, true);
  resolvePost({ ok: true, status: 200, headers: new Headers({ "Content-Type": "text/csv", "X-Export-Row-Count": "1" }), blob: async () => new Blob(["data"]) }); await h.flush(); tree = h.render();
  assert.equal(h.downloads.length, 1); assert.match(words(tree), /已生成当前已查询日期范围的 1 条流水/); h.unmount();
});
test("bill and source handlers use exact approved IDs and no account balance is described as live bank data", async () => {
  const h = harness(async () => ok(payload)), bills = [], sources = []; h.props.onOpenBill = id => bills.push(id); h.props.onOpenSource = target => sources.push(target);
  h.render(); await h.flush(); const tree = h.render(), columns = find(tree, h.table).props.columns;
  columns.find(c => c.key === "billNumber").render(row).props.onClick(); columns.find(c => c.key === "sourceNumber").render(row).props.onClick();
  assert.deepEqual(bills, [3]); assert.deepEqual(clean(sources), [{ module: "orders", id: 4 }]); assert.match(words(tree), /不是实时银行余额/); assert.match(words(tree), /未包含期初资金/); h.unmount();
});

test("loaded query identity hides old rows and disables export immediately, before next effect", async () => {
  let calls = 0; const h = harness(async () => { calls++; return ok(payload); }); h.render(); await h.flush(); let tree = h.render();
  assert.equal(find(tree, h.table).props.rows.length, 1);
  find(tree, "input", p => p.type === "date").props.onChange({ target: { value: "2025-01-01" } }); tree = h.render(); find(tree, "form").props.onSubmit(event);
  tree = h.render(); assert.equal(find(tree, h.table).props.rows.length, 0); assert.equal(btn(tree, "导出范围内全部流水").props.disabled, true); btn(tree, "导出范围内全部流水").props.onClick(); assert.equal(calls, 1); h.unmount();
});
test("permission revocation hides loaded account values synchronously and never leaves export visible", async () => {
  const h = harness(async () => ok(payload)); h.render(); await h.flush(); h.render();
  const tree = h.render({ ...h.props, permissions: [] }); assert.equal(find(tree, h.table).props.rows.length, 0); assert.ok(!words(tree).includes("BANK")); assert.ok(!words(tree).includes("导出范围内全部流水")); h.unmount();
});
for (const [name, headers, blob, pattern] of [
  ["missing row count", { "Content-Type": "text/csv" }, new Blob(["data"]), /有效CSV或完整行数/],
  ["too many events", { "Content-Type": "text/csv", "X-Export-Row-Count": "20001" }, new Blob(["data"]), /有效CSV或完整行数/],
  ["non CSV", { "Content-Type": "text/html", "X-Export-Row-Count": "1" }, new Blob(["data"]), /有效CSV或完整行数/],
  ["empty file", { "Content-Type": "text/csv", "X-Export-Row-Count": "0" }, new Blob([]), /为空或超过/],
  ["oversized file", { "Content-Type": "text/csv", "X-Export-Row-Count": "1" }, { size: 8 * 1024 * 1024 + 1 }, /为空或超过/],
]) test(`export rejects ${name} without triggering a download`, async () => {
  const h = harness(async (_url, options) => options.method === "POST" ? { ok: true, headers: new Headers(headers), blob: async () => blob } : ok(payload)); h.render(); await h.flush(); btn(h.render(), "导出范围内全部流水").props.onClick(); await h.flush();
  assert.equal(h.downloads.length, 0); assert.match(words(h.render()), pattern); h.unmount();
});
test("CSV filenames are sanitized and object URLs/anchors are cleaned even when download click fails", async () => {
  for (const clickFailure of [false, true]) {
    const h = harness(async (_url, options) => options.method === "POST" ? { ok: true, headers: new Headers({ "Content-Type": "text/csv", "X-Export-Row-Count": "1", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent('../账户\r\n.csv')}` }), blob: async () => new Blob(["data"]) } : ok(payload), clickFailure);
    h.render(); await h.flush(); btn(h.render(), "导出范围内全部流水").props.onClick(); await h.flush(); h.runTimers();
    assert.deepEqual(h.cleanup, ["anchor", "url"]); if (!clickFailure) assert.equal(h.downloads[0], ".._账户__.csv"); else assert.match(words(h.render()), /download blocked/); h.unmount();
  }
});
test("settlement integration suppresses focus restoration only for accepted bill or source navigation", async () => {
  const source = await read("app/components/SettlementsPage.tsx"), ast = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let element; const functions = []; function visit(node) { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "AccountLedgerDialog") element = node.getText(ast); if (ts.isFunctionDeclaration(node) && ["navigateBill", "navigateSource"].includes(node.name?.text)) functions.push(node.getText(ast)); ts.forEachChild(node, visit); } visit(ast); assert.ok(element); assert.equal(functions.length, 2);
  const calls = [], globals = { AccountLedgerDialog: "dialog", companyId: 1, ledgerAccountId: 2, permissions: ["finance.read"], canRead: true, usable: () => true, busyRef: { current: false }, requestIdentity: { current: null }, hasPendingForm: () => false, closeModal() {}, navigation: { current: { onOpenBill: (id, direction) => calls.push(["bill", id, direction]) } }, setLedgerAccountId: id => calls.push(["close", id]), notifyWorkspaceNavigation: () => calls.push(["navigation"]), openDetail: id => calls.push(["detail", id]), onOpenSource: target => calls.push(["source", target]) };
  const code = `${functions.join("\n")}\nexport const element = (${element});`, values = module(code, { "react/jsx-runtime": jsx }, globals);
  values.element.props.onOpenBill(7, "payable"); assert.deepEqual(clean(calls), [["bill", 7, "payable"], ["navigation"], ["close", null]]); calls.length = 0;
  values.element.props.onOpenSource({ module: "orders", id: 8 }); assert.deepEqual(clean(calls), [["source", { module: "orders", id: 8 }], ["navigation"], ["close", null]]);
  calls.length = 0;
  const rejected = module(code, { "react/jsx-runtime": jsx }, { ...globals, onOpenSource: () => false });
  rejected.element.props.onOpenSource({ module: "purchase-receipts", id: 8 }); assert.deepEqual(calls, []);
});

test("late export completion after closing or permission revocation never starts a file download", async () => {
  for (const revoke of [false, true]) {
    let finish, exportSignal;
    const h = harness(async (_url, options) => options.method === "POST" ? (exportSignal = options.signal, new Promise(resolve => { finish = resolve; })) : ok(payload));
    h.render(); await h.flush(); btn(h.render(), "导出范围内全部流水").props.onClick();
    if (revoke) { h.render({ ...h.props, permissions: ["finance.read"] }); await h.flush(); } else h.unmount();
    assert.equal(exportSignal.aborted, true);
    finish({ ok: true, headers: new Headers({ "Content-Type": "text/csv", "X-Export-Row-Count": "1" }), blob: async () => new Blob(["data"]) }); await h.flush();
    assert.equal(h.downloads.length, 0); h.unmount();
  }
});
test("preview fixture rejects main or non-production validation database and invalid owner before writes", async () => {
  for (const name of ["zhixu", "postgres", "zhixu_validation_other_" + "a".repeat(32), "zhixu_validation_ui_production_" + "a".repeat(31)]) {
    let queries = 0;
    const db = { prepare(sql) { queries++; assert.equal(sql, "SELECT current_database() AS name"); return { first: async () => ({ name }) }; } };
    await assert.rejects(seedAccountLedgerPreview({ db, companyId: 1, actorId: 1 }), /exact randomly named isolated/); assert.equal(queries, 1);
  }
  const validName = "zhixu_validation_ui_production_" + "a".repeat(32);
  const db = { prepare(sql) { return { bind() { return this; }, first: async () => sql.includes("current_database") ? { name: validName } : null }; } };
  await assert.rejects(seedAccountLedgerPreview({ db, companyId: 0, actorId: 1 }), /valid synthetic/);
  await assert.rejects(seedAccountLedgerPreview({ db, companyId: 1, actorId: 1 }), /active owner or admin/);
});
