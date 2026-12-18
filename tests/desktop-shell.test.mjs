import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as protocol from '../lib/desktop-window-protocol.mjs';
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
    assert.deepEqual(win.options.titleBarOverlay, { color: '#12243d', symbolColor: '#f4f8ff', height: 44 });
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
