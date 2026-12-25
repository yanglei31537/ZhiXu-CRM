import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { appendFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, realpath, rename, rmdir, stat, symlink, unlink, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const cleanEnvironment = overrides => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key))), ...overrides });
const exists = async file => (await stat(file).catch(() => null))?.isFile() === true;
async function atomicJson(file, value) {
  await writeFile(`${file}.pending`, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(`${file}.pending`, file);
}
export async function freePort(preferred = 0) {
  return new Promise((resolve, reject) => {
    const server = createServer(); server.once('error', error => preferred ? freePort().then(resolve, reject) : reject(error));
    server.listen(preferred, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}
function command(executable, args, env, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(new Error('local_command_timeout')); }, timeout);
    child.once('error', () => { clearTimeout(timer); reject(new Error('local_command_start_failed')); });
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
}

// initdb embeds paths to its SQL input files in a UTF-8 bootstrap script.
// Windows builds can encode a Chinese installation path using the system code
// page instead. Point only -L at a temporary, ASCII-named view of that same
// share directory. Never alias PGDATA, credentials or the running server.
export async function withInitdbInput(share, profile, run, temp = tmpdir()) {
  const ascii = value => /^[\x20-\x7e]+$/.test(value);
  if (process.platform !== 'win32' || ascii(share)) return run([]);
  const parent = [profile, temp].find(dir => path.isAbsolute(dir) && ascii(dir));
  // On UTF-8 Windows the original path may still work without an ASCII temp path.
  if (!parent) return run([]);
  const dir = await mkdtemp(path.join(parent, '.zhixu-init-'));
  const input = path.join(dir, 'share');
  try {
    await symlink(share, input, 'junction');
    try {
      if (path.relative(await realpath(share), await realpath(input)) !== '') {
        throw new Error('local_database_input_path_mismatch');
      }
      return await run(['-L', input]);
    } finally {
      await unlink(input);
    }
  } finally {
    await rmdir(dir);
  }
}

// A busy disk can take more than 30 seconds to flush a shutdown checkpoint.
// Wait once for the profile we started. A timeout must never trigger a forced
// shutdown, a second stop signal, or a search for other PostgreSQL instances.
export async function stopOwnedDatabase(pgCtl, data, env, run = command) {
  const waitSeconds = 120;
  try {
    const code = await run(pgCtl, ['stop', '-D', data, '-m', 'fast', '-w', '-t', String(waitSeconds)],
      env, (waitSeconds + 10) * 1000);
    if (code === 0) return;
  } catch (error) {
    if (error?.message !== 'local_command_timeout') throw error;
  }
  // pg_ctl status returns 3 for a stopped instance, 4 for invalid data.
  const state = await run(pgCtl, ['status', '-D', data], env, 15000);
  if (state !== 3) throw new Error('local_database_stop_failed');
}

/** Owns only this edition's new per-user database. Never reads .env or an installed company server. */
export async function startLocalRuntime({ resourcesRoot, dataRoot, onProgress = () => {} }) {
  if (process.platform !== 'win32') throw new Error('local_windows_required');
  const appRoot = path.join(resourcesRoot, 'webapp'), runtime = path.join(resourcesRoot, 'runtime');
  const node = path.join(runtime, 'node', 'node.exe'), pgBin = path.join(runtime, 'postgresql', 'bin');
  const pg = name => path.join(pgBin, `${name}.exe`), data = path.join(dataRoot, 'database');
  const configFile = path.join(dataRoot, 'local-config.json'), logs = path.join(dataRoot, 'logs');
  const credentialsFile = path.join(dataRoot, '首次登录信息.txt');
  for (const file of [node, pg('initdb'), pg('pg_ctl'), path.join(appRoot, 'server.js')]) {
    if (!await exists(file)) throw new Error('local_runtime_missing');
  }
  const release = JSON.parse(await readFile(path.join(resourcesRoot, 'local-release.json'), 'utf8'));
  for (const folder of [dataRoot, logs, path.join(dataRoot, 'attachments'), path.join(dataRoot, 'backups')]) await mkdir(folder, { recursive: true });
  let config;
  if (await exists(configFile)) {
    config = JSON.parse(await readFile(configFile, 'utf8'));
    if (config.schema !== 1 || !/^[a-f0-9]{64}$/.test(config.databasePassword) || !/^[a-f0-9]{64}$/.test(config.encryptionKey)) throw new Error('local_config_invalid');
  } else {
    if (await exists(path.join(data, 'PG_VERSION'))) throw new Error('local_config_missing_for_existing_data');
    config = { schema: 1, installationId: randomUUID(), databasePassword: randomBytes(32).toString('hex'),
      encryptionKey: randomBytes(32).toString('hex'), authKey: randomBytes(32).toString('hex'),
      // Preserve all 96 random bits and prevent four identical consecutive characters.
      bootstrapPassword: `Start@7Z${randomBytes(12).toString('hex').match(/.{1,3}/g).join('-')}`, initialized: false };
    await atomicJson(configFile, config);
  }
  const firstStart = !config.initialized;
  if (config.bootstrapPassword && !await exists(credentialsFile)) {
    await writeFile(credentialsFile, `智序本地版首次登录信息\r\n\r\n用户名：admin\r\n临时密码：${config.bootstrapPassword}\r\n\r\n此密码仅属于这台电脑。首次登录后请修改密码，随后删除本文件。\r\n`, { mode: 0o600 });
  }
  const env = cleanEnvironment({ PGCLIENTENCODING: 'UTF8', PGPASSWORD: config.databasePassword });
  let web = null, startedDatabase = false, disposing = null;
  const dispose = () => disposing ??= (async () => {
    if (web && web.exitCode === null && web.signalCode === null) {
      const exit = new Promise(resolve => web.once('exit', resolve)); web.kill();
      await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 4000))]);
    }
    if (startedDatabase) await stopOwnedDatabase(pg('pg_ctl'), data, env);
  })();
  try {
    if (!await exists(path.join(data, 'PG_VERSION'))) {
      onProgress('正在创建本机独立数据库，首次启动需要稍等…');
      // If initdb previously failed, preserve the partial directory for diagnosis rather than deleting it.
      const passwordFile = path.join(dataRoot, '.database-initial-password');
      await writeFile(passwordFile, config.databasePassword, { mode: 0o600 });
      try {
        const share = path.join(runtime, 'postgresql', 'share');
        const code = await withInitdbInput(share, dataRoot, input =>
          command(pg('initdb'), [...input, '-D', data, '-U', 'zhixu_local', '--pwfile', passwordFile,
            '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', '--encoding=UTF8', '--locale=C'], env));
        if (code !== 0) throw new Error('local_database_initialize_failed');
      } finally { await unlink(passwordFile).catch(() => {}); }
    }
    if ((await readFile(path.join(data, 'PG_VERSION'), 'utf8')).trim() !== '17') throw new Error('local_database_major_version_mismatch');
    const alreadyRunning = await command(pg('pg_ctl'), ['status', '-D', data], env, 5000) === 0;
    if (!alreadyRunning) {
      config.databasePort = await freePort(config.databasePort || 0); await atomicJson(configFile, config);
      onProgress('正在启动本机数据库…');
      const code = await command(pg('pg_ctl'), ['start', '-D', data, '-l', path.join(logs, 'database.log'),
        '-o', `-p ${config.databasePort} -h 127.0.0.1 -c listen_addresses=127.0.0.1`, '-w', '-t', '45'], env, 50000);
      if (code !== 0) throw new Error('local_database_start_failed');
    }
    startedDatabase = true; // The fixed private data directory proves ownership, including crash recovery.
    const require = createRequire(path.join(appRoot, 'package.json')), { Pool } = require('pg');
    const pool = new Pool({ host: '127.0.0.1', port: config.databasePort, user: 'zhixu_local', password: config.databasePassword,
      database: 'postgres', max: 1, connectionTimeoutMillis: 5000 });
    pool.on('error', () => {});
    try {
      const found = await pool.query("SELECT 1 FROM pg_database WHERE datname='zhixu_local'");
      if (!found.rowCount) {
        if (config.initialized) throw new Error('local_existing_database_missing');
        await pool.query('CREATE DATABASE zhixu_local');
      }
    } finally { await pool.end(); }
    if (config.initialized && config.sourceHash !== release.sourceHash) {
      onProgress('更新前正在备份本机数据库…');
      const file = path.join(dataRoot, 'backups', `before-update-${Date.now()}.dump`);
      const code = await command(pg('pg_dump'), ['-h', '127.0.0.1', '-p', String(config.databasePort), '-U', 'zhixu_local', '-d', 'zhixu_local', '-Fc', '-f', file], env, 120000);
      if (code !== 0) throw new Error('local_update_backup_failed');
      await copyFile(configFile, `${file}.config.json`);
    }
    const port = await freePort(), serverUrl = `http://127.0.0.1:${port}`;
    const webEnv = cleanEnvironment({ NODE_ENV: 'production', APP_ENV: 'production', ZHIXU_LOCAL_DESKTOP: '1',
      ZHIXU_LOCAL_TRIAL: release.trial === true ? '1' : '0',
      ZHIXU_LOCAL_RESOURCES: resourcesRoot, ZHIXU_LOCAL_VERSION: release.version,
      HOSTNAME: '127.0.0.1', PORT: String(port), NEXT_TELEMETRY_DISABLED: '1', DEMO_MODE: 'false',
      DATABASE_URL: `postgresql://zhixu_local:${config.databasePassword}@127.0.0.1:${config.databasePort}/zhixu_local`,
      DB_SSL_MODE: 'disable', STORAGE_DRIVER: 'local', LOCAL_STORAGE_PATH: path.join(dataRoot, 'attachments'),
      MIGRATIONS_PATH: path.join(appRoot, 'drizzle-postgres'), DATA_ENCRYPTION_KEY: config.encryptionKey,
      AUTH_IP_HASH_KEY: config.authKey, AUTH_TRUSTED_ORIGINS: serverUrl,
      INITIAL_ADMIN_USERNAME: 'admin', INITIAL_ADMIN_PASSWORD: config.bootstrapPassword || '',
    });
    onProgress('正在载入当前版本并检查本地数据…');
    const appLog = path.join(logs, 'application.log');
    await writeFile(appLog, `Local application start ${new Date().toISOString()}\n`, { mode: 0o600 });
    let logBytes = 0;
    const redact = text => [config.databasePassword, config.encryptionKey, config.authKey, config.bootstrapPassword]
      .filter(Boolean).reduce((value, secret) => value.split(secret).join('[REDACTED]'), text);
    const logOutput = chunk => {
      if (logBytes > 8 * 1024 * 1024) return;
      const value = redact(chunk.toString()); logBytes += Buffer.byteLength(value);
      try { appendFileSync(appLog, value); } catch { /* Diagnostics must not crash the application. */ }
    };
    web = spawn(node, [path.join(appRoot, 'server.js')], { cwd: appRoot, env: webEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    web.stdout.on('data', logOutput); web.stderr.on('data', logOutput);
    let webError = false; web.once('error', () => { webError = true; });
    const deadline = Date.now() + 120000; let ready = false;
    while (Date.now() < deadline) {
      if (webError || web.exitCode !== null || web.signalCode !== null) throw new Error('local_web_start_failed');
      try {
        const response = await fetch(`${serverUrl}/api/ready`, { signal: AbortSignal.timeout(8000) });
        if (response.ok && (await response.json()).status === 'ready') { ready = true; break; }
      } catch { /* The new runtime may still be starting. */ }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    if (!ready) throw new Error('local_readiness_failed');
    config.initialized = true; config.sourceHash = release.sourceHash;
    delete config.bootstrapPassword; await atomicJson(configFile, config);
    return { serverUrl, databasePort: config.databasePort, credentialsFile, firstStart, dispose };
  } catch (error) { await dispose().catch(() => {}); throw error; }
}
