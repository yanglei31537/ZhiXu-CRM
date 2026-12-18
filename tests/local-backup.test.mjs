import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createLocalBackup, localBackupStatus, verifyLocalBackup } from '../desktop/local-backup.mjs';

const empty = { latest: null, legacyCount: 0 };
const data = { schema: 1, installationId: 'fixture-only', initialized: true, databasePort: 57231,
  databasePassword: 'a'.repeat(64), encryptionKey: 'b'.repeat(64), authKey: 'c'.repeat(64),
  sourceHash: 'd'.repeat(64), bootstrapPassword: 'do-not-copy' };

async function fixture(t) {
  const base = path.join(process.cwd(), 'work');
  await mkdir(base, { recursive: true });
  const sandbox = await mkdtemp(path.join(base, '.local-backup-test-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const dataRoot = path.join(sandbox, '隔离环境 1'), resourcesRoot = path.join(sandbox, 'runtime');
  const db = path.join(dataRoot, 'database'), backups = path.join(dataRoot, 'backups');
  const objects = path.join(dataRoot, 'attachments', 'source'), pg = path.join(resourcesRoot, 'webapp', 'node_modules', 'pg');
  for (const dir of [db, backups, objects, pg]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(dataRoot, 'local-config.json'), JSON.stringify(data));
  await writeFile(path.join(db, 'PG_VERSION'), '17\n');
  await writeFile(path.join(db, 'postmaster.pid'), ['999', db, '0', data.databasePort].join('\n'));
  await writeFile(path.join(objects, '附件.bin'), 'fixture data');
  await writeFile(path.join(objects, '附件.bin.metadata.json'), '{"type":"binary"}');
  // Fake local pg client. No SQL server, port or user profile is opened.
  await writeFile(path.join(pg, 'index.js'), [
    "exports.Client=class { constructor(opts){this.opts=opts} on(){}",
    "async connect(){if(this.opts.host!=='127.0.0.1'||this.opts.port!==57231||this.opts.database!=='zhixu_local') throw Error('wrong connection')}",
    "async end(){} async query(sql){",
    " if(sql==='BEGIN READ ONLY') return {};",
    " if(sql.includes('pg_try_advisory_xact_lock')) return {rows:[{available:true}]};",
    " if(sql.includes('pg_export_snapshot')) return {rows:[{snapshot:'00000003-0000001B-1'}]};",
    " if(sql.startsWith('SELECT current_setting')) return {rows:[{dir:" + JSON.stringify(db) + ",host:'127.0.0.1',port:57231,db:'zhixu_local',version:'170010'}]};",
    " throw Error('unexpected SQL'); } };",
  ].join('\n'));
  const state = { dumps: 0, checks: 0 }, commands = [];
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    const name = path.basename(exe);
    if (name === 'whoami.exe' || name === 'icacls.exe') {
      // Exercise Windows ACLs on the empty fixture only.
      assert.ok(options.cwd.startsWith(backups + path.sep));
      return spawn(exe, args, options);
    }
    assert.ok(['pg_dump.exe', 'pg_restore.exe'].includes(name));
    commands.push({ name, args, cwd: options.cwd, hasPassword: Boolean(options.env.PGPASSWORD) });
    const processStub = new EventEmitter();
    setImmediate(async () => {
      if (name === 'pg_dump.exe') {
        state.dumps++;
        await state.onDump?.();
        if (!state.failDump) await writeFile(path.join(options.cwd, 'database.dump'), 'PGDMP-pretend');
        processStub.emit('close', state.failDump ? 1 : 0);
      } else {
        state.checks++;
        processStub.emit('close', state.failCheck ? 1 : 0);
      }
    });
    return processStub;
  });
  const complete = async () => (await readdir(backups)).filter(n => n.startsWith('full-')).sort().map(n => path.join(backups, n));
  return { args: { dataRoot, resourcesRoot, databasePort: data.databasePort }, db, backups, objects, state, commands, complete };
}

test('legacy snapshots are counted separately and incomplete backups are never advertised', async t => {
  const { args, backups, commands } = await fixture(t);
  assert.deepEqual(await localBackupStatus(args), empty);
  await mkdir(path.join(backups, '.partial-unfinished'));
  await writeFile(path.join(backups, 'before-update-174738.mat'), '');
  await writeFile(path.join(backups, 'before-update-174738.dump'), '');
  assert.deepEqual(await localBackupStatus(args), { latest: null, legacyCount: 1 });
  await assert.rejects(verifyLocalBackup(args), /local_backup_missing/);
  assert.equal(commands.length, 0);
});

test('creates a private complete package, hashes metadata and verifies the catalog without a restore target', async t => {
  const { args, commands, complete } = await fixture(t);
  const status = await createLocalBackup(args);
  assert.deepEqual(await localBackupStatus(args), status);
  assert.deepEqual(Object.keys(status.latest).sort(), ['attachmentCount', 'bytes', 'createdAt', 'verifiedAt']);
  assert.equal(status.latest.attachmentCount, 1);
  assert.ok(status.latest.bytes > 0 && status.latest.verifiedAt);
  assert.ok(!JSON.stringify(status).includes(args.dataRoot));
  const [dir] = await complete();
  const config = JSON.parse(await readFile(path.join(dir, 'local-config.json')));
  assert.equal(config.encryptionKey, data.encryptionKey);
  assert.equal(config.bootstrapPassword, undefined);
  assert.equal(await readFile(path.join(dir, 'attachments', 'source', '附件.bin'), 'utf8'), 'fixture data');
  const verified = await verifyLocalBackup(args);
  assert.ok(verified.latest.verifiedAt);
  assert.equal(commands.length, 3);
  assert.equal(commands[0].hasPassword, true);
  assert.ok(commands[0].args.includes('57231') && commands[0].args.includes('--snapshot'));
  for (const cmd of commands.slice(1)) {
    assert.equal(cmd.name, 'pg_restore.exe');
    assert.deepEqual(cmd.args, ['--list', 'database.dump']);
    assert.equal(cmd.hasPassword, false);
  }
  assert.ok(!JSON.stringify(commands).includes(data.databasePassword));
  if (process.platform !== 'win32') assert.equal((await lstat(dir)).mode & 0o077, 0);
  await writeFile(path.join(dir, 'attachments', 'source', '附件.bin.metadata.json'), '{"type":"changed"}');
  await assert.rejects(verifyLocalBackup(args), /local_backup_checksum/);
  assert.equal((await localBackupStatus(args)).latest.verifiedAt, null);
  assert.equal(commands.length, 3);
});

test('wrong port, profile mismatch and links fail closed before dump', async t => {
  const { args, db, objects, commands } = await fixture(t);
  await assert.rejects(createLocalBackup({ ...args, databasePort: 1111 }), /local_backup_config/);
  const pidFile = path.join(db, 'postmaster.pid'), original = await readFile(pidFile);
  await writeFile(pidFile, ['999', args.dataRoot, '0', args.databasePort].join('\n'));
  await assert.rejects(createLocalBackup(args), /local_backup_instance/);
  await writeFile(pidFile, original);
  await symlink(db, path.join(objects, 'unsafe'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createLocalBackup(args), /local_backup_unsafe_path/);
  assert.equal(commands.length, 0);
});

test('failed dumps, unreadable catalogs and concurrently modified attachments cannot replace a good backup', async t => {
  const { args, state, objects, complete } = await fixture(t);
  const first = await createLocalBackup(args);
  state.failDump = true;
  await assert.rejects(createLocalBackup(args), /local_backup_dump/);
  state.failDump = false; state.failCheck = true;
  await assert.rejects(createLocalBackup(args), /local_backup_catalog/);
  state.failCheck = false; state.onDump = () => writeFile(path.join(objects, 'new-object'), 'added');
  await assert.rejects(createLocalBackup(args), /local_backup_attachments_changed/);
  assert.equal((await complete()).length, 1);
  assert.deepEqual(await localBackupStatus(args), first);
});

test('locks block overlap, and verification does not silently fall back from a damaged latest package', async t => {
  const { args, backups, state, complete } = await fixture(t);
  const lock = path.join(backups, '.local-backup.lock');
  await writeFile(lock, String(process.pid));
  await assert.rejects(createLocalBackup(args), /local_backup_busy/);
  await rm(lock);
  state.onDump = async () => { await assert.rejects(createLocalBackup(args), /local_backup_busy/); };
  await createLocalBackup(args);
  await createLocalBackup(args);
  const dirs = await complete();
  assert.equal(dirs.length, 2);
  await rm(path.join(dirs[1], 'database.dump'));
  await assert.rejects(verifyLocalBackup(args), /local_backup_missing/);
  assert.equal((await localBackupStatus(args)).latest.verifiedAt, null);
});
