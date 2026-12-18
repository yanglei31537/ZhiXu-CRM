import { fileURLToPath } from 'node:url';
import { app, dialog } from 'electron';
import { startCompanyDesktop } from './company-app.mjs';

// Windows services own the shared database/application lifetime, not this desktop window.
// Do not top-level-await whenReady: Electron awaits ESM evaluation before ready.
void startCompanyDesktop({ mode: 'server', projectRoot: fileURLToPath(new URL('../', import.meta.url)) }).catch(() => {
  console.error('ZhiXu server desktop initialization failed. Windows services were not stopped.');
  void app.whenReady().then(() => { dialog.showErrorBox('智序服务器端启动失败', '请保留完整程序目录后重新启动；后台服务和业务数据未被停止或删除。'); app.quit(); });
});
