import { app, dialog } from 'electron';
import path from 'node:path';
import { startLocalDesktop } from './local-app.mjs';

// Separate executable ID and fixed profile. Never resolve a production profile from a URL or a command-line argument.
if (process.argv.slice(app.isPackaged ? 1 : 2).length) {
  void app.whenReady().then(() => { dialog.showErrorBox('智序 CRM 体验版', '请从体验版快捷方式打开。'); app.quit(); });
} else {
  const dataRoot = path.join(app.getPath('appData'), 'ZhiXu-CRM-Trial-2-1');
  void startLocalDesktop({ dataRoot, trial: true }).catch(() => {
    void app.whenReady().then(() => { dialog.showErrorBox('智序 CRM 体验版启动失败', '请保留完整目录后重试。'); app.quit(); });
  });
}
