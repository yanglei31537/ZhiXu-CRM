import { app, dialog } from 'electron';
import { startLocalDesktop } from './local-app.mjs';
if (process.argv.slice(app.isPackaged ? 1 : 2).length) {
  void app.whenReady().then(() => { dialog.showErrorBox('智序本地版', '请从安装后的桌面快捷方式打开。'); app.quit(); });
} else {
  void startLocalDesktop().catch(() => {
    void app.whenReady().then(() => { dialog.showErrorBox('智序本地版启动失败', '请保留完整安装目录和本地数据后重新启动。'); app.quit(); });
  });
}
