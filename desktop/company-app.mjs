import { app, BrowserWindow, dialog, ipcMain, Menu, screen, session, shell } from 'electron';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as protocol from '../lib/desktop-window-protocol.mjs';
import { createDesktopWindowManager, DESKTOP_CHANNELS } from './window-manager.mjs';
import { CompanyConnectionError, normalizeConnection, connectionPartition, readConnection, saveConnection,
  serializeEmployeeConnection, parseEmployeeConnection, probeCompanyServer, listServerLanAddresses, inspectServerInstallation } from './company-connection.mjs';

export const COMPANY_CHANNEL = 'zhixu:company-connection';
const safeError = error => error instanceof CompanyConnectionError ? error.message : '操作未完成，请检查文件权限或连接设置后重试。';

export async function startCompanyDesktop({ mode, projectRoot, configureLan }) {
  if (!['server', 'employee'].includes(mode)) throw new Error('Invalid edition');
  // No remotely supplied paths or switches: each edition has a fixed entry point.
  if (process.argv.slice(app.isPackaged ? 1 : 2).length) throw new Error('This entry point does not accept command-line switches.');
  const label = mode === 'server' ? '智序服务器端' : '智序员工端';
  app.setName(label); app.enableSandbox();
  if (process.platform === 'win32') app.setAppUserModelId(`cn.zhixu.${mode}`);
  // Keep development output in the project directory; packaged employee profiles belong to each OS user.
  const profile = app.isPackaged ? path.join(app.getPath('appData'), `ZhiXu-${mode}`)
    : path.join(projectRoot, 'work', `desktop-${mode}-profile`);
  // These paths must be configured synchronously before Electron emits ready.
  mkdirSync(profile, { recursive: true });
  for (const name of ['session', 'crashes', 'logs']) mkdirSync(path.join(profile, name), { recursive: true });
  app.setPath('userData', profile); app.setPath('sessionData', path.join(profile, 'session'));
  app.setPath('crashDumps', path.join(profile, 'crashes')); app.setAppLogsPath(path.join(profile, 'logs'));
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  const directory = path.join(projectRoot, 'desktop'), panelUrl = pathToFileURL(path.join(directory, 'connection.html')).href;
  const installRoot = path.join(process.env.ProgramData || 'C:\\ProgramData', 'ZhiXuSystem');
  const commonDesktop = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
  let panel = null, manager = null, active = null, saved = null, busy = false, notice = '', configuringNetwork = false;
  function networkProgress(message) {
    if (panel && !panel.isDestroyed()) panel.webContents.send('zhixu:lan-progress', message);
  }
  const prepared = new Set();
  app.on('certificate-error', (event, _contents, _url, _error, _certificate, callback) => { event.preventDefault(); callback(false); });
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => { void showPanel(); });
  app.on('activate', () => { void showPanel(); });
  app.on('before-quit', event => {
    if (configuringNetwork) { event.preventDefault(); networkProgress('内网配置尚未结束，请等待结果后再退出。'); }
  });
  await app.whenReady();

  function prepareSession(connection) {
    const partition = connectionPartition(mode, connection), ses = session.fromPartition(partition);
    if (!prepared.has(partition)) {
      ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false); ses.setDevicePermissionHandler(() => false);
      prepared.add(partition);
    }
    return { partition, ses };
  }
  async function check(connection) {
    const { ses } = prepareSession(connection);
    // Direct applies only to this app's LAN session, never Windows/global proxy settings.
    await ses.setProxy({ mode: 'direct' });
    return probeCompanyServer(connection, mode, (url, init) => ses.fetch(url, init));
  }
  function trustedPanel(event) {
    return panel && !panel.isDestroyed() && event.sender === panel.webContents &&
      event.senderFrame === panel.webContents.mainFrame && event.senderFrame.url === panelUrl;
  }
  async function state() {
    let installed = mode === 'server' ? await inspectServerInstallation(installRoot) : null;
    if (mode === 'server' && !installed.found) {
      try {
        const file = path.join(commonDesktop, 'ZhiXu-Company-Connection.json');
        if ((await stat(file)).size <= 4096) {
          const hint = parseEmployeeConnection(await readFile(file, 'utf8'));
          installed = { ...installed, addresses: [hint.serverUrl], message: '已读取服务器连接文件；是否在线请点击测试连接。' };
        }
      } catch { /* Legacy installation may not yet have a public, non-secret descriptor. */ }
    }
    return { mode, label, saved, active, notice, installed, configuringNetwork,
      lanAddresses: mode === 'server' ? listServerLanAddresses() : [] };
  }
  async function showPanel() {
    if (panel && !panel.isDestroyed()) { if (panel.isMinimized()) panel.restore(); panel.show(); panel.focus(); return; }
    panel = new BrowserWindow({ width: 920, height: 740, minWidth: 640, minHeight: 520, show: false,
      title: label, autoHideMenuBar: true, backgroundColor: '#f3f6fb', icon: path.join(directory, 'assets', 'zhixu.png'),
      titleBarStyle: 'hidden', titleBarOverlay: { color: '#12243d', symbolColor: '#f4f8ff', height: 44 },
      webPreferences: { preload: path.join(directory, 'connection-preload.cjs'), sandbox: true, contextIsolation: true,
        nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false } });
    panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const eventName of ['will-navigate', 'will-redirect', 'will-frame-navigate', 'will-attach-webview']) panel.webContents.on(eventName, event => event.preventDefault());
    const win = panel;
    win.on('close', event => {
      if (configuringNetwork) { event.preventDefault(); networkProgress('内网配置尚未结束，请等待结果后再关闭窗口。'); }
    });
    win.once('closed', () => { if (panel === win) panel = null; });
    await win.loadURL(panelUrl);
    if (!win.isDestroyed()) win.show();
  }
  async function openWorkbench(connection) {
    if (configuringNetwork) throw new CompanyConnectionError('lan_busy', '内网配置尚未结束，请稍后打开工作台。');
    if (manager && manager.size > 0 && active?.serverUrl !== connection.serverUrl) {
      throw new CompanyConnectionError('restart_required', '连接已保存。为保留当前未完成的业务，请关闭所有智序窗口后重新打开，再连接新服务器。');
    }
    await check(connection);
    if (!manager || manager.size === 0) {
      active = connection;
      manager = createDesktopWindowManager({ BrowserWindow, screen, dialog, protocol,
        serverUrl: connection.serverUrl, connectionMode: mode, allowInsecureLan: connection.allowInsecureLan,
        partition: prepareSession(connection).partition,
        startupUrl: pathToFileURL(path.join(directory, 'startup.html')).href,
        preloadPath: path.join(directory, 'preload.cjs'), iconPath: path.join(directory, 'assets', 'zhixu.png') });
    }
    const existing = manager.rootWindow;
    manager.createRoot();
    if (!existing) await manager.loadRoot();
  }
  ipcMain.handle(DESKTOP_CHANNELS.open, (event, request) => manager?.openBusinessWindow(event, request) ?? { opened: false });
  ipcMain.on(DESKTOP_CHANNELS.session, event => manager?.sessionChanged(event));
  ipcMain.on(DESKTOP_CHANNELS.retry, async event => {
    if (!manager?.isTrustedSender(event, true) || !active || busy) return;
    busy = true;
    try { await check(active); if (await manager.retryWindow(event) === null) await manager.loadRoot(); }
    catch (error) { await manager.showRootStatus({ phase: 'error', message: safeError(error) }); }
    finally { busy = false; }
  });
  ipcMain.handle(COMPANY_CHANNEL, async (event, action, payload) => {
    if (!trustedPanel(event)) return { ok: false, message: '连接设置只允许在本机的连接窗口中操作。' };
    if (action === 'state') return { ok: true, state: await state() };
    if (busy) return { ok: false, message: '上一步尚未完成，请稍候。' };
    busy = true;
    try {
      if (['test', 'connect', 'save'].includes(action)) {
        const clean = normalizeConnection(payload, mode);
        await check(clean);
        if (action !== 'test') saved = await saveConnection(profile, mode, clean);
        if (action === 'connect') await openWorkbench(clean);
        return { ok: true, message: action === 'test' ? '已连接到智序服务；账号与公司权限将在登录时由服务器验证。'
          : action === 'save' ? '已保存。新地址在下次启动时使用，不会中断当前业务窗口。' : '已打开公司工作台。', state: await state() };
      }
      if (action === 'import') {
        const result = await dialog.showOpenDialog(panel, { title: '选择公司服务器连接文件', properties: ['openFile'], filters: [{ name: '智序连接文件', extensions: ['json'] }] });
        if (result.canceled) return { ok: true, message: '已取消导入。' };
        const file = result.filePaths[0];
        if ((await stat(file)).size > 4096) throw new CompanyConnectionError('file_size', '请选择智序连接文件，不是数据库或安装包。');
        return { ok: true, imported: parseEmployeeConnection(await readFile(file, 'utf8')), message: '已读取地址，请核对后点击“连接并进入”。导入不会自动连接或授予账号权限。' };
      }
      if (mode !== 'server') throw new CompanyConnectionError('server_only', '员工端没有安装、运维或导出服务器配置的权限。');
      if (action === 'configure-lan') {
        if (payload !== undefined && payload !== null) throw new CompanyConnectionError('invalid_configuration', '内网配置不接受自定义命令或安装路径。');
        if (manager?.size > 0) throw new CompanyConnectionError('close_workbench', '请先保存业务并关闭本机智序工作台和业务窗口，再配置内网。服务器管理窗口保留即可。');
        const confirmation = await dialog.showMessageBox(panel, { type: 'question', title: '一键配置内网',
          message: '自动配置这台电脑的公司内网入口？',
          detail: '将使用当前内网 IP，配置 HTTPS、本机防火墙和服务自启动，并重启智序服务。其他员工会短暂断开，请先保存工作。不会修改路由器、固定 IP、账号权限或业务数据，也不会连接员工端。随后需要确认 Windows 管理员授权。',
          buttons: ['取消', '开始配置'], defaultId: 0, cancelId: 0, noLink: true });
        if (confirmation.response !== 1) return { ok: true, message: '已取消，未执行内网配置。' };
        configuringNetwork = true;
        try {
          const configure = configureLan || (await import('./server-network.mjs')).configureServerLan;
          const result = await configure({ directory,
            managerPath: path.join(app.isPackaged ? process.resourcesPath : path.join(projectRoot, 'work'), 'server-deployment', 'Manage-System.exe'),
            check, listAddresses: listServerLanAddresses, onProgress: networkProgress });
          if (result.cancelled) return { ok: true, message: '已取消 Windows 管理员授权，未执行内网配置。' };
          const clean = normalizeConnection(result.connection, 'employee');
          await check(clean); // Revalidate before persisting; launcher exit alone is not success.
          saved = await saveConnection(profile, mode, clean);
          notice = `内网配置完成，本机 HTTPS 验证通过：${clean.serverUrl}。员工设备的实际连接尚未验证。`;
          configuringNetwork = false;
          return { ok: true, message: notice, updatedConnection: clean, state: await state() };
        } finally { configuringNetwork = false; }
      }
      if (action === 'export') {
        const clean = normalizeConnection(payload, 'employee'); // Reject server-local addresses in employee handoff.
        await check(clean);
        const text = serializeEmployeeConnection(clean);
        const result = await dialog.showSaveDialog(panel, { title: '导出员工连接文件（不含密码）', defaultPath: '智序公司连接.json', filters: [{ name: '智序连接文件', extensions: ['json'] }] });
        if (result.canceled || !result.filePath) return { ok: true, message: '已取消导出。' };
        await writeFile(result.filePath, text, 'utf8');
        return { ok: true, message: '连接文件已导出。员工端导入后，仍需使用管理员分配的个人账号登录。' };
      }
      if (action === 'maintenance' || action === 'install') {
        const installing = action === 'install';
        let executable = installing
          ? path.join(app.isPackaged ? process.resourcesPath : path.join(projectRoot, 'work'), 'server-deployment', 'Install-System.exe')
          : path.join(installRoot, 'tools', 'Manage-System.exe');
        // The installer maintains this shortcut after upgrades, including versioned tool paths.
        const maintenanceShortcut = path.join(commonDesktop, '智序系统运维中心.lnk');
        if (!installing && (await stat(maintenanceShortcut).catch(() => null))?.isFile()) executable = maintenanceShortcut;
        if (!(await stat(executable).catch(() => null))?.isFile()) throw new CompanyConnectionError('not_installed', installing
          ? '当前开发目录没有正式服务器部署包。完成交付构建后，此入口会调用随服务器端附带的安装程序；不会拿开发库代替正式数据库。'
          : '未找到已安装的运维中心。请先完成服务器安装；员工端不能代替服务器安装。');
        const result = await dialog.showMessageBox(panel, { type: 'question', title: '打开服务器运维',
          message: installing ? '在这台电脑安装公司服务器？' : '打开本机已安装的智序运维中心？',
          detail: installing ? '安装程序会请求 Windows 管理员授权，安装统一数据库、应用服务和内网入口。已有安装由原安装器检查，不会复制开发数据库。'
            : '固定 IP、启停、备份和升级仍需在运维中心确认。此按钮不会自行改网络或业务数据。',
          buttons: ['取消', installing ? '启动服务器安装' : '打开运维中心'], defaultId: 0, cancelId: 0, noLink: true });
        if (result.response !== 1) return { ok: true, message: '已取消。' };
        const error = await shell.openPath(executable);
        if (error) throw new CompanyConnectionError('maintenance_failed', '运维中心未能打开，请检查本机安装和 Windows 权限。');
        return { ok: true, message: installing ? '已请求启动服务器安装。安装结束后请重新打开本窗口并测试连接；启动安装器不等于安装成功。'
          : '已请求打开运维中心，请在该窗口确认具体操作。' };
      }
      throw new CompanyConnectionError('unknown_action', '不支持该操作。');
    } catch (error) { return { ok: false, message: safeError(error) }; }
    finally { busy = false; }
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label, submenu: [
    { label: mode === 'server' ? '服务器管理' : '公司服务器连接', click: () => { void showPanel(); } },
    { label: '打开工作台', click: async () => { try { if (saved) await openWorkbench(saved); else await showPanel(); } catch { await showPanel(); } } },
    { type: 'separator' }, { label: '关闭当前窗口', role: 'close' }, { label: '退出', role: 'quit' },
  ] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]));
  let restoreError;
  try { saved = await readConnection(profile, mode); } catch (error) { restoreError = safeError(error); notice = restoreError; }
  if (mode === 'employee' && saved && !restoreError) {
    try { await openWorkbench(saved); return; }
    catch (error) { notice = safeError(error); /* Keep the address, never start a local DB fallback. */ }
  }
  await showPanel();
}
