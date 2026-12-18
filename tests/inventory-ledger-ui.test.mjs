import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/InventoryLedgerTable.tsx", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {}, types = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/inventory-document-types.ts", import.meta.url), "utf8")), { exports: types });
const row = { id: 701, warehouseId: 3, warehouseCode: "W3", warehouseName: "一号仓", productId: 8, productCode: "P8", productName: "原料", unit: "件", batchNumber: "LOT%_\\", documentId: 901, documentNumber: "ADJ-901", businessDate: "2015-01-02", movementType: "adjustment", quantityDelta: "999999999999.999999", unitCost: "0.000001", costDelta: "999999.999999999999", quantityOnHand: "999999999999.999999", quantityReserved: "0.000001", availableQuantity: "999999999999.999998", averageCost: "0.000001", stockCost: "999999.999999999999", createdAt: "2026-11-06T02:03:04Z", updatedAt: "2026-11-06T02:03:04Z" };
const listing = (overrides = {}) => ({ mode: "movements", rows: [row], total: 321, page: 1, pageSize: 20, totalPages: 17, warehouses: [{ id: 3, code: "W3", name: "一号仓", status: "archived" }], ...overrides });
const ok = data => ({ ok: true, status: 200, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const found = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(found, `missing ${String(type)}`); return found; };
const field = (tree, label) => nodes(tree).find(node => node.props?.["aria-label"] === label);
const button = (tree, label) => find(tree, "button", p => words(p.children) === label);
const change = (node, value) => node.props.onChange({ target: { value } });
function harness(override) {
  let cursor = 0; const slots = [], pending = [], calls = [], exports = {}, tableType = Symbol("ConfigurableDataTable");
  const react = { ...React,
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useEffect(effect, deps) { const index = cursor++, prev = slots[index]; if (!prev || deps.some((value, n) => value !== prev.deps?.[n])) pending.push(() => { prev?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/inventory-document-types": types, "./ConfigurableDataTable": { default: tableType }, "./InventoryDocumentsPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) } };
  vm.runInNewContext(compile(source) + "\nexports.testing={Ledger,time};", { exports, Date, Intl, Error, AbortController, URLSearchParams,
    fetch: async (url, init) => { calls.push({ url, init }); if (override) return await override(url, init, calls); const params = new URL(url, "http://local").searchParams, pageSize = Number(params.get("pageSize")); return ok(listing({ mode: params.get("mode"), page: Number(params.get("page")), pageSize, totalPages: Math.ceil(321 / pageSize) })); },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { calls, exports, tableType, draw(extra = {}) { cursor = 0; return exports.testing.Ledger({ companyId: 5, mode: "movements", refreshToken: 0, ...extra }); }, flush() { pending.splice(0).forEach(fn => fn()); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
async function mount(h, props = {}) { h.draw(props); h.flush(); await tick(); return h.draw(props); }

test("external warehouse targets clear unrelated filters and page, and same target can be requested again", async () => {
  const h = harness(); let props = { targetWarehouseId: 3, targetRequestKey: 1 }, tree = await mount(h, props);
  assert.equal(new URL(h.calls.at(-1).url, "http://local").searchParams.get("warehouseId"), "3");
  change(field(tree, "库存关键词"), "不相关商品"); tree = h.draw(props);
  change(field(tree, "库存批次"), "OLD"); tree = h.draw(props);
  find(tree, "form").props.onSubmit({ preventDefault() {} }); h.draw(props); h.flush(); await tick(); tree = h.draw(props);
  field(tree, "库存下一页").props.onClick(); h.draw(props); h.flush(); await tick();
  props = { targetWarehouseId: 9, targetRequestKey: 2 }; h.draw(props); h.flush(); tree = h.draw(props); h.flush(); await tick(); tree = h.draw(props);
  const q = new URL(h.calls.at(-1).url, "http://local").searchParams;
  for (const [key, value] of [["warehouseId", "9"], ["page", "1"], ["q", ""], ["batch", ""], ["dateFrom", ""], ["dateTo", ""], ["type", ""], ["stockState", "all"]]) assert.equal(q.get(key), value, key);
  assert.equal(field(tree, "库存关键词").props.value, ""); assert.equal(field(tree, "库存跳转页码").props.value, "1");
  change(field(tree, "库存关键词"), "第二次查询"); tree = h.draw(props); find(tree, "form").props.onSubmit({ preventDefault() {} }); h.draw(props); h.flush(); await tick();
  props = { ...props, targetRequestKey: 3 }; h.draw(props); h.flush(); h.draw(props); h.flush(); await tick(); tree = h.draw(props);
  assert.equal(new URL(h.calls.at(-1).url, "http://local").searchParams.get("q"), "");
  const count = h.calls.length; h.draw(props); h.flush(); await tick(); assert.equal(h.calls.length, count);
});

test("ledger applies literal search/batch/date filters only on submit and resets page", async () => {
  const h = harness(); let tree = await mount(h);
  const initial = h.calls.length;
  for (const [label, value] of [["库存关键词", "  P%_\\  "], ["库存批次", "LOT%_\\"], ["库存仓库", "3"], ["库存开始日期", "2015-01-01"], ["库存结束日期", "2026-01-01"], ["库存流水类型", "adjustment"]]) { change(field(tree, label), value); tree = h.draw(); }
  h.flush(); await tick(); assert.equal(h.calls.length, initial);
  find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows.length, 0); h.flush(); await tick(); tree = h.draw();
  const query = new URL(h.calls.at(-1).url, "http://local").searchParams;
  assert.equal(query.get("q"), "P%_\\"); assert.equal(query.get("batch"), "LOT%_\\"); assert.equal(query.get("warehouseId"), "3"); assert.equal(query.get("dateFrom"), "2015-01-01"); assert.equal(query.get("dateTo"), "2026-01-01"); assert.equal(query.get("page"), "1");
  assert.equal(h.calls.at(-1).init.credentials, "same-origin"); assert.equal(h.calls.at(-1).init.cache, "no-store"); assert.match(words(tree), /共 321 条/); assert.match(words(tree), /已停用/);
});
test("next/previous, 20-50-100 page sizes and arbitrary page jump call actual server pages", async () => {
  const h = harness(); let tree = await mount(h);
  field(tree, "库存下一页").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw(); assert.match(h.calls.at(-1).url, /page=2&/);
  field(tree, "库存上一页").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw(); assert.match(h.calls.at(-1).url, /page=1&/);
  change(field(tree, "库存跳转页码"), "17"); tree = h.draw(); button(tree, "跳转").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw(); assert.match(h.calls.at(-1).url, /page=17&/); assert.equal(field(tree, "库存下一页").props.disabled, true);
  change(field(tree, "库存跳转页码"), "18"); tree = h.draw(); const calls = h.calls.length; button(tree, "跳转").props.onClick(); tree = h.draw(); h.flush(); assert.equal(h.calls.length, calls); assert.match(words(tree), /1 到 17/);
  for (const size of ["50", "100", "20"]) { change(field(tree, "库存每页条数"), size); h.draw(); h.flush(); await tick(); tree = h.draw(); const q = new URL(h.calls.at(-1).url, "http://local").searchParams; assert.equal(q.get("pageSize"), size); assert.equal(q.get("page"), "1"); }
});
test("invalid dates are inline and do not issue a request; reset clears filters", async () => {
  const h = harness(); let tree = await mount(h), calls = h.calls.length;
  change(field(tree, "库存开始日期"), "2026-02-30"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = h.draw(); assert.match(words(tree), /有效业务日期/); assert.equal(h.calls.length, calls);
  change(field(tree, "库存开始日期"), "2026-01-02"); tree = h.draw(); change(field(tree, "库存结束日期"), "2026-01-01"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = h.draw(); assert.match(words(tree), /开始日期不能晚于结束日期/);
  button(tree, "重置").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw(); assert.equal(field(tree, "库存开始日期").props.value, ""); assert.doesNotMatch(words(tree), /开始日期不能/); assert.equal(h.calls.length, calls + 1);
});
test("refreshToken refetches current applied filters/page while retaining unfinished filter text", async () => {
  const h = harness(); let tree = await mount(h);
  change(field(tree, "库存关键词"), "已应用查询"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); h.draw(); h.flush(); await tick(); tree = h.draw();
  field(tree, "库存下一页").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw();
  change(field(tree, "库存关键词"), "未提交的新查询"); tree = h.draw({ refreshToken: 1 }); assert.equal(find(tree, h.tableType).props.rows.length, 0); h.flush(); await tick(); tree = h.draw({ refreshToken: 1 });
  const query = new URL(h.calls.at(-1).url, "http://local").searchParams; assert.equal(query.get("q"), "已应用查询"); assert.equal(query.get("page"), "2"); assert.equal(field(tree, "库存关键词").props.value, "未提交的新查询");
});
test("server clamps a now-empty last page and UI converges on that page without an infinite request loop", async () => {
  let empty = false; const h = harness(async url => { const q = new URL(url, "http://local").searchParams; return ok(empty ? listing({ rows: [], page: 1, total: 0, totalPages: 1 }) : listing({ page: Number(q.get("page")) })); });
  let tree = await mount(h); change(field(tree, "库存跳转页码"), "17"); tree = h.draw(); button(tree, "跳转").props.onClick(); empty = true; h.draw(); h.flush(); await tick();
  tree = h.draw(); h.flush(); await tick(); tree = h.draw(); const count = h.calls.length; h.flush(); await tick(); tree = h.draw();
  assert.equal(count, 3); assert.equal(h.calls.length, count); assert.match(words(tree), /共 0 条/); assert.equal(field(tree, "库存跳转页码").props.value, "1"); assert.equal(field(tree, "库存上一页").props.disabled, true); assert.equal(field(tree, "库存下一页").props.disabled, true);
});
test("old requests cannot replace new filters, including ABA query changes and unmount", async () => {
  const pending = []; const h = harness((url, init) => new Promise(resolve => pending.push({ url, init, resolve })));
  let tree = h.draw(); h.flush();
  for (const text of ["new", ""]) { change(field(tree, "库存关键词"), text); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = h.draw(); h.flush(); }
  assert.equal(pending.length, 3); assert.equal(pending[0].init.signal.aborted, true); assert.equal(pending[1].init.signal.aborted, true);
  pending[2].resolve(ok(listing({ rows: [{ ...row, documentNumber: "LATEST" }] }))); await tick(); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows[0].documentNumber, "LATEST");
  pending[0].resolve(ok(listing({ rows: [{ ...row, documentNumber: "STALE" }] }))); pending[1].resolve(ok(listing({ rows: [] }))); await tick(); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows[0].documentNumber, "LATEST");
  button(tree, "刷新").props.onClick(); h.draw(); h.flush(); const last = pending.at(-1); h.unmount(); assert.equal(last.init.signal.aborted, true); last.resolve(ok(listing())); await tick();
  assert.notEqual(h.exports.default({ companyId: 1, mode: "balances" }).key, h.exports.default({ companyId: 2, mode: "balances" }).key); assert.notEqual(h.exports.default({ companyId: 1, mode: "balances" }).key, h.exports.default({ companyId: 1, mode: "movements" }).key);
});
for (const kind of ["network", "permission", "bad-json", "null", "bad-page", "wrong-mode"]) test(`ledger ${kind} failure does not display old rows as current`, async () => {
  let fail = false; const h = harness(async () => { if (!fail) return ok(listing()); if (kind === "network") throw new Error("网络中断"); if (kind === "permission") return { ok: false, status: 403, json: async () => ({ error: "没有权限" }) }; if (kind === "bad-json") return { ok: true, json: async () => { throw new Error("invalid json"); } }; return ok(kind === "null" ? null : kind === "bad-page" ? listing({ page: 0 }) : listing({ mode: "balances" })); });
  let tree = await mount(h); fail = true; button(tree, "刷新").props.onClick(); h.draw(); h.flush(); await tick(); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows.length, 0); assert.equal(find(tree, h.tableType).props.loading, false); assert.ok(nodes(tree).some(node => node.props?.role === "alert")); assert.match(words(tree), /查询失败/); assert.equal(field(tree, "库存下一页").props.disabled, true);
});
test("balances expose current state only, configurable identity stays visible and exact values never become floats", async () => {
  const h = harness(); const tree = await mount(h, { mode: "balances" }); const table = find(tree, h.tableType);
  assert.equal(table.props.tableId, "inventory.balances"); assert.equal(field(tree, "库存开始日期"), undefined); assert.ok(field(tree, "库存数量状态")); assert.match(words(tree), /当前余额，非历史余额/);
  assert.ok(table.props.columns.some(c => c.requiredVisible && ["productCode", "productName"].includes(c.key)));
  for (const [key, expected] of [["quantity", row.quantityOnHand], ["reserved", row.quantityReserved], ["available", row.availableQuantity], ["averageCost", row.averageCost], ["stockCost", row.stockCost]]) assert.equal(table.props.columns.find(c => c.key === key).render(row), expected);
});
test("movement source action opens documentId, never movement id, and fixed identity column remains configurable", async () => {
  const opened = [], h = harness(), tree = await mount(h, { onOpenInventoryDocument: id => opened.push(id) }), table = find(tree, h.tableType);
  assert.equal(table.props.tableId, "inventory.movements"); const col = table.props.columns.find(c => c.key === "document"); assert.equal(col.requiredVisible, true); find(col.render(row), "button").props.onClick(); assert.deepEqual(opened, [901]);
  assert.equal(h.exports.inventoryLedgerColumns("movements").find(c => c.key === "document").render(row), "ADJ-901");
  assert.equal(h.exports.testing.time("2026-11-06T02:03:04Z"), "2026/11/06 10:03:04");
});
