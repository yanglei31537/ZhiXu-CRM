import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { consumeDesktopHomeCompany, openDesktopBusinessWindow, openWorkspaceHome } from '../lib/desktop-window.ts';
import { createDesktopWindowManager, DESKTOP_CHANNELS, isAllowedNavigation, normalizeServerUrl, readDesktopOptions, safeWindowBounds } from '../desktop/window-manager.mjs';

const serverUrl = 'http://127.0.0.1:3001';
const startupUrl = 'file:///C:/sample-app/desktop/startup.html';
function fixture() {
  const windows = []; let answer = 0;
  class Contents extends EventEmitter {
    constructor() { super(); this.mainFrame = { url: '' }; this.sent = []; }
    isDestroyed() { return false; }
    getURL() { return this.mainFrame.url; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
    send(channel, data) { this.sent.push({ channel, data }); }
  }
  class Window extends EventEmitter {
    constructor(options) { super(); this.id = windows.length + 1; this.options = options; this.webContents = new Contents(); this.loads = []; this.visible = false; this.minimized = false; this.destroyed = false; this.focusCount = 0; windows.push(this); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    focus() { this.focusCount++; }
    maximize() { this.maximized = true; }
    async loadURL(url) { this.loads.push(url); if (this.rejectUrl === url) throw new Error('controlled test failure'); this.webContents.mainFrame.url = url; await Promise.resolve(); this.webContents.emit('did-finish-load'); }
    close() { this.destroyed = true; this.emit('closed'); }
  }
  const manager = createDesktopWindowManager({ BrowserWindow: Window,
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: -1920, y: 0, width: 1920, height: 1040 } }) },
    dialog: { showMessageBoxSync: (_win, options) => { assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0); return answer; } },
    serverUrl, startupUrl, preloadPath: '/safe/preload.cjs', iconPath: '/safe/zhixu.png', protocol });
  return { manager, windows, setAnswer(value) { answer = value; },
    event(win) { return { sender: win.webContents, senderFrame: win.webContents.mainFrame }; } };
}
const request = (target = { module: 'orders', id: 9 }, scope = {}) => ({ companyId: 50, userId: 7, target, ...scope });
const prevented = () => ({ blocked: false, preventDefault() { this.blocked = true; } });

test('desktop URL configuration rejects insecure remote origins, credentials and routing tricks', () => {
  assert.equal(normalizeServerUrl(), serverUrl);
  assert.equal(normalizeServerUrl('http://localhost:3001/'), 'http://localhost:3001');
  for (const value of ['https://zhixu/', 'http://[::1]:3001', 'http://localhost', 'http://192.168.1.9', 'http://127.0.0.1.evil.test:3001', 'https://user:secret@server', 'file:///x', 'javascript:alert(1)', `${serverUrl}/api/health`, `${serverUrl}/?token=x`, `${serverUrl}/#x`]) assert.throws(() => normalizeServerUrl(value));
  assert.equal(readDesktopOptions([], 'C:/sample-app').serverUrl, serverUrl);
  assert.match(readDesktopOptions([], 'C:/sample-app').profilePath, /work[\\/]desktop-profile$/);
  for (const args of [['--no-sandbox'], ['--ignore-certificate-errors'], ['--server-url'], ['--server-url', '--no-sandbox'], ['--server-url=https://a', '--server-url=https://b']]) assert.throws(() => readDesktopOptions(args, 'C:/sample-app'));
});

test('only same-origin business root is navigable; no file/API/external content', () => {
  assert.ok(isAllowedNavigation(`${serverUrl}/?businessWindow=1#/orders`, serverUrl));
  for (const value of ['https://evil.test/', `${serverUrl}.evil.test/`, 'file:///x', `${serverUrl}/api/export`, `${serverUrl}/anything`, 'https://user:pass@127.0.0.1:3001/']) assert.equal(isAllowedNavigation(value, serverUrl), false);
});

test('native windows fit the selected desktop display without becoming workspace children', async () => {
  assert.deepEqual(safeWindowBounds({ x: 10, y: -20, width: 400, height: 300 }, 200), { x: 10, y: -20, width: 400, height: 300, minWidth: 400, minHeight: 300 });
  const h = fixture(); await h.manager.loadRoot(); await h.manager.openBusinessWindow(h.event(h.windows[0]), request());
  const options = h.windows[1].options;
  assert.equal(h.windows[0].maximized, true);
  assert.equal(options.width, 1360); assert.equal(options.height, 860); assert.equal(options.minWidth, 640); assert.equal(options.minHeight, 480);
  assert.ok(options.x < 0); assert.equal(options.parent, undefined);
  assert.deepEqual(options.webPreferences, { preload: '/safe/preload.cjs', sandbox: true, contextIsolation: true, nodeIntegration: false, additionalArguments: ['--zhixu-window-chrome=overlay-v1'], nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, navigateOnDragDrop: false });
  for (const win of h.windows) {
    assert.equal(win.options.titleBarStyle, 'hidden');
    assert.deepEqual(win.options.titleBarOverlay, { color: '#ffffff', symbolColor: '#424440', height: 44 });
    assert.equal(win.options.icon, '/safe/zhixu.png');
    assert.notEqual(win.options.frame, false, 'native controls/resize remain available');
  }
});

test('bridge accepts only managed, trusted main-frame senders and strict ID-only targets', async () => {
  const h = fixture(); await h.manager.loadRoot(); const win = h.windows[0];
  const iframe = { sender: win.webContents, senderFrame: { url: `${serverUrl}/` } };
  assert.equal((await h.manager.openBusinessWindow(iframe, request())).opened, false);
  assert.equal((await h.manager.openBusinessWindow({ sender: new EventEmitter(), senderFrame: {} }, request())).opened, false);
  for (const invalid of [null, [], request({ module: 'shell', command: 'anything' }), { ...request(), url: 'https://evil.test' }, request({ module: 'orders', accessToken: 'not-allowed' }), request(undefined, { companyId: 2147483648 }), request(undefined, { userId: -1 })]) assert.equal((await h.manager.openBusinessWindow(h.event(win), invalid)).opened, false);
  win.webContents.mainFrame.url = 'https://evil.test/'; assert.equal((await h.manager.openBusinessWindow(h.event(win), request())).opened, false);
  assert.equal(h.windows.length, 1);
});

test('a second module target focuses and sends IDs without reloading an existing form', async () => {
  const h = fixture(); await h.manager.loadRoot(); const event = h.event(h.windows[0]);
  assert.deepEqual(await h.manager.openBusinessWindow(event, request()), { opened: true });
  const child = h.windows[1], before = child.loads.length;
  child.minimized = true; child.webContents.sent = [];
  assert.deepEqual(await h.manager.openBusinessWindow(event, request({ module: 'orders', id: 10 })), { opened: true });
  assert.equal(h.windows.length, 2); assert.equal(child.loads.length, before); assert.equal(child.minimized, false);
  assert.deepEqual(child.webContents.sent, [{ channel: DESKTOP_CHANNELS.target, data: request({ module: 'orders', id: 10 }) }]);
  child.webContents.sent = [];
  await h.manager.openBusinessWindow(event, request({ module: 'orders' }));
  assert.equal(child.loads.length, before); assert.equal(child.webContents.sent.length, 0);
});

test('user/company/module window identities stay separate and children cannot change account scopes', async () => {
  const h = fixture(); await h.manager.loadRoot(); const root = h.event(h.windows[0]);
  await h.manager.openBusinessWindow(root, request());
  await h.manager.openBusinessWindow(root, request(undefined, { companyId: 51 }));
  await h.manager.openBusinessWindow(root, request(undefined, { userId: 8 }));
  assert.equal(h.manager.size, 4);
  assert.equal((await h.manager.openBusinessWindow(h.event(h.windows[1]), request({ module: 'customers' }, { companyId: 51 }))).opened, false);
  assert.equal((await h.manager.openBusinessWindow(h.event(h.windows[1]), request({ module: 'customers' }))).opened, true);
  assert.equal(h.manager.size, 5);
});

test('native chat is resizable, restores drafts by focus and stays isolated by account and company', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.event(h.windows[0]), chat = { module: 'chat' };
  await h.manager.openBusinessWindow(root, request(chat));
  const win = h.windows[1], visits = [...win.loads], focuses = win.focusCount;
  assert.equal(win.options.title, '智序 · 内部聊天');
  assert.equal(win.options.parent, undefined);
  assert.equal(win.options.titleBarOverlay.height, 44);
  for (const key of ['movable', 'resizable', 'minimizable']) assert.notEqual(win.options[key], false);
  assert.deepEqual([win.options.width, win.options.height, win.options.minWidth], [960, 760, 560]);
  assert.equal(new URL(win.webContents.getURL()).hash, '#/chat');
  win.minimized = true;
  assert.deepEqual(await h.manager.openBusinessWindow(root, request(chat)), { opened: true });
  assert.equal(win.minimized, false); assert.equal(win.focusCount, focuses + 1);
  assert.deepEqual(win.loads, visits); assert.equal(h.windows.length, 2);
  for (const scope of [{ companyId: 51 }, { userId: 8 }]) {
    assert.equal((await h.manager.openBusinessWindow(h.event(win), request(chat, scope))).opened, false);
    assert.equal((await h.manager.openBusinessWindow(root, request(chat, scope))).opened, true);
  }
  assert.equal(h.windows.length, 4);
  assert.equal(new Set(h.windows.map(w => w.webContents.getURL())).size, 4);
  assert.deepEqual(safeWindowBounds({ x: 10, y: 40, width: 375, height: 410 }, 0, protocol.CHAT_WINDOW_SIZE),
    { x: 10, y: 40, width: 375, height: 410, minWidth: 375, minHeight: 410 });
});

test('assistant is independent, restores without reload, and follows a scoped child back to review', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.event(h.windows[0]);
  await h.manager.openBusinessWindow(root, request({ module: 'assistant', sourceModule: 'dashboard' }));
  const assistant = h.windows[1];
  assert.equal(assistant.options.title, '智序 · AI 助手');
  assert.equal(assistant.options.parent, undefined);
  assert.deepEqual([assistant.options.width, assistant.options.minWidth], [580, 390]);
  assert.ok(assistant.options.x < 0 && assistant.options.x + assistant.options.width <= 0);
  assert.notEqual(assistant.options.minimizable, false);
  assert.notEqual(assistant.options.resizable, false);
  const loads = assistant.loads.length;
  assistant.minimized = true;
  await h.manager.openBusinessWindow(root, request({ module: 'crm' }));
  const child = h.event(h.windows[2]);
  const next = request({ module: 'assistant', sourceModule: 'crm', conversationId: 'a207f741-b18b-44c4-908d-96fbef8c428a' });
  assert.equal((await h.manager.openBusinessWindow(child, next)).opened, true);
  assert.equal(h.windows.length, 3);
  assert.equal(assistant.loads.length, loads);
  assert.equal(assistant.minimized, false);
  assert.deepEqual(assistant.webContents.sent.at(-1), { channel: DESKTOP_CHANNELS.target, data: next });
  assert.equal((await h.manager.openBusinessWindow(child, { ...next, companyId: 2 })).opened, false);
  assert.equal((await h.manager.openBusinessWindow(h.event(assistant), request({ module: 'review' }))).opened, true);
  assert.equal(h.windows[3].options.title, '智序 · 待审核订单');
  assert.equal((await h.manager.openBusinessWindow(root, { ...next, companyId: 2 })).opened, true);
  assert.equal(h.windows.length, 5);
});

function renderer(h, win) {
  return {
    location: new URL(win.webContents.getURL()),
    zhixuDesktop: { isDesktop: true, openBusinessWindow: req => h.manager.openBusinessWindow(h.event(win), req) },
  };
}

test('home logo restores and focuses the live root without navigating or closing either page', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.windows[0];
  await h.manager.openBusinessWindow(h.event(root), request());
  const child = h.windows[1];
  const visits = h.windows.map(win => [...win.loads]);
  root.minimized = true; root.visible = false; root.webContents.sent = [];
  const previous = root.focusCount;
  assert.deepEqual(await openWorkspaceHome(renderer(h, child)), { opened: true });
  assert.equal(root.minimized, false); assert.equal(root.visible, true); assert.equal(root.focusCount, previous + 1);
  assert.deepEqual(root.webContents.sent, [{ channel: DESKTOP_CHANNELS.target, data: request({ module: 'dashboard' }) }]);
  assert.deepEqual(h.windows.map(win => win.loads), visits);
  assert.equal(child.isDestroyed(), false);
});

test('home from assistant recreates one full root with verified company after close, keeping the assistant draft mounted', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.windows[0];
  await h.manager.openBusinessWindow(h.event(root), request({ module: 'assistant', sourceModule: 'crm' }));
  const assistant = h.windows[1], visits = [...assistant.loads];
  root.close(); assert.equal(h.manager.rootWindow, null);
  const page = renderer(h, assistant);
  const results = await Promise.all([openWorkspaceHome(page), openWorkspaceHome(page)]);
  assert.ok(results.every(result => result.opened));
  assert.equal(h.windows.length, 3); assert.equal(h.manager.size, 2);
  const home = h.manager.rootWindow;
  assert.equal(home.maximized, true); assert.equal(home.focusCount > 0, true);
  assert.deepEqual(home.loads, [startupUrl, `${serverUrl}/#/home/7/50`]);
  assert.equal(assistant.isDestroyed(), false); assert.deepEqual(assistant.loads, visits);
  const restored = renderer(h, home);
  const storage = new Map();
  restored.sessionStorage = { setItem: (key, value) => storage.set(key, value) };
  restored.history = { replaceState(_state, _title, url) { restored.location = new URL(url, serverUrl); } };
  const session = { user: { id: 7 }, companies: [{ id: 50, status: 'active' }] };
  assert.equal(consumeDesktopHomeCompany(session, restored), 50);
  assert.equal(restored.location.href, `${serverUrl}/#/dashboard`);
  assert.equal(storage.get('zhixu-company-id'), '50');
  assert.equal(consumeDesktopHomeCompany(session, restored), 0, 'hint is consumed only once');
});

test('a child cannot forge the company, user, detail, URL or frame of a home request', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.windows[0]; await h.manager.openBusinessWindow(h.event(root), request());
  const child = h.windows[1]; root.close();
  const valid = request({ module: 'dashboard' });
  for (const invalid of [{ ...valid, companyId: 51 }, { ...valid, userId: 8 }, request({ module: 'dashboard', id: 1 }), { ...valid, url: 'https://invalid.test/' }]) {
    assert.equal((await h.manager.openBusinessWindow(h.event(child), invalid)).opened, false);
  }
  assert.equal((await h.manager.openBusinessWindow({ ...h.event(child), senderFrame: {} }, valid)).opened, false);
  assert.equal(h.manager.rootWindow, null);
});

test('browser home focuses a safe opener, or creates a clean root if its opener has closed', async () => {
  const scope = request();
  const url = protocol.buildDesktopWindowUrl(serverUrl, scope);
  const messages = []; let focused = 0, openedName, replacement;
  const root = { location: new URL(serverUrl), postMessage: (...data) => messages.push(data), focus: () => focused++ };
  const child = { location: new URL(url), opener: root };
  assert.deepEqual(await openWorkspaceHome(child), { opened: true });
  assert.deepEqual(messages, [[{ type: 'zhixu:desktop-target', ...request({ module: 'dashboard' }) }, serverUrl]]);
  root.closed = true;
  child.open = (address, name) => {
    assert.equal(address, ''); openedName = name;
    return { location: { href: 'about:blank', replace: value => { replacement = value; } }, focus: () => focused++ };
  };
  assert.deepEqual(await openWorkspaceHome(child), { opened: true });
  assert.match(openedName, /c50-u7-dashboard-home$/); assert.equal(replacement, `${serverUrl}/#/home/7/50`);
  assert.equal(focused, 2); assert.equal(child.location.href, url);
  child.open = () => null;
  assert.equal((await openWorkspaceHome(child)).opened, false);
});

test('each custom function gets a separate native window and revisiting it only focuses its draft', async () => {
  const h = fixture(); await h.manager.loadRoot();
  const root = h.event(h.windows[0]);
  const custom = id => request({ module: 'custom-modules', id });
  for (const id of [41, 42]) {
    assert.deepEqual(await h.manager.openBusinessWindow(root, custom(id)), { opened: true });
    const win = h.windows.at(-1), url = new URL(win.webContents.getURL());
    assert.equal(win.options.title, '智序 · 自定义功能');
    assert.deepEqual(protocol.readDesktopWindowTarget(url.search, url.hash), custom(id).target);
  }
  const first = h.windows[1], visits = [...first.loads], previous = first.focusCount;
  first.webContents.sent = [];
  await h.manager.openBusinessWindow(root, custom(41));
  assert.equal(h.windows.length, 3); assert.equal(first.focusCount, previous + 1);
  assert.deepEqual(first.loads, visits); assert.deepEqual(first.webContents.sent, []);
});

test('browser chat keeps one named popup, refuses a changed target and reports blocked opens for inline fallback', async t => {
  const previous = globalThis.window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const visits = [], target = { module: 'chat' };
  let focuses = 0, loads = 0;
  const child = {
    location: { href: 'about:blank', replace(url) { child.location = new URL(url); loads++; } },
    focus() { focuses++; },
  };
  globalThis.window = {
    location: new URL(serverUrl), screen: { availWidth: 1440, availHeight: 900 },
    open(...args) { visits.push(args); return child; },
  };
  for (let i = 0; i < 2; i++) assert.deepEqual(await openDesktopBusinessWindow(request(target)), { opened: true });
  assert.deepEqual(visits[0], visits[1]);
  assert.deepEqual(visits[0].slice(0, 2), ['', 'zhixu-business-c50-u7-chat']);
  assert.match(visits[0][2], /popup=yes,width=960,height=760,resizable=yes/);
  assert.equal(child.location.hash, '#/chat');
  assert.equal(loads, 1); assert.equal(focuses, 2);
  for (const scope of [{ companyId: 51 }, { userId: 8 }]) {
    assert.equal((await openDesktopBusinessWindow(request(target, scope))).opened, false);
    assert.notEqual(visits.at(-1)[1], visits[0][1]);
  }
  child.location.hash = '#/orders';
  assert.equal((await openDesktopBusinessWindow(request(target))).opened, false);
  assert.equal(focuses, 2);
  globalThis.window.open = () => null;
  assert.equal((await openDesktopBusinessWindow(request(target))).opened, false);
});

test('browser reuses only the exact custom function and never resets a live form', async t => {
  const tabs = new Map();
  const previous = globalThis.window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  globalThis.window = {
    location: new URL(serverUrl), screen: { availWidth: 1440, availHeight: 900 },
    open(address, name) {
      assert.equal(address, '');
      if (!tabs.has(name)) tabs.set(name, {
        location: { href: 'about:blank', replace(url) { tabs.get(name).location = new URL(url); } },
        focusCount: 0, focus() { this.focusCount++; },
        postMessage() { assert.fail('refocusing a function must not reapply its target'); },
      });
      return tabs.get(name);
    },
  };
  const custom = id => request({ module: 'custom-modules', id });
  for (const id of [41, 42, 41]) assert.deepEqual(await openDesktopBusinessWindow(custom(id)), { opened: true });
  const [first, second] = tabs.values();
  assert.equal(tabs.size, 2); assert.equal(first.focusCount, 2); assert.equal(second.focusCount, 1);
  first.location = second.location;
  assert.equal((await openDesktopBusinessWindow(custom(41))).opened, false);
  assert.equal(first.focusCount, 2);
});

test('all protocol modules have native Chinese window titles', async () => {
  const h = fixture(); await h.manager.loadRoot(); const root = h.event(h.windows[0]);
  for (const moduleId of protocol.DESKTOP_MODULES) {
    await h.manager.openBusinessWindow(root, request({ module: moduleId }));
    assert.notEqual(h.windows.at(-1).options.title, '智序 · 业务窗口', moduleId);
  }
});

test('HR functions open separate complete windows and reselecting one preserves its live form', async () => {
  const h = fixture(); await h.manager.loadRoot(); const root = h.event(h.windows[0]);
  for (const [module, title] of [['hr-departments', '部门档案'], ['hr-employees', '员工档案'], ['hr-permissions', '权限待确认']]) {
    assert.equal((await h.manager.openBusinessWindow(root, request({ module }))).opened, true);
    assert.equal(h.windows.at(-1).options.title, `智序 · ${title}`);
    assert.equal(new URL(h.windows.at(-1).webContents.getURL()).hash, `#/${module}`);
    assert.equal(h.windows.at(-1).options.parent, undefined);
  }
  assert.equal(h.windows.length, 4);
  const employee = h.windows[2], before = employee.loads.length;
  await h.manager.openBusinessWindow(root, request({ module: 'hr-employees' }));
  assert.equal(h.windows.length, 4); assert.equal(employee.loads.length, before);
});

test('native new windows, external navigations and embedded frames are denied', async () => {
  const h = fixture(); await h.manager.loadRoot(); const contents = h.windows[0].webContents;
  assert.deepEqual(contents.openHandler({ url: serverUrl }), { action: 'deny' });
  for (const name of ['will-navigate', 'will-redirect']) { const e = prevented(); e.url = 'https://evil.test/'; contents.emit(name, e); assert.ok(e.blocked); }
  const embedded = prevented(); Object.assign(embedded, { isMainFrame: false, url: `${serverUrl}/` }); contents.emit('will-frame-navigate', embedded); assert.ok(embedded.blocked);
  const main = prevented(); Object.assign(main, { isMainFrame: true, url: `${serverUrl}/#/orders` }); contents.emit('will-frame-navigate', main); assert.equal(main.blocked, false);
  const webview = prevented(); contents.emit('will-attach-webview', webview); assert.ok(webview.blocked);
});

test('unsaved unload keeps the window by default; only explicit native acceptance overrides', async () => {
  const h = fixture(); await h.manager.loadRoot(); const contents = h.windows[0].webContents;
  const keep = prevented(); contents.emit('will-prevent-unload', keep); assert.equal(keep.blocked, false);
  h.setAnswer(1); const discard = prevented(); contents.emit('will-prevent-unload', discard); assert.equal(discard.blocked, true);
});

test('closing the workspace leaves business windows alive and releases only its own identity', async () => {
  const h = fixture(); await h.manager.loadRoot(); await h.manager.openBusinessWindow(h.event(h.windows[0]), request());
  h.windows[0].close(); assert.equal(h.manager.rootWindow, null); assert.equal(h.manager.size, 1); assert.equal(h.windows[1].destroyed, false);
  h.manager.createRoot(); assert.equal(h.windows.length, 3); assert.equal(h.manager.size, 2);
});

test('session-change broadcasts no business payload and accepts no startup or child-frame authority', async () => {
  const h = fixture(); await h.manager.loadRoot(); await h.manager.openBusinessWindow(h.event(h.windows[0]), request());
  const child = h.windows[1]; child.webContents.sent = [];
  assert.equal(h.manager.sessionChanged(h.event(h.windows[0])), true);
  assert.deepEqual(child.webContents.sent, [{ channel: DESKTOP_CHANNELS.session, data: {} }]);
  child.webContents.mainFrame.url = startupUrl; assert.equal(h.manager.sessionChanged(h.event(child)), false);
});

test('startup retry cannot be triggered from arbitrary pages and load failure shows a recoverable local screen', async () => {
  const h = fixture(); await h.manager.loadRoot(); const root = h.windows[0];
  assert.equal(await h.manager.retryWindow(h.event(root)), false);
  root.rejectUrl = `${serverUrl}/`; await h.manager.loadRoot();
  assert.equal(root.webContents.getURL(), startupUrl);
  assert.equal(root.webContents.sent.at(-1).data.phase, 'error');
  assert.equal(await h.manager.retryWindow(h.event(root)), null);
  root.rejectUrl = null; assert.equal(await h.manager.loadRoot(), true);
});

test('preload exposes a narrow bridge and queues a target until the independent renderer is ready', () => {
  const listeners = new Map(), ipc = new EventEmitter(), emitted = []; let exposed;
  ipc.invoke = async (channel, request) => ({ channel, request }); ipc.send = () => {};
  vm.runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'zhixuDesktop'); exposed = value; } } }; },
    window: { addEventListener(name, handler) { listeners.set(name, handler); }, dispatchEvent(event) { emitted.push(event); } },
    document: { querySelector: () => null, getElementById: () => null },
    process: { argv: ['electron', '--zhixu-window-chrome=overlay-v1'] },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
  });
  assert.deepEqual(Object.keys(exposed), ['isDesktop', 'windowChrome', 'openBusinessWindow', 'notifySessionChanged']);
  assert.equal(exposed.windowChrome.style, 'overlay'); assert.equal(exposed.windowChrome.height, 44);
  assert.ok(Object.isFrozen(exposed.windowChrome));
  ipc.emit(DESKTOP_CHANNELS.target, {}, request()); assert.equal(emitted.length, 0);
  listeners.get('zhixu:desktop-ready')(); assert.equal(emitted.length, 1); assert.equal(emitted[0].detail.target.id, 9);
  listeners.get('zhixu:desktop-ready')(); assert.equal(emitted.length, 1);
  ipc.emit(DESKTOP_CHANNELS.target, {}, request({ module: 'orders', id: 10 })); assert.equal(emitted.length, 2);
  ipc.emit(DESKTOP_CHANNELS.session, {}); assert.equal(emitted[2].type, DESKTOP_CHANNELS.session); assert.equal(emitted[2].detail, undefined);
});

test('main lifecycle preserves existing forms and awaits non-destructive backend disposal', () => {
  const main = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /second-instance[\s\S]*?const existing = manager\.rootWindow; manager\.createRoot\(\); if \(!existing\) void connect\(\)/);
  assert.match(main, /will-quit[\s\S]*?event\.preventDefault\(\)[\s\S]*?backend\?\.dispose\(\)[\s\S]*?disposed = true; app\.quit\(\)/);
  assert.doesNotMatch(main, /stopOwnedNext:\s*true|\.destroy\(|process\.exit\(/);
  assert.match(main, /setPermissionRequestHandler\([^;]+callback\(false\)/);
  assert.match(main, /setPermissionCheckHandler\(\(\) => false\)/);
  assert.match(main, /certificate-error[^\n]+callback\(false\)/);
  const startup = readFileSync(new URL('../desktop/startup.html', import.meta.url), 'utf8');
  assert.match(startup, /script-src 'none'/); assert.doesNotMatch(startup, /<script\b|https?:\/\//);
});

test('preload enables the new caption only for new native windows, including the local startup page', () => {
  for (const enabled of [false, true]) {
    let exposed;
    const listeners = new Map(), toggled = [], ipc = new EventEmitter();
    ipc.invoke = async () => {}; ipc.send = () => {};
    vm.runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
      require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_name, value) { exposed = value; } } }),
      process: { argv: enabled ? ['electron', '--zhixu-window-chrome=overlay-v1'] : ['electron'] },
      window: { addEventListener(name, fn) { listeners.set(name, fn); }, dispatchEvent() {} },
      document: { querySelector: () => ({}), getElementById: () => null,
        documentElement: { classList: { toggle(name, active) { toggled.push({ name, active }); } } } },
    });
    assert.equal(exposed.windowChrome?.style, enabled ? 'overlay' : undefined);
    listeners.get('DOMContentLoaded')();
    assert.deepEqual(toggled, [{ name: 'has-window-chrome', active: enabled }]);
    assert.equal(exposed.close, undefined, 'caption buttons stay native, not privileged renderer IPC');
  }
});

test('desktop icons contain all Windows sizes and use the existing product mark', () => {
  const ico = readFileSync(new URL('../desktop/assets/zhixu.ico', import.meta.url));
  const png = readFileSync(new URL('../desktop/assets/zhixu.png', import.meta.url));
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(ico.readUInt16LE(0), 0); assert.equal(ico.readUInt16LE(2), 1);
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(4), sizes.length);
  for (let i = 0; i < sizes.length; i++) {
    const entry = 6 + i * 16, offset = ico.readUInt32LE(entry + 12), length = ico.readUInt32LE(entry + 8);
    assert.equal(ico[entry] || 256, sizes[i]); assert.equal(ico[entry + 1] || 256, sizes[i]);
    assert.ok(offset >= 6 + sizes.length * 16 && offset + length <= ico.length);
    assert.deepEqual(ico.subarray(offset, offset + 8), signature);
    assert.equal(ico.readUInt32BE(offset + 16), sizes[i]); assert.equal(ico.readUInt32BE(offset + 20), sizes[i]);
  }
  assert.deepEqual(png.subarray(0, 8), signature);
  assert.equal(png.readUInt32BE(16), 256); assert.equal(png.readUInt32BE(20), 256);
  const main = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /iconPath: path\.join\(directory, 'assets', 'zhixu\.png'\)/);
  const config = readFileSync(new URL('../next.config.ts', import.meta.url), 'utf8');
  assert.match(config, /devIndicators:\s*false/);
});
