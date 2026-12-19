import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/CrmPage.tsx", import.meta.url), "utf8");
const agendaSource = await readFile(new URL("../app/components/CrmAgenda.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const business = {}, inputs = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: business, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/crm-input.ts", import.meta.url), "utf8")), { exports: inputs, Date, require: () => business });

function hooks(fetch = async () => { throw new Error("unexpected fetch"); }) {
  let cursor = 0;
  const slots = [], pending = [], timers = new Map(); let timerId = 0;
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback(fn) { return fn; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": business, "../../lib/crm-input": inputs,
    "./CrmPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
    "./CustomFieldValuesEditor": { default: Symbol("custom fields"), useCustomFieldDefinitions: (companyId,entityType) => ({companyId,entityType, fields:[], ready:true }) },
    "./CustomerInbox": { default: Symbol("customer inbox") },
    "./ConfigurableDataTable": { default: Symbol("configurable table") },
    "./CustomerInbox": { default: Symbol("customer inbox") },
    "./GuardedModalLayer": { default: Symbol("guarded modal"), notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents ?? 0) + 1; } },
  };
  const exports = {};
  const agenda = {};
  dependencies["./CrmAgenda.module.css"] = dependencies["./CrmPage.module.css"];
  vm.runInNewContext(compile(agendaSource), { exports: agenda, require: name => dependencies[name] });
  dependencies["./CrmAgenda"] = agenda;
  vm.runInNewContext(compile(source) + "\nexports.testing={RecordForm,ActionForm,useCrmMutation};", {
    exports, Date, Error, Intl, URLSearchParams, AbortController, crypto: webcrypto, fetch,
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, confirm: () => false }, clearTimeout: id => timers.delete(id), document: { querySelector: () => null },
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { loaded: exports, Agenda: agenda.default, slots, run(Component, ...props) { cursor = 0; return Component(...props); }, flushEffects() { pending.splice(0).forEach(fn => fn()); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failure = (status = 400, error = "请核对字段") => ({ ok: false, status, json: async () => ({ error }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${typeof type === "string" ? type : type.name}`); return node; };
const words = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const event = () => ({ preventDefault() {}, currentTarget: {} });
const options = { customers: [{ id: 4, name: "测试客户" }], owners: [{ id: 7, name: "操作员" }], contacts: [], opportunities: [] };
const row = { id: 12, revision: 3, customerId: 4, customerName: "测试客户", ownerUserId: 7, ownerName: "操作员", status: "active", name: "联系人", title: "跟进商机", stage: "new", kind: "task", taskStatus: "open", subject: "联系客户", dueDate: "2026-11-01", nextFollowUpDate: "2026-11-01" };
const detail = { entity: "opportunity", record: row, activities: [], versions: [] };
const payload = { companyId: 5, entity: "contact", action: "create", customerId: 4, name: "联系人" };

test("CRM same-frame duplicate submit is synchronously blocked and successful form cannot post again", async () => {
  const calls = []; let resolve, saved = 0;
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const onSaved = () => { saved++; }, errors = [], form = {};
  let mutation = h.run(h.loaded.testing.useCrmMutation, onSaved, message => errors.push(message)); h.flushEffects();
  const first = mutation.submit(payload, form); const second = mutation.submit(payload, form);
  assert.equal(calls.length, 1); assert.match(calls[0].requestId, /^[\w-]{8,120}$/);
  mutation = h.run(h.loaded.testing.useCrmMutation, onSaved, message => errors.push(message)); assert.equal(mutation.saving, true);
  resolve(ok(detail)); await Promise.all([first, second]);
  mutation = h.run(h.loaded.testing.useCrmMutation, onSaved, message => errors.push(message));
  assert.equal(mutation.saving, false); assert.equal(mutation.committed, true); assert.equal(saved, 1); assert.equal(form.savedEvents, 1);
  await mutation.submit(payload, form); assert.equal(calls.length, 1);
});

test("CRM definite validation failures retain request identity until payload changes", async () => {
  const calls = [], errors = []; const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return failure(); });
  const draw = () => h.run(h.loaded.testing.useCrmMutation, () => assert.fail("must not save"), text => errors.push(text));
  await draw().submit(payload, {}); await draw().submit({ ...payload }, {}); await draw().submit({ ...payload, name: "修正联系人" }, {});
  assert.equal(calls[0].requestId, calls[1].requestId); assert.notEqual(calls[1].requestId, calls[2].requestId);
  assert.equal(draw().uncertain, false); assert.equal(draw().saving, false); assert.ok(errors.includes("请核对字段"));
});

for (const outcome of ["network", "server", "malformed"]) test(`CRM ${outcome} uncertainty replays the original payload and id instead of making another create`, async () => {
  const calls = [], errors = []; let saved = 0;
  const h = hooks(async (_url, init) => {
    calls.push(JSON.parse(init.body));
    if (calls.length > 1) return ok(detail);
    if (outcome === "network") throw new Error("connection reset");
    if (outcome === "malformed") return ok({});
    return failure(503, "服务暂不可用");
  });
  const draw = () => h.run(h.loaded.testing.useCrmMutation, () => { saved++; }, text => errors.push(text));
  await draw().submit(payload, {}); assert.equal(draw().uncertain, true); assert.match(errors.at(-1), /原请求核对/);
  await draw().submit({ ...payload, name: "不应发送的新内容" }, {});
  assert.deepEqual(calls[0], calls[1]); assert.equal(saved, 1); assert.equal(draw().uncertain, false);
});

test("CRM late mutation result cannot reopen details or emit clean events after unmount/company change", async () => {
  let resolve, saved = 0; const form = {};
  const h = hooks(() => new Promise(done => { resolve = done; }));
  const mutation = h.run(h.loaded.testing.useCrmMutation, () => { saved++; }, () => {}); h.flushEffects();
  const pending = mutation.submit(payload, form); h.unmount(); resolve(ok(detail)); await pending;
  assert.equal(saved, 0); assert.equal(form.savedEvents, undefined);
});

test("CRM post-save callback failure is reported as a display failure, never a failed write or new retry", async () => {
  let count = 0; const errors = []; const h = hooks(async () => { count++; return ok(detail); });
  const draw = () => h.run(h.loaded.testing.useCrmMutation, () => { throw new Error("显示刷新失败"); }, text => errors.push(text));
  await draw().submit(payload, {}); assert.match(errors.at(-1), /已保存成功.*无需重复提交/);
  await draw().submit(payload, {}); assert.equal(count, 1); assert.equal(draw().committed, true);
});

for (const action of ["progress", "complete", "archive", "restore", "cancel"]) test(`CRM ${action} locks the whole fieldset while pending and preserves values on a rejected request`, async () => {
  const calls = []; let resolve;
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const props = { companyId: 5, detail, action, canCorrect: true, onClose() {}, onSaved() { assert.fail("400 must preserve form"); } };
  const draw = () => h.run(h.loaded.testing.ActionForm, props);
  let tree = draw(); const reason = nodes(tree).filter(n => n.type === "textarea").at(-1); reason.props.onChange({ target: { value: "已与客户确认" } });
  tree = draw(); const pending = find(tree, "form").props.onSubmit(event());
  assert.equal(find(draw(), "fieldset").props.disabled, true); assert.equal(calls[0].action, action); assert.equal(calls[0].revision, 3);
  resolve(failure()); await pending; tree = draw(); assert.equal(find(tree, "fieldset").props.disabled, false);
  assert.equal(nodes(tree).filter(n => n.type === "textarea").at(-1).props.value, "已与客户确认"); assert.match(words(tree), /请核对字段/);
});

for (const edit of [false, true]) test(`CRM ${edit ? "update" : "create"} form uses the common mutation lock and keeps editable input after validation failure`, async () => {
  const calls = []; let resolve;
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const props = { companyId: 5, currentUserId: 7, canCorrect: true, state: { entity: "contact", ...(edit ? { record: row } : { seed: row }) }, initialOptions: options, onClose() {}, onSaved() {} };
  const draw = () => h.run(h.loaded.testing.RecordForm, props); let tree = draw();
  if (edit) { nodes(tree).filter(n => n.type === "textarea").at(-1).props.onChange({ target: { value: "核对客户信息" } }); tree = draw(); }
  const pending = find(tree, "form").props.onSubmit(event()); assert.equal(find(draw(), "fieldset").props.disabled, true);
  assert.equal(calls[0].action, edit ? "update" : "create"); assert.equal(calls[0].companyId, 5);
  resolve(failure()); await pending; tree = draw(); assert.equal(find(tree, "fieldset").props.disabled, false); assert.equal(find(tree, "input", p => p.name === "name").props.value, "联系人");
});

test("CRM uncertain form freezes fields and offers explicit retry confirmation", async () => {
  const h = hooks(async () => { throw new Error("connection reset"); });
  const props = { companyId: 5, detail, action: "archive", canCorrect: true, onClose() {}, onSaved() {} };
  const draw = () => h.run(h.loaded.testing.ActionForm, props);
  let tree = draw(); find(tree, "textarea").props.onChange({ target: { value: "保留归档原因" } }); tree = draw();
  await find(tree, "form").props.onSubmit(event()); tree = draw(); assert.equal(find(tree, "fieldset").props.disabled, true);
  assert.equal(find(tree, "textarea").props.value, "保留归档原因");
  assert.equal(find(tree, "button", p => words(p.children) === "重试确认上次结果").props.disabled, false);
});

test("CRM successful save stays successful when the list and parent dashboard refresh fail", async () => {
  const h = hooks(async () => failure(503, "列表暂不可用"));
  const props = { companyId: 5, currentUserId: 7, permissions: ["customers.read", "customers.write"], onChanged: async () => { throw new Error("首页暂不可用"); } };
  const draw = () => h.run(h.loaded.CrmPage, props); let tree = draw();
  find(tree, "button", p => words(p.children).includes("新增线索商机")).props.onClick(); tree = draw();
  const form = find(tree, h.loaded.testing.RecordForm); form.props.onSaved(detail); await tick(); tree = draw();
  assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.RecordForm), false);
  assert.match(words(tree), /已保存，变更历史已保留/); assert.match(words(tree), /记录已保存成功，但部分列表或首页未刷新/);
  assert.match(words(tree), /列表暂不可用/); assert.match(words(tree), /首页暂不可用/); assert.match(words(tree), /无需重复提交/);
});

const agendaFixture = {
  companyId: 5, ownerUserId: 7, today: "2026-12-18", page: 1, pageSize: 20,
  counts: { all: 3, overdue: 1, today: 1, week: 0, later: 0, unscheduled: 1 },
  rows: [
    { id: 1, entity: "activity", title: "回电", customer: "企业甲", dueDate: "2026-12-16", bucket: "overdue" },
    { id: 1, entity: "opportunity", title: "询价", customer: "企业乙", dueDate: "2026-12-18", bucket: "today" },
    { id: 2, entity: "opportunity", title: "续约", customer: "企业丙", dueDate: null, bucket: "unscheduled" },
  ],
};
test("CRM personal agenda links the right CRM source, filters by date and hides write actions for viewers", () => {
  const h = hooks(), requests = [], buckets = [];
  const props = { agenda: agendaFixture, bucket: "all", loading: false, canWrite: false,
    onBucket: value => buckets.push(value), onOpen: (...args) => requests.push(args) };
  let tree = h.Agenda(props);
  assert.match(words(tree), /逾期 2 天/);
  assert.match(words(tree), /待安排/);
  assert.doesNotMatch(words(tree), /完成任务|记跟进|安排跟进/);
  for (const label of ["回电", "询价"]) find(tree, "button", p => words(p.children) === label).props.onClick();
  find(tree, "button", p => p["data-period"] === "unscheduled").props.onClick();
  assert.deepEqual(buckets, ["unscheduled"]);
  tree = h.Agenda({ ...props, canWrite: true });
  for (const label of ["完成任务", "记跟进", "安排跟进"]) find(tree, "button", p => words(p.children) === label).props.onClick();
  assert.deepEqual(requests, [["activity", 1], ["opportunity", 1], ["activity", 1, "complete"], ["opportunity", 1, "note"], ["opportunity", 1, "progress"]]);
});

test("CRM personal quick actions refresh ownership before opening original guarded forms", async () => {
  for (const [action, ownerUserId] of [["note", 7], ["progress", 7], ["complete", 7], ["complete", 8]]) {
    const entity = action === "complete" ? "activity" : "opportunity";
    const record = { id: 1, ownerUserId, revision: 5, status: "active", customerId: 3, contactId: 4,
      ...(entity === "activity" ? { kind: "task", taskStatus: "open" } : { stage: "new", title: "询价" }) };
    const h = hooks(async url => {
      assert.equal(url, `/api/crm?companyId=5&entity=${entity}&id=1`);
      return ok({ entity, record, versions: [], activities: [] });
    });
    const props = { companyId: 5, currentUserId: 7, permissions: ["customers.read", "crm.read", "customers.write"] };
    const draw = () => h.run(h.loaded.CrmPage, props);
    find(draw(), "button", p => words(p.children) === "我的跟进").props.onClick();
    await find(draw(), h.Agenda).props.onOpen(entity, 1, action);
    const tree = draw();
    if (ownerUserId !== 7) {
      assert.match(words(tree), /负责人已变化/);
      assert.ok(!nodes(tree).some(node => node.type === h.loaded.testing.ActionForm));
    } else if (action === "note") {
      const seed = find(tree, h.loaded.testing.RecordForm).props.state.seed;
      assert.equal(seed.customerId, 3); assert.equal(seed.contactId, 4); assert.equal(seed.opportunityId, 1);
    } else {
      const form = find(tree, h.loaded.testing.ActionForm);
      assert.equal(form.props.action, action); assert.equal(form.props.detail.record.revision, 5);
    }
  }
});
