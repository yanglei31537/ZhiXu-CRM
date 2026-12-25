import path from 'node:path';
import { normalizeCompanyUrl } from './company-connection.mjs';

export const DESKTOP_CHANNELS = Object.freeze({
  open: 'zhixu:desktop-open-business',
  target: 'zhixu:desktop-target',
  session: 'zhixu:desktop-session-changed',
  retry: 'zhixu:desktop-startup-retry',
  startup: 'zhixu:desktop-startup-state',
});

export function normalizeServerUrl(value = 'http://127.0.0.1:3001', options = {}) {
  if (options.mode && options.mode !== 'development') return normalizeCompanyUrl(value, options);
  if (typeof value !== 'string' || value.length > 2048) throw new Error('服务器地址无效。');
  let url;
  try { url = new URL(value); } catch { throw new Error('服务器地址无效。'); }
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname);
  const port = Number(url.port || 80);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !(url.protocol === 'http:' && loopback) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('本开发版只支持本机回环 HTTP 服务（端口 1024–65535），不接受远程地址、路径或账号参数。');
  }
  return url.origin;
}

export function readDesktopOptions(args, projectRoot) {
  let serverUrl;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--server-url') {
      if (serverUrl !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('服务器参数无效。');
      serverUrl = args[++i];
    } else if (arg.startsWith('--server-url=')) {
      if (serverUrl !== undefined) throw new Error('服务器参数重复。');
      serverUrl = arg.slice('--server-url='.length);
    } else throw new Error('不支持该桌面启动参数。');
  }
  return { serverUrl: normalizeServerUrl(serverUrl), profilePath: path.resolve(projectRoot, 'work', 'desktop-profile') };
}

export function isAllowedNavigation(value, serverUrl) {
  try {
    const url = new URL(value);
    // Business pages and login are the existing single-page root. Never turn
    // this desktop application into an arbitrary same-origin file/API browser.
    return url.origin === serverUrl && !url.username && !url.password && url.pathname === '/';
  } catch { return false; }
}

export function safeWindowBounds(workArea, offset = 0, size = { width: 1360, height: 860, minWidth: 640 }) {
  const width = Math.max(1, Math.min(size.width, Math.floor(workArea.width)));
  const height = Math.max(1, Math.min(size.height, Math.floor(workArea.height)));
  return {
    x: Math.round(workArea.x + Math.min(Math.max(0, (workArea.width - width) / 2 + offset), workArea.width - width)),
    y: Math.round(workArea.y + Math.min(Math.max(0, (workArea.height - height) / 2 + offset), workArea.height - height)),
    width, height, minWidth: Math.min(size.minWidth, width), minHeight: Math.min(480, height),
  };
}

// Start beside the active page on the pointer's screen. A separate BrowserWindow
// keeps normal Windows snap, resize, minimize and taskbar behaviour.
export function assistantWindowBounds(workArea) {
  const width = Math.max(1, Math.min(580, Math.floor(workArea.width)));
  const height = Math.max(1, Math.min(850, Math.floor(workArea.height)));
  return {
    x: Math.round(workArea.x + Math.max(0, workArea.width - width - 16)),
    y: Math.round(workArea.y + Math.max(0, (workArea.height - height) / 2)),
    width, height, minWidth: Math.min(390, width), minHeight: Math.min(480, height),
  };
}

const titles = Object.freeze({
  assistant: 'AI 助手', chat: '内部聊天',
  dashboard: '工作台', orders: '订单管理', customers: '客户档案', organization: '组织架构',
  'hr-departments': '部门档案', 'hr-employees': '员工档案', 'hr-permissions': '权限待确认',
  purchasing: '采购管理', 'purchase-receipts': '采购收货', 'sales-fulfillment': '销售发货',
  growth: '经营中心', 'sales-reservations': '销售库存预占', 'settlement-receivables': '应收管理',
  'settlement-payables': '应付管理', 'settlement-payments': '收付款记录', 'cash-accounts': '资金账户', 'cash-ledger': '资金流水',
  inventory: '库存管理', 'inventory-documents': '库存单据', 'inventory-opening': '库存期初',
  'inventory-transfers': '仓库调拨', 'inventory-stocktakes': '仓库盘点', 'warehouse-locations': '仓储位置',
  production: '生产管理', returns: '退货管理', quotations: '销售报价', crm: '客户关系',
  products: '商品档案', suppliers: '供应商', reports: '经营报表', tax: '开票管理',
  system: '系统设置', account: '账号设置', audit: '操作日志', migrations: '数据迁移',
  intake: '智能采集', review: '待审核订单', 'custom-modules': '自定义功能', maintenance: '系统运维',
});

function validScope(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Number.isInteger(value.companyId) && value.companyId > 0 && value.companyId <= 2147483647 &&
    Number.isInteger(value.userId) && value.userId > 0 && value.userId <= 2147483647;
}

/** Electron is injected so the security boundary can be tested without opening windows. */
export function createDesktopWindowManager({ BrowserWindow, screen, dialog, serverUrl, startupUrl, preloadPath, iconPath, protocol, connectionMode = 'development', allowInsecureLan = false, partition, onDiagnostic = () => {} }) {
  serverUrl = normalizeServerUrl(serverUrl, { mode: connectionMode, allowInsecureLan });
  const windows = new Map(), business = new Map();
  let rootWindow = null;

  function entryFor(sender) { return [...windows.values()].find(entry => entry.window.webContents === sender); }
  function trusted(event, allowStartup = false) {
    try {
      const entry = entryFor(event.sender);
      if (!entry || event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
      const url = event.senderFrame.url;
      return allowStartup ? url === startupUrl : isAllowedNavigation(url, serverUrl);
    } catch { return false; }
  }
  function focus(win) {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }
  function send(entry, channel, payload) {
    if (!entry.window.isDestroyed() && !entry.window.webContents.isDestroyed()) entry.window.webContents.send(channel, payload);
  }
  async function showStartup(entry, state) {
    entry.ready = false;
    entry.startupState = { phase: state.phase === 'error' ? 'error' : 'loading', message: String(state.message || '正在连接智序服务…').slice(0, 300) };
    try {
      if (entry.window.webContents.getURL() !== startupUrl) {
        entry.startupLoading ??= entry.window.loadURL(startupUrl).finally(() => { entry.startupLoading = null; });
        await entry.startupLoading;
      }
      send(entry, DESKTOP_CHANNELS.startup, entry.startupState);
    } catch { /* A closed window is not a backend failure. */ }
  }
  async function load(entry) {
    if (entry.window.isDestroyed()) return false;
    try {
      if (entry.startupLoading) await entry.startupLoading;
      await entry.window.loadURL(entry.url); return !entry.window.isDestroyed();
    }
    catch (error) {
      const code = typeof error?.code === 'string' && /^ERR_[A-Z_]{1,60}$/.test(error.code) ? error.code : 'page_load_failed';
      onDiagnostic({ stage: 'page', code, message: '业务页面加载失败；请检查本机服务是否运行，或是否被代理拦截。' });
      if (!entry.window.isDestroyed()) await showStartup(entry, { phase: 'error', message: '暂时无法连接智序服务。请确认服务器已启动，然后重试；不会修改业务数据。' });
      return false;
    }
  }
  function create(url, scope = null, target = null, key = null) {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const bounds = target?.module === 'assistant' ? assistantWindowBounds(area)
      : target?.module === 'chat' ? safeWindowBounds(area, 0, protocol.CHAT_WINDOW_SIZE)
      : safeWindowBounds(area, business.size % 6 * 18);
    const win = new BrowserWindow({
      ...bounds, title: target ? `智序 · ${titles[target.module] || '业务窗口'}` : '智序',
      show: false, backgroundColor: '#f7f7f5', autoHideMenuBar: true,
      // Keep Windows' real caption controls, resizing, Snap Layouts and close
      // lifecycle. Only the caption's appearance is supplied by our UI.
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#ffffff', symbolColor: '#424440', height: 44 },
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: { preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false,
        ...(partition ? { partition } : {}),
        additionalArguments: ['--zhixu-window-chrome=overlay-v1'],
        nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webSecurity: true,
        allowRunningInsecureContent: false, webviewTag: false, navigateOnDragDrop: false },
    });
    const entry = { window: win, url, scope, target, key, ready: false, startupState: { phase: 'loading', message: '正在打开智序…' } };
    windows.set(win.id, entry);
    if (key) business.set(key, entry);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.on('will-frame-navigate', event => {
      if (!event.isMainFrame || !isAllowedNavigation(event.url, serverUrl)) event.preventDefault();
    });
    for (const eventName of ['will-navigate', 'will-redirect']) win.webContents.on(eventName, (event, legacyUrl) => {
      if (!isAllowedNavigation(event.url || legacyUrl, serverUrl)) event.preventDefault();
    });
    win.webContents.on('page-title-updated', event => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
      if (win.webContents.getURL() === startupUrl) send(entry, DESKTOP_CHANNELS.startup, entry.startupState);
      else if (isAllowedNavigation(win.webContents.getURL(), serverUrl)) {
        entry.ready = true;
        if (entry.target) send(entry, DESKTOP_CHANNELS.target, { ...entry.scope, target: entry.target });
      }
      if (!win.isVisible()) win.show();
    });
    win.webContents.on('render-process-gone', () => {
      onDiagnostic({ stage: 'renderer', code: 'renderer_gone', message: '业务窗口渲染进程已退出，需重新连接并核对未确认操作。' });
      void showStartup(entry, { phase: 'error', message: '这个业务窗口已停止响应。重试只会重新打开页面；如有提交结果未确认，请先使用系统中的操作恢复核对。' });
    });
    win.webContents.on('will-prevent-unload', event => {
      // Electron prevents close by default; explicit acceptance is the only
      // path that overrides the renderer's unsaved/busy guard.
      const answer = dialog.showMessageBoxSync(win, { type: 'warning', title: '保留未完成的操作',
        message: '此窗口存在未保存内容或尚未确认的操作。',
        detail: '建议继续处理后再关闭。关闭不会撤销已提交的业务；结果未知时，下次打开仍需核对。',
        buttons: ['继续处理', '仍然关闭'], defaultId: 0, cancelId: 0, noLink: true });
      if (answer === 1) event.preventDefault();
    });
    win.once('closed', () => { windows.delete(win.id); if (key && business.get(key) === entry) business.delete(key); if (rootWindow === win) rootWindow = null; });
    return entry;
  }
  function createRoot(homeScope = null) {
    if (rootWindow && !rootWindow.isDestroyed()) { focus(rootWindow); return rootWindow; }
    // This is a normal, switchable workspace. The one-shot fragment only hints
    // which company to select after /auth/me has verified active membership.
    const hint = homeScope ? `#/home/${homeScope.userId}/${homeScope.companyId}` : '';
    const entry = create(`${serverUrl}/${hint}`); rootWindow = entry.window; rootWindow.maximize();
    void showStartup(entry, { phase: 'loading', message: connectionMode === 'development' ? '正在连接本地服务…' : '正在连接公司服务器…' });
    return rootWindow;
  }
  async function openHome(scope) {
    const existing = rootWindow && !rootWindow.isDestroyed();
    const win = createRoot(scope);
    const entry = windows.get(win.id);
    if (!existing) {
      // Publish the promise before yielding so double clicks share a single load.
      entry.openingHome = load(entry).then(opened => {
        if (opened) {
          entry.url = `${serverUrl}/`;
          focus(win);
        }
        return opened ? { opened: true } : { opened: false, reason: '工作台未连接成功，请在主窗口重试。' };
      }).finally(() => { entry.openingHome = null; });
    }
    if (entry.openingHome) return entry.openingHome;
    // Never reload a live root. The renderer checks both IDs and its normal
    // unsaved-work guard before changing the selected page.
    if (entry.ready) send(entry, DESKTOP_CHANNELS.target, { ...scope, target: { module: 'dashboard' } });
    return { opened: true };
  }
  async function openBusinessWindow(event, request) {
    if (!trusted(event) || !validScope(request) || Object.keys(request).some(key => !['companyId', 'userId', 'target'].includes(key))) return { opened: false, reason: '窗口请求不受信任。' };
    const target = protocol.validateDesktopWindowTarget(request.target);
    if (!target) return { opened: false, reason: '不支持该业务窗口。' };
    const scope = { companyId: request.companyId, userId: request.userId };
    const senderEntry = entryFor(event.sender);
    if (senderEntry.scope && (senderEntry.scope.companyId !== scope.companyId || senderEntry.scope.userId !== scope.userId)) return { opened: false, reason: '请回到工作台切换公司或账号。' };
    if (senderEntry.scope && target.module === 'dashboard') {
      if (Object.keys(target).length !== 1) return { opened: false, reason: '工作台不接受业务单据参数。' };
      return openHome(senderEntry.scope);
    }
    const key = protocol.desktopWindowName(scope, target.module, target.id);
    const existing = business.get(key);
    if (existing && !existing.window.isDestroyed()) {
      // Opening the module from the menu means focus only. It must not clear
      // a selected source or trigger an unsaved-form navigation prompt.
      // A custom module's id identifies the window itself, never a row to select.
      if (Object.keys(target).some(name => name !== 'module' && !(target.module === 'custom-modules' && name === 'id'))) {
        existing.target = target;
        if (existing.ready) send(existing, DESKTOP_CHANNELS.target, { ...scope, target });
      }
      focus(existing.window);
      return { opened: true };
    }
    let url;
    try { url = protocol.buildDesktopWindowUrl(serverUrl, { ...scope, target }); } catch { return { opened: false, reason: '业务窗口地址无效。' }; }
    if (!isAllowedNavigation(url, serverUrl)) return { opened: false, reason: '业务窗口地址无效。' };
    const entry = create(url, scope, target, key);
    await showStartup(entry, { phase: 'loading', message: '正在打开业务窗口…' });
    const opened = await load(entry);
    if (opened) focus(entry.window);
    return opened ? { opened: true } : { opened: false, reason: '窗口未连接成功，请在新窗口重试。' };
  }
  return {
    createRoot, openBusinessWindow, isTrustedSender: trusted,
    get rootWindow() { return rootWindow; },
    get size() { return windows.size; },
    async loadRoot() { const win = createRoot(); return load(windows.get(win.id)); },
    async showRootStatus(state) { const win = createRoot(); return showStartup(windows.get(win.id), state); },
    async retryWindow(event) { if (!trusted(event, true)) return false; const entry = entryFor(event.sender); return entry.scope ? load(entry) : null; },
    sessionChanged(event) {
      if (!trusted(event)) return false;
      for (const entry of windows.values()) if (entry.window.webContents !== event.sender) send(entry, DESKTOP_CHANNELS.session, {});
      return true;
    },
  };
}
