import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createServer } from 'node:net';
import { isLocalDesktopRuntime } from '../lib/local-desktop-mode.ts';
import { cleanEnvironment, freePort } from '../desktop/local-runtime.mjs';

test('the local HTTP cookie exception requires production, explicit edition and loopback binding together', () => {
  const local = { APP_ENV: 'production', ZHIXU_LOCAL_DESKTOP: '1', HOSTNAME: '127.0.0.1' };
  assert.equal(isLocalDesktopRuntime(local), true);
  for (const override of [{ APP_ENV: 'development' }, { ZHIXU_LOCAL_DESKTOP: '0' }, { HOSTNAME: '0.0.0.0' }, { HOSTNAME: '192.168.1.2' }])
    assert.equal(isLocalDesktopRuntime({ ...local, ...override }), false);
  assert.equal(isLocalDesktopRuntime({ APP_ENV: 'production' }), false);
});
test('the standalone worker cannot inherit developer database, bootstrap, cloud secrets or Node injection', () => {
  const keys = ['DATABASE_URL', 'INITIAL_ADMIN_PASSWORD', 'VISION_API_KEY', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'DATA_ENCRYPTION_KEY'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) process.env[key] = 'test-must-not-leak';
    const result = cleanEnvironment({ HOSTNAME: '127.0.0.1' });
    for (const key of keys) assert.equal(result[key], undefined);
    assert.equal(result.HOSTNAME, '127.0.0.1');
  } finally { for (const key of keys) if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; }
});
test('an occupied preferred port is not taken away from another program', async () => {
  const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { assert.notEqual(await freePort(server.address().port), server.address().port); }
  finally { await new Promise(resolve => server.close(resolve)); }
});
test('first run creates only an administrator unless a fresh demo is explicitly requested', async () => {
  const source = await readFile(new URL('../db/runtime.ts', import.meta.url), 'utf8');
  const core = source.slice(source.indexOf('async function ensureCoreRecords'), source.indexOf('async function migrateLegacyBankAccounts'));
  // Exercise the real initializer with no database, passwords, network or startup hooks.
  const initialize = new Function('getRuntimeEnv', 'isLocalDesktopRuntime', 'assertPasswordStrength',
    'hashPassword', 'encryptSecret', 'seedDatabase', stripTypeScriptTypes(core) + '\nreturn ensureCoreRecords;');
  async function run({ demo, desktop, production, existingCompany, existingAdmin, nameTaken, missingPassword } = {}) {
    const env = { APP_ENV: production ? 'production' : 'development', DEMO_MODE: demo, INITIAL_ADMIN_PASSWORD: missingPassword ? '' : 'mock' };
    const writes = [];
    const tx = {
      prepare(sql) {
        let params = [];
        const statement = {
          bind(...values) { params = values; return statement; },
          first() {
            if (/SELECT id FROM users WHERE global_role/.test(sql)) return existingAdmin ? { id: 1 } : null;
            if (/SELECT id FROM users WHERE lower/.test(sql)) return nameTaken ? { id: 2 } : null;
            if (/INSERT INTO users/.test(sql)) { writes.push('admin'); return { id: 5 }; }
            assert.match(sql, /INSERT INTO companies[\s\S]*WHERE NOT EXISTS \(SELECT 1 FROM companies\)[\s\S]*ON CONFLICT \(tax_number\) DO NOTHING RETURNING id/);
            if (existingCompany) return null;
            writes.push('demo');
            return { id: 8 };
          },
          run() {
            if (sql.includes('pg_advisory_xact_lock')) return;
            if (sql.includes('INSERT INTO system_settings')) { assert.deepEqual(params, [8]); writes.push('settings'); return; }
            assert.match(sql, /INSERT INTO company_members[\s\S]*'owner'/);
            assert.deepEqual(params, [8, 5]);
            writes.push('owner');
          },
        };
        return statement;
      },
    };
    const ensure = initialize(() => env, () => desktop, () => {}, () => 'mock', () => {}, (transaction, id) => {
      assert.equal(transaction, tx); assert.equal(id, 8); writes.push('seed');
    });
    await ensure({ transaction: callback => callback(tx) });
    return writes;
  }
  assert.deepEqual(await run(), ['admin']);
  assert.deepEqual(await run({ demo: 'false' }), ['admin']);
  assert.deepEqual(await run({ demo: 'true', desktop: true }), ['admin']);
  assert.deepEqual(await run({ demo: 'true', production: true }), ['admin']);
  assert.deepEqual(await run({ demo: 'true', existingAdmin: true, missingPassword: true }), []);
  assert.deepEqual(await run({ demo: 'true', existingCompany: true }), ['admin']);
  assert.deepEqual(await run({ demo: 'true' }), ['admin', 'demo', 'settings', 'owner', 'seed']);
  await assert.rejects(run({ demo: 'true', nameTaken: true }), /INITIAL_ADMIN_USERNAME/);
  await assert.rejects(run({ demo: 'true', missingPassword: true }), /INITIAL_ADMIN_PASSWORD/);
});
test('standalone release owns its database and never installs machine services or opens the LAN', async () => {
  const source = await readFile(new URL('../desktop/local-runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /listen_addresses=127\.0\.0\.1/);
  assert.match(source, /APP_ENV: 'production'/);
  assert.match(source, /DEMO_MODE: 'false'/);
  assert.doesNotMatch(source, /ProgramData\\ZhiXuSystem|New-NetFirewallRule|Register-ScheduledTask|0\.0\.0\.0/);
  const worker = await readFile(new URL('../desktop/local-worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /process\.once\('disconnect'/);
});
