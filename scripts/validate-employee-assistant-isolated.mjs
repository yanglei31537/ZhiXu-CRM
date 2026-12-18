// Starts a disposable loopback PostgreSQL cluster; never opens the installed database.
import { spawn } from 'node:child_process';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validationProcessEnvironment } from './validation-source-snapshot.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const binaries = process.env.VALIDATION_POSTGRES_BIN;
const binary = name => path.join(binaries, name + (process.platform === 'win32' ? '.exe' : ''));
if (!binaries || !path.isAbsolute(binaries) || !['initdb', 'pg_ctl'].every(name => existsSync(binary(name)))) {
  throw new Error('Set VALIDATION_POSTGRES_BIN to the absolute path of a PostgreSQL bin directory');
}
const parent = path.join(root, 'work');
await mkdir(parent, { recursive: true });
if (path.relative(await realpath(parent), parent)) throw new Error('Validation work directory must not be linked');
const work = path.join(parent, `access-validation-${randomUUID()}`);
const data = path.join(work, 'pgdata');
await mkdir(work, { mode: 0o700 });
const port = await new Promise((resolve, reject) => {
  const server = createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
const password = randomBytes(32).toString('hex');
const pwfile = path.join(work, 'init-password');
const system = validationProcessEnvironment();
const env = { ...system, DATABASE_URL: `postgresql://validation_user:${password}@127.0.0.1:${port}/postgres`,
  LOCAL_STORAGE_PATH: path.join(work, 'storage'), ZHIXU_VALIDATION_CLUSTER: work, ZHIXU_VALIDATION_MODE: '1',
  VALIDATION_PLAYWRIGHT_MODULE: process.env.VALIDATION_PLAYWRIGHT_MODULE || '',
  VALIDATION_BROWSER_PATH: process.env.VALIDATION_BROWSER_PATH || '' };
function run(command, args, environment = env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: environment, windowsHide: true, stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited ${code}`)));
  });
}
let started = false;
try {
  await writeFile(pwfile, password, { mode: 0o600, flag: 'wx' });
  try {
    await run(binary('initdb'), ['-D', data, '-A', 'scram-sha-256', '-U', 'validation_user', '--pwfile', pwfile, '--encoding=UTF8', '--locale=C'], system);
  } finally { await unlink(pwfile); }
  await run(binary('pg_ctl'), ['-D', data, '-l', path.join(work, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'], system);
  started = true;
  if (!process.argv.includes('--access-only')) await run(process.execPath, ['scripts/validate-ai-assistant.mjs', '--confirm-isolated-ai-assistant']);
  await run(process.execPath, ['scripts/validate-employee-assistant-flows.mjs']);
  console.log('PASS isolated employee/access/paper validation completed');
} finally {
  if (started) await run(binary('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], system);
  console.log(`Validation artifacts only: ${work}`);
}
