import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const COMPANY_CONNECTION_KIND = 'zhixu-company-connection';
const SERVICE = 'zhixu-enterprise-management';
export class CompanyConnectionError extends Error {
  constructor(code, message) { super(message); this.name = 'CompanyConnectionError'; this.code = code; }
}
const fail = (code, message) => { throw new CompanyConnectionError(code, message); };
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function isPrivateAddress(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
export function isLoopbackAddress(address) {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'));
}

/** Explicit company endpoints only. Employee mode must never silently use its own machine. */
export function normalizeCompanyUrl(value, { mode = 'employee', allowInsecureLan = false } = {}) {
  if (!['employee', 'server'].includes(mode)) fail('invalid_mode', '请选择服务器端或员工端。');
  if (typeof value !== 'string' || value.length > 512 || value !== value.trim() || /[\\\s\u0000-\u001f]/.test(value)) fail('invalid_address', '请输入完整的公司服务器地址。');
  let url;
  try { url = new URL(value); } catch { fail('invalid_address', '地址格式应为 https://服务器地址，不能带用户名、密码或页面路径。'); }
  const host = url.hostname;
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !host || !/^[a-z0-9.-]+$/.test(host) || host.endsWith('.') || host.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
    fail('invalid_address', '只接受公司服务器的 HTTP/HTTPS 根地址，不接受账号、路径、查询参数或脚本。');
  }
  const local = host === 'localhost' || isLoopbackAddress(host);
  if (mode === 'employee' && local) fail('employee_loopback', '员工端不能填写 localhost 或 127.0.0.1；请使用服务器电脑的局域网地址。');
  if (isIP(host) && !isPrivateAddress(host) && !(mode === 'server' && local)) fail('not_lan', '此入口用于公司内网，请填写 10.x、172.16–31.x、192.168.x 或公司的内网名称。');
  if (url.protocol === 'http:' && !(mode === 'server' && local) && !allowInsecureLan) {
    fail('http_confirmation_required', '该地址使用未加密 HTTP。请优先使用 HTTPS；仅在确认是可信公司内网后勾选 HTTP 选项。');
  }
  return url.origin;
}

export function normalizeConnection(value, mode = 'employee') {
  if (!record(value) || Object.keys(value).some(key => !['serverUrl', 'allowInsecureLan'].includes(key)) ||
    (value.allowInsecureLan !== undefined && typeof value.allowInsecureLan !== 'boolean')) fail('invalid_configuration', '连接配置格式不正确。');
  const allowInsecureLan = value.allowInsecureLan === true;
  return { serverUrl: normalizeCompanyUrl(value.serverUrl, { mode, allowInsecureLan }), allowInsecureLan };
}

export function connectionPartition(mode, connection) {
  const clean = normalizeConnection(connection, mode);
  return `persist:zhixu-${mode}-${createHash('sha256').update(clean.serverUrl).digest('hex').slice(0, 24)}`;
}

export function serializeEmployeeConnection(connection) {
  // Whitelisting, not spreading, ensures no credentials, roles, DB keys or local paths leave the server.
  const clean = normalizeConnection(connection, 'employee');
  return JSON.stringify({ kind: COMPANY_CONNECTION_KIND, version: 1, serverUrl: clean.serverUrl }, null, 2) + '\n';
}
export function parseEmployeeConnection(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4096) fail('invalid_connection_file', '连接文件过大或格式不正确。');
  let value;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { fail('invalid_connection_file', '不是有效的智序连接文件。'); }
  if (!record(value) || value.kind !== COMPANY_CONNECTION_KIND || value.version !== 1 ||
    Object.keys(value).some(key => !['kind', 'version', 'serverUrl'].includes(key))) fail('invalid_connection_file', '连接文件版本或字段不受支持。');
  const serverUrl = normalizeCompanyUrl(value.serverUrl, { mode: 'employee', allowInsecureLan: true });
  // A file is only a suggestion. It cannot consent to plaintext transport on the user's behalf.
  return { serverUrl, allowInsecureLan: false };
}

export async function readConnection(profilePath, mode) {
  try {
    const file = path.join(profilePath, 'company-connection.json');
    if ((await stat(file)).size > 4096) fail('invalid_configuration', '已保存的连接文件过大，请重新设置。');
    return normalizeConnection(JSON.parse(await readFile(file, 'utf8')), mode);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_configuration', '已保存的连接设置无法读取，请重新选择公司服务器；没有改动任何业务数据。');
  }
}
export async function saveConnection(profilePath, mode, connection) {
  const clean = normalizeConnection(connection, mode);
  await mkdir(profilePath, { recursive: true });
  const file = path.join(profilePath, 'company-connection.json'), temporary = `${file}.pending`;
  await writeFile(temporary, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, file);
  return clean;
}

/** No scanning. Resolve only the address explicitly provided by the user/admin. */
export async function resolveCompanyAddress(connection, mode, resolve = lookup) {
  const host = new URL(normalizeConnection(connection, mode).serverUrl).hostname;
  let addresses;
  try {
    addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
  } catch { fail('server_not_found', '找不到公司服务器。请连接公司网络，并检查服务器地址或内网名称解析。'); }
  if (!addresses.length || addresses.some(({ address }) => !isPrivateAddress(address) && !(mode === 'server' && isLoopbackAddress(address)))) {
    fail('not_lan', '该名称没有指向公司私有 IPv4 地址。员工端不会连接本机、公网或自动改用其他服务器。');
  }
  return addresses.map(({ address }) => address);
}

/** Inject Electron session.fetch, so HTTPS uses the same certificate policy as the business window. */
export async function probeCompanyServer(connection, mode, fetcher, { resolve = lookup, timeoutMs = 6000 } = {}) {
  const clean = normalizeConnection(connection, mode);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader;
  try {
    await Promise.race([resolveCompanyAddress(clean, mode, resolve), new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
    })]);
    const response = await fetcher(`${clean.serverUrl}/api/health`, {
      method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store',
      headers: { Accept: 'application/json' }, signal: controller.signal,
    });
    if (response.status !== 200) fail('server_unavailable', '服务器未返回正常的智序服务；没有跳转到其他地址，请联系管理员检查后台。');
    reader = response.body?.getReader();
    if (!reader) fail('wrong_service', '此地址没有返回智序服务信息。');
    let size = 0; const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) fail('wrong_service', '服务器返回内容异常，请核对公司服务器地址。');
      chunks.push(Buffer.from(value));
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('wrong_service', '此地址不是有效的智序服务。'); }
    if (value?.status !== 'ok' || value?.service !== SERVICE) fail('wrong_service', '此地址不是正常运行的智序服务。');
    return { ready: true, serverUrl: clean.serverUrl };
  } catch (error) {
    if (error instanceof CompanyConnectionError) throw error;
    const tls = /CERT|SSL|TLS/i.test(String(error?.code || '') + String(error?.message || ''));
    fail(tls ? 'certificate_error' : 'connection_failed', tls
      ? '服务器证书未通过验证，请管理员配置可信证书。不会自动忽略证书错误。'
      : '连接公司服务器失败。请确认服务器已开机、服务正常、设备接入公司网络且端口已放行。员工端不会另建本地数据库。');
  } finally { clearTimeout(timer); controller.abort(); await reader?.cancel().catch(() => {}); }
}

export function listServerLanAddresses(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, entries]) => (entries || [])
    .filter(entry => !entry.internal && entry.family === 'IPv4' && isPrivateAddress(entry.address))
    .map(entry => ({ adapter: name, address: entry.address })));
}

export async function inspectServerInstallation(installRoot) {
  // Reading installation metadata does not start services, open ports or read credentials.
  try {
    const file = path.join(installRoot, 'config', 'install-state.json');
    if ((await stat(file)).size > 131072) throw new Error('size');
    const state = JSON.parse(await readFile(file, 'utf8'));
    const candidates = Array.isArray(state.httpsEndpoints) ? state.httpsEndpoints : [state.serverAddress];
    const addresses = candidates.flatMap(host => {
      try { return [normalizeCompanyUrl(`https://${host}`, { mode: 'employee' })]; } catch { return []; }
    });
    return { found: true, complete: state.status === 'installed' || state.status === 'complete',
      version: typeof state.applicationVersion === 'string' && /^[\w.-]{1,40}$/.test(state.applicationVersion) ? state.applicationVersion : '', addresses: [...new Set(addresses)] };
  } catch (error) {
    return { found: false, complete: false, version: '', addresses: [],
      message: error.code === 'ENOENT' ? '未检测到已安装的服务器。请先使用服务器交付包完成安装。'
        : '无法读取服务器安装状态；不会绕过目录权限，也不会自动初始化数据库。' };
  }
}
