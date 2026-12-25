import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { consumeDesktopHomeCompany, openWorkspaceHome } from '../lib/desktop-window.ts';
import * as finance from '../lib/finance-workspace-navigation.ts';

const source = await readFile(new URL('../app/page.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functionNames = ['SecureApplication', 'AssistantDocument', 'ChatDocument', 'Home', 'normalizeSession', 'desktopSessionProblem', 'notifyDesktopSessionChanged', 'isSectionAllowed', 'firstAllowedSection', 'navigationDomainForSection'];
const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && functionNames.includes(node.name?.text));
assert.equal(functions.length, functionNames.length);
const constants = ast.statements.filter(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(item => ['navGroups', 'navItems', 'DESKTOP_SESSION_CHANNEL', 'DESKTOP_SESSION_SIGNAL'].includes(item.name.getText(ast))));
assert.equal(constants.length, 4);
const compiled = ts.transpileModule([...constants, ...functions].map(node => node.getText(ast)).join('\n') + `\nexport { ${functionNames.join(', ')} };`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const ok = value => ({ ok: true, status: 200, json: async () => value });
const permissions = ['reports.read', 'finance.read', 'orders.read', 'suppliers.read', 'inventory.read', 'customers.read', 'products.read', 'company.read'];
const sessionFixture = (userId = 9, companyId = 5) => ({ user: { id: userId, username: 'fixture', displayName: '测试员', mustChangePassword: false }, companies: [{ id: companyId, name: '合成公司', shortName: '合成', status: 'active', permissions }], roles: [] });
const nodes = value => !value || typeof value !== 'object' ? [] : Array.isArray(value) ? value.flatMap(nodes) : [value, ...nodes(value.props?.children)];
const words = value => value == null || typeof value === 'boolean' ? '' : typeof value === 'string' || typeof value === 'number' ? String(value) : Array.isArray(value) ? value.map(words).join('') : words(value.props?.children);
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${type}`); return result; };
const same = (a, b) => a && b && a.length === b.length && a.every((item, index) => item === b[index]);
function storage() { const map = new Map(); return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) }; }

function harness({ component = 'SecureApplication', standalone = false, native = true, url, fetcher, opener, scope = { companyId: 5, userId: 9 }, allowed = permissions } = {}) {
  const slots = [], effects = [], timers = new Map(), calls = [], windows = [], broadcasts = [], guardCalls = [];
  let cursor = 0, timerId = 0, unmounted = false, lateSets = 0, guardAllowed = true;
  const window = new EventTarget(), document = new EventTarget(), sessionStorage = storage(), localStorage = storage();
  window.sessionStorage = sessionStorage;
  let location = new URL(url || (standalone ? protocol.buildDesktopWindowUrl('http://localhost:3001/', { ...scope, target: { module: 'purchasing' } }) : 'http://localhost:3001/#/dashboard'));
  Object.defineProperty(window, 'location', { get: () => location });
  window.history = { pushState(_s, _t, next) { location = new URL(next, location); }, replaceState(_s, _t, next) { location = new URL(next, location); } };
  window.setTimeout = fn => { timers.set(++timerId, fn); return timerId; }; window.clearTimeout = id => timers.delete(id);
  if (native) window.zhixuDesktop = { isDesktop: true, notifySessionChanged() { broadcasts.push('native'); } };
  document.visibilityState = 'visible'; document.title = '';
  const currentAccess = { user: { id: scope.userId, username: 'fixture', displayName: '测试员' }, company: { id: scope.companyId, name: '合成公司', shortName: '合成', role: 'admin', permissions: allowed }, roles: [], refreshSession: async () => {} };
  currentAccess.can = key => currentAccess.company.permissions.includes(key);
  currentAccess.canAny = (...keys) => keys.some(currentAccess.can);
  const props = { standalone, onSwitchCompany() {}, onLogout: async () => {} };
  const hooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial; return [slots[index], value => { if (unmounted) lateSets++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
    useLayoutEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; } },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
    useMemo(factory, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, value: factory() }; return slots[index].value; },
  };
  // Execute the actual shell/Home functions. Only child business components are opaque render boundaries.
  const context = {};
  function tags(node) { if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) { const name = node.tagName.getText(ast); if (/^[A-Z]\w*$/.test(name)) context[name] = name; } ts.forEachChild(node, tags); } tags(ast);
  for (const node of ast.statements) if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) for (const item of node.importClause.namedBindings.elements) context[item.name.text] ??= item.name.text;
  const exports = {};
  Object.assign(context, hooks, protocol, finance, { exports, URL, URLSearchParams, Event, CustomEvent, AbortController, Date, Error, console,
    window, document, sessionStorage, localStorage, AccessContext: { Provider: 'AccessProvider' }, AUTH_EXPIRED_EVENT: 'zhixu:auth-expired', roleLabel: () => '管理员',
    useAccess: () => currentAccess, useBackend: () => ({ overview: { pendingReviewCount: 0 }, loading: false, error: '', refresh() {}, refreshRequired: async () => {} }),
    confirmWorkspaceNavigation(module) { guardCalls.push(module); return guardAllowed; },
    consumeDesktopHomeCompany: session => consumeDesktopHomeCompany(session, window),
    openDesktopBusinessWindow(request) { windows.push(request); return opener ? opener(request) : Promise.resolve({ opened: true }); },
    apiFetch(url, init) { calls.push({ url, init }); return fetcher ? fetcher(url, init, calls) : Promise.resolve(ok(sessionFixture())); },
    BroadcastChannel: class { constructor(name) { this.name = name; } postMessage(value) { broadcasts.push(value); } close() {} },
    require(name) { assert.equal(name, 'react/jsx-runtime'); return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' }; },
  });
  vm.runInNewContext(compiled, context);
  return { calls, windows, broadcasts, guardCalls, window, document, sessionStorage, exports,
    get lateSets() { return lateSets; }, setGuard(value) { guardAllowed = value; }, setPermissions(value) { currentAccess.company.permissions = value; },
    draw(extra = {}) { Object.assign(props, extra); cursor = 0; return exports[component](props); },
    effects() { effects.splice(0).forEach(effect => effect()); }, timers() { const list = [...timers.values()]; timers.clear(); list.forEach(fn => fn()); },
    unmount() { unmounted = true; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
async function mount(h) { h.draw(); h.effects(); h.timers(); await tick(); const tree = h.draw(); h.effects(); return tree; }

test('native main opens a real window from the actual menu without replacing its dashboard', async () => {
  const h = harness({ url: 'http://localhost:3001/#/orders' }); let tree = await mount(h);
  assert.equal(find(tree, 'NativeBusinessWorkspace').props.moduleId, 'dashboard');
  find(tree, 'button', p => p['data-testid'] === 'domain-purchase').props.onClick();
  tree = h.draw(); assert.equal(h.windows.length, 0, 'opening the purchase category only expands the menu');
  find(tree, 'button', p => p['data-testid'] === 'nav-purchasing').props.onClick();
  tree = h.draw(); assert.equal(h.windows.length, 1); assert.equal(h.windows[0].target.module, 'purchasing');
  assert.equal(h.windows[0].companyId, 5); assert.equal(h.windows[0].userId, 9);
  assert.equal(find(tree, 'NativeBusinessWorkspace').props.moduleId, 'dashboard');
  assert.ok(!nodes(tree).some(node => node.type === 'DesktopWorkspace'));
  h.unmount();
});

const moduleMenu = [
  { id: 41, name: '样品借出', group: 'sales' },
  { id: 42, name: '包装退回', group: 'purchase' },
];
const moduleMenuResponse = modules => url => {
  assert.equal(url, '/api/custom-modules?menu=1&companyId=5');
  return Promise.resolve(ok({ modules }));
};
const customRequest = id => ({ userId: 9, companyId: 5, target: { module: 'custom-modules', id } });

test('custom buttons follow the company menu, open exact native targets and refresh without touching the dashboard', async () => {
  const modules = [...moduleMenu];
  const h = harness({ fetcher: moduleMenuResponse(modules) });
  let tree = await mount(h);
  assert.deepEqual(find(tree, 'Dashboard').props.modules, moduleMenu);
  for (const item of moduleMenu) {
    find(tree, 'button', p => p['data-testid'] === 'domain-' + item.group).props.onClick();
    tree = h.draw();
    const buttons = nodes(tree).filter(node => node.props?.['data-testid']?.startsWith('nav-custom-modules-'));
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].props.title, item.name);
    assert.equal(buttons[0].props['data-testid'], 'nav-custom-modules-' + item.id);
    buttons[0].props.onClick(); tree = h.draw();
    assert.deepEqual(JSON.parse(JSON.stringify(h.windows.at(-1))), customRequest(item.id));
    assert.equal(find(tree, 'NativeBusinessWorkspace').props.moduleId, 'dashboard');
  }
  assert.equal(h.windows.length, 2);
  modules.pop();
  h.window.dispatchEvent(new Event('zhixu:modules-changed')); await tick();
  tree = h.draw();
  assert.equal(nodes(tree).some(node => node.props?.['data-testid'] === 'nav-custom-modules-42'), false);
  assert.equal(h.calls.length, 2);
  h.unmount();
});

test('a custom page keeps its ID when opened from the browser, loaded as a standalone window or sent another target', async () => {
  const browser = harness({ native: false, fetcher: moduleMenuResponse(moduleMenu) });
  let tree = await mount(browser);
  find(tree, 'button', p => p['data-testid'] === 'domain-sales').props.onClick();
  find(browser.draw(), 'button', p => p['data-testid'] === 'nav-custom-modules-41').props.onClick();
  tree = browser.draw();
  assert.equal(find(tree, 'CustomModulesPage').props.moduleId, 41);
  find(tree, 'NativeBusinessWorkspace').props.onOpenWindow();
  assert.deepEqual(JSON.parse(JSON.stringify(browser.windows[0])), customRequest(41));
  browser.unmount();
  const url = protocol.buildDesktopWindowUrl('http://localhost:3001/', customRequest(41));
  const h = harness({ standalone: true, url, fetcher: moduleMenuResponse(moduleMenu) });
  tree = await mount(h);
  assert.equal(tree.props.label, moduleMenu[0].name);
  assert.equal(find(tree, 'CustomModulesPage').props.moduleId, 41);
  assert.equal(find(tree, 'CustomModulesPage').props.companyId, 5);
  h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail: customRequest(42) }));
  assert.equal(find(h.draw(), 'CustomModulesPage').props.moduleId, 41);
  find(tree, 'CustomModulesPage').props.onOpen(42);
  assert.deepEqual(JSON.parse(JSON.stringify(h.windows[0])), customRequest(42));
  assert.equal(find(h.draw(), 'CustomModulesPage').props.moduleId, 41);
  h.unmount();
});

test('standalone is a full business page without the main sidebar or company switch', async () => {
  const h = harness({ standalone: true }); const tree = await mount(h);
  assert.equal(tree.type, 'NativeBusinessWorkspace'); assert.equal(tree.props.standalone, true); assert.equal(tree.props.moduleId, 'purchasing');
  assert.ok(!nodes(tree).some(node => node.props?.className === 'company-switch' || node.props?.className === 'domain-rail'));
  find(tree, 'PurchasingPage');
  const tools = find(tree, 'NativeBusinessWorkspace').props.tools;
  find(tools, 'GlobalPendingOperationRecovery');
  find(tools, 'AiAssistant');
  h.unmount();
});

test('cross-module source preserves its original detail, opens exact IDs and supports explicit failure retry', async () => {
  const job = deferred(); const h = harness({ standalone: true, opener: () => job.promise }); let tree = await mount(h);
  assert.equal(find(tree, 'PurchasingPage').props.onOpenReceipt(81), false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.windows[0])), { companyId: 5, userId: 9, target: { module: 'purchase-receipts', id: 81 } });
  assert.equal(find(h.draw(), 'NativeBusinessWorkspace').props.moduleId, 'purchasing');
  job.resolve({ opened: false, reason: '原生窗口未打开' }); await tick(); tree = h.draw();
  assert.equal(tree.props.notice, '原生窗口未打开'); assert.equal(typeof tree.props.onRetry, 'function'); assert.equal(tree.props.onOpenInline, undefined);
  tree.props.onRetry(); assert.equal(h.windows.length, 2); h.unmount();
});

test('main explicit inline fallback keeps company scope and the requested record', async () => {
  const h = harness({ opener: async () => ({ opened: false, reason: 'blocked' }) }); let tree = await mount(h);
  find(tree, 'GlobalSearch').props.onSelect({ type: 'order', id: 17 }); await tick(); tree = h.draw();
  find(tree, 'NativeBusinessWorkspace').props.onOpenInline(); tree = h.draw();
  assert.equal(find(tree, 'OrdersPage').props.detailTarget.id, 17);
  assert.equal(h.windows.length, 1); h.unmount();
});

test('root title and sidebar logo honor the draft guard and ignore other users or companies', async () => {
  const h = harness({ opener: async () => ({ opened: false, reason: 'blocked' }) });
  let tree = await mount(h);
  find(tree, 'GlobalSearch').props.onSelect({ type: 'order', id: 17 }); await tick(); tree = h.draw();
  find(tree, 'NativeBusinessWorkspace').props.onOpenInline(); tree = h.draw();
  const home = scope => h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', {
    detail: { companyId: 5, userId: 9, target: { module: 'dashboard' }, ...scope },
  }));
  const guards = h.guardCalls.length;
  home({ companyId: 6 }); home({ userId: 10 });
  assert.equal(h.guardCalls.length, guards); assert.equal(find(h.draw(), 'OrdersPage').props.detailTarget.id, 17);
  h.setGuard(false);
  await openWorkspaceHome(h.window);
  assert.equal(h.guardCalls.at(-1), 'orders');
  assert.equal(find(h.draw(), 'OrdersPage').props.detailTarget.id, 17);
  find(tree, 'button', p => p.className === 'domain-brand').props.onClick();
  assert.equal(find(h.draw(), 'OrdersPage').props.detailTarget.id, 17);
  h.setGuard(true); home({});
  assert.equal(find(h.draw(), 'NativeBusinessWorkspace').props.moduleId, 'dashboard');
  assert.equal(h.window.location.hash, '#/dashboard'); assert.equal(h.windows.length, 1);
  h.unmount();
});

test('preload readiness is emitted after target listeners and accepts only same company/user/module', async () => {
  const h = harness({ standalone: true }); let ready = 0;
  h.window.addEventListener('zhixu:desktop-ready', () => { ready++; h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail: { companyId: 5, userId: 9, target: { module: 'purchasing', id: 71 } } })); });
  let tree = await mount(h); assert.equal(ready, 1); assert.equal(find(tree, 'PurchasingPage').props.targetId, 71);
  for (const detail of [{ companyId: 6, userId: 9, target: { module: 'purchasing', id: 72 } }, { companyId: 5, userId: 10, target: { module: 'purchasing', id: 73 } }, { companyId: 5, userId: 9, target: { module: 'orders', id: 74 } }]) {
    h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail })); tree = h.draw(); assert.equal(find(tree, 'PurchasingPage').props.targetId, 71);
  }
  h.setGuard(false); h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail: { companyId: 5, userId: 9, target: { module: 'purchasing', id: 75 } } }));
  tree = h.draw(); assert.equal(find(tree, 'PurchasingPage').props.targetId, 71); assert.match(tree.props.notice, /未保存/);
  h.setGuard(true); h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail: { companyId: 5, userId: 9, target: { module: 'purchasing', id: 75 } } }));
  assert.equal(find(h.draw(), 'PurchasingPage').props.targetId, 75); h.unmount();
});

test('same-origin browser messages preserve exact record targets and reject another origin', async () => {
  const h = harness({ standalone: true, native: false }); await mount(h);
  const send = origin => { const event = new Event('message'); Object.assign(event, { origin, data: { type: 'zhixu:desktop-target', companyId: 5, userId: 9, target: { module: 'purchasing', id: 35 } } }); h.window.dispatchEvent(event); };
  send('https://evil.invalid'); assert.equal(find(h.draw(), 'PurchasingPage').props.targetId, undefined);
  send('http://localhost:3001'); assert.equal(find(h.draw(), 'PurchasingPage').props.targetId, 35); h.unmount();
});

test('permissions revoked while an independent page stays mounted hide its content without changing company/module', async () => {
  const h = harness({ standalone: true }); await mount(h); h.setPermissions([]); const tree = h.draw();
  assert.ok(!nodes(tree).some(node => node.type === 'PurchasingPage')); assert.match(words(tree), /没有此模块/); assert.equal(tree.props.moduleId, 'purchasing'); h.unmount();
});

test('window-open responses after unmount cannot set notices in another scope', async () => {
  const job = deferred(), h = harness({ opener: () => job.promise }); let tree = await mount(h);
  find(tree, 'GlobalSearch').props.onSelect({ type: 'order', id: 20 }); h.unmount(); job.resolve({ opened: false }); await tick(); assert.equal(h.lateSets, 0);
});

for (const [label, value, message] of [
  ['wrong user', sessionFixture(10, 5), /账号已变化/], ['other company', sessionFixture(9, 6), /无权访问/],
  ['inactive company', { ...sessionFixture(), companies: [{ ...sessionFixture().companies[0], status: 'archived' }] }, /无权访问/],
]) test(`Home rejects ${label} rather than falling back to its company selector`, async () => {
  const h = harness({ component: 'Home', standalone: true, fetcher: async () => ok(value) }); const tree = await mount(h);
  assert.match(words(tree), message); assert.ok(!nodes(tree).some(node => node.type === 'SecureCompanySelector' || node.type === 'AccessProvider')); h.unmount();
});

test('recreated root accepts one matching, active company hint only after /me verifies the user', async () => {
  const fixture = sessionFixture();
  fixture.companies.push({ ...fixture.companies[0], id: 6 }, { ...fixture.companies[0], id: 7, status: 'archived' });
  for (const hint of ['9/5', '8/5', '9/7', '9/8', '9/5/7', '09/5']) {
    const h = harness({ component: 'Home', url: `http://localhost:3001/#/home/${hint}`, fetcher: async () => ok(fixture) });
    h.sessionStorage.setItem('zhixu-company-id', '6');
    const tree = await mount(h);
    assert.equal(h.calls[0].url, '/api/auth/me'); assert.equal(h.window.location.hash, '#/dashboard');
    if (hint === '9/5') {
      assert.equal(find(tree, 'BackendProvider').props.companyId, 5);
      assert.equal(find(tree, h.exports.SecureApplication).props.standalone, false);
      assert.equal(h.sessionStorage.getItem('zhixu-company-id'), '5');
    } else {
      find(tree, 'SecureCompanySelector');
      assert.equal(h.sessionStorage.getItem('zhixu-company-id'), null);
    }
    h.unmount();
  }
});

test('Home ignores remembered company and binds a child to its validated company URL', async () => {
  const fixture = sessionFixture(); fixture.companies.push({ ...fixture.companies[0], id: 6, name: '另一家公司' });
  const h = harness({ component: 'Home', standalone: true, fetcher: async () => ok(fixture) }); h.sessionStorage.setItem('zhixu-company-id', '6');
  const tree = await mount(h); assert.equal(find(tree, 'BackendProvider').props.companyId, 5);
  assert.equal(find(tree, 'AccessProvider').props.value.company.id, 5); assert.equal(nodes(tree).find(node => node.type === h.exports.SecureApplication).props.standalone, true); h.unmount();
});

test('chat entry and full-window chat use the signed-in employee name and the native title bar', async () => {
  const root = harness(), chat = harness({ component: 'ChatDocument' });
  const entry = find(await mount(root), 'CompanyChat').props;
  const full = find(await mount(chat), 'CompanyChat').props;
  assert.equal(entry.standalone, undefined); assert.equal(full.standalone, true);
  for (const props of [entry, full]) assert.deepEqual([props.companyId, props.userId, props.userName], [5, 9, '测试员']);
  assert.equal(chat.document.title, '内部聊天 · 合成 · 智序');
  root.unmount(); chat.unmount();
});

test('chat child does not mount other business modules and closes on sign-out', async () => {
  const url = protocol.buildDesktopWindowUrl('http://localhost:3001/', { companyId: 5, userId: 9, target: { module: 'chat' } });
  for (const session of [sessionFixture(7), sessionFixture(9, 4)]) {
    const stale = harness({ component: 'Home', url, fetcher: async () => ok(session) });
    const tree = await mount(stale);
    assert.ok(!nodes(tree).some(n => n.type === stale.exports.ChatDocument));
    assert.match(words(tree), /此独立窗口暂不可用/);
    stale.unmount();
  }
  let signedIn = true, closed = false;
  const h = harness({ component: 'Home', url, fetcher: async () => signedIn ? ok(sessionFixture()) : { ...ok({}), status: 401 } });
  h.window.close = () => { closed = true; };
  const tree = await mount(h);
  find(tree, h.exports.ChatDocument);
  assert.ok(!nodes(tree).some(n => n.type === 'BackendProvider' || n.type === h.exports.AssistantDocument));
  signedIn = false;
  h.window.dispatchEvent(new Event('zhixu:desktop-session-changed'));
  assert.ok(!nodes(h.draw()).some(n => n.type === h.exports.ChatDocument));
  h.effects(); h.timers(); await tick(); h.draw(); h.effects();
  assert.equal(closed, true);
  h.unmount();
});

test('assistant child renders without the business dashboard and clears on sign-out', async () => {
  const target = { module: 'assistant', sourceModule: 'inventory' };
  const url = protocol.buildDesktopWindowUrl('http://localhost:3001/', { companyId: 5, userId: 9, target });
  let signedIn = true, closed = false;
  const h = harness({ component: 'Home', url, fetcher: async () => signedIn ? ok(sessionFixture()) : { ...ok({}), status: 401 } });
  h.window.close = () => { closed = true; };
  const tree = await mount(h);
  assert.deepEqual(find(tree, h.exports.AssistantDocument).props.initialTarget, target);
  assert.ok(!nodes(tree).some(node => node.type === 'BackendProvider'));
  signedIn = false;
  h.window.dispatchEvent(new Event('zhixu:desktop-session-changed'));
  assert.ok(!nodes(h.draw()).some(node => node.type === h.exports.AssistantDocument));
  h.effects(); h.timers(); await tick(); h.draw(); h.effects();
  assert.equal(closed, true);
  h.unmount();
});

test('assistant document accepts only authorized, scoped contexts and keeps review in another window', async () => {
  const h = harness({ component: 'AssistantDocument', allowed: [...permissions, 'reviews.read'] });
  const first = h.draw({ initialTarget: { module: 'assistant', sourceModule: 'inventory' } }); h.effects();
  const payload = { companyId: 5, userId: 9, target: { module: 'assistant', sourceModule: 'orders' } };
  const receive = detail => h.window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail }));
  assert.equal(find(first, 'AiAssistant').props.module, 'inventory');
  receive({ ...payload, companyId: 4 }); receive({ ...payload, userId: 8 });
  receive({ ...payload, target: { ...payload.target, text: 'x' } });
  assert.equal(find(h.draw(), 'AiAssistant').props.module, 'inventory');
  receive(payload);
  const next = find(h.draw(), 'AiAssistant').props;
  assert.equal(next.module, 'orders'); assert.equal(next.standalone, true);
  await next.onOpenReview();
  assert.equal(h.windows[0].target.module, 'review');
  assert.equal(h.windows[0].companyId, 5); assert.equal(h.windows[0].userId, 9);
  h.setPermissions(['company.read']);
  assert.equal(find(h.draw(), 'AiAssistant').props.module, 'account');
  h.setPermissions([]); assert.match(words(h.draw()), /没有使用 AI 助手/); h.unmount();
});

test('Home rejects a malformed child scope even with a valid signed-in session', async () => {
  const h = harness({ component: 'Home', url: 'http://localhost:3001/?businessWindow=1&companyId=5#/purchasing' });
  assert.match(words(await mount(h)), /地址不完整/); h.unmount();
});

test('Home session events remove old data immediately and stale responses cannot repopulate it', async () => {
  const jobs = []; const h = harness({ component: 'Home', standalone: true, fetcher: () => { const job = deferred(); jobs.push(job); return job.promise; } });
  h.draw(); h.effects(); h.timers(); jobs[0].resolve(ok(sessionFixture())); await tick(); assert.equal(find(h.draw(), 'BackendProvider').props.companyId, 5);
  h.window.dispatchEvent(new Event('focus')); h.timers();
  h.window.dispatchEvent(new Event('zhixu:desktop-session-changed')); assert.ok(!nodes(h.draw()).some(node => node.type === 'BackendProvider')); h.timers();
  jobs[1].resolve(ok(sessionFixture())); await tick(); assert.ok(!nodes(h.draw()).some(node => node.type === 'BackendProvider'));
  jobs[2].resolve(ok(sessionFixture(10, 5))); await tick(); assert.match(words(h.draw()), /账号已变化/); h.unmount();
});

test('Home auth reads after unmount are aborted and cannot repopulate another page', async () => {
  const job = deferred(), h = harness({ component: 'Home', fetcher: () => job.promise }); h.draw(); h.effects(); h.timers(); h.unmount();
  assert.equal(h.calls[0].init.signal.aborted, true); job.resolve(ok(sessionFixture())); await tick(); assert.equal(h.lateSets, 0);
});

test('main company changes do not broadcast logout-like events or destroy another company window', async () => {
  const h = harness({ component: 'Home' }); let tree = await mount(h); find(tree, 'SecureCompanySelector').props.onSelect(sessionFixture().companies[0]);
  tree = h.draw(); nodes(tree).find(node => node.type === h.exports.SecureApplication).props.onSwitchCompany();
  assert.equal(h.broadcasts.length, 0); h.unmount();
});
