import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export async function validateAccessUi({ companyId, departmentId, ownerCookie, pool, fetch }) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const work = process.env.ZHIXU_VALIDATION_CLUSTER;
  const modulePath = process.env.VALIDATION_PLAYWRIGHT_MODULE;
  assert.ok(work && modulePath, 'UI validation requires disposable cluster and Playwright module path');
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const log = createWriteStream(path.join(work, 'next-ui.log'));
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const value = probe.address().port;
      probe.close(error => error ? reject(error) : resolve(value));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: root, env: { ...process.env, NODE_ENV: 'production', AUTH_TRUSTED_ORIGINS: base }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.pipe(log); server.stderr.pipe(log);
  let browser;
  const errors = [];
  try {
    let ready = false;
    for (let n = 0; n < 80; n++) {
      if (server.exitCode !== null) throw new Error('Isolated UI server exited; inspect next-ui.log');
      try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch { /* starting */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(ready, 'UI server ready');
    const executablePath = process.env.VALIDATION_BROWSER_PATH;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {}) });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    await context.addCookies([{ name: 'zhixu_session', value: ownerCookie.split('=')[1], url: base, httpOnly: true, sameSite: 'Lax' }]);
    await context.addInitScript(id => sessionStorage.setItem('zhixu-company-id', String(id)), companyId);
    const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/#/hr-employees`, { waitUntil: 'networkidle' });
    await page.getByRole('row').filter({ hasText: '演练员工甲' }).getByRole('button', { name: '账号权限', exact: true }).click();
    const account = page.getByRole('dialog', { name: '员工账号与权限', exact: true });
    await account.locator('input[readonly]').waitFor();
    assert.equal(await account.locator('input[readonly]').inputValue(), 'employee1@example.test');
    const picker = account.getByRole('combobox', { name: '公司权限角色' });
    await picker.selectOption(`org:${departmentId}:`);
    const editor = page.getByRole('dialog', { name: '自定义部门岗位权限', exact: true });
    await editor.getByLabel('复制预设作为起点').selectOption('operator');
    const response = page.waitForResponse(r => r.url().endsWith('/api/custom-roles') && r.request().method() === 'POST');
    await editor.getByRole('button', { name: '保存权限方案', exact: true }).click();
    assert.equal((await response).status(), 200);
    await editor.waitFor({ state: 'hidden' });
    const selected = await picker.inputValue(); assert.match(selected, /^custom:\d+$/);
    await account.getByRole('button', { name: '保存权限', exact: true }).click();
    await account.getByText('权限已保存。', { exact: true }).waitFor();
    const stored = (await pool.query("SELECT m.access_policy FROM company_members m JOIN users u ON u.id=m.user_id WHERE m.company_id=$1 AND u.username='employee1@example.test'", [companyId])).rows[0];
    assert.equal(String(stored.access_policy.customRoleId), selected.slice(7));
    await page.screenshot({ path: path.join(work, 'employee-access.png'), fullPage: false });
    await account.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click();
    const upload = page.getByRole('button', { name: '上传纸质单据 · 照片 / PDF', exact: true });
    await upload.waitFor();
    await upload.click({ trial: true });
    assert.equal(await upload.isEnabled(), true);
    await page.screenshot({ path: path.join(work, 'assistant-paper.png'), fullPage: false });
    assert.deepEqual(errors, []);
    console.log('PASS headless UI: employee account button, organization-sourced roles, nested permission editor, saved assignment and assistant photo entry');
  } catch (error) {
    if (browser) {
      const page = browser.contexts()[0]?.pages()[0];
      if (page) { console.log((await page.locator('body').innerText()).slice(0, 2200)); await page.screenshot({ path: path.join(work, 'ui-failure.png') }); }
    }
    throw error;
  } finally {
    if (browser) await browser.close();
    const closed = new Promise(resolve => server.once('exit', resolve));
    if (server.exitCode === null) { server.kill(); await closed; }
    log.end();
  }
}
