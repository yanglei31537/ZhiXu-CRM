import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createLanConfigurator } from '../desktop/server-network.mjs';

const root = path.resolve(import.meta.dirname, '..');
const directory = path.join(root, 'desktop');
const managerPath = path.join(root, 'work/server-deployment/Manage-System.exe');
const report = (status = 'configured', exitCode = 0) => JSON.stringify({ protocol: 'zhixu-lan-v1', status, exitCode });
function fixture({ output = report(), code = 0, manual = false, failSpawn = false, missing = false } = {}) {
  const calls = [], children = [], checks = [], progress = [];
  const configure = createLanConfigurator({ platform: 'win32',
    environment: { SystemRoot: 'C:\\Windows', NODE_OPTIONS: 'unwanted', ELECTRON_RUN_AS_NODE: '1', PSModulePath: 'pwsh7', TEMP: 'test' },
    fileStat: async () => missing ? null : { isFile: () => true },
    spawnProcess: (...args) => {
      calls.push(args);
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); children.push(child);
      child.finish = () => {
        if (failSpawn) child.emit('error', new Error('sensitive raw error'));
        else { child.stdout.emit('data', Buffer.from(output)); child.stderr.emit('data', Buffer.from('sensitive raw log')); child.emit('close', code); }
      };
      if (!manual) queueMicrotask(child.finish);
      return child;
    },
  });
  const options = { directory, managerPath,
    listAddresses: () => [{ address: '192.168.1.82' }],
    check: async connection => { checks.push(connection); }, onProgress: message => progress.push(message) };
  return { configure, options, calls, children, checks, progress };
}

test('fixed Windows helper invokes no shell, removes Node overrides, requires HTTPS health, returns only verified local IP', async () => {
  const h = fixture();
  h.options.listAddresses = () => [{ address: '192.168.1.82' }, { address: '192.168.1.82' }, { address: '8.8.8.8' }, { address: '127.0.0.1' }];
  const result = await h.configure(h.options);
  assert.equal(result.connection.serverUrl, 'https://192.168.1.82'); assert.equal(result.connection.allowInsecureLan, false);
  assert.equal(h.checks.length, 1); assert.equal(h.calls.length, 1);
  const [exe, args, opts] = h.calls[0];
  assert.equal(exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'configure-lan.ps1'), '-ManagerPath', managerPath]);
  assert.equal(opts.shell, false); assert.equal(opts.windowsHide, true); assert.equal(opts.env.NODE_OPTIONS, undefined);
  assert.equal(opts.env.ELECTRON_RUN_AS_NODE, undefined); assert.ok(opts.env.PSModulePath.endsWith('v1.0\\Modules'));
  assert.equal(h.progress.length, 2);
});

test('cancelled UAC is not success and never probes or replaces a connection', async () => {
  const h = fixture({ output: report('cancelled', 1223) });
  assert.deepEqual(await h.configure(h.options), { cancelled: true }); assert.equal(h.checks.length, 0);
});

test('nonzero exits, malformed/oversize output and launcher errors never leak raw logs or claim success', async () => {
  for (const settings of [{ code: 1 }, { output: report('failed', 3), code: 1 }, { output: 'raw secret' },
    { output: 'a'.repeat(5000) }, { output: report('cancelled', 0) }, { failSpawn: true }]) {
    const h = fixture(settings);
    await assert.rejects(h.configure(h.options), error => {
      assert.ok(['lan_failed', 'lan_launch_failed'].includes(error.code));
      assert.doesNotMatch(error.message, /secret|sensitive/); return true;
    });
    assert.equal(h.checks.length, 0);
  }
});

test('tool success alone is insufficient: certificate/health failure or multiple usable interfaces requires review', async () => {
  const offline = fixture(); offline.options.check = async () => { throw new Error('certificate invalid'); };
  await assert.rejects(offline.configure(offline.options), { code: 'lan_verification_failed' });
  const multi = fixture(); multi.options.listAddresses = () => [{ address: '192.168.1.82' }, { address: '10.0.0.2' }];
  await assert.rejects(multi.configure(multi.options), { code: 'lan_verification_failed' });
});

test('missing files and no LAN fail before requesting administrator permission', async () => {
  const missing = fixture({ missing: true });
  await assert.rejects(missing.configure(missing.options), { code: 'lan_tool_missing' }); assert.equal(missing.calls.length, 0);
  const noLan = fixture(); noLan.options.listAddresses = () => [];
  await assert.rejects(noLan.configure(noLan.options), { code: 'no_lan' }); assert.equal(noLan.calls.length, 0);
  const pathInjection = fixture(); pathInjection.options.managerPath = path.join(root, 'arbitrary.exe');
  await assert.rejects(pathInjection.configure(pathInjection.options), { code: 'lan_tool_missing' }); assert.equal(pathInjection.calls.length, 0);
});

test('configuration cannot be launched twice while an elevated operation is in progress, and can be retried afterward', async () => {
  const h = fixture({ manual: true }); const first = h.configure(h.options);
  await assert.rejects(h.configure(h.options), { code: 'lan_busy' });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.calls.length, 1);
  h.children[0].finish(); await first;
  const retry = h.configure(h.options); await new Promise(resolve => setImmediate(resolve)); h.children[1].finish(); await retry;
});

test('server helper is ASCII, fixed-action and Windows PowerShell 5.1 compatible', { skip: process.platform !== 'win32' }, () => {
  const file = path.join(directory, 'configure-lan.ps1'), source = readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /[^\x00-\x7f]/);
  assert.match(source, /-Verb RunAs/); assert.match(source, /'ConfigureMobileAccess'/); assert.match(source, /-Wait -PassThru/);
  assert.doesNotMatch(source, /Invoke-Expression|Set-ExecutionPolicy|Remove-Item|Set-NetIP|New-NetIP/);
  const exe = path.win32.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file,
    '-ManagerPath', path.join(root, 'does-not-exist/Manage-System.exe')], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1); assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).status, 'failed');
});
