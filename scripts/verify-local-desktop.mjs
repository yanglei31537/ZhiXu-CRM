import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, realpath, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fork, spawnSync } from 'node:child_process';
import path from 'node:path';
import { startLocalRuntime, cleanEnvironment } from '../desktop/local-runtime.mjs';

const [resourceArgument, dataArgument] = process.argv.slice(2);
if (!resourceArgument || !dataArgument) throw new Error('Usage: verify-local-desktop.mjs <resources> <new directory under work or ZHIXU_VALIDATION_ROOT>');
const resourcesRoot = await realpath(resourceArgument);
const selectedRoot = process.env.ZHIXU_VALIDATION_ROOT || path.resolve(import.meta.dirname, '../work');
const sandbox = path.resolve(selectedRoot), dataRoot = path.resolve(dataArgument);
const fromPackage = path.relative(resourcesRoot, dataRoot);
if (!path.isAbsolute(selectedRoot) || sandbox === path.parse(sandbox).root ||
    (process.platform === 'win32' && !/^[a-z]:\\/i.test(sandbox)) ||
    path.dirname(dataRoot) !== sandbox || (!path.isAbsolute(fromPackage) && fromPackage.split(path.sep)[0] !== '..')) {
  throw new Error('Choose a new direct child of the isolated validation root outside packaged resources');
}
await mkdir(sandbox, { recursive: true });
if (path.relative(sandbox, await realpath(sandbox))) throw new Error('Validation root must not be linked');
// Exclusive creation: refuse existing test runs, live databases and junctions.
await mkdir(dataRoot, { mode: 0o700 });
const results = [], passed = name => { results.push(name); console.log(`PASS ${name}`); };
let runtime, cookie = '';
async function request(route, payload, { origin, expected = 200 } = {}) {
  const response = await fetch(`${runtime.serverUrl}${route}`, { method: payload ? 'POST' : 'GET',
    headers: { Origin: origin || runtime.serverUrl, Cookie: cookie, 'Content-Type': 'application/json' }, body: payload ? JSON.stringify(payload) : undefined });
  assert.equal(response.status, expected, `${route}: unexpected status ${response.status}`);
  if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return { response, body: await response.json() };
}
try {
  runtime = await startLocalRuntime({ resourcesRoot, dataRoot, onProgress: text => console.log(text) });
  passed('fresh production runtime starts from bundled offline dependencies');
  const config = JSON.parse(await readFile(path.join(dataRoot, 'local-config.json'), 'utf8'));
  assert.equal(config.bootstrapPassword, undefined);
  const { Pool } = createRequire(path.join(resourcesRoot, 'webapp/package.json'))('pg');
  const pool = new Pool({ host: '127.0.0.1', port: runtime.databasePort, user: 'zhixu_local', password: config.databasePassword, database: 'zhixu_local' });
  try {
    for (const table of ['companies', 'customers', 'orders', 'service_configs', 'email_service_configs']) {
      assert.equal(Number((await pool.query(`SELECT COUNT(*) FROM ${table}`)).rows[0].count), 0, `${table} must be empty`);
    }
    assert.equal(Number((await pool.query('SELECT COUNT(*) FROM users')).rows[0].count), 1);
    assert.equal((await pool.query('SHOW listen_addresses')).rows[0].listen_addresses, '127.0.0.1');
  } finally { await pool.end(); }
  passed('new database contains only the initial account and no company, customer, order or API credentials');
  const text = await readFile(runtime.credentialsFile, 'utf8');
  const username = text.match(/用户名：([^\r\n]+)/)[1], password = text.match(/临时密码：([^\r\n]+)/)[1];
  await request('/api/auth/login', { username, password }, { origin: 'http://untrusted.invalid', expected: 403 });
  passed('cross-origin mutations remain blocked in the local edition');
  const login = await request('/api/auth/login', { username, password });
  assert.equal(login.body.user.mustChangePassword, true);
  assert.match(cookie, /^zhixu_local_session=/);
  assert.match(login.response.headers.get('set-cookie'), /HttpOnly/);
  assert.doesNotMatch(login.response.headers.get('set-cookie'), /; Secure/i);
  passed('random first-login password works in loopback production mode');
  const newPassword = 'Aa!4-' + randomBytes(24).toString('hex');
  const change = await request('/api/auth/change-password', { currentPassword: password, newPassword });
  assert.equal(change.body.user.mustChangePassword, false);
  passed('first-login password change works');
  const created = await request('/api/companies', { name: '独立安装验证公司', shortName: '安装验证', taxNumber: 'TEST20261107000001' }, { expected: 201 });
  const companyId = created.body.company.id;
  const customer = await request('/api/customers', { companyId, name: '仅用于安装验证的客户' }, { expected: 201 });
  assert.ok(customer.body.customer.id);
  await request(`/api/bootstrap?companyId=${companyId}`);
  passed('company creation, current workbench bootstrap and saving a customer work');
  const oldUrl = runtime.serverUrl;
  await runtime.dispose(); runtime = null;
  assert.equal(await fetch(`${oldUrl}/api/ready`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false), false);
  passed('closing stops the owned local web server');
  // Simulate an installed previous build: upgrades must back up before migration.
  await writeFile(path.join(dataRoot, 'local-config.json'), JSON.stringify({ ...config, sourceHash: 'previous-build-for-test' }));
  runtime = await startLocalRuntime({ resourcesRoot, dataRoot }); cookie = '';
  await request('/api/auth/login', { username, password: newPassword });
  const customers = await request(`/api/customers?companyId=${companyId}`);
  assert.equal(customers.body.customers.length, 1);
  assert.equal(customers.body.customers[0].id, customer.body.customer.id);
  assert.equal(runtime.firstStart, false);
  const backups = await readdir(path.join(dataRoot, 'backups'));
  assert.equal(backups.filter(file => file.endsWith('.dump')).length, 1);
  assert.equal(backups.filter(file => file.endsWith('.config.json')).length, 1);
  passed('reopening preserves password and data; upgrading makes a database and key backup');
  await runtime.dispose(); runtime = null;
  const workerPath = path.resolve('desktop/local-worker.mjs');
  const worker = fork(workerPath, [], { execPath: path.join(resourcesRoot, 'runtime/node/node.exe'),
    env: cleanEnvironment({}), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ready = new Promise((resolve, reject) => {
    worker.on('message', message => { if (message.type === 'ready') resolve(message); if (message.type === 'failure') reject(new Error(message.code)); });
    worker.once('error', reject); worker.once('exit', code => { if (code) reject(new Error(`Worker exit ${code}`)); });
  });
  worker.send({ action: 'start', resourcesRoot, dataRoot }); await ready;
  const exited = new Promise(resolve => worker.once('exit', resolve)); worker.disconnect();
  assert.equal(await exited, 0);
  const status = spawnSync(path.join(resourcesRoot, 'runtime/postgresql/bin/pg_ctl.exe'), ['status', '-D', path.join(dataRoot, 'database')], { windowsHide: true, env: cleanEnvironment({}), stdio: 'ignore' });
  assert.equal(status.status, 3);
  passed('desktop supervisor disconnect stops its private PostgreSQL server');
  await writeFile(path.join(dataRoot, 'verification.json'), JSON.stringify({ status: 'PASS', verifiedAt: new Date().toISOString(), results }, null, 2));
} finally { await runtime?.dispose(); }
