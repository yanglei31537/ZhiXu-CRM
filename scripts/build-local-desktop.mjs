import { cp, mkdir, readFile, writeFile, readdir, stat, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvironment } from '../desktop/local-runtime.mjs';

// Builds from a source snapshot. Never reads .env or overwrites the live .next directory.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [mode, supplied] = process.argv.slice(2);
if (!['prepare', 'rebuild', 'stage', 'refresh-desktop'].includes(mode) || !supplied) throw new Error('Usage: build-local-desktop.mjs prepare|rebuild|stage|refresh-desktop <isolated build directory>');
const buildRoot = path.resolve(supplied);
if (!path.isAbsolute(supplied) || buildRoot === path.parse(buildRoot).root || buildRoot === root || root.startsWith(buildRoot + path.sep) || buildRoot.startsWith(root + path.sep)) throw new Error('Invalid isolated build directory');
const source = path.join(buildRoot, 'source'), resources = path.join(buildRoot, 'resources'), desktop = path.join(buildRoot, 'desktop');
// Supply a verified local runtime, or an offline server payload plus the pinned
// Visual Studio redistributable. Never search a developer's installed systems.
const runtimeResources = process.env.ZHIXU_BUILD_RUNTIME_RESOURCES ? path.resolve(process.env.ZHIXU_BUILD_RUNTIME_RESOURCES) : null;
const payload = process.env.ZHIXU_BUILD_PAYLOAD;
const vsRoot = process.env.ZHIXU_BUILD_VS_ROOT || process.env.VSINSTALLDIR;
const msvcVersion = '14.44.35112';
let crt, redist;
if ((mode === 'stage' || mode === 'refresh-desktop') && !runtimeResources) {
  if (mode === 'stage' && (!payload || !path.isAbsolute(payload))) {
    throw new Error('Set ZHIXU_BUILD_RUNTIME_RESOURCES or an absolute ZHIXU_BUILD_PAYLOAD containing checksums.sha256');
  }
  if (!vsRoot || !path.isAbsolute(vsRoot)) throw new Error('Set ZHIXU_BUILD_VS_ROOT to the Visual Studio Build Tools installation directory');
  crt = path.join(vsRoot, 'VC', 'Redist', 'MSVC', msvcVersion, 'x64', 'Microsoft.VC143.CRT');
  const licenses = path.join(vsRoot, 'Licenses');
  for (const locale of (await readdir(licenses)).filter(name => /^\d+$/.test(name)).sort()) {
    const candidate = path.join(licenses, locale, 'Redist.txt');
    if ((await stat(candidate).catch(() => null))?.isFile()) { redist = candidate; break; }
  }
  if (!redist || !(await stat(crt)).isDirectory()) throw new Error('The matching x64 redistributable and Redist.txt are required');
}
const electronDist = process.env.ZHIXU_BUILD_ELECTRON_DIST ? path.resolve(process.env.ZHIXU_BUILD_ELECTRON_DIST) : path.join(root, 'node_modules/electron/dist');
const buildDate = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const sourceEntries = ['instrumentation.ts', 'app', 'lib', 'db', 'drizzle-postgres', 'public', 'types', 'package.json', 'package-lock.json', 'next.config.ts', 'postcss.config.mjs', 'scripts/postcss-zhixu-screen.cjs', 'tsconfig.json'];
const desktopEntries = ['local.mjs', 'local-preview.mjs', 'local-app.mjs', 'local-runtime.mjs', 'local-worker.mjs', 'local-backup.mjs', 'local-backup-cli.mjs', 'window-manager.mjs', 'company-connection.mjs', 'preload.cjs', 'startup.html', 'assets'];
const hashFile = async file => { const h = createHash('sha256'); for await (const chunk of createReadStream(file)) h.update(chunk); return h.digest('hex'); };
async function files(folder, prefix = '') {
  const result = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) result.push(...await files(path.join(folder, entry.name), relative));
    else if (entry.isFile()) result.push(relative);
    else throw new Error(`Unexpected linked build input: ${relative}`);
  }
  return result.sort();
}
async function execute(exe, args, cwd, env) {
  await new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Build command exit ${code}`)));
  });
}
if (mode === 'prepare' || mode === 'rebuild') {
  if (mode === 'prepare' && await stat(buildRoot).catch(() => null)) throw new Error('Build directory already exists; use a new directory. No files were removed.');
  if (mode === 'rebuild') {
    const prior = JSON.parse(await readFile(path.join(buildRoot, 'source-release.json'), 'utf8'));
    if (prior.edition !== 'standalone-local') throw new Error('Not a local edition build directory');
    if (await stat(resources).catch(() => null)) throw new Error('Do not overwrite a staged release; use a new build directory.');
  }
  // Build from the crate in this checkout. Stage only the locked sources and
  // the Windows executable, never the Cargo target directory.
  await execute(process.execPath, ['scripts/build-data-engine.mjs'], root, process.env);
  sourceEntries.push('native/zhixu-data/src', 'native/zhixu-data/Cargo.toml', 'native/zhixu-data/Cargo.lock',
    'native/bin/zhixu-data.exe', 'native/zhixu-data/THIRD-PARTY-NOTICES.txt', 'scripts/build-data-engine.mjs');
  await mkdir(source, { recursive: true });
  for (const entry of sourceEntries) await cp(path.join(root, entry), path.join(source, entry), { recursive: true });
  await mkdir(path.join(source, 'scripts'), { recursive: true });
  await cp(path.join(root, 'scripts/prepare-standalone.mjs'), path.join(source, 'scripts/prepare-standalone.mjs'));
  await mkdir(path.join(source, 'desktop'), { recursive: true });
  for (const entry of desktopEntries) await cp(path.join(root, 'desktop', entry), path.join(source, 'desktop', entry), { recursive: true });
  const manifest = [];
  const inputFiles = [];
  for (const entry of [...sourceEntries, 'desktop', 'scripts/prepare-standalone.mjs']) {
    if ((await stat(path.join(source, entry))).isDirectory()) inputFiles.push(...(await files(path.join(source, entry))).map(file => path.join(entry, file)));
    else inputFiles.push(entry);
  }
  // next-env.d.ts is regenerated by Next; it is not a shipped application input.
  for (const file of inputFiles.sort().filter(file => file !== 'next-env.d.ts')) manifest.push({ file: file.replaceAll('\\', '/'), sha256: await hashFile(path.join(source, file)) });
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const release = { edition: 'standalone-local', trial: process.argv.includes('--preview'), version: pkg.version, builtAt: new Date().toISOString(),
    sourceHash: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'), files: manifest };
  await writeFile(path.join(buildRoot, 'source-release.json'), JSON.stringify(release, null, 2));
  if (mode === 'prepare') {
    console.log('Copying installed dependencies into isolated build directory...');
    await cp(path.join(root, 'node_modules'), path.join(source, 'node_modules'), { recursive: true, dereference: true });
  }
  console.log('Building the current production application (no developer environment files)...');
  const env = cleanEnvironment({ NODE_ENV: 'production', APP_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', DEMO_MODE: 'false' });
  await execute(process.execPath, ['node_modules/next/dist/bin/next', 'build', ...(process.argv.includes('--webpack') ? ['--webpack'] : [])], source, env);
  await execute(process.execPath, ['scripts/prepare-standalone.mjs'], source, env);
  console.log(`PRODUCTION_SOURCE_READY=${buildRoot}`);
} else if (mode === 'refresh-desktop') {
  const release = JSON.parse(await readFile(path.join(buildRoot, 'source-release.json'), 'utf8'));
  for (const entry of release.files.filter(entry => !entry.file.startsWith('desktop/'))) {
    if (await hashFile(path.join(root, entry.file)) !== entry.sha256) throw new Error(`Web application changed; rebuild required: ${entry.file}`);
  }
  for (const entry of desktopEntries) {
    await cp(path.join(root, 'desktop', entry), path.join(source, 'desktop', entry), { recursive: true });
    await cp(path.join(root, 'desktop', entry), path.join(desktop, 'desktop', entry), { recursive: true });
  }
  for (const entry of release.files.filter(entry => entry.file.startsWith('desktop/'))) entry.sha256 = await hashFile(path.join(source, entry.file));
  release.sourceHash = createHash('sha256').update(JSON.stringify(release.files)).digest('hex'); release.builtAt = new Date().toISOString();
  await writeFile(path.join(buildRoot, 'source-release.json'), JSON.stringify(release, null, 2));
  await writeFile(path.join(resources, 'local-release.json'), JSON.stringify(release, null, 2));
  console.log('Refreshed desktop shell only; verified unchanged production web application.');
} else {
  if (await stat(resources).catch(() => null)) throw new Error('Resources already staged; use a new staging directory.');
  const release = JSON.parse(await readFile(path.join(buildRoot, 'source-release.json'), 'utf8'));
  // Refuse a source snapshot edited after compilation.
  for (const entry of release.files) {
    if (await hashFile(path.join(source, entry.file)) !== entry.sha256) throw new Error(`Source changed after snapshot: ${entry.file}`);
    if (await hashFile(path.join(root, entry.file)) !== entry.sha256) throw new Error(`Current project changed since build: ${entry.file}`);
  }
  await mkdir(resources, { recursive: true });
  await cp(path.join(source, '.next/standalone'), path.join(resources, 'webapp'), { recursive: true, dereference: true });
  await mkdir(path.join(resources, 'runtime/node'), { recursive: true });
  if (runtimeResources) {
    const runtimeManifest = JSON.parse(await readFile(path.join(runtimeResources, 'runtime-manifest.json'), 'utf8'));
    if (!Array.isArray(runtimeManifest.files) || !runtimeManifest.files.length) throw new Error('Missing verified local runtime manifest');
    const seen = new Set();
    for (const entry of runtimeManifest.files) {
      if (!/^runtime\/(?:node|postgresql|msvc)\/.+/.test(entry.file) || entry.file.includes('..') || entry.file.includes('\\') || entry.file.includes(':') || seen.has(entry.file) || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid runtime manifest entry');
      seen.add(entry.file);
      if (await hashFile(path.join(runtimeResources, entry.file)) !== entry.sha256) throw new Error(`Runtime checksum mismatch: ${entry.file}`);
      await mkdir(path.dirname(path.join(resources, entry.file)), { recursive: true });
      await cp(path.join(runtimeResources, entry.file), path.join(resources, entry.file));
    }
    for (const required of ['runtime/node/node.exe', 'runtime/node/LICENSE', 'runtime/postgresql/bin/initdb.exe', 'runtime/postgresql/bin/pg_ctl.exe', 'runtime/msvc/Redist.txt']) if (!seen.has(required)) throw new Error(`Missing runtime file: ${required}`);
    await writeFile(path.join(resources, 'runtime-manifest.json'), JSON.stringify(runtimeManifest, null, 2));
    console.log(`Verified and copied ${seen.size} existing runtime files.`);
  } else {
  const checksums = new Map((await readFile(path.join(payload, 'checksums.sha256'), 'utf8')).split(/\r?\n/)
    .filter(Boolean).map(line => { const m = line.match(/^([a-f0-9]{64}) [ *](.+)$/); if (!m) throw new Error('Invalid runtime checksum manifest'); return [m[2], m[1]]; }));
  const runtimeFiles = ['runtime/node/node.exe', 'runtime/node/LICENSE', ...(await files(path.join(payload, 'runtime/postgresql'))).map(file => `runtime/postgresql/${file.replaceAll('\\', '/')}`)];
  console.log(`Verifying ${runtimeFiles.length} offline runtime files...`);
  for (const file of runtimeFiles) {
    if (await hashFile(path.join(payload, file)) !== checksums.get(file)) throw new Error(`Runtime checksum mismatch: ${file}`);
    await mkdir(path.dirname(path.join(resources, file)), { recursive: true });
    await cp(path.join(payload, file), path.join(resources, file));
  }
  }
  await writeFile(path.join(resources, 'local-release.json'), JSON.stringify(release, null, 2));
  await mkdir(path.join(desktop, 'desktop'), { recursive: true });
  await mkdir(path.join(desktop, 'lib'));
  for (const entry of desktopEntries) await cp(path.join(source, 'desktop', entry), path.join(desktop, 'desktop', entry), { recursive: true });
  await cp(path.join(source, 'lib/desktop-window-protocol.mjs'), path.join(desktop, 'lib/desktop-window-protocol.mjs'));
  const trial = release.trial === true;
  const productName = trial ? '智序 CRM 2.1 体验版' : '智序本地版';
  await writeFile(path.join(desktop, 'package.json'), JSON.stringify({ name: trial ? 'zhixu-crm-trial21' : 'zhixu-local', productName, version: release.version,
    description: '智序企业管理系统 - 独立本地桌面版', author: 'ZhiXu', private: true, type: 'module', main: trial ? 'desktop/local-preview.mjs' : 'desktop/local.mjs' }, null, 2));
  // The packaged edition contains code and runtime only, never any existing database or credentials.
  for (const parent of [resources, desktop]) for (const file of await files(parent)) {
    if (/(^|[\\/])(?:\.env(?:\..*)?|local-config\.json|PG_VERSION|postmaster\.pid|首次登录信息\.txt|.*\.(?:dump|sqlite|sqlite3))$/i.test(file)) throw new Error(`Private runtime data in package: ${file}`);
    if ((await lstat(path.join(parent, file))).isSymbolicLink()) throw new Error(`Linked package file: ${file}`);
  }
  const builder = { appId: trial ? 'cn.zhixu.trial21' : 'cn.zhixu.local', productName, asar: true,
    electronVersion: '45.2.3', electronDist,
    directories: { app: desktop, output: path.join(buildRoot, 'installer') },
    files: ['package.json', 'desktop/**', 'lib/desktop-window-protocol.mjs'],
    extraResources: [{ from: resources, to: '.', filter: ['**/*'] }],
    win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: path.join(desktop, 'desktop/assets/zhixu.ico'), artifactName: `ZhiXu-${trial ? 'Preview' : 'Local'}-${release.version}-${buildDate}-Setup.exe` },
    nsis: { oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: productName, deleteAppDataOnUninstall: false,
      runAfterFinish: false, installerLanguages: ['zh_CN', 'en_US'] },
    publish: null, compression: 'normal' };
  await writeFile(path.join(buildRoot, 'electron-builder.json'), JSON.stringify(builder, null, 2));
  console.log(`LOCAL_PACKAGE_STAGED=${buildRoot}`);
}
if (mode === 'stage' || mode === 'refresh-desktop') {
  await mkdir(path.join(resources, 'local-runtime'), { recursive: true });
  for (const file of ['local-worker.mjs', 'local-runtime.mjs', 'local-backup.mjs', 'local-backup-cli.mjs']) await cp(path.join(desktop, 'desktop', file), path.join(resources, 'local-runtime', file));
  // Visual Studio's redistributable CRT, app-local: no global runtime installer or elevation.
  if (!runtimeResources) {
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; Get-ChildItem -LiteralPath $env:ZHIXU_CRT_INPUT -Filter '*.dll' -File -Force | ForEach-Object { $s=Get-AuthenticodeSignature -LiteralPath $_.FullName; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'Microsoft') { throw 'Invalid CRT publisher signature' } }`], root, cleanEnvironment({ ZHIXU_CRT_INPUT: crt }));
  const crtFiles = (await readdir(crt, { withFileTypes: true })).filter(entry => entry.isFile() && /\.dll$/i.test(entry.name)).map(entry => entry.name);
  if (!crtFiles.length) throw new Error('Missing signed Visual C++ redistributable DLLs');
  for (const target of ['runtime/node', 'runtime/postgresql/bin', 'runtime/msvc']) {
    await mkdir(path.join(resources, target), { recursive: true });
    for (const file of crtFiles) await cp(path.join(crt, file), path.join(resources, target, file));
  }
  await cp(redist, path.join(resources, 'runtime/msvc/Redist.txt'));
  const runtimeManifest = [];
  for (const file of await files(path.join(resources, 'runtime'))) runtimeManifest.push({ file: `runtime/${file.replaceAll('\\', '/')}`, sha256: await hashFile(path.join(resources, 'runtime', file)) });
  await writeFile(path.join(resources, 'runtime-manifest.json'), JSON.stringify({ node: '22.23.1', postgresql: '17.10', msvc: msvcVersion, files: runtimeManifest }, null, 2));
  } else {
    const manifest = JSON.parse(await readFile(path.join(resources, 'runtime-manifest.json'), 'utf8'));
    for (const entry of manifest.files) if (await hashFile(path.join(resources, entry.file)) !== entry.sha256) throw new Error(`Staged runtime checksum mismatch: ${entry.file}`);
  }
  const configPath = path.join(buildRoot, 'electron-builder.json'), builder = JSON.parse(await readFile(configPath, 'utf8'));
  builder.extraFiles = [{ from: path.join(resources, 'runtime/msvc'), to: '.', filter: ['*.dll'] }];
  builder.npmRebuild = false;
  await writeFile(configPath, JSON.stringify(builder, null, 2));
  await execute(process.execPath, ['scripts/local-package-notices.mjs', resources], root, cleanEnvironment({}));
  const instructions = (await readFile(path.join(root, 'docs/本地独立版使用说明.txt'), 'utf8'))
    .replace(/本地版交付构建：\d{4}-\d{2}-\d{2}/, `本地版交付构建：${buildDate.slice(0, 4)}-${buildDate.slice(4, 6)}-${buildDate.slice(6, 8)}`)
    .replace(/ZhiXu-Local-[\d.]+-\d{8}-Setup\.exe/g, `ZhiXu-Local-${JSON.parse(await readFile(path.join(resources, 'local-release.json'), 'utf8')).version}-${buildDate}-Setup.exe`);
  const trialBuild = JSON.parse(await readFile(path.join(resources, 'local-release.json'), 'utf8')).trial;
  const note = trialBuild ? '本包为独立体验版。与原本地版的数据目录完全分开。首次登录并改密后可选择创建示例公司。请勿录入真实业务数据。\r\n\r\n' : '';
  await writeFile(path.join(resources, '使用说明.txt'), note + instructions);
  await cp(path.join(root, 'LICENSE'), path.join(resources, 'LICENSE'));
  await cp(path.join(root, 'docs/growth'), path.join(resources, '经营中心指南'), { recursive:true });
  await cp(path.join(root, 'docs/岗位权限隔离.md'), path.join(resources, '岗位权限隔离.md'));
}
