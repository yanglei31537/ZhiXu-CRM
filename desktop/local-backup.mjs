import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { cleanEnvironment } from './local-runtime.mjs';

const active = new Set();
const fullName = /^full-(\d{13})-[\da-f-]{36}$/;
const hex = /^[a-f0-9]{64}$/;
const fail = code => { throw new Error('local_backup_' + code); };
function safeError(error) {
  if (error?.code === 'ENOENT') return new Error('local_backup_missing');
  if (error instanceof SyntaxError) return new Error('local_backup_invalid');
  if (error?.code === 'ENOSPC') return new Error('local_backup_disk_full');
  return new Error(/^local_backup_[a-z_]+$/.test(error?.message) ? error.message : 'local_backup_failed');
}

// Never traverse junctions/links in the profile, source objects or backup package.
async function checked(file, directory = false) {
  const info = await lstat(file);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) fail('unsafe_path');
  return info;
}
async function profileRoot(dataRoot) {
  if (!path.isAbsolute(dataRoot) || path.parse(dataRoot).root === path.resolve(dataRoot)) fail('unsafe_path');
  await checked(dataRoot, true);
  const root = await realpath(dataRoot);
  if (path.relative(root, dataRoot)) fail('unsafe_path');
  return root;
}
async function readSmall(file, limit = 65536) {
  if ((await checked(file)).size > limit) fail('invalid');
  return readFile(file, 'utf8');
}
async function sha(file) {
  await checked(file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const privateFile = { flag: 'wx', mode: 0o600 };
async function copy(source, target) {
  await checked(source);
  await pipeline(createReadStream(source), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

// Run only fixed local binaries. Do not forward tool output, database credentials or paths to callers.
async function command(exe, args, cwd, code, { env = cleanEnvironment({}), capture = false, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
    let output = '', expired = false;
    if (capture) proc.stdout.on('data', chunk => { if (output.length < 4096) output += chunk.toString('utf8').slice(0, 4096); });
    const timer = setTimeout(() => { expired = true; proc.kill(); }, timeout);
    const finish = result => {
      clearTimeout(timer);
      if (result === 0 && !expired) resolve(output);
      else reject(new Error('local_backup_' + code));
    };
    proc.once('error', () => finish(-1));
    proc.once('close', finish);
  });
}
async function privateStage(stage) {
  await mkdir(stage, { mode: 0o700 });
  if (process.platform !== 'win32') return;
  const system = path.join(process.env.SystemRoot, 'System32');
  const identity = await command(path.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], stage, 'permissions', { capture: true });
  const sid = identity.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
  if (!sid) fail('permissions');
  // The new directory is empty until inheritance is removed and the ACL is applied.
  await command(path.join(system, 'icacls.exe'), [stage, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], stage, 'permissions');
}

function pgExe(resourcesRoot, tool) {
  return path.join(resourcesRoot, 'runtime', 'postgresql', 'bin', tool + '.exe');
}
async function withInstance({ resourcesRoot, dataRoot, databasePort }, action) {
  const data = path.join(dataRoot, 'database');
  const config = JSON.parse(await readSmall(path.join(dataRoot, 'local-config.json')));
  if (!path.isAbsolute(resourcesRoot) || config.schema !== 1 || config.initialized !== true ||
      !Number.isInteger(databasePort) || databasePort < 1 || databasePort > 65535 || config.databasePort !== databasePort ||
      !config.installationId || ![config.databasePassword, config.encryptionKey, config.authKey].every(key => typeof key === 'string' && hex.test(key))) fail('config');
  await checked(data, true);
  const pid = (await readSmall(path.join(data, 'postmaster.pid'))).split(/\r?\n/);
  if ((await readSmall(path.join(data, 'PG_VERSION'))).trim() !== '17' || !/^[1-9]\d*$/.test(pid[0]) ||
      !path.isAbsolute(pid[1]) || path.relative(data, pid[1]) || Number(pid[3]) !== databasePort) fail('instance');
  const { Client } = createRequire(path.join(resourcesRoot, 'webapp', 'package.json'))('pg');
  const client = new Client({ host: '127.0.0.1', port: databasePort, database: 'zhixu_local', user: 'zhixu_local',
    password: config.databasePassword, ssl: false, connectionTimeoutMillis: 5000, query_timeout: 15000 });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const { rows: [row] } = await client.query("SELECT current_setting('data_directory') AS dir, current_setting('listen_addresses') AS host, inet_server_port() AS port, current_database() AS db, current_setting('server_version_num') AS version");
    if (!row || row.db !== 'zhixu_local' || row.host !== '127.0.0.1' || row.port !== databasePort ||
        Math.floor(Number(row.version) / 10000) !== 17 || !path.isAbsolute(row.dir) || path.relative(data, row.dir)) fail('instance');
    return await action(client, config);
  } finally {
    await client.end().catch(() => {});
  }
}

// Enumerate the real tree on both sides. Never use a path supplied by a manifest as a file argument.
async function objects(dir, prefix = 'attachments', files = []) {
  await checked(dir, true);
  for (const name of (await readdir(dir)).sort()) {
    const entry = path.join(dir, name), key = prefix + '/' + name;
    const info = await lstat(entry);
    if (info.isDirectory() && !info.isSymbolicLink()) await objects(entry, key, files);
    else if (info.isFile() && info.nlink === 1) files.push({ key, bytes: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs });
    else fail('unsafe_path');
  }
  return files;
}
function summary(meta) {
  const { createdAt, bytes, attachmentCount, verifiedAt } = meta;
  if (meta.format !== 1 || !hex.test(meta.sha256) || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      !Number.isSafeInteger(attachmentCount) || attachmentCount < 0 || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
      !(verifiedAt === null || (typeof verifiedAt === 'string' && Number.isFinite(Date.parse(verifiedAt))))) fail('invalid');
  return { createdAt, bytes, attachmentCount, verifiedAt };
}
async function list(root) {
  let files;
  try { await checked(root, true); files = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return { latest: null, legacyCount: 0 }; throw error; }
  const legacyCount = files.filter(f => f.isFile() && /^before-update-\d+\.dump$/.test(f.name)).length;
  const name = files.filter(f => fullName.test(f.name)).map(f => f.name).sort().at(-1);
  if (!name) return { latest: null, legacyCount };
  const dir = path.join(root, name);
  await checked(dir, true);
  const meta = JSON.parse(await readSmall(path.join(dir, 'summary.json')));
  const latest = summary(meta);
  if (Date.parse(latest.createdAt) !== Number(fullName.exec(name)[1])) fail('invalid');
  return { latest, legacyCount, dir, meta };
}
export async function localBackupStatus({ dataRoot }) {
  try {
    const { latest, legacyCount } = await list(path.join(await profileRoot(dataRoot), 'backups'));
    return { latest, legacyCount };
  } catch (error) { throw safeError(error); }
}

async function inventory(dir) {
  const attachments = await objects(path.join(dir, 'attachments'));
  const files = [];
  for (const key of ['database.dump', 'local-config.json', ...attachments.map(f => f.key)]) {
    const file = path.join(dir, key);
    const bytes = (await checked(file)).size;
    if (key === 'database.dump' && !bytes) fail('dump');
    files.push({ key, bytes, sha256: await sha(file) });
  }
  return {
    files, bytes: files.reduce((total, f) => total + f.bytes, 0),
    attachmentCount: attachments.filter(f => !f.key.endsWith('.metadata.json')).length,
  };
}
async function saveSummary(dir, meta) {
  const temp = path.join(dir, '.summary-' + randomUUID());
  await writeFile(temp, JSON.stringify(meta), privateFile);
  await rename(temp, path.join(dir, 'summary.json'));
}
async function verify(dir, meta, config, resourcesRoot) {
  const manifestFile = path.join(dir, 'manifest.json');
  if (await sha(manifestFile) !== meta.sha256) fail('checksum');
  const snapshot = JSON.parse(await readSmall(path.join(dir, 'local-config.json')));
  if (snapshot.installationId !== config.installationId || snapshot.encryptionKey !== config.encryptionKey) fail('config');
  const current = await inventory(dir);
  const expected = createHash('sha256').update(JSON.stringify(current)).digest('hex');
  if (expected !== meta.sha256 || current.bytes !== meta.bytes || current.attachmentCount !== meta.attachmentCount) fail('checksum');
  // List the dump TOC offline. No target database, no SQL execution, no restoration.
  await command(pgExe(resourcesRoot, 'pg_restore'), ['--list', 'database.dump'], dir, 'catalog');
  const verified = { ...meta, verifiedAt: new Date().toISOString() };
  await saveSummary(dir, verified);
  return summary(verified);
}

async function create(dir, { dataRoot, resourcesRoot, databasePort }, client, config, createdAt) {
  const source = path.join(dataRoot, 'attachments'), target = path.join(dir, 'attachments');
  const before = await objects(source);
  // Pin the database snapshot inside the interval covered by the two attachment scans.
  const { rows: [{ snapshot }] } = await client.query('SELECT pg_export_snapshot() AS snapshot');
  if (!/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/i.test(snapshot)) fail('instance');
  await command(pgExe(resourcesRoot, 'pg_dump'), ['-w', '-h', '127.0.0.1', '-p', String(databasePort), '-U', 'zhixu_local',
    '--snapshot', snapshot, '-Fc', '-f', 'database.dump', '-d', 'zhixu_local'], dir, 'dump',
    { env: cleanEnvironment({ PGPASSWORD: config.databasePassword, PGCONNECT_TIMEOUT: '5', PGCLIENTENCODING: 'UTF8' }), timeout: 15 * 60 * 1000 });
  const { schema, installationId, initialized, databasePassword, encryptionKey, authKey, sourceHash } = config;
  await writeFile(path.join(dir, 'local-config.json'), JSON.stringify({
    schema, installationId, initialized, databasePassword, encryptionKey, authKey, sourceHash, databasePort,
  }), privateFile);
  await mkdir(target, { mode: 0o700 });
  for (const { key } of before) {
    const output = path.join(dir, key);
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await copy(path.join(dataRoot, key), output);
  }
  if (JSON.stringify(await objects(source)) !== JSON.stringify(before)) fail('attachments_changed');
  const manifest = await inventory(dir);
  const file = path.join(dir, 'manifest.json');
  await writeFile(file, JSON.stringify(manifest), privateFile);
  const meta = { format: 1, createdAt, verifiedAt: null, bytes: manifest.bytes, attachmentCount: manifest.attachmentCount, sha256: await sha(file) };
  return verify(dir, meta, config, resourcesRoot);
}

async function run(options, creating) {
  let dataRoot, locked = false, stage, lockFile, lock;
  try {
    dataRoot = await profileRoot(options.dataRoot);
    if (active.has(dataRoot)) fail('busy');
    active.add(dataRoot); locked = true;
    const root = path.join(dataRoot, 'backups');
    const opts = { ...options, dataRoot };
    return await withInstance(opts, async (client, config) => {
      // This transaction-scoped lock serializes different CLI processes, including
      // cleanup of a file lock left behind if the previous process crashed.
      const { rows: [claim] } = await client.query('SELECT pg_try_advisory_xact_lock(1515739477, 1734439531) AS available');
      if (!claim?.available) fail('busy');
      const { dir, meta, legacyCount } = await list(root);
      if (!creating && !dir) fail('missing');
      if (!dir) await mkdir(root, { recursive: true, mode: 0o700 });
      await checked(root, true);
      lockFile = path.join(root, '.local-backup.lock');
      try {
        lock = await open(lockFile, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number(await readSmall(lockFile, 20));
        if (!Number.isSafeInteger(owner) || owner <= 0) fail('busy');
        try { process.kill(owner, 0); fail('busy'); }
        catch (probe) { if (probe.code !== 'ESRCH') fail('busy'); }
        await rm(lockFile);
        lock = await open(lockFile, 'wx', 0o600);
      }
      await lock.writeFile(String(process.pid));
      if (!creating) {
        await saveSummary(dir, { ...meta, verifiedAt: null });
        return { latest: await verify(dir, meta, config, opts.resourcesRoot), legacyCount };
      }
      const id = randomUUID(), createdAt = new Date().toISOString();
      stage = path.join(root, '.partial-' + id);
      await privateStage(stage);
      const latest = await create(stage, opts, client, config, createdAt);
      await rename(stage, path.join(root, 'full-' + Date.parse(createdAt) + '-' + id));
      stage = undefined;
      return { latest, legacyCount };
    });
  } catch (error) { throw safeError(error); }
  finally {
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    if (lock) {
      await lock.close().catch(() => {});
      await rm(lockFile).catch(() => {});
    }
    if (locked) active.delete(dataRoot);
  }
}
export async function createLocalBackup(options) { return run(options, true); }
export async function verifyLocalBackup(options) { return run(options, false); }
