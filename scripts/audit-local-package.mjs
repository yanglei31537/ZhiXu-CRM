import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..'), resources = path.resolve(process.argv[2]);
const privateValues = new Set();
for (const name of ['.env', '.env.local']) {
  const env = await readFile(path.join(root, name), 'utf8').catch(() => '');
  for (const line of env.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || !/(KEY|PASSWORD|SECRET|TOKEN|DATABASE_URL)$/.test(match[1])) continue;
    const value = match[2].replace(/^(["'])(.*)\1$/, '$2');
    if (value.length >= 12 && !/^(false|true|change[-_]?me|your[-_]|example|<)/i.test(value)) privateValues.add(value);
    if (match[1] === 'DATABASE_URL') {
      try { const password = decodeURIComponent(new URL(value).password); if (password.length >= 12) privateValues.add(password); } catch { /* Not a URL. */ }
    }
  }
}
async function files(folder) {
  const output = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) output.push(...await files(full));
    else if (entry.isFile()) output.push(full);
    else throw new Error('Package contains a link');
  }
  return output;
}
const leaks = [], forbidden = []; let checked = 0;
for (const file of await files(resources)) {
  const relative = path.relative(resources, file);
  if (/(^|[\\/])(?:\.env(?:\..*)?|local-config\.json|PG_VERSION|postmaster\.pid|首次登录信息\.txt|.*\.(?:dump|sqlite|sqlite3))$/i.test(relative)) forbidden.push(relative);
  if (!/\.(js|mjs|cjs|json|css|html|txt|csv|sql|map|ts|tsx|md|ps1)$/i.test(file) || (await stat(file)).size > 30 * 1024 * 1024) continue;
  const text = await readFile(file, 'utf8'); checked++;
  if ([...privateValues].some(value => text.includes(value))) leaks.push(relative);
}
const release = JSON.parse(await readFile(path.join(resources, 'local-release.json'), 'utf8'));
for (const entry of release.files) {
  const actual = createHash('sha256').update(await readFile(path.join(root, entry.file))).digest('hex');
  if (actual !== entry.sha256) throw new Error(`Application source no longer matches release: ${entry.file}`);
}
const runtimes = JSON.parse(await readFile(path.join(resources, 'runtime-manifest.json'), 'utf8'));
for (const entry of runtimes.files) {
  const actual = createHash('sha256').update(await readFile(path.join(resources, entry.file))).digest('hex');
  if (actual !== entry.sha256) throw new Error(`Runtime checksum mismatch: ${entry.file}`);
}
console.log(JSON.stringify({ status: leaks.length || forbidden.length ? 'FAILED' : 'PASS', checkedTextFiles: checked,
  forbiddenFiles: forbidden, privateValueLeakFiles: leaks, version: release.version, sourceHash: release.sourceHash, verifiedRuntimeFiles: runtimes.files.length }));
if (leaks.length || forbidden.length) process.exitCode = 1;
