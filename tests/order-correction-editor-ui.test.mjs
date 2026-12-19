import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8"), ast = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "OrdersPage").getText(ast);
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const math = {}, editor = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/order-correction-math.ts", import.meta.url), "utf8")), { exports: math, Error });
vm.runInNewContext(compile(await readFile(new URL("../lib/order-correction-editor.ts", import.meta.url), "utf8")), { exports: editor, Error, require: () => math });
class TestFormData extends FormData { constructor(form) { super(); for (const [key, value] of form?.entries ?? []) this.append(key, value); } }
const symbols = Object.fromEntries(["SectionTitle", "SearchBox", "OrdersTable", "OrderListPager", "Badge", "SalesOrderCreateModal", "OrganizationAssignmentFields", "DataMigrationImportModal", "GuardedModalLayer", "OrderOpeningPanel", "OrderMigrationTrace", "OrderFieldDetail", "SalesPresetPicker", "ChangeHistory"].map(name => [name, Symbol(name)]));
function hooks(fetch, options = {}) {
  let cursor = 0, timerId = 0; const slots = [], pending = [], timers = new Map();
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const hooks = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useCallback(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { deps, value: fn }; return slots[i].value; },
    useMemo(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useEffect(effect, deps) { const i = cursor++, previous = slots[i]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const backend = { companyId: 5, orders: [], refresh: options.refresh ?? (async () => {}) }, exports = {};
  vm.runInNewContext(compile(component) + "\nexports.OrdersPage=OrdersPage;", {
    exports, ...hooks, ...editor, ...icons, ...symbols, Error, FormData: TestFormData, URLSearchParams, AbortController,
    require: name => { assert.equal(name, "react/jsx-runtime"); return runtime; }, apiFetch: fetch, useBackend: () => backend,
    useAccess: () => ({ can: permission => (options.permissions ?? ["orders.read", "orders.write", "records.correct", "reports.read"]).includes(permission) }), useCustomerGroups: () => ({ groups: [], error: "" }),
    confirmWorkspaceNavigation: () => options.navigationAllowed !== false, normalizeOrderRow: x => x, invoiceStatusLabel: x => x,
    notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents ?? 0) + 1; }, mergeHistoryRows: (before, after) => [...before, ...after],
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id), confirm: () => true, prompt: () => "已核对原账决定取消" }, clearTimeout: id => timers.delete(id),
  });
  return { backend, draw(props = {}) { cursor = 0; return exports.OrdersPage(props); }, flushEffects() { pending.splice(0).forEach(fn => fn()); }, runTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); }, unmount() { slots.filter(x => x?.effect).forEach(x => x.cleanup?.()); } };
}
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const find = (tree, type, predicate = () => true) => { const n = nodes(tree).find(x => x.type === type && predicate(x.props)); assert.ok(n, `missing ${String(type)}`); return n; };
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const tick = () => new Promise(resolve => setImmediate(resolve));
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failure = (error = "修改字段需核对", status = 400) => ({ ok: false, status, json: async () => ({ error }) });
const items = count => Array.from({ length: count }, (_, i) => ({ id: i + 1, lineNumber: i + 1, productCode: `P${i + 1}`, productName: `商品${i + 1}`, specification: "规格", quantity: "1.0000", unit: "件", unitPrice: "0.0100", amountIncludingTax: "0.01", amountExcludingTax: "0.01", taxAmount: "0.00", taxRate: "0.000000", sourceSheet: "旧订单", sourceRow: i + 2 }));
const detail = (count = 1, patch = {}) => ({ id: 22, revision: 4, no: "HIS-22", groupId: 2, customerId: 3, orgUnitId: 4, groupName: "客户公司", entityName: "采购主体", customerOrderNumber: "OLD22", orderDate: "2016-01-02", status: "completed", invoiceStatus: "issued", paymentStatus: "paid", migrationMode: "archive_only", amountIncludingTax: "0.01", amountExcludingTax: "0.01", taxAmount: "0.00", taxRate: "0.000000", items: items(count), ...patch });
const formEvent = (form = {}) => ({ preventDefault() {}, currentTarget: Object.assign(form, { entries: [["groupId", "2"], ["customerId", "3"], ["orgUnitId", "4"], ["orderDate", "2016-01-02"], ["customerOrderNumber", "OLD22"], ["status", "completed"], ["reason", "对照原账校正资料"]] }) });
async function open(h, id = 22) { h.draw(); h.flushEffects(); h.runTimers(); await tick(); const tree = h.draw(); find(tree, symbols.OrdersTable).props.onSelect(id); await tick(); return h.draw(); }
const orderForm = tree => find(find(tree, symbols.GuardedModalLayer), "form");
const editorInputs = tree => nodes(tree).filter(n => n.type === "input" && /^第\d+行商品名称$/.test(n.props["aria-label"] ?? ""));

test("text-only corrections preserve source cents and changing then restoring gross restores original tax split", () => {
  const original = { ...items(1)[0], unitPrice: "0.1000", amountIncludingTax: "0.10", amountExcludingTax: "0.08", taxAmount: "0.02", taxRate: "0.130000" };
  let draft = editor.editableOrderItems([original]); draft = editor.patchEditableOrderItems(draft, 0, { productName: "更正名称" });
  assert.equal(editor.inspectEditableOrderItems(draft).totals.amountExcludingTax, "0.08"); assert.equal(editor.inspectEditableOrderItems(draft).totals.taxAmount, "0.02");
  draft = editor.patchEditableOrderItems(draft, 0, { quantity: "2" }); assert.equal(draft[0].amountIncludingTax, "0.20"); assert.equal(draft[0].amountExcludingTax, "0.18");
  draft = editor.patchEditableOrderItems(draft, 0, { quantity: "1" }); assert.equal(draft[0].amountExcludingTax, "0.08"); assert.equal(draft[0].taxAmount, "0.02");
});

test("editor uses the same fixed-point rules for rounding, totals, zero and invalid precision", () => {
  let draft = editor.editableOrderItems(items(2)); draft = editor.patchEditableOrderItems(draft, 0, { unitPrice: "1.0050" }); assert.equal(draft[0].amountIncludingTax, "1.01");
  assert.equal(editor.inspectEditableOrderItems(draft).totals.amountIncludingTax, "1.02");
  draft = editor.patchEditableOrderItems(draft, 0, { unitPrice: "0" }); assert.equal(draft[0].amountIncludingTax, "0.00"); assert.equal(editor.inspectEditableOrderItems(draft).error, "");
  draft = editor.patchEditableOrderItems(draft, 1, { quantity: "0.12345" }); assert.match(editor.inspectEditableOrderItems(draft).error, /第2行.*最多12位整数和4位小数/); assert.equal(draft[1].quantity, "0.12345");
  assert.equal(editor.orderCorrectionMoney("999999999999.99"), "¥999,999,999,999.99"); assert.equal(editor.orderCorrectionMoney(undefined), "待核对");
});

test("uniform tax edits apply all 5000 rows without floating accumulation or lost source provenance", () => {
  let draft = editor.editableOrderItems(items(5000)); draft = editor.patchEditableOrderItems(draft, 4999, { taxRate: "0.13" });
  assert.equal(draft.length, 5000); assert.ok(draft.every(row => row.taxRate === "0.13")); assert.equal(draft[4999].sourceRow, 5001);
  const totals = editor.inspectEditableOrderItems(draft).totals; assert.equal(totals.amountIncludingTax, "50.00"); assert.equal(totals.taxRate, "0.130000");
});

test("5000 line details render only current page, jump anywhere and retain every edited value", async () => {
  const h = hooks(async () => ok({ order: detail(5000), audit: [] })); let tree = await open(h);
  assert.equal(editorInputs(tree).length, 20); assert.equal(nodes(find(tree, symbols.GuardedModalLayer)).filter(n => n.type === "form").length, 1);
  let pager = find(tree, "div", p => p["aria-label"] === "订单商品明细分页"); assert.match(words(pager), /共 5000 行/);
  find(tree, "input", p => p["aria-label"] === "跳转商品明细页码").props.onChange({ target: { value: "250" } }); tree = h.draw(); pager = find(tree, "div", p => p["aria-label"] === "订单商品明细分页"); find(pager, "button", p => words(p.children) === "跳转").props.onClick(); tree = h.draw();
  assert.equal(editorInputs(tree)[0].props["aria-label"], "第4981行商品名称"); find(tree, "input", p => p["aria-label"] === "第5000行商品名称").props.onChange({ target: { value: "最后一行已修正" } });
  pager = find(h.draw(), "div", p => p["aria-label"] === "订单商品明细分页"); find(pager, "button", p => words(p.children) === "首页").props.onClick(); tree = h.draw(); assert.equal(editorInputs(tree)[0].props["aria-label"], "第1行商品名称");
  find(tree, "select", p => p["aria-label"] === "每页商品明细数").props.onChange({ target: { value: "100" } }); tree = h.draw(); assert.equal(editorInputs(tree).length, 100);
  pager = find(tree, "div", p => p["aria-label"] === "订单商品明细分页"); find(pager, "button", p => words(p.children) === "末页").props.onClick(); tree = h.draw(); assert.equal(find(tree, "input", p => p["aria-label"] === "第5000行商品名称").props.value, "最后一行已修正");
});

test("real save handler submits all 5000 rows as decimals and same-frame duplicate is locked", async () => {
  const calls = []; let resolve; const h = hooks(async (url, init) => init?.method === "PUT" ? new Promise(done => { calls.push(JSON.parse(init.body)); resolve = done; }) : ok({ order: detail(5000), audit: [] }));
  let tree = await open(h); find(tree, "input", p => p["aria-label"] === "第1行含税单价").props.onChange({ target: { value: "0.1000" } }); tree = h.draw(); const submit = orderForm(tree).props.onSubmit, first = submit(formEvent()), second = submit(formEvent());
  assert.equal(calls.length, 1); assert.equal(calls[0].items.length, 5000); assert.equal(calls[0].items[4999].id, 5000);
  for (const key of ["quantity", "unitPrice", "amountIncludingTax", "taxRate"]) assert.equal(typeof calls[0].items[0][key], "string");
  assert.equal(calls[0].items[0].unitPrice, "0.1000"); assert.equal(calls[0].items[0].amountIncludingTax, "0.10"); assert.equal("originalAmounts" in calls[0].items[0], false); assert.equal(find(h.draw(), "fieldset").props.disabled, true);
  resolve(failure()); await Promise.all([first, second]); assert.equal(find(h.draw(), "input", p => p["aria-label"] === "第1行含税单价").props.value, "0.1000"); assert.match(words(h.draw()), /修改字段需核对/);
});

test("off-page invalid required data blocks whole-order save and jumps to the affected row", async () => {
  let mutations = 0; const bad = items(50); bad[40].productName = "";
  const h = hooks(async (_url, init) => { if (init?.method) mutations++; return ok({ order: detail(50, { items: bad }), audit: [] }); });
  let tree = await open(h); await orderForm(tree).props.onSubmit(formEvent()); tree = h.draw(); assert.equal(mutations, 0); assert.equal(editorInputs(tree)[0].props["aria-label"], "第41行商品名称"); assert.match(words(tree), /第41行：商品名称必填/);
});

test("zero-valued source lines and amount-only orders remain editable at zero without forced 0.01", async () => {
  const zero = { ...items(1)[0], unitPrice: "0.0000", amountIncludingTax: "0.00", amountExcludingTax: "0.00" }, calls = [];
  const h = hooks(async (_url, init) => { if (init?.method) { calls.push(JSON.parse(init.body)); return failure(); } return ok({ order: detail(1, { items: [zero] }), audit: [] }); });
  let tree = await open(h); assert.equal(find(tree, "input", p => p["aria-label"] === "第1行含税金额").props.min, "0"); await orderForm(tree).props.onSubmit(formEvent()); assert.equal(calls[0].items[0].amountIncludingTax, "0.00");
  const bareCalls = [], bare = hooks(async (_url, init) => { if (init?.method) { bareCalls.push(JSON.parse(init.body)); return failure(); } return ok({ order: detail(0, { amountIncludingTax: "0.00" }), audit: [] }); });
  tree = await open(bare); assert.equal(find(tree, "input", p => p.name === "amountIncludingTax").props.min, "0"); const event = formEvent(); event.currentTarget.entries.push(["amountIncludingTax", "0.00"], ["taxRate", "0.130000"]); await orderForm(tree).props.onSubmit(event); assert.equal(bareCalls[0].amountIncludingTax, "0.00"); assert.equal(bareCalls[0].taxRate, "0.130000");
});

test("readonly history still allows detail pagination outside disabled editor fields", async () => {
  const h = hooks(async () => ok({ order: detail(50), audit: [] }), { permissions: ["orders.read"] }); const tree = await open(h);
  assert.equal(find(tree, "fieldset").props.disabled, true); const pager = find(tree, "div", p => p["aria-label"] === "订单商品明细分页"); assert.equal(find(pager, "button", p => words(p.children) === "下一页").props.disabled, false); assert.equal(nodes(find(tree, "fieldset")).includes(pager), false);
});

test("save receipt stays successful if subsequent list/dashboard refresh fails", async () => {
  const form = {}; let puts = 0; const h = hooks(async (url, init) => { if (init?.method === "PUT") { puts++; return ok({ ok: true, revision: 5 }); } if (url.includes("?companyId=")) return failure("列表暂不可用", 503); return ok({ order: detail(), audit: [] }); }, { refresh: async () => { throw new Error("首页暂不可用"); } });
  let tree = await open(h); const submit = orderForm(tree).props.onSubmit; await submit(formEvent(form)); tree = h.draw(); assert.equal(nodes(tree).some(n => n.type === symbols.GuardedModalLayer), false); assert.equal(form.savedEvents, 1); assert.match(words(tree), /订单已保存成功/); assert.match(words(tree), /部分显示未刷新/); assert.match(words(tree), /不要重复保存/); await submit(formEvent()); assert.equal(puts, 1);
});

test("new order resets line page and late previous details/audit cannot replace the active order", async () => {
  let auditResolve, oldResolve; const h = hooks(async url => {
    if (url.includes("beforeAuditId")) return new Promise(resolve => { auditResolve = resolve; });
    if (url === "/api/orders/99") return new Promise(resolve => { oldResolve = resolve; });
    return ok({ order: detail(50, { id: Number(url.split("/").at(-1)) }), audit: [{ id: 1 }], auditHasMore: true, auditNextCursor: 8 });
  });
  let tree = await open(h); const older = find(tree, symbols.ChangeHistory).props.onLoadMore(); find(find(tree, "div", p => p["aria-label"] === "订单商品明细分页"), "button", p => words(p.children) === "下一页").props.onClick();
  tree = h.draw(); find(tree, symbols.OrdersTable).props.onSelect(99); await tick(); find(h.draw(), symbols.OrdersTable).props.onSelect(33); await tick(); tree = h.draw(); assert.equal(editorInputs(tree)[0].props["aria-label"], "第1行商品名称");
  oldResolve(ok({ order: detail(50, { id: 99 }), audit: [{ id: 99 }] })); auditResolve(ok({ audit: [{ id: 88 }], auditHasMore: false })); await older; await tick(); tree = h.draw(); assert.equal(find(tree, symbols.OrderOpeningPanel).props.orderId, 33); assert.deepEqual(JSON.parse(JSON.stringify(find(tree, symbols.ChangeHistory).props.rows)), [{ id: 1 }]);
});

test("late write after unmount does not close another scope or notify its form", async () => {
  let resolve; const form = {}, h = hooks(async (_url, init) => init?.method ? new Promise(done => { resolve = done; }) : ok({ order: detail(), audit: [] }));
  const tree = await open(h), pending = orderForm(tree).props.onSubmit(formEvent(form)); h.unmount(); resolve(ok({ ok: true, revision: 5 })); await pending; assert.equal(form.savedEvents, undefined);
});

for (const [mode, invoice, blocked, permitted, visible] of [["archive_only", "issued", "", true, true], ["live", "issued", "", true, false], ["live", "pending", "", true, true], ["archive_only", "issued", "已有收款", true, false], ["archive_only", "issued", "", false, false]]) test(`cancel availability ${mode}/${invoice}/${blocked}/${permitted} matches real backend without hiding source-issued archive`, async () => {
  const h = hooks(async () => ok({ order: detail(1, { migrationMode: mode, invoiceStatus: invoice, correctionBlockedReason: blocked }), audit: [] }), { permissions: permitted ? ["orders.read", "records.correct"] : ["orders.read"] });
  const tree = await open(h); assert.equal(nodes(tree).some(n => n.type === "button" && words(n) === "取消订单"), visible);
});
