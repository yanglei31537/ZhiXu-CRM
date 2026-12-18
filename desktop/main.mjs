import { app, BrowserWindow, dialog, ipcMain, Menu, screen, session } from 'electron';
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { DesktopBackendError, ensureBackend } from './backend.mjs';
import { createDesktopWindowManager, DESKTOP_CHANNELS, readDesktopOptions } from './window-manager.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(directory, '..');
const runtimeDirectory = path.join(projectRoot, 'work', 'desktop-runtime');
function logDiagnostic({ stage, code, message }) {
  // Only explicitly prepared diagnostic fields enter this log. Never write
  // raw exceptions, process.env, connection URLs, IPC requests or credentials.
  try {
    mkdirSync(runtimeDirectory, { recursive: true });
    const file = path.join(runtimeDirectory, 'desktop.log');
    try { if (statSync(file).size >= 5_000_000) return; } catch { /* First entry. */ }
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), stage, code, message })}\n`, 'utf8');
  } catch { /* A diagnostic write failure must not force-close business windows. */ }
}
function startupError(stage, error) {
  const safe = error instanceof DesktopBackendError && /^[a-z_]{1,80}$/.test(error.code)
    ? { stage, code: error.code, message: error.message.slice(0, 600) }
    : { stage, code: 'desktop_initialization_failed', message: '桌面运行环境未能正常初始化，请检查运行程序及工作目录权限。' };
  logDiagnostic(safe); return safe;
}
app.setName('智序');
if (process.platform === 'win32') app.setAppUserModelId('cn.zhixu.desktop.development');
app.enableSandbox();
let options;
try {
  options = readDesktopOptions(process.argv.slice(app.isPackaged ? 1 : 2), projectRoot);
  mkdirSync(options.profilePath, { recursive: true });
  for (const name of ['session', 'logs', 'crashes']) mkdirSync(path.join(options.profilePath, name), { recursive: true });
  app.setPath('userData', options.profilePath);
  app.setPath('sessionData', path.join(options.profilePath, 'session'));
  app.setPath('crashDumps', path.join(options.profilePath, 'crashes'));
  app.setAppLogsPath(path.join(options.profilePath, 'logs'));
} catch {
  logDiagnostic({ stage: 'options', code: 'invalid_desktop_options', message: '桌面启动参数或工作目录无效；本开发版仅支持本机回环 HTTP 服务。' });
  app.whenReady().then(() => { dialog.showErrorBox('智序启动参数无效', '请使用项目提供的启动入口。本开发版仅允许本机回环 HTTP，不接受远程地址、额外路径及不安全参数。'); app.quit(); });
}

if (options) {
  // A single app instance owns the shared profile and its native windows.
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    let manager, backend = null, connecting = null, disposed = false, disposing = null;
    async function connect() {
      if (connecting) return connecting;
      const host = manager.rootWindow || manager.createRoot();
      const hostAlive = () => manager.rootWindow === host && !host.isDestroyed();
      connecting = (async () => {
        await manager.showRootStatus({ phase: 'loading', message: '正在连接智序服务…' });
        try {
          backend = await ensureBackend({ serverUrl: options.serverUrl, projectRoot,
            onProgress: progress => { if (hostAlive()) void manager.showRootStatus({ phase: 'loading', message: progress.message }); } });
          if (hostAlive()) await manager.loadRoot();
        } catch (error) {
          const diagnostic = startupError('backend', error);
          if (hostAlive()) await manager.showRootStatus({ phase: 'error', message: `${diagnostic.message} 详情记录于 work/desktop-runtime/desktop.log。` });
        }
      })().finally(() => { connecting = null; });
      return connecting;
    }
    app.on('second-instance', () => { if (manager) { const existing = manager.rootWindow; manager.createRoot(); if (!existing) void connect(); } });
    app.on('activate', () => { if (manager && !manager.rootWindow) { manager.createRoot(); void connect(); } });
    app.on('certificate-error', (event, _contents, _url, _error, _certificate, callback) => { event.preventDefault(); callback(false); });
    app.on('window-all-closed', () => { app.quit(); });
    app.on('will-quit', event => {
      if (disposed) return;
      event.preventDefault();
      disposing ??= Promise.resolve().then(() => backend?.dispose()).catch(() => undefined)
        .finally(() => { disposed = true; app.quit(); });
    });
    app.whenReady().then(() => {
      session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      session.defaultSession.setPermissionCheckHandler(() => false);
      session.defaultSession.setDevicePermissionHandler(() => false);
      manager = createDesktopWindowManager({ BrowserWindow, screen, dialog,
        serverUrl: options.serverUrl, startupUrl: pathToFileURL(path.join(directory, 'startup.html')).href,
        preloadPath: path.join(directory, 'preload.cjs'), iconPath: path.join(directory, 'assets', 'zhixu.png'), protocol, onDiagnostic: logDiagnostic });
      ipcMain.handle(DESKTOP_CHANNELS.open, (event, request) => manager.openBusinessWindow(event, request));
      ipcMain.on(DESKTOP_CHANNELS.session, event => { manager.sessionChanged(event); });
      ipcMain.on(DESKTOP_CHANNELS.retry, async event => {
        if (!manager.isTrustedSender(event, true)) return;
        const result = await manager.retryWindow(event);
        if (result === null) void connect();
      });
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: '智序', submenu: [
        { label: '打开工作台', click: () => { const existing = manager.rootWindow; manager.createRoot(); if (!existing) void connect(); } },
        { type: 'separator' }, { label: '关闭当前窗口', role: 'close' }, { label: '退出智序', role: 'quit' },
      ] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]));
      manager.createRoot(); void connect();
    }).catch(error => { startupError('window', error); dialog.showErrorBox('智序启动失败', '桌面窗口未能初始化。请查看 work/desktop-runtime/desktop.log 后重试。'); app.quit(); });
  }
}
