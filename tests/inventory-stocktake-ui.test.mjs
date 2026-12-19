import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { webcrypto } from "node:crypto";

const source = await readFile(new URL("../app/components/InventoryStocktakesPage.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {}, money = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/production-ui.ts", import.meta.url), "utf8")), { exports: money, require: () => dates });
const warehouse = { id: 3, code: "W3", name: "仓库三", status: "active", batchManaged: true };
const product = { id: 42, code: "P42", name: "新发现零件", unit: "件", status: "active", specification: "" };
const makeLine = (index = 0, patch = {}) => ({ id: index + 100, lineNumber: index + 1, productId: index + 10, productCode: `P${index + 10}`, productName: `商品${index + 1}`, unit: "件", productStatus: "active", batchNumber: `B${index}`, baselineBalanceId: index + 200, baselineRevision: 5, bookQuantity: "10.000000", reservedQuantity: "0.000000", averageCost: "1.234567", countedQuantity: null, differenceQuantity: null, differenceCost: null, unitCost: null, zeroCostReason: "", reason: "", customValues: {}, documentLineId: null, ...patch });
const makeStocktake = (patch = {}) => ({ id: 8, number: "COUNT-8", warehouseId: 3, warehouseCode: "W3", warehouseName: "仓库三", warehouseStatus: "active", batchManaged: true, status: "draft", revision: 2, snapshotAt: "2026-11-05T01:00:00Z", snapshotDate: "2026-11-05", createdAt: "2026-11-05T01:00:00Z", createdBy: "建单人", approvedAt: null, approvedBy: null, businessDate: null, documentId: null, documentNumber: null, reason: "核实整仓数量", lineCount: 1, countedLineCount: 0, differenceCount: 0, stockCostDifference: null, documentCustomValues: {}, lines: [makeLine()], history: [{ revision: 1, action: "create", reason: "核实整仓数量", actor: "建单人", createdAt: "2026-11-05T01:00:00Z" }], ...patch });
const stocktake = makeStocktake(), permissions = ["inventory.read", "inventory.write", "inventory.adjust", "inventory.approve"];
const listing = (patch = {}) => ({ stocktakes: [stocktake], total: 51, page: 1, pageSize: 20, options: { warehouses: [warehouse] }, ...patch });
const ok = data => ({ ok: true, status: 200, json: async () => data });
const fail = (message, status = 400, fieldErrors = {}) => ({ ok: false, status, json: async () => ({ error: message, code: "validation_error", fieldErrors }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const clean = value => JSON.parse(JSON.stringify(value));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${String(type)}`); return node; };
const named = (tree, name) => { const node = nodes(tree).find(n => n.type?.name === name); assert.ok(node, `missing ${name}`); return node; };
const field = (tree, label) => { const node = nodes(tree).find(n => n.props?.["aria-label"] === label); assert.ok(node, label); return node; };
const button = (tree, label) => find(tree, "button", p => words(p.children).includes(label));
const change = (node, value) => node.props.onChange({ target: { value, checked: value } });
const event = () => ({ preventDefault() {}, currentTarget: {} });
function assertUniqueSiblingKeys(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    const keys = new Set();
    for (const child of node) {
      if (child && !Array.isArray(child) && child.key != null) {
        assert.ok(!keys.has(child.key), `duplicate sibling key: ${child.key}`);
        keys.add(child.key);
      }
      assertUniqueSiblingKeys(child);
    }
  } else assertUniqueSiblingKeys(node.props?.children);
}
class TestFormData { constructor(form) { this.values = form.entries ?? []; } get(name) { return this.values.find(([key]) => key === name)?.[1] ?? null; } getAll(name) { return this.values.filter(([key]) => key === name).map(([, value]) => value); } }
function defaultMutation(body, initial = stocktake) {
  const lines = body.action === "save" ? body.lines.map((line, index) => ({ ...makeLine(index), ...initial.lines[index], ...line, id: line.id ?? 300 + index, countedQuantity: line.countedQuantity, differenceQuantity: line.countedQuantity === null ? null : "0", differenceCost: line.countedQuantity === null ? null : "0" })) : initial.lines;
  const approved = body.action === "approve";
  return { stocktake: makeStocktake({ ...initial, id: body.id ?? 8, revision: body.revision ? body.revision + 1 : 1, warehouseId: body.warehouseId ?? initial.warehouseId, status: approved ? "approved" : body.action === "cancel" ? "cancelled" : "draft", lines, lineCount: lines.length, countedLineCount: approved ? lines.length : lines.filter(l => l.countedQuantity !== null).length, differenceCount: 0, stockCostDifference: approved ? "0" : null, documentId: null }), replayed: false };
}
function harness(override, custom = {}) {
  let cursor = 0, live = true; const slots = [], pending = [], calls = [], writes = [], navigations = [], exports = {}, tableType = Symbol("table"), customType = Symbol("custom");
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { writes.push({ index, live }); slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/production-ui": money,
    "./InlineFieldSettings": { FieldSetupButton: Symbol("fieldSetup") },
    "./ConfigurableDataTable": { default: tableType, displayFieldValue: value => String(value ?? "—") }, "./GuardedModalLayer": { default: Symbol("portal"), notifyWorkspaceFormSaved(form) { form.cleaned = true; } },
    "./ModalLayer": { notifyWorkspaceNavigation() { navigations.push("navigation"); } },
    "./CustomFieldValuesEditor": { default: customType, useCustomFieldDefinitions(_company, entity) { return { ready: true, fields: custom[entity] ?? [], loading: false, error: "", retry() {} }; }, customValuesFromForm(form, fields, prefix) { return Object.fromEntries(fields.map(f => [f.fieldKey, form.get(`${prefix}${f.fieldKey}`)])); } },
    "./InventoryStocktakesPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) },
  };
  vm.runInNewContext(compile(source) + "\nexports.testing={quantity,variance,lineErrors,checkedMutation,checkedDetail,useResource,useStocktakeMutation,CreateForm,EditForm,ActionForm,Workspace,Modal,Footer,Pager,ReadLines,History,VersionView,stocktakeColumns};", { exports, Date, Intl, Error, URLSearchParams, AbortController, AbortSignal, queueMicrotask, crypto: webcrypto, FormData: TestFormData,
    fetch: async (url, init) => { const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body }); if (override) { const result = override(url, init, calls); if (result !== undefined) return await result; } const params = new URL(url, "http://localhost").searchParams; return ok(body ? defaultMutation(body) : params.has("optionsOnly") ? { options: { warehouses: [warehouse], products: [product] } } : params.has("id") ? { stocktake } : listing({ page: Number(params.get("page") || "1"), pageSize: Number(params.get("pageSize") || "20") })); },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { exports, calls, writes, navigations, tableType, customType, run(name, ...args) { cursor = 0; return exports.testing[name](...args); }, flush() { pending.splice(0).forEach(fn => fn()); }, unmount() { live = false; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
const posts = h => h.calls.filter(call => call.body);
const formProps = { companyId: 5, onSaved() {}, onClose() {}, initial: stocktake };

test("stocktake decimal preview is exact, blank is not zero, gains use explicit costs only when needed", () => {
  const { quantity, variance, lineErrors } = harness().exports.testing;
  assert.equal(quantity(""), null); assert.equal(quantity("-1"), null); assert.equal(quantity("0"), BigInt(0)); assert.equal(quantity("99999999999999.999999"), BigInt("99999999999999999999"));
  assert.equal(quantity("0.0000001"), null); assert.equal(quantity("1e2"), null);
  assert.equal(variance({ bookQuantity: "10", countedQuantity: "", averageCost: "1", unitCost: null }), null);
  assert.deepEqual(clean(variance({ bookQuantity: "10", countedQuantity: "12", averageCost: "0.000001", unitCost: "999" })), { quantity: "2", cost: "0.000002", needsCost: false });
  assert.deepEqual(clean(variance({ bookQuantity: "0", countedQuantity: "0.000001", averageCost: "999", unitCost: "0.000001" })), { quantity: "0.000001", cost: "0.000000000001", needsCost: true });
  assert.equal(variance({ bookQuantity: "0", countedQuantity: "1", averageCost: "0", unitCost: null }).cost, null);
  assert.equal(variance({ bookQuantity: "10", countedQuantity: "0", averageCost: "1.234567", unitCost: null }).cost, "-12.34567");
  assert.deepEqual(clean(lineErrors([{ ...makeLine(), countedQuantity: "", unitCost: null }])), {});
});

test("actual stocktake detail siblings use distinct keys for lines and history across IDs and revisions", async () => {
  assert.throws(() => assertUniqueSiblingKeys([
    React.createElement("section", { key: "1:1" }), React.createElement("section", { key: "1:1" }),
  ]), /duplicate sibling key: 1:1/);
  for (const [id, revision] of [[1, 1], [1, 2], [1, 3], [2, 1]]) {
    const item = makeStocktake({ id, revision }), h = harness(url => url.includes("&id=") ? ok({ stocktake: item }) : undefined);
    const props = { companyId: 5, permissions, targetId: id, targetRequestKey: `${id}:${revision}` };
    h.run("Workspace", props); h.flush(); await tick(); h.run("Workspace", props); h.flush(); await tick();
    const tree = h.run("Workspace", props); assert.ok(named(tree, "Modal"));
    assert.equal(named(tree, "ReadLines").key, `lines:${id}:${revision}`);
    assert.equal(named(tree, "History").key, `history:${id}:${revision}`);
    assertUniqueSiblingKeys(tree);
  }
});
test("create handler validates warehouse/reason and preserves errors without posting", async () => {
  const h = harness(), props = { ...formProps, warehouses: [warehouse] };
  let tree = h.run("CreateForm", props); await find(tree, "form").props.onSubmit(event()); tree = h.run("CreateForm", props);
  assert.equal(posts(h).length, 0); assert.match(JSON.stringify(tree), /请选择启用/);
  change(field(tree, "盘点仓库"), "3"); change(field(tree, "盘点依据"), "仓库季度盘点"); tree = h.run("CreateForm", props); await find(tree, "form").props.onSubmit(event());
  assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.warehouseId, 3); assert.equal(posts(h)[0].body.action, "create");
});
test("500-row editor only mounts one page but saves every baseline row and preserves blank counts", async () => {
  const initial = makeStocktake({ lines: Array.from({ length: 500 }, (_, i) => makeLine(i)), lineCount: 500 });
  const h = harness((_url, init) => init?.body ? ok(defaultMutation(JSON.parse(init.body), initial)) : undefined), props = { ...formProps, initial };
  let tree = h.run("EditForm", props); assert.equal(nodes(tree).filter(n => n.type === "input" && /实盘数量/.test(n.props["aria-label"] ?? "")).length, 20);
  change(field(tree, "第1行实盘数量"), "0"); change(field(tree, "实盘记录依据"), "保留全部实盘记录"); tree = h.run("EditForm", props);
  named(tree, "Pager").props.onPage(25); tree = h.run("EditForm", props); change(field(tree, "第500行实盘数量"), "99999999999999.999999");
  tree = h.run("EditForm", props); await find(tree, "form").props.onSubmit(event()); const payload = posts(h)[0].body;
  assert.equal(payload.lines.length, 500); assert.equal(payload.lines[0].countedQuantity, "0"); assert.equal(payload.lines[1].countedQuantity, null); assert.equal(payload.lines[499].countedQuantity, "99999999999999.999999"); assert.equal(payload.lines[0].id, 100);
});
test("editor invalid decimals navigate to offending page and do not reset entered values", async () => {
  const initial = makeStocktake({ lines: Array.from({ length: 45 }, (_, i) => makeLine(i)), lineCount: 45 }), h = harness(), props = { ...formProps, initial };
  let tree = h.run("EditForm", props); change(field(tree, "实盘记录依据"), "人工盘点发现差异"); named(tree, "Pager").props.onPage(3); tree = h.run("EditForm", props); change(field(tree, "第45行实盘数量"), "0.1234567"); tree = h.run("EditForm", props); named(tree, "Pager").props.onPage(1); tree = h.run("EditForm", props); await find(tree, "form").props.onSubmit(event()); tree = h.run("EditForm", props);
  assert.equal(posts(h).length, 0); assert.equal(named(tree, "Pager").props.page, 3); assert.equal(field(tree, "第45行实盘数量").props.value, "0.1234567"); assert.equal(field(tree, "第45行实盘数量").props["aria-invalid"], true);
});

test("positive-stock zero-average-cost gains require a visible zero-cost basis without editable cost", async () => {
  const initial = makeStocktake({ lines: [makeLine(0, { averageCost: "0.000000" })] });
  const h = harness((_u, init) => init?.body ? ok(defaultMutation(JSON.parse(init.body), initial)) : undefined), props = { ...formProps, initial };
  let tree = h.run("EditForm", props);
  change(field(tree, "第1行实盘数量"), "12"); tree = h.run("EditForm", props);
  assert.equal(nodes(tree).some(n => n.props?.["aria-label"] === "第1行盘盈单位成本"), false);
  change(field(tree, "第1行零成本依据"), "原账免费赠品库存"); change(field(tree, "第1行差异原因"), "发现原账漏记赠品");
  change(field(tree, "实盘记录依据"), "核实本次盘点资料"); tree = h.run("EditForm", props); await find(tree, "form").props.onSubmit(event());
  assert.equal(posts(h)[0].body.lines[0].zeroCostReason, "原账免费赠品库存"); assert.equal(posts(h)[0].body.lines[0].unitCost, null);
});

for (const hasDifference of [false, true]) test(`approval handles an actual ${hasDifference ? "difference document" : "zero-difference audit without fabricated document"}`, async () => {
  const line = makeLine(0, { countedQuantity: hasDifference ? "12" : "10", differenceQuantity: hasDifference ? "2" : "0", differenceCost: hasDifference ? "2.469134000000" : "0.000000000000", reason: "现场核实实物数量" });
  const initial = makeStocktake({ countedLineCount: 1, differenceCount: hasDifference ? 1 : 0, lines: [line], stockCostDifference: line.differenceCost });
  const approved = makeStocktake({ ...initial, revision: 3, status: "approved", documentId: hasDifference ? 701 : null, documentNumber: hasDifference ? "ADJ701" : null, businessDate: "2026-11-06", approvedAt: "2026-11-06T01:00:00Z", approvedBy: "审核人", lines: [{ ...line, documentLineId: hasDifference ? 702 : null }] });
  const saved = [], h = harness((_u, init) => init?.body ? ok({ stocktake: approved, replayed: false }) : undefined), props = { ...formProps, initial, action: "approve", onSaved: value => saved.push(value) };
  let tree = h.run("ActionForm", props); change(field(tree, "盘点操作依据"), "已复核全部实盘记录"); change(find(tree, "input", p => p.type === "checkbox"), true); tree = h.run("ActionForm", props);
  await find(tree, "form").props.onSubmit(event()); tree = h.run("ActionForm", props);
  assert.equal(saved.length, 1); assert.equal(saved[0].stocktake.documentId, hasDifference ? 701 : null); assert.equal(named(tree, "Footer").props.mutation.saved, true);
});
test("baseline lines cannot be deleted; explicit discovered product batches can be added and removed", async () => {
  const h = harness(), props = formProps; let tree = h.run("EditForm", props);
  assert.equal(nodes(tree).filter(n => n.type === "button" && /移除发现行/.test(n.props["aria-label"] ?? "")).length, 0);
  change(field(tree, "搜索盘点发现商品"), "P42"); tree = h.run("EditForm", props); button(tree, "搜索商品").props.onClick(); h.run("EditForm", props); h.flush(); await tick(); tree = h.run("EditForm", props);
  change(field(tree, "盘点发现商品"), "42"); change(field(tree, "发现商品批次"), "DISCOVERED"); tree = h.run("EditForm", props); button(tree, "添加发现行").props.onClick(); tree = h.run("EditForm", props);
  assert.equal(field(tree, "第2行实盘数量").props.value, ""); assert.ok(field(tree, "移除发现行2").props["data-dirty-action"] !== undefined || "data-dirty-action" in field(tree, "移除发现行2").props);
  field(tree, "移除发现行2").props.onClick(); tree = h.run("EditForm", props); assert.equal(named(tree, "Pager").props.total, 1);
});
test("document and row custom values survive page changes; archived keys are not resubmitted", async () => {
  const initial = makeStocktake({ documentCustomValues: { old: "保留旧字段", memo: "新字段" }, lines: Array.from({ length: 21 }, (_, i) => makeLine(i, { customValues: { archived: "原值", grade: "A" } })), lineCount: 21 });
  const h = harness((_u, init) => init?.body ? ok(defaultMutation(JSON.parse(init.body), initial)) : undefined, { inventory_document: [{ fieldKey: "memo" }], inventory_document_line: [{ fieldKey: "grade" }] }), props = { ...formProps, initial };
  let tree = h.run("EditForm", props); change(field(tree, "实盘记录依据"), "同步实盘附加字段");
  const editors = nodes(tree).filter(n => n.type === h.customType); const line = editors.find(n => n.props.prefix === "line_100_"); assert.ok(line);
  const owner = nodes(tree).find(n => n.type === "div" && n.props.onChangeCapture && n.props.children === line);
  owner.props.onChangeCapture({ currentTarget: { closest: () => ({ entries: [["line_100_grade", "B"]] }) } }); tree = h.run("EditForm", props); named(tree, "Pager").props.onPage(2); tree = h.run("EditForm", props); named(tree, "Pager").props.onPage(1); tree = h.run("EditForm", props);
  assert.equal(nodes(tree).find(n => n.type === h.customType && n.props.prefix === "line_100_").props.values.grade, "B"); await find(tree, "form").props.onSubmit(event());
  assert.deepEqual(posts(h)[0].body.documentCustomValues, { memo: "新字段" }); assert.deepEqual(posts(h)[0].body.lines[0].customValues, { grade: "B" });
});
test("mutation synchronous double click sends one request; body and key remain fixed across unknown retries", async () => {
  let resolve; const h = harness((_url, init) => init?.body ? new Promise(r => { resolve = r; }) : undefined), saved = [], body = { action: "create", warehouseId: 3, reason: "创建实物盘点" };
  let m = h.run("useStocktakeMutation", 5, result => saved.push(result)); h.flush(); const a = m.submit(body, {}), b = m.submit(body, {}); assert.equal(posts(h).length, 1); resolve({ ok: true, status: 200, json: async () => { throw new Error("broken json"); } }); await Promise.all([a, b]);
  m = h.run("useStocktakeMutation", 5, result => saved.push(result)); assert.equal(m.uncertain, true); assert.equal(m.locked, true); let closed = false; m.close(() => { closed = true; }); assert.equal(closed, false);
  const retry = m.submit({ action: "create", warehouseId: 4, reason: "本不该替换原内容" }, {}); assert.equal(posts(h).length, 2); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); resolve(ok({ ...defaultMutation(posts(h)[0].body), replayed: true })); await retry;
  assert.equal(saved.length, 1); assert.equal(saved[0].replayed, true);
});
for (const malformed of [null, {}, { stocktake, replayed: false }, { stocktake: makeStocktake({ status: "approved", documentId: null, countedLineCount: 1, differenceCount: 1 }), replayed: false }]) test(`malformed mutation result is not success (${JSON.stringify(malformed).slice(0, 45)})`, async () => {
  const h = harness((_url, init) => init?.body ? ok(malformed) : undefined); let successes = 0;
  let m = h.run("useStocktakeMutation", 5, () => { successes++; }); h.flush(); await m.submit({ action: "approve", id: 8, revision: 2, reason: "核对差异数量" }); m = h.run("useStocktakeMutation", 5, () => { successes++; }); assert.equal(m.uncertain, true); assert.equal(successes, 0);
});
test("definite validation failures preserve editable draft and reuse key for identical content; edits get a new key", async () => {
  const h = harness((_url, init) => init?.body ? fail("数量格式错误", 400, { "lines.0.countedQuantity": "请核对数量" }) : undefined), body = { action: "save", id: 8, revision: 2, reason: "录入盘点数量", lines: [{ id: 100, countedQuantity: "1" }] };
  let m = h.run("useStocktakeMutation", 5, () => {}); h.flush(); await m.submit(body); m = h.run("useStocktakeMutation", 5, () => {}); assert.equal(m.uncertain, false); assert.equal(m.locked, false); assert.equal(m.fieldErrors["lines.0.countedQuantity"], "请核对数量"); await m.submit(body); await m.submit({ ...body, reason: "修改盘点记录原因" }); assert.equal(posts(h)[0].body.requestId, posts(h)[1].body.requestId); assert.notEqual(posts(h)[1].body.requestId, posts(h)[2].body.requestId);
});
test("unknown outcome stays frozen even if later retry returns permission or conflict", async () => {
  let count = 0; const h = harness((_u, init) => { if (!init?.body) return undefined; if (++count === 1) throw new Error("network lost"); return fail("权限已经撤销", 403); });
  let m = h.run("useStocktakeMutation", 5, () => {}); h.flush(); await m.submit({ action: "create", warehouseId: 3, reason: "盘点来源依据" }); m = h.run("useStocktakeMutation", 5, () => {}); await m.retry({}); m = h.run("useStocktakeMutation", 5, () => {}); assert.equal(m.uncertain, true); assert.deepEqual(posts(h)[0].body, posts(h)[1].body);
});
test("saved-but-refresh-failed is success, cleans form and cannot be submitted twice", async () => {
  const h = harness(); let m = h.run("useStocktakeMutation", 5, async () => { throw new Error("dashboard unavailable"); }); h.flush(); const form = {}; await m.submit({ action: "create", warehouseId: 3, reason: "定期仓库盘点" }, form); m = h.run("useStocktakeMutation", 5, () => {});
  assert.equal(form.cleaned, true); assert.equal(m.saved, true); assert.equal(m.uncertain, false); assert.match(m.error, /已保存成功.*刷新失败/); await m.submit({ action: "create", warehouseId: 3, reason: "定期仓库盘点" }); assert.equal(posts(h).length, 1);
});
test("unmounted mutation cannot update state or invoke callbacks when a late response arrives", async () => {
  let resolve, callbacks = 0; const h = harness((_url, init) => init?.body ? new Promise(r => { resolve = r; }) : undefined);
  const m = h.run("useStocktakeMutation", 5, () => { callbacks++; }); h.flush(); const promise = m.submit({ action: "create", warehouseId: 3, reason: "建立仓库盘点" }); h.unmount(); resolve(ok(defaultMutation(posts(h)[0].body))); await promise;
  assert.equal(callbacks, 0); assert.equal(h.writes.filter(write => !write.live).length, 0);
});
test("action form requires explicit confirmation/date; baseline conflict leaves original fields editable", async () => {
  const initial = makeStocktake({ countedLineCount: 1, lines: [makeLine(0, { countedQuantity: "10", differenceQuantity: "0", differenceCost: "0" })] });
  const h = harness((_u, init) => init?.body ? fail("账面快照已经变化，请保留原记录并取消重建", 409, { baseline: "完整行集合已变更" }) : undefined), props = { ...formProps, initial, action: "approve" };
  let tree = h.run("ActionForm", props); change(field(tree, "盘点操作依据"), "审核实盘数量记录"); tree = h.run("ActionForm", props); await find(tree, "form").props.onSubmit(event()); assert.equal(posts(h).length, 0);
  change(find(tree, "input", p => p.type === "checkbox"), true); tree = h.run("ActionForm", props); await find(tree, "form").props.onSubmit(event()); tree = h.run("ActionForm", props);
  assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.action, "approve"); assert.equal(field(tree, "盘点操作依据").props.value, "审核实盘数量记录"); assert.match(JSON.stringify(tree), /快照已经变化/); assert.equal(named(tree, "Footer").props.mutation.uncertain, false);
});

test("zero-difference approval cannot omit or backdate the business date", async () => {
  const initial = makeStocktake({ countedLineCount: 1, differenceCount: 0, stockCostDifference: "0", lines: [makeLine(0, { countedQuantity: "10", differenceQuantity: "0", differenceCost: "0" })] });
  const h = harness(), props = { ...formProps, initial, action: "approve" };
  let tree = h.run("ActionForm", props); change(field(tree, "盘点操作依据"), "审核无差异盘点记录");
  for (const invalidDate of ["", "2026-11-04", "9999-12-31"]) {
    change(field(tree, "盘点过账日期"), invalidDate); tree = h.run("ActionForm", props); change(find(tree, "input", p => p.type === "checkbox"), true); tree = h.run("ActionForm", props);
    await find(tree, "form").props.onSubmit(event()); tree = h.run("ActionForm", props);
    assert.equal(posts(h).length, 0); assert.match(JSON.stringify(tree), /业务日期须在/); assert.equal(field(tree, "盘点操作依据").props.value, "审核无差异盘点记录");
  }
});

for (const path of ["documentCustomValues", "lines.20.customValues"]) test(`zero-difference approval reports required ${path} and retains the draft for correction`, async () => {
  const initial = makeStocktake({ lineCount: 21, countedLineCount: 21, differenceCount: 0, stockCostDifference: "0", lines: Array.from({ length: 21 }, (_, index) => makeLine(index, { countedQuantity: "10", differenceQuantity: "0", differenceCost: "0" })) });
  const error = path.startsWith("lines.") ? "盘点记录人 为必填项" : "库存调整类别 为必填项", errors = { [path]: error };
  let saved = 0; const h = harness((_u, init) => init?.body ? fail(error, 400, errors) : undefined), props = { ...formProps, initial, action: "approve", onSaved() { saved++; } };
  let tree = h.run("ActionForm", props); change(field(tree, "盘点操作依据"), "复核全部无差异行"); change(find(tree, "input", p => p.type === "checkbox"), true); tree = h.run("ActionForm", props); await find(tree, "form").props.onSubmit(event()); tree = h.run("ActionForm", props);
  assert.equal(saved, 0); assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.businessDate, dates.businessToday()); assert.equal(named(tree, "Footer").props.mutation.uncertain, false); assert.equal(find(tree, "fieldset").props.disabled, false); assert.equal(field(tree, "盘点操作依据").props.value, "复核全部无差异行");
  assert.match(JSON.stringify(tree), path.startsWith("lines.") ? /第 21 行 · 明细自定义字段/ : /单据自定义字段/);
  if (path.startsWith("lines.")) {
    const r = harness(), readProps = named(tree, "ReadLines").props; r.run("ReadLines", readProps); r.flush(); await tick(); const detail = r.run("ReadLines", readProps);
    assert.equal(named(detail, "Pager").props.page, 2); assert.match(JSON.stringify(detail), /第 21 行 · 明细自定义字段：盘点记录人 为必填项/);
  }
});

test("permission revocation invalidates a pending action scope and ignores its late success", async () => {
  let resolve, callbacks = 0; const h = harness((_u, init) => init?.body ? new Promise(done => { resolve = done; }) : undefined);
  const allowed = h.exports.default({ companyId: 5, permissions }), readonly = h.exports.default({ companyId: 5, permissions: ["inventory.read"] }); assert.notEqual(allowed.key, readonly.key);
  const m = h.run("useStocktakeMutation", 5, () => { callbacks++; }); h.flush(); const promise = m.submit({ action: "create", warehouseId: 3, reason: "正在创建整仓盘点" });
  h.unmount(); resolve(ok(defaultMutation(posts(h)[0].body))); await promise;
  assert.equal(callbacks, 0); assert.equal(h.writes.some(write => !write.live), false);
  const read = harness(), props = { companyId: 5, permissions: ["inventory.read"] }; read.run("Workspace", props); read.flush(); await tick(); const tree = read.run("Workspace", props); assert.doesNotMatch(words(tree), /建立整仓盘点/);
});

test("closing detail aborts reads and a late response cannot reopen or refill the closed dialog", async () => {
  let resolve, pendingSignal; const h = harness((url, init) => { if (url.includes("&id=")) { pendingSignal = init.signal; return new Promise(done => { resolve = done; }); } });
  const props = { companyId: 5, permissions }; h.run("Workspace", props); h.flush(); await tick(); let tree = h.run("Workspace", props);
  const table = find(tree, h.tableType); const column = table.props.columns.find(c => c.key === "actions"); column.render(stocktake).props.onClick(); h.run("Workspace", props); h.flush(); tree = h.run("Workspace", props); named(tree, "Modal").props.onClose(); h.run("Workspace", props); h.flush();
  assert.equal(pendingSignal.aborted, true); resolve(ok({ stocktake })); await tick(); tree = h.run("Workspace", props); assert.equal(nodes(tree).some(n => n.type?.name === "Modal"), false);
});
test("list query/pager and columns preserve exact identities; only applied search is fetched", async () => {
  const h = harness(), props = { companyId: 5, permissions }; let tree = h.run("Workspace", props); h.flush(); await tick(); tree = h.run("Workspace", props); const calls = h.calls.length;
  assert.equal(new URL(h.calls[0].url, "http://local").searchParams.has("warehouseId"), false, "all warehouses must omit the positive-integer filter");
  change(field(tree, "盘点关键词"), " COUNT%_ "); tree = h.run("Workspace", props); h.flush(); await tick(); assert.equal(h.calls.length, calls); find(tree, "form").props.onSubmit(event()); tree = h.run("Workspace", props); assert.equal(find(tree, h.tableType).props.rows.length, 0); h.flush(); await tick(); tree = h.run("Workspace", props); assert.equal(new URL(h.calls.at(-1).url, "http://local").searchParams.get("q"), "COUNT%_");
  named(tree, "Pager").props.onPage(3); h.run("Workspace", props); h.flush(); await tick(); tree = h.run("Workspace", props); assert.equal(new URL(h.calls.at(-1).url, "http://local").searchParams.get("page"), "3");
  const table = find(tree, h.tableType); assert.equal(table.props.tableId, "inventory-stocktakes.list"); assert.equal(table.props.columns.find(c => c.key === "number").requiredVisible, true); assert.equal(table.props.columns.find(c => c.key === "actions").allowFreeze, false);
});
test("read-only has no write actions; permissions and company scope are isolated", async () => {
  const h = harness(), props = { companyId: 5, permissions: ["inventory.read"], targetId: 8 };
  h.run("Workspace", props); h.flush(); await tick(); h.run("Workspace", props); h.flush(); await tick(); const tree = h.run("Workspace", props);
  assert.doesNotMatch(words(tree), /建立整仓盘点|取消草稿|录入 \/ 修改实盘|审核差异/);
  assert.match(words(h.exports.default({ companyId: 5, permissions: [] })), /没有查看/); assert.notEqual(h.exports.default({ companyId: 5, permissions }).key, h.exports.default({ companyId: 6, permissions }).key);
  assert.notEqual(h.exports.default({ companyId: 5, permissions }).key, h.exports.default({ companyId: 5, permissions: ["inventory.read"] }).key, "revoked write/approve rights must invalidate open mutation scopes");
  assert.equal(h.exports.default({ companyId: 5, permissions }).key, h.exports.default({ companyId: 5, permissions: [...permissions].reverse() }).key, "permission order is not a scope change");
  assert.equal(h.exports.default({ companyId: 5, permissions }).key, h.exports.default({ companyId: 5, permissions: [...permissions, "reports.export"] }).key, "unrelated permission updates must not discard a stocktake draft");
});
test("external detail target waits while editing instead of replacing user input", async () => {
  const h = harness(), props = { companyId: 5, permissions };
  h.run("Workspace", props); h.flush(); await tick(); let tree = h.run("Workspace", props); button(tree, "建立整仓盘点").props.onClick(); tree = h.run("Workspace", { ...props, targetId: 99, targetRequestKey: 1 }); h.flush(); await tick(); tree = h.run("Workspace", { ...props, targetId: 99, targetRequestKey: 1 });
  assert.ok(named(tree, "CreateForm")); assert.match(JSON.stringify(tree), /当前输入会保留/); named(tree, "CreateForm").props.onClose(); h.run("Workspace", { ...props, targetId: 99, targetRequestKey: 1 }); h.flush(); await tick(); tree = h.run("Workspace", { ...props, targetId: 99, targetRequestKey: 1 }); assert.ok(named(tree, "Modal")); assert.equal(nodes(tree).some(n => n.type?.name === "CreateForm"), false);
});
test("inventory source action closes the read-only modal before opening the real inventory document", async () => {
  const posted = makeStocktake({ status: "approved", documentId: 701, documentNumber: "ADJ701", countedLineCount: 1, differenceCount: 1 }), calls = [];
  const h = harness(url => url.includes("&id=") ? ok({ stocktake: posted }) : undefined), props = { companyId: 5, permissions, targetId: 8, onOpenInventoryDocument: id => { assert.equal(h.navigations.length, 1); calls.push(id); } };
  h.run("Workspace", props); h.flush(); await tick(); h.run("Workspace", props); h.flush(); await tick(); let tree = h.run("Workspace", props); button(tree, "查看差异库存单").props.onClick(); tree = h.run("Workspace", props); assert.deepEqual(calls, [701]); assert.equal(nodes(tree).some(n => n.type?.name === "Modal"), false);
});
test("detail readers abort stale A/B/A requests and reject mismatched returned identity/version", async () => {
  const pending = [], h = harness((url, init) => new Promise(resolve => pending.push({ url, init, resolve }))), check = h.exports.testing.checkedDetail;
  h.run("useResource", `${endpointForTest()}?companyId=5&id=8`, 0, check); h.flush(); h.run("useResource", `${endpointForTest()}?companyId=5&id=9`, 0, check); h.flush(); h.run("useResource", `${endpointForTest()}?companyId=5&id=8`, 0, check); h.flush();
  pending[2].resolve(ok({ stocktake: makeStocktake({ number: "LATEST" }) })); await tick(); pending[0].resolve(ok({ stocktake: makeStocktake({ number: "STALE" }) })); pending[1].resolve(ok({ stocktake: makeStocktake({ id: 9 }) })); await tick(); const state = h.run("useResource", `${endpointForTest()}?companyId=5&id=8`, 0, check); assert.equal(state.data.stocktake.number, "LATEST"); assert.equal(pending[0].init.signal.aborted, true);
  assert.throws(() => check({ stocktake }, `${endpointForTest()}?id=9`), /不一致/); assert.throws(() => check({ stocktake }, `${endpointForTest()}?id=8&historyRevision=1`), /不一致/); h.unmount();
});
function endpointForTest() { return "/api/inventory/stocktakes"; }
test("history is lazy and both source lines and history selectors are bounded by actual pager handlers", () => {
  const h = harness(), item = makeStocktake({ history: Array.from({ length: 101 }, (_, i) => ({ revision: i + 1, action: "save", reason: "阶段盘点保存", actor: "员工", createdAt: "2026-11-05" })) });
  let tree = h.run("History", { item, companyId: 5 }); assert.equal(nodes(tree).filter(n => n.type === "button").length, 0); find(tree, "details").props.onToggle({ currentTarget: { open: true } }); tree = h.run("History", { item, companyId: 5 }); assert.equal(nodes(tree).filter(n => n.type === "button").length, 20);
  named(tree, "Pager").props.onSize(50); tree = h.run("History", { item, companyId: 5 }); assert.equal(nodes(tree).filter(n => n.type === "button").length, 50); named(tree, "Pager").props.onPage(3); tree = h.run("History", { item, companyId: 5 }); button(tree, "V101").props.onClick(); tree = h.run("History", { item, companyId: 5 }); assert.equal(named(tree, "VersionView").props.revision, 101);
  const r = harness(); let lines = r.run("ReadLines", { lines: Array.from({ length: 500 }, (_, i) => makeLine(i)) }); assert.equal(find(lines, "tbody").props.children[0].length, 20); named(lines, "Pager").props.onSize(100); lines = r.run("ReadLines", { lines: Array.from({ length: 500 }, (_, i) => makeLine(i)) }); assert.equal(find(lines, "tbody").props.children[0].length, 100);
});
test("pager validates jump bounds and its Enter handler never submits the enclosing editor", () => {
  const h = harness(), pages = [], props = { page: 1, size: 20, total: 500, label: "实盘", onPage: p => pages.push(p), onSize() {} };
  let tree = h.run("Pager", props); change(field(tree, "实盘跳转页码"), "26"); tree = h.run("Pager", props); button(tree, "跳转").props.onClick(); assert.equal(pages.length, 0); tree = h.run("Pager", props); change(field(tree, "实盘跳转页码"), "25"); tree = h.run("Pager", props); let prevented = false; field(tree, "实盘跳转页码").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; } }); assert.equal(prevented, true); assert.deepEqual(pages, [25]);
});
test("modal uses shared dirty/busy dismissal guard and retry footer remains operable while payload is frozen", () => {
  const h = harness(); const modal = h.run("Modal", { title: "盘点", busy: true, onClose() {}, children: null }); assert.equal(modal.props.busy, true); assert.ok(nodes(modal).filter(n => n.type === "button").every(n => n.props.disabled === true && "data-dialog-dismiss" in n.props));
  const mutation = { busy: false, uncertain: true, saved: false, closeLocked: true, close() {} }; const footer = h.run("Footer", { mutation, onClose() {}, label: "保存", disabled: true }); assert.equal(button(footer, "取消").props.disabled, true); assert.equal(button(footer, "重试确认").props.disabled, false);
});
