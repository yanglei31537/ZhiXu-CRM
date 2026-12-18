import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const source = await readFile(new URL("app/components/OrderOpeningPanel.tsx", root), "utf8");
const guardSource = await readFile(new URL("app/components/useDialogDismissGuard.ts", root), "utf8");
const compile = (source, fileName = "component.tsx") => ts.transpileModule(source, { fileName, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const jsx = (type, props) => ({ type, props });
const nodes = tree => !tree || typeof tree !== "object" ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)];
const content = tree => typeof tree === "string" || typeof tree === "number" ? String(tree) : Array.isArray(tree) ? tree.map(content).join("") : tree?.props ? content(tree.props.children) : "";
const initial = { orderId: 11, migrationMode: "archive_only", revision: 1, entries: [] };
const response = (body, ok = true) => ({ ok, json: async () => body });
const tick = () => new Promise(resolve => setImmediate(resolve));

function mount({ canWrite = true, get = async () => response(initial), post = async () => response({ ...initial, migrationMode: "opening_outstanding", revision: 2 }), onChanged = async () => {} } = {}) {
  const slots = [], effects = [], cleanups = [], calls = { requests: [], saved: [], changed: 0 };
  let cursor = 0, tree;
  const react = {
    useState(initial) { const key = cursor++; if (!(key in slots)) slots[key] = typeof initial === "function" ? initial() : initial; return [slots[key], value => { slots[key] = typeof value === "function" ? value(slots[key]) : value; }]; },
    useRef(initial) { const key = cursor++; if (!(key in slots)) slots[key] = { current: initial }; return slots[key]; },
    useEffect(effect, dependencies) { const key = cursor++, previous = slots[key]; if (!previous || dependencies.some((value, index) => !Object.is(value, previous[index]))) { slots[key] = dependencies; effects.push(() => { cleanups[key]?.(); cleanups[key] = effect(); }); } },
  };
  const exports = {}, modal = Symbol("guarded portal");
  vm.runInNewContext(compile(source), { exports, crypto: { randomUUID }, AbortController, AbortSignal, Error,
    fetch: async (url, options = {}) => { calls.requests.push({ url, options }); return options.method === "POST" ? post(JSON.parse(options.body), options) : get(url, options); },
    require: dependency => dependency === "react" ? react : dependency === "lucide-react" ? { X: Symbol("close") }
      : dependency === "./GuardedModalLayer" ? { default: modal, notifyWorkspaceFormSaved: form => calls.saved.push(form) }
        : dependency.endsWith("/business-date") ? { businessToday: () => "2026-11-06", isStrictCalendarDate: value => /^\d{4}-\d{2}-\d{2}$/.test(value) }
          : dependency.endsWith("/settlement-input") ? { settlementMoney: value => { if (!/^\d+(\.\d{1,2})?$/.test(value) || Number(value) <= 0) throw new Error("金额必须大于零"); return value; } }
            : { jsx, jsxs: jsx },
  });
  function render() { cursor = 0; tree = exports.default({ companyId: 1, orderId: 11, orderDate: "2016-01-02", migrationMode: "archive_only", canRead: true, canWrite, onChanged: async () => { calls.changed++; await onChanged(); } }); while (effects.length) effects.shift()(); return tree; }
  const find = predicate => nodes(tree).find(predicate);
  const form = () => find(node => node.type === "form");
  async function open() { find(node => node.type === "button" && node.props["data-dialog-navigation"] !== undefined).props.onClick(); render(); await tick(); render(); }
  function fill() {
    find(node => node.type === "input" && node.props.inputMode === "decimal").props.onChange({ target: { value: "30.00" } });
    find(node => node.type === "input" && node.props.maxLength === 200).props.onChange({ target: { value: "旧系统对账单001" } });
    find(node => node.type === "textarea").props.onChange({ target: { value: "已核对原金额100已收70" } }); render();
  }
  function event() { return { currentTarget: { tag: "opening-form" }, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }; }
  render(); return { calls, modal, find, render, open, fill, form, event, dispose() { cleanups.forEach(cleanup => cleanup?.()); } };
}

test("opening panel validates inside its own form and stops parent form submission", async () => {
  const f = mount(); await f.open();
  const event = f.event(); await f.form().props.onSubmit(event); f.render();
  assert.equal(event.prevented, true); assert.equal(event.stopped, true);
  assert.equal(f.calls.requests.filter(r => r.options.method === "POST").length, 0);
  assert.ok(f.find(node => node.props?.role === "alert"));
  const layer = f.find(node => node.type === f.modal); assert.equal(layer.props.busy, false);
  assert.ok(f.calls.requests[0].options.signal instanceof AbortSignal); f.dispose();
});

test("uncertain opening POST keeps input and retries the same idempotency key without marking the form saved", async () => {
  let attempt = 0;
  const f = mount({ post: async () => { if (++attempt === 1) throw new Error("网络中断，请核对后重试"); return response({ ...initial, revision: 2, migrationMode: "opening_outstanding" }); } });
  await f.open(); f.fill(); await f.form().props.onSubmit(f.event()); f.render();
  assert.ok(f.form()); assert.equal(f.calls.saved.length, 0); assert.equal(f.calls.changed, 0);
  assert.equal(f.find(node => node.type === "input" && node.props.inputMode === "decimal").props.value, "30.00");
  assert.match(content(f.find(node => node.props?.role === "alert")), /网络中断/);
  await f.form().props.onSubmit(f.event()); f.render();
  const posts = f.calls.requests.filter(r => r.options.method === "POST").map(r => JSON.parse(r.options.body));
  assert.equal(posts.length, 2); assert.equal(posts[0].requestId, posts[1].requestId); assert.equal(posts[0].outstandingAmount, "30.00");
  assert.equal(f.calls.saved.length, 1); assert.equal(f.calls.changed, 1); assert.equal(f.form(), undefined); f.dispose();
});

test("synchronous double submit posts once, presents busy portal protection and only cleans after confirmed success", async () => {
  let resolvePost;
  const pending = new Promise(resolve => { resolvePost = resolve; });
  const f = mount({ post: () => pending }); await f.open(); f.fill();
  const handler = f.form().props.onSubmit, first = handler(f.event()), second = handler(f.event()); f.render();
  assert.equal(f.calls.requests.filter(r => r.options.method === "POST").length, 1);
  assert.equal(f.find(node => node.type === f.modal).props.busy, true); assert.equal(f.calls.saved.length, 0);
  resolvePost(response({ ...initial, revision: 2, migrationMode: "opening_outstanding" })); await Promise.all([first, second]); f.render();
  assert.equal(f.calls.saved.length, 1); assert.equal(f.calls.changed, 1); f.dispose();
});

test("read-only opening viewer never renders editable inputs or posts even if its submit callback is invoked", async () => {
  const f = mount({ canWrite: false }); await f.open();
  assert.equal(f.find(node => ["input", "textarea", "fieldset"].includes(node.type)), undefined);
  const event = f.event(); await f.form().props.onSubmit(event); assert.equal(event.stopped, true);
  assert.equal(f.calls.requests.filter(r => r.options.method === "POST").length, 0); f.dispose();
});

test("successful opening with failed parent refresh remains visibly saved and warns not to submit again", async () => {
  const f = mount({ onChanged: async () => { throw new Error("后台刷新暂不可用"); } });
  await f.open(); f.fill(); await f.form().props.onSubmit(f.event()); f.render();
  assert.equal(f.form(), undefined); assert.equal(f.calls.saved.length, 1);
  assert.match(content(f.find(node => node.props?.role === "status")), /已保存/);
  assert.match(content(f.find(node => node.props?.role === "alert")), /已成功.*刷新失败.*不要重复提交/);
  assert.equal(f.calls.requests.filter(r => r.options.method === "POST").length, 1); f.dispose();
});

test("revision conflict can reload only the opening record without dropping input, then sends the refreshed revision", async () => {
  let reads = 0, posts = 0;
  const f = mount({ get: async () => response({ ...initial, revision: ++reads }), post: async () => ++posts === 1 ? response({ error: "订单已变化，请刷新后重新核对", code: "revision_conflict" }, false) : response({ ...initial, revision: 3, migrationMode: "opening_outstanding" }) });
  await f.open(); f.fill(); await f.form().props.onSubmit(f.event()); f.render();
  f.find(node => node.type === "button" && content(node).includes("重新核对记录")).props.onClick(); f.render(); await tick(); f.render();
  assert.equal(f.find(node => node.type === "input" && node.props.inputMode === "decimal").props.value, "30.00");
  assert.equal(f.find(node => node.type === "textarea").props.value, "已核对原金额100已收70");
  await f.form().props.onSubmit(f.event());
  const submitted = f.calls.requests.filter(r => r.options.method === "POST").map(r => JSON.parse(r.options.body));
  assert.equal(submitted[0].revision, 1); assert.equal(submitted[1].revision, 2); assert.notEqual(submitted[0].requestId, submitted[1].requestId); f.dispose();
});

test("nested portal editing does not dirty or dismiss the parent order dialog", () => {
  const exports = {}, calls = { confirm: 0, closed: 0 };
  vm.runInNewContext(compile(guardSource, "guard.ts"), { exports, require: () => ({ useRef: current => ({ current }) }), window: { confirm() { calls.confirm++; return false; } } });
  const guard = exports.useDialogDismissGuard({ busy: false, onClose: () => { calls.closed++; } });
  const foreignEvent = { currentTarget: { contains: () => false }, target: { closest: () => ({}) }, preventDefault() { throw new Error("Parent must not cancel child portal event"); }, stopPropagation() { throw new Error("Parent must not intercept child portal event"); } };
  guard.captureProps.onChangeCapture(foreignEvent); guard.captureProps.onClickCapture(foreignEvent); guard.requestClose();
  assert.equal(calls.confirm, 0); assert.equal(calls.closed, 1);
});
