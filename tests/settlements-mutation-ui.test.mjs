import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/SettlementsPage.tsx", import.meta.url), "utf8");
const recoverySource = await readFile(new URL("../app/components/usePendingOperationRecovery.ts", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {};
const storageModule = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/pending-operation.ts", import.meta.url), "utf8")), { exports: storageModule, Date, Error, Object });
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
const account = { id: 7, code: "BANK-01", name: "公司测试账户", accountType: "bank", currency: "CNY", status: "active", recordedInflow: "0.00", recordedOutflow: "0.00", recordedNetMovement: "0.00" };
const payment = { id: 31, billId: 11, accountId: 7, accountName: account.name, eventType: "payment", amount: "20.00", businessDate: "2026-01-04", reference: "REF", notes: "", reason: "", reversalOfId: null, reversed: false, createdBy: "测试人", createdAt: "2026-01-04" };
const baseBill = { id: 11, billNumber: "AR-11", direction: "receivable", sourceType: "sales_order", sourceId: 21, sourceNumber: "SO-21", partyName: "测试客户", businessDate: "2026-01-03", dueDate: null, amount: "100.00", creditAmount: "0.00", netAmount: "100.00", paidAmount: "0.00", remainingAmount: "100.00", refundDueAmount: "0.00", status: "open", revision: 2, notes: "", cancelReason: "", createdBy: "测试人", createdAt: "2026-01-03", payments: [], credits: [] };
const billFor = action => action === "refund" ? { ...baseBill, status: "refund_due", creditAmount: "50.00", netAmount: "50.00", paidAmount: "100.00", remainingAmount: "0.00", refundDueAmount: "50.00", payments: [{ ...payment, amount: "100.00" }] } : action === "reverse_payment" ? { ...baseBill, status: "partial", paidAmount: "20.00", remainingAmount: "80.00", payments: [payment] } : action === "reverse_refund" ? { ...baseBill, status: "refund_due", creditAmount: "50.00", netAmount: "50.00", paidAmount: "80.00", remainingAmount: "0.00", refundDueAmount: "30.00", payments: [{ ...payment, amount: "100.00" }, { ...payment, id: 32, eventType: "refund", reason: "实际退款记录" }] } : structuredClone(baseBill);
const origin = { id: 21, sourceType: "sales_order", sourceRevision: 3, sourceNumber: "SO-21", partyName: "测试客户", businessDate: "2026-01-03", amount: "100.00", creditAmount: "0.00", confirmedAmount: "0.00", availableAmount: "100.00", legacyPaymentStatus: "unpaid", openingMigrationRequired: false };
const listing = bill => ({ bills: [bill], total: 1, page: 1, pageSize: 20, accounts: [account], sources: [origin] });
const header = bill => { const { payments, credits, ...rest } = bill; return { ...rest, latestLedgerDate: [bill.businessDate, ...payments.map(row => row.businessDate), ...credits.map(row => row.businessDate)].sort().at(-1), paymentCount: payments.length, creditCount: credits.length }; };
function readResponse(url, bill) { const p = new URL(url, "http://local").searchParams, companyId = Number(p.get("companyId"));
  if (url.startsWith("/api/settlement-sources")) return { companyId, sources: [origin], total: 1, page: Number(p.get("page")), pageSize: 20, filters: { sourceType: p.get("sourceType"), customerId: p.has("customerId") ? Number(p.get("customerId")) : null, q: p.get("q") || "" } };
  if (url.startsWith("/api/cash-accounts")) return { companyId, accounts: [account], total: 1, page: Number(p.get("page")), pageSize: 20, filters: { q: p.get("q") || "", status: "active", accountType: "" }, basis: "recorded_events_only" };
  if (p.has("id")) return { companyId, bill: { ...header(bill), id: Number(p.get("id")) } };
  return { ...listing(bill), companyId, bills: [header(bill)], page: Number(p.get("page") || 1), pageSize: Number(p.get("pageSize") || 20), filters: { direction: p.get("direction"), q: p.get("q") || "", status: p.get("status") || "", customerId: p.has("customerId") ? Number(p.get("customerId")) : null }, summary: [], balanceBasis: "current_confirmed_bills" };
}
const permissions = ["finance.read", "payments.write", "finance.correct", "orders.read", "inventory.read"];
const actions = ["create_account", "create_bill", "pay", "refund", "reverse_payment", "reverse_refund", "cancel_bill"];
const ok = value => ({ ok: true, status: 200, json: async () => value });
const fail = (status = 400) => ({ ok: false, status, json: async () => ({ error: "请核对本次操作" }) });
function result(body, before, replayed = false) {
  if (body.action === "create_account") return { account: { ...account, id: 8, code: body.code, name: body.name, accountType: body.accountType }, replayed };
  if (body.action === "create_bill") return { bill: { ...baseBill, id: 12, revision: 1, sourceType: body.sourceType, sourceId: body.sourceId, amount: body.amount, businessDate: body.businessDate, dueDate: body.dueDate ?? null }, replayed };
  const bill = { ...structuredClone(before), revision: body.revision + 1 };
  if (body.action === "cancel_bill") return { bill: { ...bill, status: "cancelled", cancelReason: body.reason }, replayed };
  const original = before.payments.find(item => item.id === body.paymentId), reversing = !!original;
  const saved = { ...payment, id: 41, billId: body.billId, accountId: reversing ? original.accountId : body.accountId, eventType: { pay: "payment", refund: "refund", reverse_payment: "reversal", reverse_refund: "refund_reversal" }[body.action], amount: reversing ? original.amount : body.amount, businessDate: body.businessDate, reversalOfId: reversing ? original.id : null, reason: body.reason ?? "" };
  bill.payments = [...before.payments.map(item => ({ ...item, reversed: item.id === original?.id || item.reversed })), saved];
  return { bill, payment: saved, replayed };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const value = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(value, `missing ${String(type)}`); return value; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const named = (tree, name) => { const value = nodes(tree).find(node => node.type?.name === name); assert.ok(value, `missing ${name}`); return value; };
const form = tree => find(tree, "form", props => props.noValidate);
const change = (node, value) => node.props.onChange({ target: { value } });
const field = (tree, label) => { const element = find(tree, "label", props => words(props.children).startsWith(label)); return nodes(element).find(node => ["input", "textarea", "select"].includes(node.type)); };
function memoryStorage() { const rows = new Map(); return { rows, get length() { return rows.size; }, key: i => [...rows.keys()][i] ?? null, getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) }; }
function harness(action = "pay", props = {}, override, storage = memoryStorage(), sharedWindow) {
  const slots = [], effects = [], layoutEffects = [], timers = new Map(), calls = [], writes = []; let cursor = 0, timerId = 0, live = true;
  const bill = billFor(action), same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  function scheduleEffect(queue, effect, deps) {
    const index = cursor++, previous = slots[index];
    if (!previous || !same(previous.deps, deps)) queue.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; });
  }
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { writes.push({ index, live }); slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { scheduleEffect(effects, effect, deps); },
    useLayoutEffect(effect, deps) { scheduleEffect(layoutEffects, effect, deps); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
  };
  const css = { default: new Proxy({}, { get: (_target, key) => String(key) }) };
  const window = sharedWindow ?? new EventTarget(); Object.assign(window, { localStorage: storage, setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {} });
  const fetch = async (url, init) => { const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body }); if (override) { const value = override(url, init, calls, bill); if (value !== undefined) return await value; } return ok(body ? result(body, bill) : readResponse(url, bill)); };
  const recoveryModule = {};
  vm.runInNewContext(compile(recoverySource), { exports: recoveryModule, Date, Error, Object, CustomEvent, queueMicrotask, AbortController, AbortSignal, window, fetch, require: name => name === "react" ? react : storageModule });
  function PendingOperationRecoveryNotice() {}
  function SettlementBillEntries() {}
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": dates,
    "./usePendingOperationRecovery": recoveryModule, "./PendingOperationRecoveryNotice": { default: PendingOperationRecoveryNotice },
    "./OperationsExportButton": { default: Symbol("export") }, "./ConfigurableDataTable": { default: Symbol("table") }, "./AccountLedgerDialog": { default: Symbol("accountLedger") },
    "./FinanceWorkspaceViews": { CashAccountsView: Symbol("accountsView"), SettlementPaymentsView: Symbol("paymentsView") },
    "./BusinessFields": { BusinessFields: Symbol("fields"), BusinessValues: Symbol("values"), businessFieldPayload: form => form.businessFields ? {businessFields:form.businessFields} : {} },
    "./SettlementBillEntries": { default: SettlementBillEntries },
    "../../lib/business-source-navigation": { settlementSourceTarget: () => null, settlementReturnTarget: () => null },
    "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceNavigation() {}, notifyWorkspaceFormSaved(form) { form.saved = (form.saved ?? 0) + 1; } },
    "./useDialogDismissGuard": { useDialogDismissGuard: () => ({ captureProps: {}, requestClose() {}, markClean() {} }) },
    "./PurchasingPage.module.css": css, "./SettlementsPage.module.css": css,
  }, exports = {};
  vm.runInNewContext(compile(source) + "\nexports.test={SettlementsWorkspace,Modal,checkedMutation};", { exports, Date, Intl, Error, Object, structuredClone, queueMicrotask, AbortController, AbortSignal, URLSearchParams, crypto: webcrypto, fetch, window,
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { calls, writes, bill, storage, window, exports: exports.test, tableType: dependencies["./ConfigurableDataTable"].default,
    draw(extra = {}) {
      cursor = 0;
      const tree = exports.test.SettlementsWorkspace({ currentUserId: 9, companyId: 5, permissions, ...props, ...extra });
      // React commits layout effects synchronously, before handlers can run and before passive effects.
      layoutEffects.splice(0).forEach(effect => effect());
      return tree;
    },
    flush() { effects.splice(0).forEach(effect => effect()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); },
    unmount() { live = false; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
const posts = h => h.calls.filter(call => call.url === "/api/settlements" && call.body);
async function mount(h) { h.draw(); h.flush(); h.runTimers(); await tick(); return h.draw(); }
async function prepare(h, action) {
  let tree = await mount(h);
  if (action === "create_account") { button(tree, "资金账户").props.onClick(); tree = h.draw(); button(tree, "新建资金账户").props.onClick(); tree = h.draw(); change(field(tree, "账户编码"), "new-01"); change(field(tree, "账户名称"), "测试账户"); return h.draw(); }
  if (action === "create_bill") { button(tree, "确认应收").props.onClick(); await tick(); tree = h.draw(); change(field(tree, "来源单据"), "sales_order:21"); tree = h.draw(); change(field(tree, "账单确认日期"), "2026-01-05"); return h.draw(); }
  await find(tree, h.tableType).props.columns[0].render(h.bill).props.onClick(); await tick(); tree = h.draw();
  if (action.startsWith("reverse")) named(tree, "SettlementBillEntries").props.onReverse(h.bill.payments.find(payment => payment.eventType === (action === "reverse_refund" ? "refund" : "payment")));
  else button(tree, { pay: "登记实际收款", refund: "登记实际向客户退款", cancel_bill: "撤销账单" }[action]).props.onClick(); await tick(); tree = h.draw();
  if (action === "pay" || action === "refund") { change(field(tree, "实际使用账户"), "7"); change(find(tree, "input", p => p.inputMode === "decimal"), "20.00"); }
  const date = nodes(tree).find(node => node.type === "input" && node.props.type === "date"); if (date) change(date, "2026-01-05");
  if (["refund", "reverse_payment", "reverse_refund", "cancel_bill"].includes(action)) change(find(tree, "textarea", p => p.maxLength === 500), "核对凭证更正原因");
  return h.draw();
}

for (const direction of ["receivable", "payable"]) test("module record " + direction + " renders the real source and warns before voiding", async () => {
  const h = harness("cancel_bill", { view: direction });
  Object.assign(h.bill, { direction, sourceType: "module_record", sourceId: 81, sourceNumber: "CM-20-81" });
  const tree = await prepare(h, "cancel_bill");
  assert.match(words(tree), /自定义功能记录 · CM-20-81/);
  assert.match(words(tree), /同步作废/);
  assert.equal(posts(h).length, 0);
  await form(tree).props.onSubmit(event());
  assert.equal(posts(h).length, 1);
  assert.equal(posts(h)[0].body.action, "cancel_bill");
  assert.equal(posts(h)[0].body.billId, h.bill.id);
  assert.equal(posts(h)[0].body.revision, h.bill.revision);
});

for (const action of actions) test(`${action}: lost response then 403 keeps exact payload and key until replayed receipt`, async () => {
  let attempts = 0, changed = 0; const h = harness(action, { onChanged: async () => { changed++; } }, (_url, init, calls, bill) => {
    if (init?.method !== "POST") return; if (++attempts === 1) throw new Error("lost response"); if (attempts === 2) return fail(403); return ok(result(calls.at(-1).body, bill, true));
  });
  let tree = await prepare(h, action), submitted = event(); const originalForm = form(tree); await originalForm.props.onSubmit(submitted); tree = h.draw();
  assert.equal(posts(h).length, 1); assert.equal(changed, 0); assert.equal(submitted.currentTarget.saved, undefined); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.match(words(tree), /原内容和请求编号已锁定/);
  named(tree, "Modal").props.onClose(); assert.ok(form(h.draw()));
  const oldInput = nodes(originalForm).find(node => ["input", "textarea"].includes(node.type) && node.props.onChange); change(oldInput, "changed-late");
  await form(h.draw()).props.onSubmit(submitted); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(button(tree, "重试确认上次结果").props.disabled, false);
  await form(tree).props.onSubmit(submitted); assert.equal(posts(h).length, 3); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); assert.deepEqual(posts(h)[1].body, posts(h)[2].body); assert.equal(changed, 1); assert.equal(submitted.currentTarget.saved, 1); assert.match(words(h.draw()), /已确认此前提交成功，未重复登记/);
  await originalForm.props.onSubmit(event()); assert.equal(posts(h).length, 3);
});

for (const action of actions) test(`${action}: synchronous double submit sends one operation and awaits parent refresh`, async () => {
  let resolve, refresh; const h = harness(action, { onChanged: () => new Promise(done => { refresh = done; }) }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  let tree = await prepare(h, action), submitted = event(), submit = form(tree).props.onSubmit; const pending = submit(submitted); await submit(event()); assert.equal(posts(h).length, 1);
  resolve(ok(result(posts(h)[0].body, h.bill))); await tick(); tree = h.draw(); assert.equal(submitted.currentTarget.saved, 1); assert.equal(typeof refresh, "function");
  if (action !== "create_account") { assert.equal(named(tree, "Modal").props.busy, true); named(tree, "Modal").props.onClose(); assert.ok(named(h.draw(), "Modal")); }
  await submit(event()); assert.equal(posts(h).length, 1); refresh(); await pending; assert.equal(posts(h).length, 1);
});

for (const failure of ["invalid-json", "null", "missing-replayed", "wrong-revision", "wrong-bill", "wrong-account", "wrong-amount", "wrong-date", "wrong-type", "missing-payment", "not-in-bill", "wrong-reversal"]) test(`pay malformed 200 ${failure} cannot be mistaken for saved`, async () => {
  const h = harness("pay", {}, (_url, init, calls, bill) => {
    if (init?.method !== "POST") return;
    if (failure === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("invalid"); } }; if (failure === "null") return ok(null);
    const value = result(calls.at(-1).body, bill);
    if (failure === "missing-replayed") delete value.replayed;
    else if (failure === "wrong-revision") value.bill.revision++;
    else if (failure === "wrong-bill") value.bill.id++;
    else if (failure === "missing-payment") delete value.payment;
    else if (failure === "not-in-bill") value.bill.payments = [];
    else value.payment = { ...value.payment, ...({ "wrong-account": { accountId: 99 }, "wrong-amount": { amount: "0.01" }, "wrong-date": { businessDate: "2026-01-01" }, "wrong-type": { eventType: "refund" }, "wrong-reversal": { reversalOfId: 31 } }[failure]) };
    return ok(value);
  });
  const tree = await prepare(h, "pay"), submitted = event(); await form(tree).props.onSubmit(submitted); assert.equal(submitted.currentTarget.saved, undefined); assert.equal(named(h.draw(), "Modal").props.busy, true); assert.ok(button(h.draw(), "重试确认上次结果"));
});

for (const action of ["create_account", "create_bill", "refund", "reverse_payment", "reverse_refund", "cancel_bill"]) test(`${action}: wrong action-specific receipt is uncertain`, async () => {
  const h = harness(action, {}, (_url, init, calls, bill) => {
    if (init?.method !== "POST") return; const value = result(calls.at(-1).body, bill);
    if (action === "create_account") value.account.currency = "USD";
    else if (action === "create_bill") value.bill.sourceId++;
    else if (action === "cancel_bill") value.bill.status = "open";
    else if (action.startsWith("reverse")) value.bill.payments.find(item => item.id === calls.at(-1).body.paymentId).reversed = false;
    else value.payment.eventType = "payment";
    return ok(value);
  });
  const tree = await prepare(h, action), submitted = event(); await form(tree).props.onSubmit(submitted); assert.equal(submitted.currentTarget.saved, undefined); assert.equal(named(h.draw(), "Modal").props.busy, true);
});

test("known 400 permits correction, unchanged retry keeps key but changed content gets a new one", async () => {
  const h = harness("pay", {}, (_url, init) => init?.method === "POST" ? fail(400) : undefined); let tree = await prepare(h, "pay"); await form(tree).props.onSubmit(event()); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, false);
  await form(tree).props.onSubmit(event()); assert.equal(posts(h)[0].body.requestId, posts(h)[1].body.requestId); tree = h.draw(); change(find(tree, "input", p => p.inputMode === "decimal"), "10.00"); await form(h.draw()).props.onSubmit(event()); assert.notEqual(posts(h)[1].body.requestId, posts(h)[2].body.requestId);
});

for (const failed of ["list", "parent", "both"]) test(`saved operation with ${failed} refresh failure stays readonly and cannot repost`, async () => {
  let lists = 0; const h = harness("pay", { onChanged: async () => { if (failed !== "list") throw new Error("parent offline"); } }, (url, init) => { if (!init?.method && !url.includes("&id=") && ++lists > 1 && failed !== "parent") return fail(500); });
  const tree = await prepare(h, "pay"), submitted = event(), submit = form(tree).props.onSubmit; await submit(submitted); assert.equal(submitted.currentTarget.saved, 1); assert.match(words(h.draw()), /已保存，但关联视图刷新失败/); assert.equal(nodes(h.draw()).some(node => node.type === "form" && node.props.noValidate), false); await submit(event()); assert.equal(posts(h).length, 1);
});

test("permission loss preserves the uncertain request; restored permission retries original key", async () => {
  let resolve; const h = harness("pay", {}, (_url, init, calls, bill) => init?.method === "POST" ? posts({ calls }).length === 1 ? new Promise(done => { resolve = done; }) : ok(result(calls.at(-1).body, bill, true)) : undefined);
  const tree = await prepare(h, "pay"), submitted = event(), pending = form(tree).props.onSubmit(submitted);
  h.draw({ permissions: [] }); h.flush(); await tick(); const denied = h.draw({ permissions: [] }); assert.match(words(denied), /没有往来台账查看权限/); assert.equal(named(denied, "Modal").props.busy, true);
  resolve(ok(result(posts(h)[0].body, h.bill))); await pending; assert.equal(submitted.currentTarget.saved, undefined);
  h.draw(); h.flush(); await form(h.draw()).props.onSubmit(submitted); assert.deepEqual(posts(h)[1].body, posts(h)[0].body); assert.equal(submitted.currentTarget.saved, 1);
});

test("write permission revoked after unknown cannot issue another POST and does not unlock", async () => {
  const h = harness("pay", {}, (_url, init) => init?.method === "POST" ? fail(503) : undefined); let tree = await prepare(h, "pay"); await form(tree).props.onSubmit(event());
  const reduced = permissions.filter(item => item !== "payments.write"); h.draw({ permissions: reduced }); h.flush(); tree = h.draw({ permissions: reduced }); await form(tree).props.onSubmit(event()); assert.equal(posts(h).length, 1); assert.equal(named(h.draw({ permissions: reduced }), "Modal").props.busy, true);
});

test("late mutation after company unmount changes no state, dirty marker or parent", async () => {
  let resolve, changed = 0; const h = harness("pay", { onChanged() { changed++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = await prepare(h, "pay"), submitted = event(), pending = form(tree).props.onSubmit(submitted); h.unmount(); const writes = h.writes.length; resolve(ok(result(posts(h)[0].body, h.bill))); await pending; assert.equal(h.writes.length, writes); assert.equal(changed, 0); assert.equal(submitted.currentTarget.saved, undefined); await form(tree).props.onSubmit(event()); assert.equal(h.writes.length, writes);
});

test("late detail after close/new form and late source search after close cannot overwrite new input", async () => {
  let resolve; const h = harness("pay", {}, url => url.includes("&id=") ? new Promise(done => { resolve = done; }) : undefined); let tree = await mount(h); const reading = find(tree, h.tableType).props.columns[0].render(h.bill).props.onClick(); tree = h.draw(); named(tree, "Modal").props.onClose(); button(h.draw(), "确认应收").props.onClick(); resolve(ok({ bill: h.bill, accounts: [account], sources: [origin] })); await reading; await tick(); assert.equal(named(h.draw(), "Modal").props.title, "确认应收账单");
  let searchResolve; const s = harness("create_bill", {}, url => url.startsWith("/api/settlement-sources") && url.includes("q=LATE") ? new Promise(done => { searchResolve = done; }) : undefined); tree = await prepare(s, "create_bill"); change(find(tree, "input", p => p["aria-label"] === "搜索来源单据"), "LATE"); tree = s.draw(); button(tree, "搜索来源").props.onClick(); named(s.draw(), "Modal").props.onClose(); button(s.draw(), "确认应收").props.onClick(); searchResolve(ok({ ...readResponse("/api/settlement-sources?companyId=5&sourceType=sales_order&page=1", s.bill), sources: [{ ...origin, sourceNumber: "迟到的错误来源" }] })); await tick(); assert.doesNotMatch(words(s.draw()), /迟到的错误来源/);
});

test("late list and source reads after unmount have no state writes", async () => {
  for (const kind of ["list", "source"]) { let resolve; const h = harness("create_bill", {}, url => (kind === "list" || url.startsWith("/api/settlement-sources")) ? new Promise(done => { resolve = done; }) : undefined); if (kind === "list") { h.draw(); h.flush(); h.runTimers(); } else { await prepare(h, "create_bill"); } h.unmount(); const writes = h.writes.length; resolve(ok(listing(h.bill))); await tick(); assert.equal(h.writes.length, writes); }
});

test("incoming cross-window detail cannot discard a draft or frozen unknown submission", async () => {
  const h = harness("pay", {}, (_url, init) => init?.method === "POST" ? fail(503) : undefined); const tree = await prepare(h, "pay"); h.draw({ detailTarget: { id: 99, requestKey: 1 } }); h.flush(); h.runTimers(); await tick(); assert.ok(form(h.draw())); await form(tree).props.onSubmit(event()); h.draw({ detailTarget: { id: 99, requestKey: 2 } }); h.flush(); h.runTimers(); await tick(); assert.equal(h.calls.filter(call => call.url.includes("id=99")).length, 0); assert.equal(named(h.draw(), "Modal").props.busy, true);
});

test("in-app dirty guard is marked clean on confirmed receipt; permissions do not remount pending state", () => {
  assert.match(source, /onFormSaved=\{\(\) => \{ dirty\.current = false; pending\.current = null; accepted\.current = null; setConfirmDiscard\(false\); \}\}/); assert.match(source, /notifyWorkspaceFormSaved\(form\)/); assert.match(source, /<SettlementsWorkspace key=\{`\$\{props\.currentUserId\}:\$\{props\.companyId\}`\}/); assert.doesNotMatch(source, /window\.confirm|useDialogDismissGuard/);
});

for (const status of [408, 500, 503]) test(`HTTP ${status} then revision conflict remains uncertain until same-request replay`, async () => {
  let attempt = 0; const h = harness("pay", {}, (_url, init, calls, bill) => init?.method === "POST" ? ++attempt === 1 ? fail(status) : attempt === 2 ? fail(409) : ok(result(calls.at(-1).body, bill, true)) : undefined);
  let tree = await prepare(h, "pay"); await form(tree).props.onSubmit(event()); await form(h.draw()).props.onSubmit(event()); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); await form(tree).props.onSubmit(event()); assert.deepEqual(posts(h).map(item => item.body), [posts(h)[0].body, posts(h)[0].body, posts(h)[0].body]);
});

test("read-only role and revoked correction permission cannot send stale money actions", async () => {
  const readOnly = harness("pay", { permissions: ["finance.read"] }); const tree = await mount(readOnly); assert.equal(nodes(tree).some(node => node.type === "button" && words(node) === "确认应收"), false);
  const h = harness("reverse_payment"); const editing = await prepare(h, "reverse_payment"), submit = form(editing).props.onSubmit; const reduced = permissions.filter(item => item !== "finance.correct"); h.draw({ permissions: reduced }); h.flush(); await tick(); await submit(event()); await form(h.draw({ permissions: reduced })).props.onSubmit(event()); assert.equal(posts(h).length, 0);
});

test("newest detail wins over an earlier response for another bill", async () => {
  const resolves = new Map(); const h = harness("pay", {}, url => url.includes("&id=") ? new Promise(done => { resolves.set(Number(new URL(url, "http://local").searchParams.get("id")), done); }) : undefined);
  let tree = await mount(h), column = find(tree, h.tableType).props.columns[0]; column.render(h.bill).props.onClick(); column.render({ ...h.bill, id: 12 }).props.onClick();
  resolves.get(12)(ok({ companyId: 5, bill: { ...header(h.bill), id: 12, billNumber: "AR-12" } })); await tick(); resolves.get(11)(ok({ companyId: 5, bill: header(h.bill) })); await tick(); tree = h.draw(); assert.equal(named(tree, "Modal").props.title, "账单详情 · AR-12");
});

test("create-account signed recorded totals remain valid and source identity never accepts another currency", () => {
  const h = harness("create_account"), payload = { companyId: 5, action: "create_account", code: account.code, name: account.name, accountType: "bank" };
  assert.equal(h.exports.checkedMutation({ account: { ...account, recordedNetMovement: "-1.00" }, replayed: false }, payload, null, null).account.recordedNetMovement, "-1.00");
  assert.throws(() => h.exports.checkedMutation({ account: { ...account, currency: "USD" }, replayed: false }, payload, null, null), /不一致/);
});

const recovery = tree => nodes(tree).filter(node => node.type?.name === "PendingOperationRecoveryNotice").at(-1).props.recovery;
const recoveryCalls = h => h.calls.filter(call => call.url === "/api/operation-recovery");
const recovered = (body, action = "pay", state = "committed", canRead = true) => ({ companyId: body.companyId, module: body.module, requestId: body.requestId, state,
  canReadTarget: state === "committed" && canRead, ...(state === "committed" ? { operationAction: action, ...(canRead ? { target: action === "create_account" ? { kind: "cash_account", id: 8 } : { kind: "settlement_bill", id: action === "create_bill" ? 12 : 11, revision: 3 } } : {}) } : {}) });

for (const action of actions) test(`${action}: identifier marker is verified before POST and exact success clears it`, async () => {
  const storage = memoryStorage(); const h = harness(action, {}, (url, init, calls, bill) => {
    if (url !== "/api/settlements" || init?.method !== "POST") return;
    const body = calls.at(-1).body, rows = storageModule.readPendingOperations(storage, { userId: 9, companyId: 5, module: "settlements" });
    assert.equal(rows.length, 1); assert.equal(rows[0].requestId, body.requestId); assert.equal(rows[0].action, action);
    assert.deepEqual(Object.keys(rows[0]).sort(), ["action", "requestId", ...(action === "create_account" ? [] : ["sourceId"]), "startedAt", "version"].sort());
    return ok(result(body, bill));
  }, storage);
  const tree = await prepare(h, action); await form(tree).props.onSubmit(event()); assert.equal(posts(h).length, 1); assert.equal(storage.length, 0);
});

for (const fault of ["quota", "silent", "readback"]) test(`storage ${fault} blocks the actual settlement POST`, async () => {
  const h = harness("pay"), tree = await prepare(h, "pay");
  if (fault === "quota") h.storage.setItem = () => { throw new Error("quota"); };
  if (fault === "silent") h.storage.setItem = () => {};
  if (fault === "readback") h.storage.getItem = () => { throw new Error("denied"); };
  await form(tree).props.onSubmit(event()); assert.equal(posts(h).length, 0); assert.equal(recovery(h.draw()).blocksNewOperation(), true);
  assert.ok(nodes(named(h.draw(), "Modal").props.children).some(node => node.type?.name === "PendingOperationRecoveryNotice"));
});

test("first definitive rejection clears persistence; cleanup failure instead freezes the original request", async () => {
  const h = harness("pay", {}, (url, init) => url === "/api/settlements" && init?.method === "POST" ? fail(400) : undefined);
  let tree = await prepare(h, "pay"); await form(tree).props.onSubmit(event()); assert.equal(h.storage.length, 0); assert.equal(named(h.draw(), "Modal").props.busy, false);
  h.storage.removeItem = () => { throw new Error("remove denied"); }; tree = h.draw(); await form(tree).props.onSubmit(event()); assert.equal(h.storage.length, 1); assert.equal(named(h.draw(), "Modal").props.busy, true); assert.equal(recovery(h.draw()).blocksNewOperation(), true);
});

for (const action of actions) test(`${action}: reload recovery confirms or stops the exact prior key without repeating the business POST`, async () => {
  const h = harness(action, {}, (url, init) => url === "/api/settlements" && init?.method === "POST" ? fail(503) : undefined);
  await form(await prepare(h, action)).props.onSubmit(event()); const key = posts(h)[0].body.requestId; assert.equal(h.storage.length, 1); h.unmount();
  let changed = 0; const state = action === "create_account" ? "stopped" : "committed";
  const restored = harness(action, { onChanged() { changed++; } }, (url, _init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, action, state)) : undefined, h.storage);
  let tree = await mount(restored); assert.equal(button(tree, "确认应收").props.disabled, true);
  // Read-only details remain available while the marker blocks new financial writes.
  await find(tree, restored.tableType).props.columns[0].render(restored.bill).props.onClick(); await tick(); tree = restored.draw(); assert.ok(named(tree, "Modal"));
  const pending = recovery(tree); if (state === "stopped") await pending.stop(key, { confirmed: true }); else await pending.lookup(key);
  assert.equal(restored.storage.length, 0); assert.equal(posts(restored).length, 0); assert.equal(changed, 0); assert.equal(recoveryCalls(restored).length, 1);
  assert.equal(restored.calls.filter(call => call.url.includes("&id=")).length, 1, "remounted observer preserves the user's existing detail rather than opening recovery target");
});

test("uncertain form exposes lookup and explicit stop; unresolved and upgrade 409 preserve exact marker", async () => {
  let checks = 0; const h = harness("pay", {}, (url, init, calls) => {
    if (url === "/api/operation-recovery") return ++checks === 1 ? ok(recovered(calls.at(-1).body, "pay", "unresolved")) : checks === 2 ? fail(409) : ok(recovered(calls.at(-1).body, "pay", "stopped"));
    if (init?.method === "POST") return fail(503);
  });
  const tree = await prepare(h, "pay"), oldSubmit = form(tree).props.onSubmit; await oldSubmit(event()); let after = h.draw(); h.flush(); await tick();
  const key = posts(h)[0].body.requestId, panel = nodes(named(after, "Modal").props.children).find(node => node.type?.name === "PendingOperationRecoveryNotice"); assert.ok(panel); assert.equal(panel.props.excludePendingId, undefined); assert.equal(panel.props.busy, false);
  await recovery(h.draw()).lookup(key); assert.equal(h.storage.length, 1); await recovery(h.draw()).stop(key, { confirmed: true }); assert.equal(h.storage.length, 1); assert.equal(named(h.draw(), "Modal").props.busy, true);
  await recovery(h.draw()).stop(key, { confirmed: true }); after = h.draw(); assert.equal(h.storage.length, 0); assert.equal(nodes(after).some(node => node.type?.name === "Modal"), false); await oldSubmit(event()); assert.equal(posts(h).length, 1);
});

test("permission loss keeps own recovery usable without any unauthorized financial GET or parent refresh", async () => {
  let changed = 0; const h = harness("pay", { onChanged() { changed++; } }, (url, init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, "pay", "committed", false)) : init?.method === "POST" ? fail(503) : undefined);
  await form(await prepare(h, "pay")).props.onSubmit(event()); h.draw({ permissions: [] }); h.flush(); await tick(); const tree = h.draw({ permissions: [] }), count = h.calls.length;
  await recovery(tree).lookup(posts(h)[0].body.requestId); assert.equal(h.storage.length, 0); assert.equal(changed, 0); assert.equal(h.calls.slice(count).filter(call => call.url !== "/api/operation-recovery").length, 0); assert.equal(nodes(h.draw({ permissions: [] })).some(node => node.type?.name === "Modal"), false);
});

test("verified success with failed storage cleanup remains readonly and exposes recovery inside the page", async () => {
  const h = harness("pay"), tree = await prepare(h, "pay"), submit = form(tree).props.onSubmit; h.storage.removeItem = () => { throw new Error("remove failed"); };
  await submit(event()); assert.equal(h.storage.length, 1); assert.equal(nodes(h.draw()).some(node => node.type === "form" && node.props.noValidate), false); assert.equal(recovery(h.draw()).blocksNewOperation(), true); await submit(event()); assert.equal(posts(h).length, 1); assert.match(words(h.draw()), /本地凭据未能清理/);
});

test("captured recovery controls cannot query or stop while an actual business POST is in flight", async () => {
  let resolve; const h = harness("pay", {}, (url, init) => url === "/api/settlements" && init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = await prepare(h, "pay"), old = recovery(tree), waiting = form(tree).props.onSubmit(event()), key = posts(h)[0].body.requestId;
  await old.lookup(key); await old.stop(key, { confirmed: true }); assert.equal(recoveryCalls(h).length, 0); resolve(ok(result(posts(h)[0].body, h.bill))); await waiting;
});

test("another tab deleting storage does not strand an in-memory unknown operation", async () => {
  const h = harness("pay", {}, (url, init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body)) : init?.method === "POST" ? fail(503) : undefined);
  await form(await prepare(h, "pay")).props.onSubmit(event()); const key = posts(h)[0].body.requestId, storageKey = [...h.storage.rows.keys()][0]; h.storage.rows.clear();
  const change = new Event("storage"); Object.defineProperty(change, "key", { value: storageKey }); h.window.dispatchEvent(change); let tree = h.draw(); h.flush(); await tick();
  assert.equal(recovery(tree).pending[0].requestId, key); await recovery(h.draw()).lookup(key); tree = h.draw(); assert.equal(recoveryCalls(h).length, 1); assert.equal(posts(h).length, 1); assert.equal(named(tree, "Modal").props.busy, false); assert.equal(nodes(tree).some(node => node.type === "form" && node.props.noValidate), false);
});

for (const terminal of ["committed", "stopped"]) for (const late of ["resolve", "reject"]) test(`global ${terminal} retires original POST before late ${late} and preserves a later form`, async () => {
  let resolve, reject; const h = harness("pay", {}, (url, init) => url === "/api/settlements" && init?.method === "POST" ? new Promise((done, fail) => { resolve = done; reject = fail; }) : undefined);
  const initial = await prepare(h, "pay"), submitted = event(), waiting = form(initial).props.onSubmit(submitted), key = posts(h)[0].body.requestId;
  h.draw(); h.flush(); await tick();
  const global = harness("pay", {}, (url, _init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, "pay", terminal)) : undefined, h.storage, h.window);
  const tree = await mount(global); await recovery(tree).lookup(key); await tick();
  let page = h.draw(); if (terminal === "committed") named(page, "Modal").props.onClose(); page = h.draw(); button(page, "确认应收").props.onClick(); await tick(); page = h.draw(); change(field(page, "账单备注"), "后来创建的新草稿");
  const writes = h.writes.length; if (late === "resolve") resolve(ok(result(posts(h)[0].body, h.bill))); else reject(new Error("late original network failure")); await waiting;
  assert.equal(h.writes.length, writes); assert.equal(named(h.draw(), "Modal").props.title, "确认应收账单"); assert.equal(field(h.draw(), "账单备注").props.value, "后来创建的新草稿"); assert.equal(posts(h).length, 1); assert.equal(submitted.currentTarget.saved, undefined);
});

for (const late of ["resolve", "reject"]) test(`retired POST late ${late} cannot clear the next financial request's busy state or marker`, async () => {
  const flights = []; const h = harness("pay", {}, (url, init) => url === "/api/settlements" && init?.method === "POST" ? new Promise((resolve, reject) => flights.push({ resolve, reject })) : undefined);
  const first = await prepare(h, "pay"), original = form(first).props.onSubmit(event()), firstKey = posts(h)[0].body.requestId; h.draw(); h.flush(); await tick();
  const global = harness("pay", {}, (url, _init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, "pay", "stopped")) : undefined, h.storage, h.window);
  await recovery(await mount(global)).stop(firstKey, { confirmed: true }); await tick();
  button(h.draw(), "确认应收").props.onClick(); await tick(); let tree = h.draw(); change(field(tree, "来源单据"), "sales_order:21"); tree = h.draw(); change(field(tree, "账单确认日期"), "2026-01-05");
  const next = form(h.draw()).props.onSubmit(event()), nextBody = posts(h)[1].body; assert.notEqual(nextBody.requestId, firstKey);
  if (late === "resolve") flights[0].resolve(ok(result(posts(h)[0].body, h.bill))); else flights[0].reject(new Error("late network error")); await original;
  assert.equal(named(h.draw(), "Modal").props.busy, true); assert.equal(recovery(h.draw()).pending[0].requestId, nextBody.requestId); assert.equal(h.storage.length, 1);
  flights[1].resolve(ok(result(nextBody, h.bill))); await next; assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 2);
});

test("global terminal refresh remains a synchronous write barrier until the parent refresh settles", async () => {
  let release; const h = harness("pay", { onChanged: () => new Promise(done => { release = done; }) }, (url, init) => url === "/api/settlements" && init?.method === "POST" ? fail(503) : undefined);
  await form(await prepare(h, "pay")).props.onSubmit(event()); const key = posts(h)[0].body.requestId; h.draw(); h.flush(); await tick();
  const global = harness("pay", {}, (url, _init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, "pay", "stopped")) : undefined, h.storage, h.window);
  await recovery(await mount(global)).stop(key, { confirmed: true }); await tick(); assert.equal(typeof release, "function");
  const open = button(h.draw(), "确认应收"); assert.equal(open.props.disabled, true); open.props.onClick(); assert.equal(nodes(h.draw()).some(node => node.type === "form" && node.props.noValidate), false);
  release(); await tick(); button(h.draw(), "确认应收").props.onClick(); assert.ok(form(h.draw()));
});

test("five independent finance windows recover once; only originating instance opens a bill and other drafts survive", async t => {
  const storage = memoryStorage(), shared = new EventTarget(), changed = []; const all = [];
  const original = harness("pay", { view: "receivable", onChanged: () => { changed.push("origin"); } }, (url, init) => url === "/api/settlements" && init?.method === "POST" ? fail(503) : undefined, storage, shared); all.push(original);
  let tree = await prepare(original, "pay");
  const observers = [];
  for (const view of ["payable", "payments", "accounts", "ledger"]) {
    const observer = harness("pay", { view, onChanged: () => { changed.push(view); } }, (url, _init, calls) => url === "/api/operation-recovery" ? ok(recovered(calls.at(-1).body, "pay", "committed")) : undefined, storage, shared);
    all.push(observer); observers.push(observer); await mount(observer);
    if (view === "payable") { button(observer.draw(), "确认应付").props.onClick(); change(field(observer.draw(), "账单备注"), "保留另一窗口草稿"); }
  }
  t.after(() => all.forEach(h => h.unmount()));
  await form(tree).props.onSubmit(event()); tree = original.draw(); original.flush(); await tick(); observers.forEach(h => { h.draw(); h.flush(); }); await tick();
  const key = posts(original)[0].body.requestId;
  await recovery(observers[1].draw()).lookup(key); await tick();
  assert.deepEqual(changed, ["origin"]); assert.equal(named(original.draw(), "Modal").props.title, "账单详情 · AR-11");
  assert.equal(named(observers[0].draw(), "Modal").props.title, "确认应付账单"); assert.equal(field(observers[0].draw(), "账单备注").props.value, "保留另一窗口草稿");
  for (const observer of observers) assert.equal(observer.calls.filter(call => call.url.includes("&id=")).length, 0, "observer must not open the recovered bill");
  for (const observer of observers.slice(1)) assert.equal(nodes(observer.draw()).some(node => node.type?.name === "Modal"), false);
  assert.equal(posts(original).length, 1); assert.equal(storage.length, 0);
  // Only an explicit click on the available recovery target may now open it.
  const target = named(observers[1].draw(), "PendingOperationRecoveryNotice").props;
  target.onOpenTarget({ kind: "settlement_bill", id: 11 }); await tick();
  assert.equal(observers[1].calls.filter(call => call.url.includes("&id=")).length, 1);
});

test("fixed receivable deep link resolves actual payable direction once and rejected navigation preserves the user's detail", async t => {
  let accepted = false; const navigation = [];
  const h = harness("pay", { view: "receivable", onOpenBill: (id, direction) => { navigation.push([id, direction]); return accepted; } }, (url, init) => {
    if (!init?.method && url.includes("id=88")) return ok({ companyId: 5, bill: { ...header(baseBill), id: 88, billNumber: "AP-88", sourceType: "purchase_receipt", direction: "payable" } });
  }); t.after(() => h.unmount());
  let tree = await mount(h); h.flush(); await find(tree, h.tableType).props.columns[0].render(h.bill).props.onClick(); await tick(); tree = h.draw(); h.flush(); assert.equal(named(tree, "Modal").props.title, "账单详情 · AR-11");
  const props = { detailTarget: { id: 88, requestKey: "jump-1" } }; h.draw(props); h.flush(); h.runTimers(); await tick();
  assert.deepEqual(navigation, [[88, "payable"]]); assert.equal(named(h.draw(props), "Modal").props.title, "账单详情 · AR-11");
  h.flush(); h.draw({ ...props, onOpenBill: (id, direction) => navigation.push([id, direction]) }); h.flush(); h.runTimers(); await tick(); assert.equal(navigation.length, 1, "new callback identity must not reopen handled target");
  accepted = true; const next = { detailTarget: { id: 88, requestKey: "jump-2" } }; h.draw(next); h.flush(); h.runTimers(); await tick(); assert.equal(nodes(h.draw(next)).some(node => node.type?.name === "Modal"), false); assert.deepEqual(navigation.at(-1), [88, "payable"]);
});

test("fixed account/payment/ledger views never preload the unbounded legacy settlement listing", async t => {
  for (const view of ["accounts", "payments", "ledger"]) { const h = harness("pay", { view }); t.after(() => h.unmount()); await mount(h); assert.equal(h.calls.filter(call => call.url.startsWith("/api/settlements?")).length, 0); }
});

test("bill source search pages beyond twenty while preserving selected source and entered draft", async t => {
  const h = harness("create_bill", { view: "receivable" }, url => {
    if (!url.startsWith("/api/settlement-sources")) return; const p = new URL(url, "http://local").searchParams, page = Number(p.get("page"));
    const response = readResponse(url, baseBill); return ok({ ...response, sources: page === 1 ? Array.from({ length: 20 }, (_, i) => ({ ...origin, id: i + 21, sourceNumber: `FINANCE-SOURCE-${i + 21}` })) : [{ ...origin, id: 41, sourceNumber: "FINANCE-SOURCE-41" }], total: 21 });
  }); t.after(() => h.unmount());
  let tree = await prepare(h, "create_bill"); change(field(tree, "账单备注"), "跨页保留的草稿");
  await button(h.draw(), "下一页来源").props.onClick(); await tick(); tree = h.draw();
  assert.equal(field(tree, "来源单据").props.value, "sales_order:21"); assert.equal(field(tree, "账单备注").props.value, "跨页保留的草稿");
  assert.match(words(field(tree, "来源单据")), /FINANCE-SOURCE-21/); assert.match(words(field(tree, "来源单据")), /FINANCE-SOURCE-41/);
  change(field(tree, "来源单据"), "sales_order:41"); tree = h.draw(); await button(tree, "上一页来源").props.onClick(); await tick();
  assert.equal(field(h.draw(), "来源单据").props.value, "sales_order:41"); assert.match(words(field(h.draw(), "来源单据")), /FINANCE-SOURCE-41/);
  assert.equal(h.calls.some(call => call.url.startsWith("/api/settlements?") && !call.body), false);
});

test("payment account search preserves the selected account across pages and freezes selector during reads", async t => {
  let finish; const h = harness("pay", {}, url => {
    if (!url.startsWith("/api/cash-accounts")) return; const p = new URL(url, "http://local").searchParams, response = readResponse(url, baseBill);
    if (p.get("page") === "2") return new Promise(resolve => { finish = () => resolve(ok({ ...response, accounts: [{ ...account, id: 28, code: "BANK-28" }], total: 21 })); });
    return ok({ ...response, accounts: Array.from({ length: 20 }, (_, i) => ({ ...account, id: i + 7, code: `BANK-${i + 7}` })), total: 21 });
  }); t.after(() => h.unmount());
  let tree = await prepare(h, "pay"); button(tree, "下一页账户").props.onClick(); tree = h.draw(); assert.equal(field(tree, "实际使用账户").props.disabled, true);
  finish(); await tick(); tree = h.draw(); assert.equal(field(tree, "实际使用账户").props.value, "7"); assert.match(words(field(tree, "实际使用账户")), /BANK-7/); assert.match(words(field(tree, "实际使用账户")), /BANK-28/);
  change(field(tree, "实际使用账户"), "28"); tree = h.draw(); await button(tree, "上一页账户").props.onClick(); await tick(); tree = h.draw(); assert.equal(field(tree, "实际使用账户").props.value, "28"); assert.match(words(field(tree, "实际使用账户")), /BANK-28/);
});

test("payment dates use the authoritative all-record latestLedgerDate, not a current child page", async t => {
  const h = harness("pay", {}, url => url.startsWith("/api/settlement-bills") && new URL(url, "http://local").searchParams.has("id") ? ok({ companyId: 5, bill: { ...header(baseBill), latestLedgerDate: "2026-02-10", paymentCount: 25, creditCount: 26 } }) : undefined); t.after(() => h.unmount());
  const tree = await prepare(h, "pay"); assert.equal(find(tree, "input", p => p.type === "date").props.min, "2026-02-10");
  await form(tree).props.onSubmit(event()); assert.equal(posts(h).length, 0); assert.ok(nodes(h.draw()).some(node => node.type?.name === "FieldError" && /不能早于本账单最新记录 2026-02-10/.test(node.props.message ?? "")));
});

test("six aging buckets render separately with current-confirmed basis and configurable overdue days", async t => {
  const aging = { not_due: "100.00", overdue_1_30: "200.00", overdue_31_60: "300.00", overdue_61_90: "400.00", overdue_91_plus: "500.00", no_due_date: "680.00" };
  const h = harness("pay", { view: "receivable" }, (url, init) => {
    if (init?.method || !url.startsWith("/api/settlement-bills") || new URL(url, "http://local").searchParams.has("id")) return;
    return ok({ ...readResponse(url, baseBill), asOfDate: "2026-11-06", summary: [{ direction: "receivable", currency: "CNY", billCount: 8, cancelledBillCount: 0, outstandingBillCount: 8, amount: "2180.00", creditAmount: "0.00", netAmount: "2180.00", paidAmount: "0.00", remainingAmount: "2180.00", refundDueAmount: "0.00", aging }] });
  }); t.after(() => h.unmount()); const tree = await mount(h), content = words(tree);
  for (const label of ["未到期", "逾期1–30天", "逾期31–60天", "逾期61–90天", "逾期90天以上", "未填到期日"]) assert.ok(content.includes(label));
  assert.match(content, /不是历史时点余额/); assert.match(content, /2,180\.00/); assert.ok(find(tree, h.tableType).props.columns.some(column => column.key === "overdueDays" && column.label === "当前逾期天数"));
  const summary = find(tree, "div", props => props.className === "billSummary");
  assert.equal(nodes(summary).filter(node => node.props.className === "billAgingCell").length, 6);
  assert.equal(nodes(summary).some(node => node.props.className === "sourceSummary"), false, "aging must not be squeezed into one cell of the five-column source summary");
  assert.equal(nodes(summary).filter(node => node.props.className === "billSummaryLine").length, 1);
});

test("old child reversal handlers cannot select an unrelated or already reversed payment", async t => {
  const h = harness("reverse_payment", {}); t.after(() => h.unmount()); let tree = await mount(h); await find(tree, h.tableType).props.columns[0].render(h.bill).props.onClick(); await tick(); tree = h.draw();
  const action = named(tree, "SettlementBillEntries").props.onReverse;
  action({ ...payment, billId: 99 }); assert.equal(named(h.draw(), "Modal").props.title, "账单详情 · AR-11"); action({ ...payment, reversed: true }); assert.equal(named(h.draw(), "Modal").props.title, "账单详情 · AR-11");
});

for (const action of actions) test(`custom fields are submitted only for new finance records: ${action}`, async () => {
  const h = harness(action), tree = await prepare(h, action), submission = event();
  submission.currentTarget.businessFields = { sample: "测试字段" };
  await form(tree).props.onSubmit(submission);
  const shouldSubmit = ["create_account", "create_bill", "pay", "refund"].includes(action);
  assert.equal(posts(h).length, 1);
  assert.deepEqual(posts(h)[0].body.businessFields, shouldSubmit ? submission.currentTarget.businessFields : undefined);
});
