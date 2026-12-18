import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeCompanyUrl, normalizeConnection, connectionPartition, serializeEmployeeConnection, parseEmployeeConnection,
  readConnection, saveConnection, resolveCompanyAddress, probeCompanyServer, listServerLanAddresses, inspectServerInstallation,
} from '../desktop/company-connection.mjs';

const connection = { serverUrl: 'https://192.168.1.10', allowInsecureLan: false };
const healthy = { status: 'ok', service: 'zhixu-enterprise-management' };

test('company editions accept explicit LAN endpoints; employee cannot point at itself', () => {
  for (const host of ['192.168.1.10', '10.5.1.3', '172.16.1.3', '172.31.255.1', 'zhixu', 'crm.company.example']) {
    assert.equal(normalizeCompanyUrl(`https://${host}/`), `https://${host}`);
  }
  assert.equal(normalizeCompanyUrl('http://127.0.0.1:3000', { mode: 'server' }), 'http://127.0.0.1:3000');
  for (const value of ['http://localhost:3000', 'https://127.0.0.1', 'https://127.1', 'http://[::1]',
    'https://8.8.8.8', 'https://172.32.0.1', 'http://169.254.169.254', 'https://0.0.0.0', 'file:///data',
    'https://u:pw@192.168.1.10', 'https://192.168.1.10/api/health', 'https://192.168.1.10/?token=secret',
    'https://192.168.1.10/#/orders', 'https://192.168.1.10\\@evil.test', ' https://192.168.1.10', 'https://zhixu./']) {
    assert.throws(() => normalizeCompanyUrl(value), { name: 'CompanyConnectionError' }, value);
  }
});

test('plain HTTP needs explicit confirmation; connection file cannot grant it or privileges', () => {
  assert.throws(() => normalizeCompanyUrl('http://192.168.1.10'), /HTTP/);
  assert.equal(normalizeCompanyUrl('http://192.168.1.10', { allowInsecureLan: true }), 'http://192.168.1.10');
  const text = serializeEmployeeConnection({ serverUrl: 'http://192.168.1.10', allowInsecureLan: true });
  assert.deepEqual(parseEmployeeConnection(text), { serverUrl: 'http://192.168.1.10', allowInsecureLan: false });
  assert.doesNotMatch(text, /password|allowInsecureLan|role|userId|database/i);
  assert.throws(() => serializeEmployeeConnection({ serverUrl: 'http://127.0.0.1:3000' }));
  for (const extra of [{ password: 'secret' }, { role: 'owner' }, { db: 'postgresql://x' }, { allowInsecureLan: true }]) {
    assert.throws(() => parseEmployeeConnection(JSON.stringify({ kind: 'zhixu-company-connection', version: 1, serverUrl: connection.serverUrl, ...extra })));
  }
  assert.throws(() => normalizeConnection({ ...connection, command: 'shell' }));
  assert.throws(() => normalizeConnection({ ...connection, allowInsecureLan: 'false' }));
  assert.throws(() => parseEmployeeConnection(' '.repeat(5000)));
  assert.throws(() => parseEmployeeConnection('{}'));
});

test('DNS must resolve privately and cannot turn employees into localhost/public clients', async () => {
  const named = { serverUrl: 'https://zhixu' };
  for (const address of ['127.0.0.1', '8.8.8.8', '169.254.169.254', '::1']) {
    await assert.rejects(resolveCompanyAddress(named, 'employee', async () => [{ address }]), /私有/);
  }
  await assert.rejects(resolveCompanyAddress(named, 'employee', async () => [{ address: '192.168.1.10' }, { address: '8.8.8.8' }]));
  assert.deepEqual(await resolveCompanyAddress(named, 'employee', async () => [{ address: '192.168.1.10' }]), ['192.168.1.10']);
  await assert.rejects(resolveCompanyAddress(named, 'employee', async () => { throw new Error('secret raw detail'); }), /找不到公司服务器/);
});

test('health checks identity without auth, readiness migrations, redirects or unbounded bodies', async () => {
  let seen;
  const response = await probeCompanyServer(connection, 'employee', async (url, init) => { seen = { url, init }; return Response.json(healthy); });
  assert.equal(response.ready, true);
  assert.equal(seen.url, `${connection.serverUrl}/api/health`);
  assert.equal(seen.init.redirect, 'manual'); assert.equal(seen.init.credentials, 'omit');
  for (const result of [Response.json({ status: 'ok', service: 'other' }), new Response('not json'), new Response('x'.repeat(20000)), new Response('', { status: 302 })]) {
    await assert.rejects(probeCompanyServer(connection, 'employee', async () => result), { name: 'CompanyConnectionError' });
  }
  await assert.rejects(probeCompanyServer(connection, 'employee', async () => { throw new Error('net::ERR_CERT_AUTHORITY_INVALID'); }), /证书/);
});

test('DNS and request timeouts are bounded; raw backend secrets are never surfaced', async () => {
  const started = Date.now();
  await assert.rejects(probeCompanyServer({ serverUrl: 'https://zhixu' }, 'employee', () => { throw new Error('must not fetch'); },
    { timeoutMs: 25, resolve: () => new Promise(() => {}) }), /连接公司服务器失败/);
  assert.ok(Date.now() - started < 2000);
  await assert.rejects(probeCompanyServer(connection, 'employee', (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('secret-token-should-not-escape')));
  }), { timeoutMs: 25 }), error => !error.message.includes('secret-token') && error.code === 'connection_failed');
});

test('actual HTTP service probe uses the server mode only for a loopback test fixture', async () => {
  const requests = [], server = createServer((req, res) => { requests.push(req.url); res.end(JSON.stringify(healthy)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const current = { serverUrl: `http://127.0.0.1:${server.address().port}` };
    assert.equal((await probeCompanyServer(current, 'server', fetch)).ready, true);
    await assert.rejects(probeCompanyServer(current, 'employee', fetch));
    assert.deepEqual(requests, ['/api/health']);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('profiles isolate roles and origins; persisted and exported fields are allowlisted', async () => {
  assert.notEqual(connectionPartition('server', connection), connectionPartition('employee', connection));
  assert.notEqual(connectionPartition('employee', connection), connectionPartition('employee', { serverUrl: 'https://192.168.1.11' }));
  const work = path.resolve(import.meta.dirname, '../work'); await mkdir(work, { recursive: true });
  const root = await mkdtemp(path.join(work, 'company-connection-test-'));
  try {
    assert.equal(await readConnection(root, 'employee'), null);
    await saveConnection(root, 'employee', connection);
    assert.deepEqual(await readConnection(root, 'employee'), connection);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, 'company-connection.json'), 'utf8')), connection);
    const config = path.join(root, 'config'); await mkdir(config);
    await writeFile(path.join(config, 'install-state.json'), JSON.stringify({ status: 'complete', applicationVersion: '1.4.1', httpsEndpoints: ['zhixu', '192.168.1.10'], databasePassword: 'do-not-export' }));
    const installation = await inspectServerInstallation(root);
    assert.equal(installation.complete, true); assert.equal(installation.version, '1.4.1');
    assert.deepEqual(installation.addresses, ['https://zhixu', connection.serverUrl]);
    assert.doesNotMatch(JSON.stringify(installation), /do-not-export|databasePassword/);
    await writeFile(path.join(root, 'company-connection.json'), '{invalid');
    await assert.rejects(readConnection(root, 'employee'), /重新选择/);
  } finally {
    assert.ok(root.startsWith(work + path.sep)); await rm(root, { recursive: true, force: true });
  }
});

test('LAN inventory excludes loopback, public and disconnected values without selecting a NIC', () => {
  assert.deepEqual(listServerLanAddresses({ WiFi: [{ family: 'IPv4', address: '192.168.2.10', internal: false }],
    Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    Public: [{ family: 'IPv4', address: '8.8.8.8', internal: false }] }), [{ adapter: 'WiFi', address: '192.168.2.10' }]);
});
