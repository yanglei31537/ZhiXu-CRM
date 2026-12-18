import { fileURLToPath } from 'node:url';
import { app, dialog } from 'electron';
import { startCompanyDesktop } from './company-app.mjs';

// This entry point does not import backend.mjs, Next, pg, .env, or any migration/provisioning code.
// Do not top-level-await whenReady: Electron awaits ESM evaluation before ready.
void startCompanyDesktop({ mode: 'employee', projectRoot: fileURLToPath(new URL('../', import.meta.url)) }).catch(() => {
  console.error('ZhiXu employee initialization failed. No server data was changed.');
  void app.whenReady().then(() => { dialog.showErrorBox('智序员工端启动失败', '请保留完整程序目录后重新启动；没有修改公司服务器或业务数据。'); app.quit(); });
});
