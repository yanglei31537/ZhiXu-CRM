import { app, BrowserWindow, dialog, clipboard, ipcMain, Menu, screen, session, shell } from 'electron';
import { fork } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { createDesktopWindowManager, DESKTOP_CHANNELS } from './window-manager.mjs';
import { cleanEnvironment } from './local-runtime.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
export async function startLocalDesktop({ resourcesRoot = process.resourcesPath, dataRoot, hideFirstLogin = false, trial = false, independent = false } = {}) {
  if (independent && (trial || dataRoot)) throw new Error('local_profile_conflict');
  if (trial && !dataRoot) throw new Error('local_trial_profile_required');
  const title = trial ? '智序 CRM 2.1 体验版' : independent ? '智序 CRM 2.2 · 独立工作区' : '智序本地版';
  app.setName(title); app.enableSandbox(); app.setAppUserModelId(trial ? 'cn.zhixu.trial21' : independent ? 'cn.zhixu.independent22' : 'cn.zhixu.local');
  const profile = dataRoot || path.join(app.getPath('appData'), independent ? 'ZhiXu-Local-2.2-Independent' : 'ZhiXu-Local');
  mkdirSync(profile, { recursive: true });
  for (const sub of ['session', 'logs', 'crashes']) mkdirSync(path.join(profile, sub), { recursive: true });
  app.setPath('userData', profile); app.setPath('sessionData', path.join(profile, 'session'));
  app.setPath('crashDumps', path.join(profile, 'crashes')); app.setAppLogsPath(path.join(profile, 'logs'));
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  let manager, worker, connection, starting, quitting = false;
  app.on('certificate-error', (event, _contents, _url, _error, _certificate, callback) => { event.preventDefault(); callback(false); });
  // A second shortcut click should only focus the existing window. Reloading it
  // would interrupt an in-progress edit or submission.
  app.on('second-instance', () => {
    if (!manager) return;
    const existing = manager.rootWindow;
    manager.createRoot();
    if (!existing) void connect();
  });
  app.on('activate', () => { if (manager && !manager.rootWindow) { manager.createRoot(); void connect(); } });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', event => {
    if (quitting || !worker || worker.exitCode !== null) return;
    event.preventDefault(); quitting = true;
    worker.once('exit', () => app.quit());
    if (worker.connected) worker.send({ action: 'stop' });
    // A disconnected worker already received its disconnect event and is stopping.
  });
  async function credentials() {
    const file = path.join(profile, '首次登录信息.txt');
    const text = await readFile(file, 'utf8').catch(() => '首次登录文件已删除。请使用你设置的账号和密码登录。');
    const result = await dialog.showMessageBox(manager?.rootWindow, { title: title + ' · 首次登录', message: text,
      detail: '登录后请修改临时密码。此文件保存在本地数据目录，可以在“智序”菜单中再次查看。', buttons: ['进入系统', '复制临时密码'], defaultId: 0 });
    const temporary = text.match(/临时密码：([^\r\n]+)/)?.[1];
    if (result.response === 1 && temporary) clipboard.writeText(temporary);
  }
  async function connect() {
    if (starting) return starting;
    if (connection) {
      const ready = await fetch(`${connection}/api/ready`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (ready?.ok) { await manager.loadRoot(); return; }
      connection = null;
    }
    starting = (async () => {
      await manager.showRootStatus({ phase: 'loading', message: '正在启动' + title + '…' });
      if (worker && worker.exitCode === null) {
        await new Promise(resolve => { worker.once('exit', resolve); worker.send({ action: 'stop' }); });
      }
      // External Node cannot read Electron's app.asar virtual filesystem.
      worker = fork(path.join(resourcesRoot, 'local-runtime/local-worker.mjs'), [], { execPath: path.join(resourcesRoot, 'runtime/node/node.exe'),
        env: cleanEnvironment({}), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      try {
        const result = await new Promise((resolve, reject) => {
          worker.on('message', message => {
            if (message.type === 'progress') void manager.showRootStatus({ phase: 'loading', message: message.text });
            if (message.type === 'ready') resolve(message);
            if (message.type === 'failure') reject(new Error(message.code));
          });
          worker.once('error', () => reject(new Error('local_worker_start_failed')));
          worker.once('exit', () => { if (!quitting) { connection = null; reject(new Error('local_worker_stopped')); } });
          worker.send({ action: 'start', resourcesRoot, dataRoot: profile });
        });
        connection = result.serverUrl;
        // The initial local status window has no business form; replace only this startup window.
        const old = manager.rootWindow;
        manager = createManager(connection); manager.createRoot(); await manager.loadRoot();
        old?.destroy();
        if (result.firstStart && !hideFirstLogin) await credentials();
      } catch (error) {
        await manager.showRootStatus({ phase: 'error', message: `本地启动未完成（${/^local_[a-z_]+$/.test(error.message) ? error.message : 'local_start_failed'}）。数据未清空，请重试；仍失败时请保留本地数据目录。` });
      }
    })().finally(() => { starting = null; });
    return starting;
  }
  function createManager(serverUrl) {
    return createDesktopWindowManager({ BrowserWindow, screen, dialog, protocol, serverUrl,
      startupUrl: pathToFileURL(path.join(directory, 'startup.html')).href,
      preloadPath: path.join(directory, 'preload.cjs'), iconPath: path.join(directory, 'assets/zhixu.png') });
  }
  await app.whenReady();
  await session.defaultSession.setProxy({ mode: 'direct' });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setDevicePermissionHandler(() => false);
  manager = createManager('http://127.0.0.1:3001');
  ipcMain.handle(DESKTOP_CHANNELS.open, (event, request) => manager.openBusinessWindow(event, request));
  ipcMain.on(DESKTOP_CHANNELS.session, event => manager.sessionChanged(event));
  ipcMain.on(DESKTOP_CHANNELS.retry, event => { if (manager.isTrustedSender(event, true)) void connect(); });
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: '智序', submenu: [
    { label: '打开工作台', click: () => { const existing = manager.rootWindow; manager.createRoot(); if (!existing) void connect(); } },
    { label: '首次登录信息', click: () => { void credentials(); } },
    { label: '打开本地数据目录', click: () => { void shell.openPath(profile); } },
    { label: '使用浏览器打开', click: () => { if (connection) void shell.openExternal(connection); } },
    { type: 'separator' }, { label: '退出智序', role: 'quit' },
  ] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]));
  manager.createRoot(); await connect();
  return { get manager() { return manager; }, get connection() { return connection; }, profile };
}
