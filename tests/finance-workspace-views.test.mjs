import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const source = await read("app/components/FinanceWorkspaceViews.tsx");
const entriesSource = await read("app/components/SettlementBillEntries.tsx");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
function load(text, dependencies = {}, globals = {}) { const exports = {}; vm.runInNewContext(compile(text), { exports, Date, Intl, Error, Object, URLSearchParams, AbortController, ...globals, require: name => { assert.ok(name in dependencies, name); return dependencies[name]; } }); return exports; }
const dates = load(await read("lib/business-date.ts"));
const money = load(await read("lib/settlement-account-ledger-model.ts"), { "./business-date": dates });
const tick = () => new Promise(resolve => setImmediate(resolve));
const ok = value => ({ ok: true, status: 200, json: async () => value });
const initial = { companyId: 5, permissions: ["finance.read", "reports.export", "orders.read", "inventory.read", "suppliers.read"] };
const account = id => ({ id, code: `ACCOUNT-${id}`, name: `账户${id}`, accountType: "bank", currency: "CNY", status: id === 777 ? "archived" : "active", createdBy: "测试用户", createdAt: "2026-01-01", recordedInflow: "9007199254740993.12", recordedOutflow: "20.00", recordedNetMovement: "9007199254740973.12", eventCount: 8, lastBusinessDate: "2026-01-01" });
const payment = id => ({ id, businessDate: "2016-01-01", eventType: "payment", cashDirection: "outflow", status: "active", billId: 18, billNumber: "AP-18", direction: "payable", sourceType: "purchase_receipt", sourceId: 211, sourceInventoryDocumentId: 311, sourceNumber: "IN-311", partyName: "虚构供应商", accountId: 777, accountCode: "ACCOUNT-777", accountName: "账户777", accountType: "bank", accountStatus: "archived", currency: "CNY", amount: "10.00", inflow: "0.00", outflow: "10.00", netMovement: "-10.00", reversalOfId: null, reversalId: null, reversed: false, reference: "银行回执", notes: "测试", reason: "", createdById: 1, createdBy: "测试用户", createdAt: "2026-01-01" });
const paymentFilters = p => Object.fromEntries([...["q", "dateFrom", "dateTo", "direction", "cashDirection", "eventType", "status", "sourceType"].map(key => [key, p.get(key) ?? ""]), ...["accountId", "billId", "sourceId"].map(key => [key, p.has(key) ? Number(p.get(key)) : null])]);
function defaultFetch(call) {
  const p = call.params, companyId = Number(p.get("companyId")), page = Number(p.get("page") || 1), pageSize = Number(p.get("pageSize") || 20);
  if (call.url.startsWith("/api/cash-accounts")) return ok(p.has("id") ? { companyId, account: account(Number(p.get("id"))), basis: "recorded_events_only" } : { companyId, accounts: Array.from({ length: Math.min(pageSize, Math.max(0, 23 - (page - 1) * pageSize)) }, (_, i) => account((page - 1) * pageSize + i + 1)), total: 23, page, pageSize, basis: "recorded_events_only", filters: { q: p.get("q") ?? "", accountType: p.get("accountType") ?? "", status: p.get("status") ?? "" } });
  const basis = { dateBasis: "payment_business_date", referenceDataBasis: "current_account_and_actor_names" };
  return ok(p.has("id") ? { companyId, payment: payment(Number(p.get("id"))), relatedEvents: [payment(99)], ...basis } : { companyId, rows: Array.from({ length: Math.min(pageSize, Math.max(0, 34 - (page - 1) * pageSize)) }, (_, i) => payment((page - 1) * pageSize + i + 1)), total: 34, page, pageSize, filters: paymentFilters(p), summary: [{ currency: "CNY", count: 34, inflow: "0.00", outflow: "340.00", netMovement: "-340.00", basis: "recorded_events_only" }], ...basis });
}
const flat = node => node == null || typeof node === "boolean" ? [] : Array.isArray(node) ? node.flatMap(flat) : typeof node !== "object" ? [node] : [node, ...flat(node.props?.children)];
const text = node => flat(node).filter(value => typeof value === "string" || typeof value === "number").join("");
function harness(kind = "CashAccountsView", props = initial, fetcher = defaultFetch) {
  let current, tree, navigation = 0; const contexts = new Map(), effects = [], calls = [], writes = [], timers = new Map(); let timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(value) { const owner = current, index = owner.cursor++; if (!(index in owner.slots)) owner.slots[index] = { value: typeof value === "function" ? value() : value, set(next) { writes.push(owner.live); owner.slots[index].value = typeof next === "function" ? next(owner.slots[index].value) : next; } }; return [owner.slots[index].value, owner.slots[index].set]; },
    useRef(value) { const index = current.cursor++; return current.slots[index] ??= { current: value }; },
    useEffect(effect, deps) { const owner = current, index = owner.cursor++, previous = owner.slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { if (!owner.live) return; previous?.cleanup?.(); owner.slots[index] = { deps, effect: true, cleanup: effect() }; }); },
  };
  const modules = load(source, { react, "react/jsx-runtime": jsx, "lucide-react": new Proxy({}, { get: () => () => null }), "../../lib/business-date": dates, "../../lib/settlement-account-ledger-model": money,
    "../../lib/business-source-navigation": { settlementSourceTarget: (row, permissions) => permissions.includes("inventory.read") ? { module: "purchase-receipts", id: row.sourceId } : null },
    "./ConfigurableDataTable": { default: props => jsx.jsx("table-widget", props) }, "./AccountLedgerDialog": { AccountLedgerPanel: props => jsx.jsx("ledger-panel", props) },
    "./BusinessFields": { BusinessValues: props => jsx.jsx("business-values",props) },
    "./SettlementPaymentsExportButton": { default: props => jsx.jsx("export-widget", props) },
    "./ModalLayer": { default: props => jsx.jsx("modal", props), notifyWorkspaceNavigation() { navigation++; } }, "./FinanceWorkspaceViews.module.css": { default: new Proxy({}, { get: (_, key) => key }) },
  }, { window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } }, fetch: (url, init) => { const call = { url, init, params: new URL(url, "http://local").searchParams }; calls.push(call); return fetcher(call); } });
  modules.SettlementBillEntries = load(entriesSource, { react, "react/jsx-runtime": jsx, "./ConfigurableDataTable": { default: props => jsx.jsx("table-widget", props) }, "./FinanceWorkspaceViews": modules, "../../lib/settlement-account-ledger-model": money, "../../lib/business-source-navigation": { settlementReturnTarget: (row, permissions) => permissions.includes("inventory.read") ? { module: "returns", id: row.returnId } : null }, "./FinanceWorkspaceViews.module.css": { default: new Proxy({}, { get: (_, key) => key }) } }).default;
  function cleanup(owner) { owner.live = false; owner.slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }
  function render(node, path, used) { if (node == null || typeof node !== "object") return node; if (Array.isArray(node)) return node.map((value, i) => render(value, `${path}/${value?.key ?? i}`, used)); if (node.type === React.Fragment) return render(node.props.children, `${path}/fragment`, used); if (typeof node.type === "function") { const key = `${path}:${node.type.name}:${node.key ?? ""}`; used.add(key); const owner = contexts.get(key) ?? { slots: [], live: true }; contexts.set(key, owner); owner.cursor = 0; const before = current; current = owner; const result = node.type(node.props); current = before; return render(result, key, used); } return { type: node.type, props: { ...node.props, children: render(node.props.children, `${path}/${String(node.type)}`, used) } }; }
  const h = { calls, writes, get tree() { return tree; }, get navigation() { return navigation; }, draw(next = props) { props = next; const used = new Set(); tree = render(jsx.jsx(modules[kind], props), "root", used); for (const [key, owner] of contexts) if (!used.has(key)) { cleanup(owner); contexts.delete(key); } return tree; }, async settle(next = props) { h.draw(next); for (let i = 0; i < 5; i++) { effects.splice(0).forEach(fn => fn()); const queued = [...timers.values()]; timers.clear(); queued.forEach(fn => fn()); await tick(); h.draw(); } return tree; }, find(type, predicate = () => true) { const node = flat(tree).find(node => node?.type === type && predicate(node.props)); assert.ok(node, type); return node; }, input(label) { return h.find("input", p => p["aria-label"] === label); }, async change(label, value) { const node = flat(tree).find(node => ["select", "input"].includes(node?.type) && node.props["aria-label"] === label); assert.ok(node, label); node.props.onChange({ target: { value } }); await h.settle(); }, async click(label) { const node = h.find("button", p => text(p.children) === label || p["aria-label"] === label); assert.notEqual(node.props.disabled, true); await node.props.onClick(); await h.settle(); }, table() { return h.find("table-widget").props; }, cell(key, index = 0) { const table = h.table(); return table.columns.find(column => column.key === key).render(table.rows[index], index); }, async apply(index = 0) { flat(tree).filter(node => node?.type === "form")[index].props.onSubmit({ preventDefault() {} }); await h.settle(); }, unmount() { [...contexts.values()].forEach(cleanup); contexts.clear(); } }; return h;
}
async function mounted(t, kind, props, fetcher) { const h = harness(kind, props, fetcher); t.after(() => h.unmount()); await h.settle(); return h; }
test("accounts use actual server pagination, exact decimal strings, archived ID backfill and required identifiers", async t => {
  const h = await mounted(t, "CashAccountsView", initial); assert.equal(h.calls.length, 1); assert.equal(h.table().rows.length, 20); assert.equal(h.table().columns[0].requiredVisible, true); assert.equal(h.table().columns.at(-1).allowFreeze, false); assert.match(text(h.cell("inflow")), /9,007,199,254,740,993\.12/);
  await h.click("下一页"); assert.equal(h.table().rows.length, 3); assert.equal(h.table().rows[0].id, 21);
  await h.settle({ ...initial, targetId: 777, targetRequestKey: 1 }); assert.equal(h.calls.at(-1).params.get("id"), "777"); assert.match(text(h.tree), /账户777/); assert.match(text(h.tree), /归档/);
});
test("ledger is the shared inline ledger, not a second money calculation or nested modal", async t => {
  const h = await mounted(t, "CashAccountsView", { ...initial, ledgerMode: true, targetId: 777 }); const panel = h.find("ledger-panel"); assert.equal(panel.props.accountId, 777); assert.equal(flat(h.tree).some(node => node?.type === "modal"), false); assert.match(text(h.tree), /归档账户仍可回查/);
});
for (const kind of ["CashAccountsView", "SettlementPaymentsView"]) test(`${kind}: no finance.read sends no request and permission revocation hides data synchronously`, async t => {
  const h = await mounted(t, kind, { ...initial, permissions: [] }); assert.equal(h.calls.length, 0);
  await h.settle(initial); const before = h.calls.length; h.draw({ ...initial, permissions: [] }); assert.match(text(h.tree), /没有财务查看权限/); assert.equal(flat(h.tree).some(node => node?.type === "table-widget"), false); await h.settle(); assert.equal(h.calls.length, before);
});
for (const transition of ["company", "close", "unmount"]) test(`late detail after ${transition} is aborted and cannot leak into another scope`, async t => {
  let finish, signal; const h = await mounted(t, "CashAccountsView", initial, call => call.params.has("id") ? (signal = call.init.signal, new Promise(resolve => { finish = resolve; })) : defaultFetch(call));
  h.cell("code").props.onClick(); await h.settle(); assert.equal(typeof finish, "function"); if (transition === "company") await h.settle({ ...initial, companyId: 8 }); else if (transition === "close") await h.click("关闭"); else h.unmount();
  assert.equal(signal.aborted, true); const writes = h.writes.length; finish(ok({ companyId: 5, account: account(1), basis: "recorded_events_only" })); await tick(); assert.equal(h.writes.length, writes);
});
test("payment filters apply exact business dates, literal text, actual account, page reset and export applied scope", async t => {
  const h = await mounted(t, "SettlementPaymentsView", initial); assert.equal(h.table().rows.length, 20); await h.click("下一页"); assert.equal(h.table().rows.length, 14);
  await h.change("搜索收付款记录", " P_% "); await h.change("业务日期从", "2016-01-01"); await h.change("业务日期至", "2026-11-06"); await h.change("当前冲销状态", "reversed"); await h.change("筛选资金账户", "1");
  assert.equal(h.find("export-widget").props.filters.q, ""); await h.apply(); const p = h.calls.filter(call => call.url.startsWith("/api/settlement-payments")).at(-1).params;
  assert.equal(p.get("q"), "P_%"); assert.equal(p.get("dateFrom"), "2016-01-01"); assert.equal(p.get("status"), "reversed"); assert.equal(p.get("accountId"), "1"); assert.equal(p.get("page"), "1"); assert.equal(h.find("export-widget").props.filters.q, "P_%"); assert.match(text(h.tree), /当前冲销状态可能发生在所选日期之后/);
});
test("invalid payment date range does not query and reports inline", async t => {
  const h = await mounted(t, "SettlementPaymentsView", initial); await h.change("业务日期从", "2026-11-06"); await h.change("业务日期至", "2016-01-01"); const before = h.calls.length; await h.apply(); assert.equal(h.calls.length, before); assert.match(text(h.tree), /业务日期范围不正确/);
});
for (const invalid of ["company", "money", "filters", "page"]) test(`malformed ${invalid} response stays an error and cannot export`, async t => {
  const h = await mounted(t, "SettlementPaymentsView", initial, async call => { const response = defaultFetch(call); if (!call.url.startsWith("/api/settlement-payments")) return response; const value = await response.json(); if (invalid === "company") value.companyId = 9; if (invalid === "money") value.rows[0].amount = 10; if (invalid === "filters") value.filters.q = "other"; if (invalid === "page") value.page = 2; return ok(value); });
  assert.match(text(h.tree), /响应与当前查询不一致/); assert.equal(h.find("export-widget").props.disabled, true);
});
test("exact payment targets and actual payable/source/account IDs navigate only after callback acceptance", async t => {
  const calls = []; let accepted = false; const h = await mounted(t, "SettlementPaymentsView", { ...initial, targetId: 77, targetRequestKey: "open-1", onOpenBill: (id, direction) => { calls.push([id, direction]); return accepted; }, onOpenSource: target => { calls.push(target); return accepted; }, onOpenAccountLedger: id => { calls.push(id); return accepted; } });
  assert.equal(h.find("modal").props["aria-label"], "收付款登记 #77"); const modal = h.find("modal"); const link = flat(modal).find(node => node?.type === "button" && text(node) === "AP-18"); link.props.onClick(); await h.settle(); assert.deepEqual(calls[0], [18, "payable"]); assert.equal(h.navigation, 0); assert.ok(h.find("modal"));
  accepted = true; link.props.onClick(); await h.settle(); assert.equal(h.navigation, 1); assert.equal(flat(h.tree).some(node => node?.type === "modal"), false);
  const source = h.cell("source"); source.props.onClick(); assert.equal(calls.at(-1).id, 211); assert.notEqual(calls.at(-1).id, 311);
});
test("payment loading queries abort old filters and never show stale data or export stale scope", async t => {
  let finish, signal; const h = await mounted(t, "SettlementPaymentsView", initial, call => call.url.startsWith("/api/settlement-payments") && call.params.get("q") === "old" ? (signal = call.init.signal, new Promise(resolve => { finish = () => resolve(defaultFetch(call)); })) : defaultFetch(call));
  await h.change("搜索收付款记录", "old"); await h.apply(); assert.equal(h.find("export-widget").props.disabled, true); assert.equal(h.table().rows.length, 0);
  await h.change("搜索收付款记录", "new"); await h.apply(); assert.equal(signal.aborted, true); const before = h.writes.length; finish(); await tick(); assert.equal(h.writes.length, before); assert.equal(h.find("export-widget").props.filters.q, "new");
});

for (const kind of ["CashAccountsView", "SettlementPaymentsView"]) test(`${kind}: stale actions use latest callback and stop after pagination, scope change or unmount`, async t => {
  const seen = [], prop = kind === "CashAccountsView" ? "onOpenAccountLedger" : "onOpenBill";
  const h = await mounted(t, kind, { ...initial, [prop]: () => { seen.push("old"); } });
  const getAction = () => kind === "CashAccountsView" ? flat(h.cell("actions")).find(node => node?.type === "button" && text(node) === "资金流水") : h.cell("bill");
  const old = getAction();
  await h.settle({ ...initial, [prop]: () => { seen.push("latest"); } });
  old.props.onClick(); await h.settle(); assert.deepEqual(seen, ["latest"]); assert.equal(h.navigation, 1, "void callback is a successful navigation");
  const oldPage = getAction(); await h.click("下一页"); oldPage.props.onClick(); assert.deepEqual(seen, ["latest"]);
  const oldCompany = getAction(); await h.settle({ ...initial, companyId: 8, [prop]: () => { seen.push("company8"); } }); oldCompany.props.onClick(); assert.deepEqual(seen, ["latest"]);
  const unmounted = getAction(); h.unmount(); unmounted.props.onClick(); assert.deepEqual(seen, ["latest"]);
});

for (const kind of ["CashAccountsView", "SettlementPaymentsView"]) test(`${kind}: permission revocation prevents retained navigation handlers`, async t => {
  let count = 0; const props = { ...initial, onOpenAccountLedger: () => { count++; }, onOpenBill: () => { count++; } };
  const h = await mounted(t, kind, props), old = kind === "CashAccountsView" ? flat(h.cell("actions")).find(node => node?.type === "button" && text(node) === "资金流水") : h.cell("bill");
  await h.settle({ ...props, permissions: [] }); old.props.onClick(); assert.equal(count, 0);
});

const entryProps = { ...initial, billId: 18, revision: 4, direction: "payable", canReverse: true, onReverse() {} };
const credit = id => ({ id: 40, allocationId: id, creditNumber: "CREDIT-40", returnId: 401, kind: "purchase_return", businessDate: "2026-01-01", amount: "30.00", reason: "本账单只分配30，原信用50", createdBy: "测试人", createdAt: "2026-01-01" });
function entryFetch(call) {
  const p = call.params, companyId = Number(p.get("companyId")), page = Number(p.get("page")), pageSize = Number(p.get("pageSize"));
  if (call.url.startsWith("/api/settlement-bills")) return ok({ companyId, billId: Number(p.get("id")), billRevision: 4, credits: Array.from({ length: Math.min(pageSize, Math.max(0, 26 - (page - 1) * pageSize)) }, (_, i) => credit((page - 1) * pageSize + i + 1)), total: 26, page, pageSize });
  return ok({ companyId, billRevision: 4, rows: Array.from({ length: Math.min(pageSize, Math.max(0, 25 - (page - 1) * pageSize)) }, (_, i) => payment((page - 1) * pageSize + i + 1)), total: 25, page, pageSize, filters: paymentFilters(p), summary: [] });
}
function entryTable(h, id) { return h.find("table-widget", p => p.tableId === id).props; }
function entryCell(h, tableId, key, index = 0) { const table = entryTable(h, tableId); return table.columns.find(column => column.key === key).render(table.rows[index], index); }

test("bill children use independently paginated real IDs, allocated credit and current header revision", async t => {
  const reversed = [], sources = [], h = await mounted(t, "SettlementBillEntries", { ...entryProps, onReverse: row => reversed.push(row), onOpenSource: target => sources.push(target) }, entryFetch);
  assert.equal(h.calls.length, 2); assert.equal(entryTable(h, "settlements.bill-payments").rows.length, 20); assert.equal(entryTable(h, "settlements.bill-credits").rows.length, 20);
  assert.equal(entryCell(h, "settlements.bill-credits", "amount"), "30.00");
  entryCell(h, "settlements.bill-payments", "actions").props.onClick(); assert.equal(reversed[0].id, 1); assert.equal(reversed[0].billId, 18);
  entryCell(h, "settlements.bill-credits", "source").props.onClick(); assert.equal(sources[0].id, 401); assert.notEqual(sources[0].id, 40);
  const next = flat(h.tree).filter(node => node?.type === "button" && node.props["aria-label"] === "下一页"); next[1].props.onClick(); await h.settle();
  assert.equal(entryTable(h, "settlements.bill-payments").rows.length, 5); assert.equal(entryTable(h, "settlements.bill-payments").rows[0].id, 21); assert.equal(entryTable(h, "settlements.bill-credits").rows[0].allocationId, 1);
  next[0].props.onClick(); await h.settle(); assert.equal(entryTable(h, "settlements.bill-credits").rows.length, 6); assert.equal(entryTable(h, "settlements.bill-credits").rows[0].allocationId, 21);
});

for (const section of ["payments", "credits"]) test(`${section}: newer child revision is not combined with an old bill header`, async t => {
  const h = await mounted(t, "SettlementBillEntries", entryProps, async call => { const value = await entryFetch(call).json(); if (call.url.startsWith(section === "payments" ? "/api/settlement-payments" : "/api/settlement-bills")) value.billRevision = 5; return ok(value); });
  assert.match(text(h.tree), /已更新|版本已变化/); assert.equal(flat(h.tree).some(node => node?.type === "table-widget" && node.props.tableId === `settlements.bill-${section}`), false);
  assert.equal(h.calls.length, 2, "no automatic refresh loop or interruption of a payment draft");
});

test("bill child retained actions cannot act on a different page, revision, permissions or instance", async t => {
  const called = [], props = { ...entryProps, onReverse: row => called.push(row.id) }, h = await mounted(t, "SettlementBillEntries", props, entryFetch);
  const old = entryCell(h, "settlements.bill-payments", "actions");
  await h.settle({ ...props, canReverse: false }); old.props.onClick(); assert.deepEqual(called, []);
  await h.settle(props); const active = entryCell(h, "settlements.bill-payments", "actions");
  await h.settle({ ...props, revision: 5 }); active.props.onClick(); assert.deepEqual(called, []);
  await h.settle({ ...props, permissions: [] }); const before = h.calls.length; await h.settle(); assert.equal(h.calls.length, before); assert.equal(text(h.tree), "");
});

test("bill child pending reads are aborted after unmount and cannot write", async t => {
  const pending = [], h = await mounted(t, "SettlementBillEntries", entryProps, call => new Promise(resolve => pending.push({ call, resolve })));
  assert.equal(pending.length, 2); h.unmount(); const writes = h.writes.length;
  pending.forEach(({ call, resolve }) => { assert.equal(call.init.signal.aborted, true); resolve(entryFetch(call)); }); await tick(); assert.equal(h.writes.length, writes);
});
