// Run with the existing Electron runtime. Tests a hidden, isolated local fixture,
// never the user's desktop windows, employee profile, or server configuration.
import { app, BrowserWindow, ipcMain } from 'electron';
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = path.join(root, 'work', 'company-panel-ui-verification');
mkdirSync(profile, { recursive: true }); app.setPath('userData', profile); app.enableSandbox();
const output = path.join(profile, 'result.json');
void app.whenReady().then(async () => {
  let window;
  try {
    let mode = 'server', actions = [];
    const connection = { serverUrl: 'https://192.0.2.10', allowInsecureLan: false };
    const state = () => ({ mode, label: mode === 'server' ? '智序服务器端' : '智序员工端', saved: null, active: null,
      installed: { found: true, complete: true, version: '1.4.2', addresses: [] }, lanAddresses: [{ adapter: 'WLAN', address: '192.0.2.10' }] });
    ipcMain.handle('zhixu:company-connection', async (_event, action, payload) => {
      if (action === 'state') return { ok: true, state: state() };
      actions.push({ action, payload });
      if (action === 'configure-lan') {
        window.webContents.send('zhixu:lan-progress', '正在验证本机 HTTPS…');
        return { ok: true, updatedConnection: connection, state: state(), message: '内网配置完成（界面测试数据，未执行配置）' };
      }
      throw new Error('unexpected UI action');
    });
    window = new BrowserWindow({ show: false, width: 920, height: 740,
      webPreferences: { preload: path.join(root, 'desktop', 'connection-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await window.loadFile(path.join(root, 'desktop', 'connection.html'));
    async function waitFor(expression) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await window.webContents.executeJavaScript(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('ui_condition_timeout');
    }
    await waitFor("document.title === '智序服务器端' && !document.getElementById('server-panel').hidden");
    const button = await window.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('configure-lan'), rect = el.getBoundingClientRect();
      return {text: el.textContent, disabled: el.disabled, width: rect.width, height: rect.height};
    })()`);
    assert.equal(button.text, '一键配置内网'); assert.equal(button.disabled, false); assert.ok(button.width > 100 && button.height > 30);
    await window.webContents.executeJavaScript("document.getElementById('configure-lan').click()");
    await waitFor("document.getElementById('server-url').value === 'https://192.0.2.10' && !document.getElementById('configure-lan').disabled");
    assert.equal(actions.length, 1); assert.equal(actions[0].action, 'configure-lan'); assert.equal(actions[0].payload, undefined);
    assert.match(await window.webContents.executeJavaScript("document.getElementById('network-result').textContent"), /内网配置完成/);
    mode = 'employee'; actions = []; await window.loadFile(path.join(root, 'desktop', 'connection.html'));
    await waitFor("document.title === '智序员工端' && document.getElementById('server-panel').hidden");
    assert.equal(actions.length, 0);
    await writeFile(output, JSON.stringify({ status: 'SUCCESS', serverButton: true, ipcClick: true, inlineFeedback: true,
      employeeControlsHidden: true, liveServerChanged: false, employeeClientTouched: false, screenshotTaken: false }, null, 2));
    window.destroy(); app.exit(0);
  } catch (error) {
    await writeFile(output, JSON.stringify({ status: 'FAILED', message: error.message }, null, 2));
    window?.destroy(); app.exit(1);
  }
}).catch(() => app.exit(1));
