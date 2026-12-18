import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import * as connectionTools from '../desktop/company-connection.mjs';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { createDesktopWindowManager, DESKTOP_CHANNELS } from '../desktop/window-manager.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = readFileSync(path.join(root, 'desktop/company-app.mjs'), 'utf8');
const sourceWithoutImports = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
const channel = 'zhixu:company-connection';
const savedConnection = { serverUrl: 'https://192.168.1.20', allowInsecureLan: false };

async function fixture(mode, saved = null, offline = false, options = {}) {
  const windows = [], writes = [], checks = [], dialogs = [], opened = [], sessions = new Map();
  let liveSaved = saved;
  class Contents extends EventEmitter {
    constructor() { super(); this.mainFrame = { url: '' }; this.sent = []; }
    isDestroyed() { return false; }
    getURL() { return this.mainFrame.url; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
    send(channel, data) { this.sent.push({ channel, data }); }
  }
  class Window extends EventEmitter {
    constructor(options) { super(); this.id = windows.length + 1; this.options = options; this.webContents = new Contents(); this.loads = []; this.visible = false; this.destroyed = false; windows.push(this); }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isVisible() { return this.visible; }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    maximize() {}
    async loadURL(url) { this.loads.push(url); this.webContents.mainFrame.url = url; await Promise.resolve(); this.webContents.emit('did-finish-load'); }
    close() { this.destroyed = true; this.emit('closed'); }
  }
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, setName() {}, enableSandbox() {}, setAppUserModelId() {}, setPath() {},
    setAppLogsPath() {}, requestSingleInstanceLock: () => true, whenReady: async () => {}, quit() { app.quitCalled = true; } });
  const ipc = new EventEmitter(); ipc.handlers = new Map(); ipc.handle = (name, fn) => ipc.handlers.set(name, fn);
  const context = vm.createContext({
    ...connectionTools, app, BrowserWindow: Window, ipcMain: ipc, path, pathToFileURL, protocol, createDesktopWindowManager, DESKTOP_CHANNELS,
    process: { platform: 'win32', argv: ['electron', 'desktop/entry.mjs'], env: { ProgramData: 'C:/ProgramData', PUBLIC: 'C:/Users/Public' } },
    mkdirSync: () => {}, readFile: async () => { throw new Error('no file selected'); },
    writeFile: async (...args) => writes.push(args), stat: async () => ({ size: 1, isFile: () => true }),
    readConnection: async () => liveSaved,
    saveConnection: async (_profile, _mode, connection) => { liveSaved = connection; writes.push(connection); return connection; },
    inspectServerInstallation: async () => ({ found: true, complete: true, addresses: [savedConnection.serverUrl] }),
    listServerLanAddresses: () => [{ adapter: 'WLAN', address: '192.168.1.20' }],
    probeCompanyServer: async (connection, edition, fetcher) => { checks.push({ connection, edition });
      if (offline) throw new connectionTools.CompanyConnectionError('offline', '服务器离线，不会创建本地数据库。');
      await fetcher(`${connection.serverUrl}/api/health`, { credentials: 'omit' }); return { ready: true }; },
    screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    session: { fromPartition(partition) { if (!sessions.has(partition)) sessions.set(partition, {
      setPermissionRequestHandler(fn) { this.permission = fn; }, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
      async setProxy(options) { this.proxy = options; }, async fetch(url, init) { this.lastFetch = { url, init }; },
    }); return sessions.get(partition); } },
    Menu: { buildFromTemplate: value => value, setApplicationMenu(value) { context.menu = value; } },
    shell: { openPath: async file => { opened.push(file); return ''; } },
    dialog: { showMessageBox: async (_window, detail) => { dialogs.push(detail); return { response: options.confirmation ?? 0 }; },
      showMessageBoxSync: () => 0, showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
  });
  vm.runInContext(sourceWithoutImports + '\nglobalThis.start = startCompanyDesktop;', context);
  await context.start({ mode, projectRoot: root, configureLan: options.configureLan });
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const panel = () => windows.find(win => win.webContents.getURL().endsWith('/connection.html'));
  const invoke = (action, payload, customEvent) => ipc.handlers.get(channel)(customEvent || event(panel()), action, payload);
  return { windows, writes, checks, dialogs, opened, sessions, app, ipc, panel, event, invoke, context };
}

test('employee startup has only a local connection page and cannot invoke host/maintenance operations', async () => {
  const h = await fixture('employee'); assert.equal(h.windows.length, 1); assert.ok(h.panel());
  const state = await h.invoke('state'); assert.equal(state.state.mode, 'employee'); assert.equal(state.state.installed, null);
  assert.equal(state.state.lanAddresses.length, 0); assert.equal(h.checks.length, 0);
  for (const action of ['install', 'maintenance', 'export', 'configure-lan', 'spawn', 'initialize']) {
    assert.equal((await h.invoke(action, savedConnection)).ok, false);
  }
  assert.equal(h.opened.length, 0); assert.equal(h.dialogs.length, 0); assert.equal(h.writes.length, 0);
});

test('remote pages and subframes cannot impersonate the local connection control window', async () => {
  const h = await fixture('server'), panel = h.panel();
  const subframe = { sender: panel.webContents, senderFrame: { url: panel.webContents.getURL() } };
  assert.equal((await h.invoke('install', null, subframe)).ok, false);
  assert.equal((await h.invoke('configure-lan', null, subframe)).ok, false);
  panel.webContents.mainFrame.url = `${savedConnection.serverUrl}/`;
  assert.equal((await h.invoke('maintenance', null, h.event(panel))).ok, false);
  assert.equal((await h.invoke('configure-lan', null, h.event(panel))).ok, false);
  assert.equal(h.opened.length, 0);
});

test('employee binds a company server, then opens real business windows using that same origin', async () => {
  const h = await fixture('employee');
  assert.equal((await h.invoke('connect', savedConnection)).ok, true);
  assert.equal(h.writes.length, 1);
  const workspace = h.windows.find(win => win.webContents.getURL() === `${savedConnection.serverUrl}/`);
  assert.ok(workspace); assert.notEqual(workspace.options.webPreferences.partition, undefined);
  const result = await h.ipc.handlers.get(DESKTOP_CHANNELS.open)(h.event(workspace), { companyId: 7, userId: 3, target: { module: 'orders' } });
  assert.equal(result.opened, true);
  const business = h.windows.at(-1);
  assert.equal(new URL(business.webContents.getURL()).origin, savedConnection.serverUrl);
  assert.equal(business.options.webPreferences.partition, workspace.options.webPreferences.partition);
  assert.equal(business.options.webPreferences.nodeIntegration, false); assert.equal(business.options.webPreferences.sandbox, true);
  assert.equal(h.sessions.values().next().value.proxy.mode, 'direct');
});

test('server change saves for next launch without reloading or destroying unsaved employee windows', async () => {
  const h = await fixture('employee'); await h.invoke('connect', savedConnection);
  const workspace = h.windows[1], loads = workspace.loads.length;
  const next = { serverUrl: 'https://192.168.1.21', allowInsecureLan: false };
  const result = await h.invoke('connect', next);
  assert.equal(result.ok, false); assert.match(result.message, /已保存/);
  assert.equal(workspace.loads.length, loads); assert.equal(workspace.destroyed, false);
  assert.equal(h.writes.at(-1).serverUrl, next.serverUrl);
  assert.equal((await h.invoke('state')).state.active.serverUrl, savedConnection.serverUrl);
});

test('saved employee connection auto opens company workspace; offline keeps settings and never boots a backend', async () => {
  const online = await fixture('employee', savedConnection);
  assert.equal(online.panel(), undefined); assert.equal(online.windows[0].webContents.getURL(), `${savedConnection.serverUrl}/`);
  const offline = await fixture('employee', savedConnection, true);
  assert.ok(offline.panel()); assert.equal(offline.windows.length, 1); assert.equal(offline.writes.length, 0);
  assert.equal((await offline.invoke('state')).state.saved.serverUrl, savedConnection.serverUrl);
  assert.match((await offline.invoke('state')).state.notice, /离线/);
  assert.equal(offline.opened.length, 0);
  assert.doesNotMatch(source, /ensureBackend|initdb|DATABASE_URL|pg_ctl|Start-Service|['"]\.env/);
});

test('server panel is distinct, exposes no account elevation and requires native confirmation for installation', async () => {
  const h = await fixture('server');
  const state = await h.invoke('state'); assert.equal(state.state.mode, 'server'); assert.equal(state.state.installed.complete, true);
  await h.invoke('install'); assert.equal(h.dialogs.length, 1); assert.equal(h.dialogs[0].defaultId, 0); assert.equal(h.opened.length, 0);
  await h.invoke('maintenance'); assert.equal(h.dialogs.length, 2); assert.equal(h.opened.length, 0);
  const exported = await h.invoke('export', { serverUrl: 'http://127.0.0.1:3000' });
  assert.equal(exported.ok, false); assert.equal(h.writes.length, 0);
  assert.equal(state.state.role, undefined); assert.equal(state.state.userId, undefined);
});

test('employee packaging is allowlisted and cannot include server data, setup, or dev bootstrap', () => {
  const build = readFileSync(path.join(root, 'scripts/Build-Company-Desktop.ps1'), 'utf8');
  assert.match(build, /Employee' -and \$ServerBundle/);
  assert.match(build, /\$Edition -eq 'Server'[\s\S]+production/);
  assert.doesNotMatch(build, /Copy-Item[^\r\n]*(\.env|drizzle|postgres|backend\.mjs|main\.mjs)/i);
  assert.match(build, /OutputDirectory must not already exist/);
  assert.match(build, /if \(\$Edition -eq 'Server'\) \{ \$desktopFiles \+= @\('server-network.mjs', 'configure-lan.ps1'\) \}/);
  const employee = readFileSync(path.join(root, 'desktop/employee.mjs'), 'utf8');
  assert.match(employee, /mode: 'employee'/);
  assert.doesNotMatch(employee, /^import[^\n]*backend/m);
  const panel = readFileSync(path.join(root, 'desktop/connection.html'), 'utf8');
  assert.match(panel, /script-src 'none'/); assert.doesNotMatch(panel, /<script|onclick=/);
  const preload = readFileSync(path.join(root, 'desktop/connection-preload.cjs'), 'utf8');
  assert.doesNotMatch(preload, /innerHTML|exposeInMainWorld|eval\(/);
});

test('one-click LAN configuration requires confirmation; cancelling or UAC cancellation does not save an address', async () => {
  let calls = 0;
  const configureLan = async () => { calls++; return { cancelled: true }; };
  const h = await fixture('server', null, false, { configureLan });
  assert.equal((await h.invoke('configure-lan')).ok, true); assert.equal(calls, 0); assert.equal(h.writes.length, 0);
  const accepted = await fixture('server', null, false, { configureLan, confirmation: 1 });
  const result = await accepted.invoke('configure-lan');
  assert.match(result.message, /已取消/); assert.equal(calls, 1); assert.equal(accepted.writes.length, 0);
});

test('successful LAN operation saves only server profile after health verification, without opening or connecting employee/workbench windows', async () => {
  let args;
  const h = await fixture('server', null, false, { confirmation: 1, configureLan: async options => {
    args = options; options.onProgress('配置中'); return { connection: savedConnection };
  } });
  const result = await h.invoke('configure-lan');
  assert.equal(result.ok, true); assert.equal(result.updatedConnection.serverUrl, savedConnection.serverUrl);
  assert.equal(h.writes.length, 1); assert.equal(h.checks.length, 1); assert.equal(h.windows.length, 1);
  assert.ok(args.managerPath.endsWith(path.join('server-deployment', 'Manage-System.exe')));
  assert.equal(h.panel().webContents.sent.at(-1).channel, 'zhixu:lan-progress');
  assert.equal((await h.invoke('state')).state.configuringNetwork, false);
});

test('LAN operation disallows renderer commands and refuses to interrupt open business windows', async () => {
  let calls = 0;
  const h = await fixture('server', null, false, { confirmation: 1, configureLan: async () => { calls++; } });
  assert.equal((await h.invoke('configure-lan', { command: 'anything' })).ok, false);
  await h.invoke('connect', savedConnection);
  assert.match((await h.invoke('configure-lan')).message, /关闭本机/);
  assert.equal(calls, 0); assert.equal(h.dialogs.length, 0);
});

test('operation failure and failed postcheck preserve prior address', async () => {
  const failure = await fixture('server', savedConnection, false, { confirmation: 1,
    configureLan: async () => { throw new connectionTools.CompanyConnectionError('failed', '配置失败'); } });
  assert.equal((await failure.invoke('configure-lan')).ok, false); assert.equal(failure.writes.length, 0);
  const offline = await fixture('server', savedConnection, true, { confirmation: 1,
    configureLan: async () => ({ connection: savedConnection }) });
  assert.equal((await offline.invoke('configure-lan')).ok, false); assert.equal(offline.writes.length, 0);
  assert.equal((await offline.invoke('state')).state.configuringNetwork, false);
});

test('in-flight configuration rejects duplicate operations and prevents closing/quit until the elevated transaction finishes', async () => {
  let finish;
  const h = await fixture('server', null, false, { confirmation: 1,
    configureLan: () => new Promise(resolve => { finish = resolve; }) });
  const operation = h.invoke('configure-lan'); await new Promise(resolve => setImmediate(resolve));
  assert.match((await h.invoke('configure-lan')).message, /上一步/);
  let prevented = 0;
  h.panel().emit('close', { preventDefault: () => prevented++ });
  h.app.emit('before-quit', { preventDefault: () => prevented++ }); assert.equal(prevented, 2);
  finish({ cancelled: true }); await operation;
  h.app.emit('before-quit', { preventDefault: () => prevented++ }); assert.equal(prevented, 2);
});

test('desktop entries do not block Electron ready on ESM evaluation', () => {
  for (const entry of ['employee', 'server']) {
    const code = readFileSync(path.join(root, `desktop/${entry}.mjs`), 'utf8');
    assert.doesNotMatch(code, /^await startCompanyDesktop/m);
    assert.match(code, /void startCompanyDesktop/);
  }
  assert.match(source, /mkdirSync\(profile/);
  assert.doesNotMatch(source, /await mkdir\(/);
});
