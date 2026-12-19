import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import "../scripts/validation-typescript-loader.mjs";

const { parseWarehouseLocationsReadQuery } = await import("../lib/warehouse-locations-read.ts");
const { normalizeTableColumnLayout, deriveTableColumns, moveTableColumn } = await import("../lib/table-column-layout.ts");

const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const source = await read("app/components/WarehouseLocationsPage.tsx");
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${typeof type === "string" ? type : String(type)}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const field = (tree, label) => nodes(tree).find(node => ["input", "select", "textarea"].includes(node.type) && node.props["aria-label"] === label);
const change = (input, value) => { assert.ok(input); input.props.onChange({ target: { value } }); };
const ok = body => ({ ok: true, status: 200, json: async () => body });
const fail = (status = 403) => ({ ok: false, status, json: async () => ({ error: "请核对权限或字段", fieldErrors: { name: "名称不符合要求" } }) });
function memoryStorage() { const values = new Map(); return { values, get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }; }
const pendingModel = {}, recoverySource = await read("app/components/usePendingOperationRecovery.ts"), customSource = await read("app/components/CustomFieldValuesEditor.tsx");
vm.runInNewContext(compile(await read("lib/pending-operation.ts")), { exports: pendingModel, Date, Error });
const warehouse = { id: 7, code: "WH7", name: "合成仓库", status: "active", selectable: true };
const location = { id: 31, companyId: 5, warehouseId: 7, warehouseCode: "WH7", warehouseName: "合成仓库", warehouseStatus: "active", parentId: null, kind: "zone", code: "ZONE1", name: "合成库区", status: "active", notes: "原资料备注", sortOrder: 0, customValues: { retired: "历史字段保留" }, revision: 3, createdByUserId: 9, updatedByUserId: 9, createdBy: "合成员工", updatedBy: "合成员工", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", path: [{ id: 31, code: "ZONE1", name: "合成库区", kind: "zone" }], effectiveActive: true, directChildCount: 0, hasChildren: false };
const initial = { warehouseId: 7, label: "合成仓库", node: null, warehouse };
const permissions = ["inventory.read", "inventory.write", "inventory.approve"];
const basis = { companyId: 5, basis: "location_master_data_only" };
const emptyFilters = () => ({ q: "", status: "", kind: "", warehouseId: null, parentId: null, includeDescendants: false });
const filtersFor = params => ({ ...emptyFilters(), q: (params.get("q") ?? "").trim(), status: params.get("status") ?? "", kind: params.get("kind") ?? "", warehouseId: params.has("warehouseId") ? Number(params.get("warehouseId")) : null, parentId: params.has("parentId") ? Number(params.get("parentId")) : null, includeDescendants: params.get("includeDescendants") === "1" });
const version = { id: 71, locationId: 31, revision: 3, action: "update", reason: "合成历史修订", actorUserId: 9, actorDisplayName: "合成员工", requestId: "original-request-31", createdAt: "2026-01-01T00:00:00Z", snapshot: location };
function resultFor(body, original = location) {
  const record = body.action === "create" ? { ...location, id: 40, warehouseId: body.warehouseId, revision: 1, status: "active", kind: body.kind } : { ...original, revision: body.revision + 1 };
  if (["create", "update"].includes(body.action)) { for (const key of ["parentId", "code", "name", "notes", "sortOrder"]) record[key] = body[key]; record.customValues = { ...(body.action === "create" ? {} : original.customValues), ...body.customValues }; }
  else record.status = body.action === "archive" ? "archived" : "active";
  record.effectiveActive = record.status === "active"; record.path = [{ id: record.id, code: record.code, name: record.name, kind: record.kind }];
  return { companyId: 5, action: body.action, requestId: body.requestId, actorUserId: 9, location: record, replayed: false };
}
function harness(props = {}, override, component = "LocationMutationForm") {
  const slots = [], effects = [], timers = new Map(), calls = [], navigation = [], definitionCalls = []; let cursor = 0, timerId = 0, unmounted = false, lateSets = 0, definitionRetries = 0;
  const storage = props.storage || memoryStorage(), surface = props.surface || new EventTarget();
  if (!Object.getOwnPropertyDescriptor(surface, "localStorage")) Object.defineProperty(surface, "localStorage", { get: () => storage });
  Object.assign(surface, { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } });
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const at = cursor++; if (!(at in slots)) slots[at] = typeof initial === "function" ? initial() : initial; return [slots[at], next => { if (unmounted) lateSets++; slots[at] = typeof next === "function" ? next(slots[at]) : next; }]; },
    useRef(initial) { const at = cursor++; return slots[at] ??= { current: initial }; },
    useEffect(fn, deps) { const at = cursor++, old = slots[at]; if (!old || !same(old.deps, deps)) effects.push(() => { old?.cleanup?.(); slots[at] = { deps, effect: true, cleanup: fn() }; }); },
    useCallback(fn, deps) { const at = cursor++; if (!slots[at] || !same(slots[at].deps, deps)) slots[at] = { deps, fn }; return slots[at].fn; },
  };
  react.useLayoutEffect = react.useEffect;
  const fetcher = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body });
    if (url.startsWith("/api/warehouse-locations?") && !body) parseWarehouseLocationsReadQuery(new URL(url, "http://localhost").searchParams);
    if (override) { const result = override(url, init, calls); if (result !== undefined) return await result; }
    if (url === "/api/operation-recovery") return ok({ companyId: 5, module: "warehouse_locations", requestId: body.requestId, state: "unresolved", canReadTarget: false });
    if (body) return ok(resultFor(body, props.location ?? location));
    const params = new URL(url, "http://localhost").searchParams, mode = params.get("mode"), filters = filtersFor(params);
    const common = { ...basis, mode, filters, total: 1, page: Number(params.get("page") ?? 1), pageSize: Number(params.get("pageSize") ?? 20) };
    if (mode === "detail") return ok({ ...basis, mode, location: props.detailLocation ?? location });
    if (mode === "history") return ok({ ...common, locationId: 31, currentRevision: 3, rows: [version] });
    if (mode === "warehouses") return ok({ ...common, rows: [warehouse] });
    if (mode === "parents") return ok({ ...common, rows: [{ ...location, selectable: true }], rootAllowed: filters.kind !== "rack" });
    return ok({ ...common, rows: [location] });
  };
  const recovery = {}, custom = {};
  vm.runInNewContext(compile(recoverySource), { exports: recovery, Date, Error, CustomEvent, queueMicrotask, AbortController, AbortSignal, window: surface, fetch: fetcher, require: name => name === "react" ? react : name === "../../lib/pending-operation" ? pendingModel : assert.fail(name) });
  vm.runInNewContext(compile(customSource), { exports: custom, require: name => name === "react" ? react : name === "react/jsx-runtime" ? runtime : name === "./InlineFieldSettings" ? { FieldSetupButton: Symbol("field-setup") } : assert.fail(name) });
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "./WarehouseLocationsPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) }, "./ConfigurableDataTable": { default: Symbol("table") }, "./BusinessFormModal": { default: Symbol("modal") }, "./ModalLayer": { notifyWorkspaceFormSaved(element) { element.saved = (element.saved ?? 0) + 1; }, notifyWorkspaceNavigation() { navigation.push("navigation"); } }, "./usePendingOperationRecovery": recovery, "./PendingOperationRecoveryNotice": { default: Symbol("notice") }, "./CustomFieldValuesEditor": { ...custom, default: Symbol("custom-editor"), useCustomFieldDefinitions(companyId, entityType, enabled = true) { definitionCalls.push({ companyId, entityType, enabled }); return { fields: enabled && props.definitionsReady !== false && !props.definitionsError ? props.fields ?? [] : [], ready: enabled && props.definitionsReady !== false && !props.definitionsError, loading: enabled && props.definitionsReady === false, error: enabled ? props.definitionsError ?? "" : "", retry() { definitionRetries++; } }; } } };
  const exports = {}, currentProps = { companyId: 5, actorId: 9, currentUserId: 9, permissions, action: "create", initial, canWrite: true, canApprove: true, onSaved() {}, onBusy() {}, onClose() {}, locationId: 31, selected: null, onSelect() {}, warehouse, parentId: 0, ...props };
  class MockFormData { constructor(form) { this.fields = form.fields ?? {}; } get(name) { return this.fields[name] ?? null; } getAll(name) { const value = this.get(name); return Array.isArray(value) ? value : value == null ? [] : [value]; } }
  vm.runInNewContext(compile(source) + "\nexports.test={WarehouseLocationsPage,LocationsWorkspace,WarehouseTree,LocationTreeBranch,LocationDetails,LocationSummary,LocationMutationForm,LocationChoice,Pager,checkedLocation,checkedList,checkedDetail,checkedHistory,checkedWarehouses,checkedParents,checkedMutation,RecoveryProbe:props=>require('./usePendingOperationRecovery').usePendingOperationRecovery({userId:props.currentUserId,companyId:props.companyId,module:'warehouse_locations'},{onRecovered:props.onChanged})};", { exports, Date, Intl, Error, AbortController, AbortSignal, URLSearchParams, crypto: webcrypto, FormData: MockFormData, fetch: fetcher, window: surface, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; } });
  return { calls, storage, surface, navigation, definitionCalls, get definitionRetries() { return definitionRetries; }, api: exports.test, modalType: dependencies["./BusinessFormModal"].default, tableType: dependencies["./ConfigurableDataTable"].default, noticeType: dependencies["./PendingOperationRecoveryNotice"].default,
    draw(extra = {}) { Object.assign(currentProps, extra); cursor = 0; return exports.test[component](currentProps); },
    flush() { effects.splice(0).forEach(fn => fn()); const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn()); },
    unmount() { unmounted = true; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }, get lateSets() { return lateSets; },
  };
}
const posts = h => h.calls.filter(call => call.url === "/api/warehouse-locations" && call.body);
const form = tree => find(tree, "form", props => props.noValidate);
const event = (fields = {}) => ({ preventDefault() {}, currentTarget: { fields } });
async function settle(h, rounds = 4) { for (let i = 0; i < rounds; i++) { h.draw(); h.flush(); await tick(); } return h.draw(); }
async function prepare(h, action = "create") { let tree = await settle(h); if (action === "create") { change(field(tree, "位置编码"), "zone-test"); change(field(tree, "位置名称"), "测试库区"); } change(field(tree, "操作原因"), "合成测试资料核对"); tree = h.draw(); h.flush(); return tree; }

for (const action of ["create", "update", "archive", "restore"]) {
  test(`${action}: actual handler submits once, validates exact receipt and awaits parent refresh`, async () => {
    let resolvePost, resolveRefresh, refreshed = 0;
    const original = action === "restore" ? { ...location, status: "archived", effectiveActive: false } : location;
    const h = harness({ action, location: action === "create" ? undefined : original, onSaved() { refreshed++; return new Promise(resolve => { resolveRefresh = resolve; }); } }, (url, init) => url === "/api/warehouse-locations" && init?.method === "POST" ? new Promise(resolve => { resolvePost = resolve; }) : undefined);
    const tree = await prepare(h, action), submit = form(tree).props.onSubmit, e = event(); submit(e); submit(event()); assert.equal(posts(h).length, 1); assert.equal(find(h.draw(), h.modalType).props.busy, true);
    const body = posts(h)[0].body; resolvePost(ok(resultFor(body, original))); await tick(); assert.equal(refreshed, 1); assert.equal(e.currentTarget.saved, 1); assert.equal(find(h.draw(), h.modalType).props.busy, true); submit(event()); assert.equal(posts(h).length, 1); resolveRefresh(); await tick(); assert.equal(find(h.draw(), h.modalType).props.busy, false); assert.equal(h.storage.length, 0); assert.match(words(h.draw()), /已保存/);
  });
}
for (const failure of ["network", "500", "408", "json", "empty", "wrong-actor", "wrong-request", "wrong-version", "wrong-value"]) test(`${failure} then 403 remains sticky with frozen payload and original key`, async () => {
  let attempt = 0, closed = 0;
  const h = harness({ onClose() { closed++; } }, (url, init) => {
    if (url !== "/api/warehouse-locations" || init?.method !== "POST") return;
    if (++attempt === 1) {
      if (failure === "network") throw new Error("lost response");
      if (["500", "408"].includes(failure)) return fail(Number(failure));
      if (failure === "json") return { ok: true, status: 200, json: async () => { throw new Error("json"); } };
      if (failure === "empty") return ok({});
      const result = resultFor(JSON.parse(init.body)); if (failure === "wrong-actor") result.actorUserId = 18; if (failure === "wrong-request") result.requestId = "other-request"; if (failure === "wrong-version") result.location.revision++; if (failure === "wrong-value") { result.location.name = "其它位置"; result.location.path[0].name = "其它位置"; } return ok(result);
    }
    return attempt === 2 ? fail(403) : ok({ ...resultFor(JSON.parse(init.body)), replayed: true });
  });
  let tree = await prepare(h), oldInput = field(tree, "位置名称"); form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); h.flush(); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(find(tree, h.modalType).props.busy, true); find(tree, h.modalType).props.onClose(); change(oldInput, "不能改写"); assert.equal(closed, 0); assert.equal(field(h.draw(), "位置名称").props.value, "测试库区");
  for (let i = 0; i < 2; i++) { form(h.draw()).props.onSubmit(event()); await tick(); h.draw(); h.flush(); }
  assert.equal(posts(h).length, 3); assert.equal(new Set(posts(h).map(call => call.init.body)).size, 1); assert.equal(h.storage.length, 0); assert.match(words(h.draw()), /未重复保存/);
});

test("first definitive rejection keeps inline fields and permits corrected content with a new request key", async () => {
  let attempt = 0; const h = harness({}, (url, init) => url === "/api/warehouse-locations" && init?.method === "POST" && ++attempt === 1 ? fail(400) : undefined);
  form(await prepare(h)).props.onSubmit(event()); await tick(); let tree = h.draw(); h.flush(); assert.equal(find(tree, h.modalType).props.busy, false); assert.match(words(tree), /名称不符合要求/); change(field(tree, "位置名称"), "已修正名称"); tree = h.draw(); h.flush(); form(tree).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 2); assert.notEqual(posts(h)[0].body.requestId, posts(h)[1].body.requestId); assert.equal(posts(h)[1].body.name, "已修正名称");
});
test("required custom field shows inline feedback; valid values persist and archived values remain", async () => {
  const fields = [{ fieldKey: "manager", label: "位置负责人", dataType: "text", required: true, options: [], validation: {} }];
  const h = harness({ action: "update", location, fields }); form(await prepare(h, "update")).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /位置负责人为必填项/);
  form(h.draw()).props.onSubmit(event({ location_custom_manager: "合成负责人" })); await tick(); assert.equal(posts(h)[0].body.customValues.manager, "合成负责人"); assert.equal(Object.hasOwn(posts(h)[0].body.customValues, "retired"), false); assert.equal(resultFor(posts(h)[0].body).location.customValues.retired, "历史字段保留"); assert.match(words(h.draw()), /已保存/);
});
test("missing code/name/reason show inline errors; missing definitions or permission emits no mutation", async () => {
  const h = harness(); form(await settle(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /名称须|编码为|原因须/);
  for (const props of [{ canWrite: false }, { definitionsReady: false }]) { const denied = harness(props); form(await prepare(denied)).props.onSubmit(event()); await tick(); assert.equal(posts(denied).length, 0); }
});
test("save success followed by parent refresh rejection never becomes failed mutation or resubmits", async () => {
  const h = harness({ async onSaved() { throw new Error("refresh failed"); } }); const tree = await prepare(h), submit = form(tree).props.onSubmit; submit(event()); await tick(); assert.match(words(h.draw()), /操作已保存，但关联视图刷新失败/); submit(event()); assert.equal(posts(h).length, 1); assert.equal(h.storage.length, 0);
});
test("unmount ignores late response and retains the durable marker for lookup", async () => {
  let resolve; const h = harness({}, (url, init) => url === "/api/warehouse-locations" && init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined); form(await prepare(h)).props.onSubmit(event()); const body = posts(h)[0].body; h.unmount(); resolve(ok(resultFor(body))); await tick(); assert.equal(h.lateSets, 0); assert.equal(h.storage.length, 1);
});
test("storage failure blocks writing and reload recovery cannot guess the original body", async () => {
  const storage = memoryStorage(); storage.setItem = () => { throw new Error("blocked"); }; const denied = harness({ storage }); form(await prepare(denied)).props.onSubmit(event()); await tick(); assert.equal(posts(denied).length, 0);
  const first = harness({}, (url, init) => { if (url === "/api/warehouse-locations" && init?.method === "POST") throw new Error("lost"); }); form(await prepare(first)).props.onSubmit(event()); await tick(); first.unmount(); const reloaded = harness({ storage: first.storage, surface: first.surface }); form(await prepare(reloaded)).props.onSubmit(event()); await tick(); assert.equal(posts(reloaded).length, 0); assert.equal(find(reloaded.draw(), reloaded.noticeType).props.recovery.pending.length, 1);
});
test("global verified terminal unlocks original form and suppresses an older pending POST", async () => {
  let resolve; const h = harness({}, (url, init) => url === "/api/warehouse-locations" && init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined); const tree = await prepare(h), e = event(); form(tree).props.onSubmit(e); await tick(); const body = posts(h)[0].body;
  const global = harness({ storage: h.storage, surface: h.surface }, (url, init) => url === "/api/operation-recovery" ? ok({ companyId: 5, module: "warehouse_locations", requestId: JSON.parse(init.body).requestId, state: "committed", operationAction: "create", canReadTarget: true, target: { kind: "warehouse_location", id: 40, revision: 1 } }) : undefined, "RecoveryProbe"); await settle(global); await global.draw().lookup(body.requestId); await tick(); assert.equal(e.currentTarget.saved, 1); assert.match(words(h.draw()), /已确认原操作成功/); resolve(ok(resultFor(body))); await tick(); assert.equal(posts(h).length, 1); assert.equal(h.storage.length, 0);
});

test("read permission absence makes no location request and scope changes remount actors/companies", async () => {
  const denied = harness({ permissions: ["inventory.write"] }, undefined, "LocationsWorkspace"); await settle(denied); assert.equal(denied.calls.length, 0); const wrapper = harness({}, undefined, "WarehouseLocationsPage"), original = wrapper.draw(); assert.notEqual(original.key, wrapper.draw({ companyId: 8 }).key); assert.notEqual(original.key, wrapper.draw({ currentUserId: 11 }).key); assert.notEqual(original.key, wrapper.draw({ permissions: ["inventory.read"] }).key);
});
test("list search/pagination builds server filters and immediately hides stale rows", async () => {
  const h = harness({}, undefined, "LocationsWorkspace"); let tree = await settle(h); assert.equal(find(tree, h.tableType).props.rows.length, 1); change(field(tree, "搜索位置"), "ZONE"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows.length, 0); tree = await settle(h); assert.equal(new URL(h.calls.at(-1).url, "http://localhost").searchParams.get("q"), "ZONE");
  const pager = nodes(tree).find(node => node.type === h.api.Pager); pager.props.onSize(100); await settle(h); assert.equal(new URL(h.calls.at(-1).url, "http://localhost").searchParams.get("pageSize"), "100");
});
test("tree only loads opened direct children and each branch exposes complete paging", async () => {
  const h = harness({}, undefined, "WarehouseTree"); let tree = await settle(h); assert.equal(h.calls.length, 1); assert.equal(new URL(h.calls[0].url, "http://localhost").searchParams.get("mode"), "warehouses"); const expand = find(tree, "button", props => props["aria-label"] === "展开仓库合成仓库"); expand.props.onClick(); tree = h.draw(); const branch = nodes(tree).find(node => node.type === h.api.LocationTreeBranch); assert.ok(branch); assert.equal(branch.props.parentId, 0);
  const child = harness({}, undefined, "LocationTreeBranch"); await settle(child); const params = new URL(child.calls[0].url, "http://localhost").searchParams; assert.equal(params.get("mode"), "children"); assert.equal(params.get("warehouseId"), "7"); assert.equal(params.get("parentId"), "0");
});
test("detail history returns immutable version and accepted source callback uses warehouse ID not location ID", async () => {
  let target, closed = 0; const h = harness({ onOpenWarehouseInventory(value) { target = value; return false; }, onClose() { closed++; } }, undefined, "LocationDetails"); let tree = await settle(h, 6); button(tree, "查看所属仓库库存").props.onClick(); assert.equal(target.warehouseId, 7); assert.equal(closed, 0); assert.equal(h.navigation.length, 0);
  tree = h.draw({ onOpenWarehouseInventory(value) { target = value; return true; } }); h.flush(); button(tree, "查看所属仓库库存").props.onClick(); assert.equal(closed, 1); assert.equal(h.navigation.length, 1);
  const table = find(tree, h.tableType); table.props.columns.find(column => column.key === "view").render(version).props.onClick(); tree = h.draw(); assert.match(words(tree), /不可变历史快照/); assert.equal(nodes(tree).some(node => node.type === "button" && words(node.props.children) === "编辑档案"), false);
});
test("stale detail source handlers are inert after company change or unmount", async () => {
  let opened = 0; const h = harness({ onOpenWarehouseInventory() { opened++; } }, undefined, "LocationDetails"); const tree = await settle(h, 6), click = button(tree, "查看所属仓库库存").props.onClick; h.draw({ companyId: 8 }); h.flush(); click(); assert.equal(opened, 0); h.unmount(); click(); assert.equal(opened, 0);
});
test("new detail target cannot erase an open draft", async () => {
  const h = harness({}, undefined, "LocationsWorkspace"); let tree = await settle(h); button(tree, "新增位置").props.onClick(); h.draw(); h.flush(); h.draw({ targetId: 31, targetRequestKey: "new" }); h.flush(); tree = h.draw(); assert.match(words(tree), /已保留输入/); assert.ok(nodes(tree).some(node => node.type === h.api.LocationMutationForm));
});

test("response identity validators reject other company, duplicate/page drift and wrong historical snapshot", () => {
  const h = harness(), filters = emptyFilters(), listing = { ...basis, mode: "list", rows: [location], total: 1, page: 1, pageSize: 20, filters };
  assert.throws(() => h.api.checkedList({ ...listing, companyId: 8 }, 5, "list", filters, 1, 20));
  assert.throws(() => h.api.checkedList({ ...listing, rows: [location, location], total: 2 }, 5, "list", filters, 1, 20));
  assert.throws(() => h.api.checkedList({ ...listing, page: 2 }, 5, "list", filters, 1, 20));
  assert.throws(() => h.api.checkedHistory({ ...listing, mode: "history", locationId: 31, currentRevision: 3, rows: [{ ...version, snapshot: { ...location, id: 99 } }] }, 5, 31, 1, 20));
});

test("server-filtered descendants never widen into the selected node or another warehouse", () => {
  const h = harness(), rack = { ...location, id: 32, parentId: 31, kind: "rack", code: "R1", name: "货架一", path: [...location.path, { id: 32, code: "R1", name: "货架一", kind: "rack" }] }, filters = { ...emptyFilters(), warehouseId: 7, parentId: 31, includeDescendants: true };
  const response = { ...basis, mode: "list", rows: [rack], total: 1, page: 1, pageSize: 20, filters };
  assert.equal(h.api.checkedList(response, 5, "list", filters, 1, 20).rows[0].id, 32);
  assert.throws(() => h.api.checkedList({ ...response, rows: [location] }, 5, "list", filters, 1, 20));
  assert.throws(() => h.api.checkedList({ ...response, rows: [{ ...rack, warehouseId: 8 }] }, 5, "list", filters, 1, 20));
});
test("tree and history pagination reaches records beyond first 20 without fabricating totals", async () => {
  const rows = Array.from({ length: 21 }, (_, index) => ({ ...warehouse, id: index + 1, code: `WH${index + 1}`, name: `合成仓${index + 1}` }));
  const h = harness({}, url => { const params = new URL(url, "http://localhost").searchParams; if (params.get("mode") !== "warehouses") return; const page = Number(params.get("page")); return ok({ ...basis, mode: "warehouses", filters: filtersFor(params), page, pageSize: 20, total: 21, rows: rows.slice((page - 1) * 20, page * 20) }); }, "WarehouseTree");
  let tree = await settle(h); assert.match(words(tree), /合成仓20/); assert.doesNotMatch(words(tree), /合成仓21/); const pager = nodes(tree).find(node => node.props?.total === 21); pager.props.onPage(2); tree = await settle(h); assert.match(words(tree), /合成仓21/); assert.doesNotMatch(words(tree), /合成仓20/);
  const versions = Array.from({ length: 21 }, (_, index) => ({ ...version, id: index + 1, revision: 21 - index, snapshot: { ...location, revision: 21 - index } }));
  const history = harness({ detailLocation: { ...location, revision: 21 } }, url => { const params = new URL(url, "http://localhost").searchParams; if (params.get("mode") !== "history") return; const page = Number(params.get("page")); return ok({ ...basis, mode: "history", locationId: 31, currentRevision: 21, filters: emptyFilters(), page, pageSize: 20, total: 21, rows: versions.slice((page - 1) * 20, page * 20) }); }, "LocationDetails");
  tree = await settle(history, 6); assert.equal(find(tree, history.tableType).props.rows.length, 20); nodes(tree).find(node => node.type === history.api.Pager).props.onPage(2); tree = await settle(history); assert.equal(find(tree, history.tableType).props.rows[0].revision, 1);
});
test("arbitrary pager jumps and candidate Enter search never submit the outer edit form", async () => {
  let page; const h = harness({ page: 1, pageSize: 20, total: 401, onPage: value => { page = value; } }, undefined, "Pager"); let tree = h.draw(); change(field(tree, "跳转页码"), "21"); tree = h.draw(); button(tree, "跳转").props.onClick(); assert.equal(page, 21);
  const picker = harness({ mode: "warehouses", onWarehouse() {}, onParent() {}, onCancel() {} }, undefined, "LocationChoice"); tree = await settle(picker); change(field(tree, "搜索候选"), "WH%_"); tree = picker.draw(); let prevented = false, stopped = false; field(tree, "搜索候选").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } }); await settle(picker); assert.equal(prevented && stopped, true); assert.equal(posts(picker).length, 0); assert.equal(new URL(picker.calls.at(-1).url, "http://localhost").searchParams.get("q"), "WH%_");
});
test("parent choice allows bin root, retains selected off-page reference, and rejects disabled candidates", async () => {
  let parent = "untouched"; const archived = { ...location, status: "archived", effectiveActive: false, selectable: false };
  const picker = harness({ mode: "parents", kind: "bin", warehouseId: 7, onParent: value => { parent = value; }, onWarehouse() {}, onCancel() {} }, url => { const params = new URL(url, "http://localhost").searchParams; return ok({ ...basis, mode: "parents", filters: filtersFor(params), page: 1, pageSize: 20, total: 1, rows: [archived], rootAllowed: true }); }, "LocationChoice");
  let tree = await settle(picker); const table = find(tree, picker.tableType), choose = table.props.columns.find(col => col.key === "choose").render(archived); assert.equal(choose.props.disabled, true); choose.props.onClick(); assert.equal(parent, "untouched"); button(tree, "使用仓库根层级").props.onClick(); assert.equal(parent, null);
  const rack = { ...location, id: 500, parentId: 499, kind: "rack", code: "R-OFFPAGE", name: "旧货架", path: [{ id: 499, kind: "zone", code: "OLD", name: "第一页之外的原库区" }, { id: 500, kind: "rack", code: "R-OFFPAGE", name: "旧货架" }] };
  const edit = harness({ action: "update", location: rack }); tree = await settle(edit); assert.equal(field(tree, "上级位置").props.value, "第一页之外的原库区"); assert.equal(field(tree, "位置类型").props.disabled, true);
});
test("late old list response cannot replace a newer search and readonly handlers are invalidated", async () => {
  let resolveOld; const h = harness({}, url => { const params = new URL(url, "http://localhost").searchParams; if (params.get("mode") === "list" && !params.get("q")) return new Promise(resolve => { resolveOld = resolve; }); }, "LocationsWorkspace");
  let tree = h.draw(); h.flush(); change(field(tree, "搜索位置"), "NEW"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); tree = await settle(h); assert.equal(find(tree, h.tableType).props.rows.length, 1);
  const table = find(tree, h.tableType), oldClick = table.props.columns.find(column => column.key === "code").render(location).props.onClick;
  resolveOld(ok({ ...basis, mode: "list", rows: [{ ...location, id: 99, path: [{ id: 99, code: location.code, name: location.name, kind: location.kind }] }], total: 1, page: 1, pageSize: 20, filters: emptyFilters() })); await tick(); tree = h.draw(); assert.equal(find(tree, h.tableType).props.rows[0].id, 31);
  change(field(tree, "搜索位置"), "NEXT"); tree = h.draw(); find(tree, "form").props.onSubmit({ preventDefault() {} }); h.draw(); h.flush(); oldClick(); assert.equal(nodes(h.draw()).some(node => node.type === h.api.LocationDetails), false); h.unmount(); await tick(); assert.equal(h.lateSets, 0);
});
test("read-only detail hides mutations, archive approval is distinct from write permission", async () => {
  const readonly = harness({ canWrite: false, canApprove: false }, undefined, "LocationDetails"); let tree = await settle(readonly, 6); assert.ok(!words(tree).includes("编辑档案")); assert.ok(!words(tree).includes("停用位置"));
  const writer = harness({ canWrite: true, canApprove: false }, undefined, "LocationDetails"); tree = await settle(writer, 6); assert.ok(words(tree).includes("编辑档案")); assert.ok(!words(tree).includes("停用位置"));
});

test("list and immutable history display UTC timestamps in explicit Beijing time", async () => {
  const value = "2026-01-01T20:04:05Z";
  const list = harness({}, undefined, "LocationsWorkspace"), listTree = await settle(list);
  const column = find(listTree, list.tableType).props.columns.find(item => item.key === "updatedAt");
  assert.match(column.label, /北京时间/);
  assert.equal(column.render({ ...location, updatedAt: value }), "2026/1/2 04:04:05");
  const detail = harness({}, undefined, "LocationDetails"), detailTree = await settle(detail, 6);
  const historyColumn = find(detailTree, detail.tableType).props.columns.find(item => item.key === "time");
  assert.match(historyColumn.label, /北京时间/);
  assert.equal(historyColumn.render({ ...version, createdAt: value }), "2026/1/2 04:04:05");
  list.unmount(); detail.unmount();
});

test("active custom definitions become real configurable columns with stable keys and exact values", async () => {
  const fields = [{ fieldKey: "storage_note", label: "位置存放提示", dataType: "text", required: false, options: [], validation: {} }];
  const h = harness({ fields }, undefined, "LocationsWorkspace"), tree = await settle(h);
  const table = find(tree, h.tableType), column = table.props.columns.find(item => item.key === "custom:storage_note");
  assert.equal(table.props.tableId, "warehouse-locations.list"); assert.equal(column.label, "位置存放提示");
  assert.deepEqual(h.definitionCalls.at(-1), { companyId: 5, entityType: "warehouse_location", enabled: true });
  for (const [value, expected] of [[undefined, "—"], [null, "—"], ["", "—"], [[], "—"], [0, "0"], [false, "否"], [true, "是"], [["干燥", "常温"], "干燥、常温"], ["不靠墙", "不靠墙"], ["2026-11-06", "2026-11-06"]]) {
    assert.equal(column.render({ ...location, customValues: { storage_note: value } }), expected);
  }
  const layout = normalizeTableColumnLayout({ version: 1, order: [column.key, "code"], hidden: [], frozen: [column.key], widths: { [column.key]: 285 } }, table.props.columns);
  const derived = deriveTableColumns(table.props.columns, layout, 1100);
  assert.equal(derived.columns[0].key, column.key); assert.equal(derived.layout.widths[column.key], 285); assert.ok(derived.frozen.includes(column.key));
  const hidden = deriveTableColumns(table.props.columns, { ...layout, hidden: [column.key] }, 1100);
  assert.ok(!hidden.columns.some(item => item.key === column.key));
  assert.equal(moveTableColumn(layout, column.key, 1).order[1], column.key);
  fields[0].label = "位置保管要求";
  const renamed = find(h.draw(), h.tableType).props.columns;
  assert.equal(renamed.find(item => item.key === column.key).label, "位置保管要求");
  assert.equal(normalizeTableColumnLayout(layout, renamed).widths[column.key], 285, "renaming does not lose saved display preferences");
  h.unmount();
});

test("custom-column definition loading, retry and permission are separate from readable master records", async () => {
  const props = { definitionsReady: false, fields: [{ fieldKey: "note", label: "位置提示", dataType: "text", options: [], validation: {} }] };
  const h = harness(props, undefined, "LocationsWorkspace"); let tree = await settle(h);
  assert.match(words(tree), /正在加载自定义列/); assert.equal(find(tree, h.tableType).props.rows.length, 1);
  assert.ok(!find(tree, h.tableType).props.columns.some(item => item.key === "custom:note"));
  props.definitionsReady = true; tree = h.draw(); assert.ok(find(tree, h.tableType).props.columns.some(item => item.key === "custom:note"));
  button(tree, "刷新").props.onClick(); assert.equal(h.definitionRetries, 1);
  props.definitionsError = "网络暂不可用"; tree = h.draw(); assert.match(words(tree), /自定义列加载失败：网络暂不可用/);
  button(tree, "重新加载自定义列").props.onClick(); assert.equal(h.definitionRetries, 2);
  const denied = harness({ permissions: [] }, undefined, "LocationsWorkspace"); await settle(denied);
  assert.ok(denied.definitionCalls.every(call => call.enabled === false)); assert.equal(denied.calls.length, 0);
  h.unmount(); denied.unmount();
});

test("archiving a custom definition hides only its list column and preserves immutable snapshot values", async () => {
  const fields = [{ fieldKey: "storage_note", label: "位置存放提示", dataType: "text", options: [], validation: {} }];
  const snapshot = { ...location, customValues: Object.freeze({ storage_note: "历史存放依据", removed_field: "保留的旧字段值" }) };
  const h = harness({ fields }, undefined, "LocationsWorkspace"); await settle(h);
  const summary = harness({ fields, location: snapshot }, undefined, "LocationSummary");
  assert.match(words(summary.draw()), /位置存放提示历史存放依据/); assert.match(words(summary.draw()), /removed_field保留的旧字段值/);
  fields.splice(0, fields.length);
  assert.ok(!find(h.draw(), h.tableType).props.columns.some(item => item.key === "custom:storage_note"));
  assert.match(words(summary.draw()), /storage_note历史存放依据/);
  assert.equal(snapshot.customValues.storage_note, "历史存放依据"); assert.equal(posts(h).length, 0);
  h.unmount(); summary.unmount();
});

test("warehouse-location stylesheet uses a compact two-column master-only workspace and contained modal", async () => {
  const css = await read("app/components/WarehouseLocationsPage.module.css");
  assert.match(css, /grid-template-columns:\s*minmax\(185px, 235px\) minmax\(0, 1fr\)/);
  assert.match(css, /max-height: calc\(100dvh - 40px\)/);
  assert.doesNotMatch(source, /window\.confirm\(/);
});
