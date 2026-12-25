import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const resources = path.resolve(process.argv[2]);
const web = path.join(resources, 'webapp');
async function find(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await find(target));
    else if (entry.name === 'package.json') files.push(target);
  }
  return files;
}
const notices = [
  'ZhiXu Local - Third-party software notices',
  'Electron: LICENSE.electron.txt and LICENSES.chromium.html in the installation directory.',
  'Node.js: resources/runtime/node/LICENSE.',
  'PostgreSQL: resources/runtime/postgresql/server_license.txt and commandlinetools_3rd_party_licenses.txt.',
  'Microsoft Visual C++ Runtime 14.44.35112: app-local redistributable files from Visual Studio 2022 Build Tools, signed by Microsoft. The redistribution file list is resources/runtime/msvc/Redist.txt.',
  'Microsoft redistribution information: https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files',
  'Locally deployed runtime updates are supplied with application updates; they do not change system-wide runtime installations.',
];
const seen = new Set(), missing = [];
const nextVersion = JSON.parse(await readFile(path.join(web, 'node_modules/next/package.json'), 'utf8')).version;
const supplement = nextVersion === '16.4.5'
  ? await readFile(path.join(root, 'docs/next-bundled-notices.txt'), 'utf8') : '';
const covered = new Set(['@next/font', 'babel-packages', 'constants-browserify', 'data-uri-to-buffer',
  'http-proxy-agent', 'https-proxy-agent', 'unistore']);
for (const file of await find(web)) {
  const pkg = JSON.parse(await readFile(file, 'utf8'));
  if (!pkg.name || pkg.name === 'zhixu-enterprise-management') continue;
  const id = `${pkg.name}@${pkg.version || 'bundled'}`;
  if (seen.has(id)) continue; seen.add(id);
  const relative = path.relative(web, path.dirname(file));
  const candidates = [path.dirname(file), path.join(root, relative)];
  if (/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkg.name)) candidates.push(path.join(root, 'node_modules', pkg.name), path.join(root, 'node_modules/next/dist/compiled', pkg.name));
  let texts = [];
  for (const candidate of candidates) {
    if (!(await stat(candidate).catch(() => null))?.isDirectory()) continue;
    const names = (await readdir(candidate)).filter(name => /^(?:license|licence|copying|notice)(?:[.-].*)?$/i.test(name));
    for (const name of names) if ((await stat(path.join(candidate, name))).isFile()) texts.push(`${name}\n${await readFile(path.join(candidate, name), 'utf8')}`);
    if (texts.length) break;
  }
  if (!texts.length) {
    for (const candidate of candidates) {
      const names = await readdir(candidate).catch(() => []);
      for (const name of names.filter(name => /^readme(?:\..*)?$/i.test(name))) {
        const body = await readFile(path.join(candidate, name), 'utf8');
        const heading = body.match(/^#{1,4}\s+(?:license|licence)\b.*$/im);
        if (heading) texts.push(`${name} - License section\n${body.slice(heading.index)}`);
      }
      if (texts.length) break;
    }
  }
  if (!texts.length && (pkg.name === '@next/env' || pkg.name.startsWith('@edge-runtime/'))) {
    texts = [`MIT license (Vercel packages)\n${await readFile(path.join(root, 'node_modules/next/license.md'), 'utf8')}`];
  }
  if (!texts.length && pkg.name === 'client-only') texts = [await readFile(path.join(root, 'node_modules/react/LICENSE'), 'utf8')];
  if (!texts.length && pkg.license === 'CC0-1.0') texts = ['CC0 1.0 Universal. Public-domain dedication: https://creativecommons.org/publicdomain/zero/1.0/legalcode'];
  if (!texts.length && supplement && covered.has(pkg.name) &&
      relative.split(path.sep).join('/') === 'node_modules/next/dist/compiled/' + pkg.name) {
    texts.push('See the supplementary Next.js ' + nextVersion + ' notices at the end of this file.');
  }
  if (!texts.length) missing.push({ name: id, license: pkg.license || 'not specified', path: relative });
  notices.push(`\n${'='.repeat(72)}\n${id}\nAuthor: ${typeof pkg.author === 'string' ? pkg.author : JSON.stringify(pkg.author || '')}\nLicense: ${typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || '')}\n${texts.join('\n\n')}`);
}
if (supplement) notices.push(supplement);
await writeFile(path.join(resources, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'), 'utf8');
console.log(JSON.stringify({ packages: seen.size, missingLicenseFiles: missing }));
