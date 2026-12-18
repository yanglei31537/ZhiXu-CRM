import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { request } from "node:http";
import { createConnection } from "node:net";
import { appendFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { inspectMigrationIntegrity } from "../scripts/migration-integrity.mjs";

const SERVICE = "zhixu-enterprise-management";
const DEFAULT_URL = "http://127.0.0.1:3001";
const SELF = fileURLToPath(import.meta.url);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export class DesktopBackendError extends Error {
  constructor(code, message) { super(message); this.name = "DesktopBackendError"; this.code = code; }
}
const fail = (code, message) => { throw new DesktopBackendError(code, message); };

/** This development host never initializes a database, runs migrations, or provisions users. */
export function desktopServerUrl(value = DEFAULT_URL) {
  let url;
  try { url = new URL(value); } catch { fail("invalid_server_url", "本地服务地址无效。"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    fail("invalid_server_url", "桌面开发版只连接本机 HTTP 服务，不接受外部地址。");
  }
  const port = Number(url.port || 80);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("invalid_server_port", "本地服务端口必须介于 1024 和 65535。");
  return new URL(`http://127.0.0.1:${port}/`);
}

/** Add only the exact local desktop port; never trust request/forwarded headers. */
export function desktopTrustedOrigins(serverUrl, configured = "") {
  const url = desktopServerUrl(serverUrl);
  const origins = new Set(String(configured).split(",").map(value => value.trim()).filter(Boolean));
  origins.add(url.origin);
  origins.add(`http://localhost:${url.port}`);
  return [...origins].join(",");
}

/** /api/ready intentionally is NOT used: that route invokes ensureDatabase and migrations. */
export function probeDesktopHealth(serverUrl, timeoutMs = 2500) {
  const base = desktopServerUrl(serverUrl);
  return new Promise(resolve => {
    let finished = false;
    const finish = value => { if (!finished) { finished = true; clearTimeout(timer); resolve(value); } };
    const req = request(new URL("/api/health", base), { method: "GET", headers: { Accept: "application/json", "Cache-Control": "no-cache" } }, res => {
      let size = 0; const chunks = [];
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 16_384) { res.destroy(); finish({ ready: false, reachable: true }); }
        else chunks.push(chunk);
      });
      res.on("error", () => finish({ ready: false, reachable: true }));
      res.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          finish({ ready: res.statusCode === 200 && data?.status === "ok" && data?.service === SERVICE, reachable: true });
        } catch { finish({ ready: false, reachable: true }); }
      });
    });
    const timer = setTimeout(() => { req.destroy(); finish({ ready: false, reachable: false }); }, timeoutMs);
    req.on("error", () => finish({ ready: false, reachable: false }));
    req.end();
  });
}

function portListening(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(1500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function fileExists(file) { try { return (await stat(file)).isFile(); } catch { return false; } }

async function readConfiguration(projectRoot) {
  // Match Next development file precedence; .env.local is normally only a small
  // override and must not hide the existing encryption key in .env.
  const values = {}; let found = false;
  try {
    for (const name of [".env", ".env.development", ".env.local", ".env.development.local"]) {
      const file = path.join(projectRoot, name);
      if (!await fileExists(file)) continue;
      Object.assign(values, parseEnv(await readFile(file, "utf8"))); found = true;
    }
  } catch { fail("configuration_missing", "无法读取本地环境配置。桌面入口不会创建配置或重置账号。"); }
  if (!found) fail("configuration_missing", "缺少本地环境配置。桌面入口不会创建配置或重置账号。");
  let database;
  try { database = new URL(values.DATABASE_URL?.trim()); }
  catch { fail("database_configuration_invalid", "本地数据库配置无效，请由开发维护人员检查配置。"); }
  const port = Number(database.port || 5432);
  if (!["postgres:", "postgresql:"].includes(database.protocol) || !["127.0.0.1", "localhost"].includes(database.hostname) ||
      !database.username || !database.password || !/^\/[^/]+$/.test(database.pathname) || database.hash ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      [...database.searchParams].some(([key, value]) => key !== "sslmode" || value !== "disable") ||
      (values.DB_SSL_MODE && values.DB_SSL_MODE !== "disable")) {
    fail("database_configuration_invalid", "桌面开发版只接管现有本机数据库；当前地址或连接选项不符合受控启动要求。");
  }
  if (String(values.DATA_ENCRYPTION_KEY || "").trim().length < 32) {
    fail("encryption_configuration_missing", "本地数据加密配置缺失。不会替换密钥或重建数据库。");
  }
  // Next loads .env files itself, but explicit process values take precedence.
  const env = { ...process.env, ...values, DEMO_MODE: "false", NEXT_TELEMETRY_DISABLED: "1" };
  // Do not inherit the host process's Electron, Node or validation overrides.
  for (const name of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH", "ZHIXU_VALIDATION_MODE", "ZHIXU_VALIDATION_DIST_DIR", "INITIAL_ADMIN_PASSWORD", "INITIAL_COMPANY_BANK_ACCOUNT"]) delete env[name];
  // Explicit empty values prevent Next's dotenv loader from restoring bootstrap secrets.
  env.INITIAL_ADMIN_PASSWORD = "";
  env.INITIAL_COMPANY_BANK_ACCOUNT = "";
  env.DB_SSL_MODE = "disable";
  env.MIGRATIONS_PATH = path.join(projectRoot, "drizzle-postgres");
  return { env, database, port };
}

async function ensureExistingPostgres(config, logDirectory, progress) {
  if (await portListening(config.port)) return false;
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) fail("postgres_not_running", "现有本地数据库未启动；自动启动仅支持此 Windows 开发环境。");
  const devRoot = path.resolve(process.env.LOCALAPPDATA, "ZhiXuDev");
  const data = path.join(devRoot, `PostgreSQL-${config.port}`);
  const executable = path.join(devRoot, "PostgreSQLRuntime", "bin", "pg_ctl.exe");
  if (!await fileExists(executable) || !await fileExists(path.join(data, "PG_VERSION")) || !await fileExists(path.join(data, "global", "pg_control"))) {
    fail("existing_postgres_missing", "找不到完整的现有 PostgreSQL 数据目录或运行程序。为保护原数据，桌面入口不会下载、初始化或创建数据库。");
  }
  const canonicalRoot = await realpath(devRoot), canonicalData = await realpath(data);
  if (!canonicalData.toLocaleLowerCase().startsWith(`${canonicalRoot}${path.sep}`.toLocaleLowerCase())) {
    fail("postgres_path_invalid", "数据库目录不在已验证的本地开发目录内。");
  }
  progress("postgres", "正在启动已有本地数据库（不会初始化或升级）…");
  const logFile = path.join(logDirectory, "postgresql.log");
  // pg_ctl starts only an existing cluster. No initdb/createdb/psql migration commands exist here.
  const child = spawn(executable, ["start", "-D", canonicalData, "-l", logFile, "-o", `-p ${config.port} -h 127.0.0.1`, "-w", "-t", "40"], {
    env: config.env, windowsHide: true, stdio: "ignore",
  });
  const code = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 45_000);
    child.once("error", () => { clearTimeout(timer); resolve(-1); });
    child.once("exit", code => { clearTimeout(timer); resolve(code); });
  });
  if (code !== 0 && !await portListening(config.port)) fail("postgres_start_failed", "已有数据库未能正常启动。请查看 work/desktop-runtime/postgresql.log；没有初始化、迁移或重置数据。");
  return code === 0;
}

/** All statements run in READ ONLY; migration integrity permits only documented, applied compatibility repairs. */
export async function verifyExistingDatabase(projectRoot, configuration) {
  const require = createRequire(path.join(projectRoot, "package.json"));
  let Pool;
  try { ({ Pool } = require("pg")); } catch { fail("database_driver_missing", "本地数据库驱动缺失，请恢复项目依赖后重试；不会自动联网安装。"); }
  const pool = new Pool({ connectionString: configuration.env.DATABASE_URL, ssl: false, max: 1,
    connectionTimeoutMillis: 5000, statement_timeout: 15_000, application_name: "zhixu-desktop-readonly-preflight" });
  pool.on("error", () => {});
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const journal = JSON.parse(await readFile(path.join(projectRoot, "drizzle-postgres", "meta", "_journal.json"), "utf8"));
    if (!Array.isArray(journal.entries) || !journal.entries.length) fail("migration_journal_invalid", "项目数据库版本目录无效，已停止启动。");
    const hashes = new Map();
    for (const entry of journal.entries) {
      if (!/^[A-Za-z0-9_-]+$/.test(entry.tag)) fail("migration_journal_invalid", "项目数据库版本目录无效，已停止启动。");
      hashes.set(entry.tag, createHash("sha256").update(await readFile(path.join(projectRoot, "drizzle-postgres", `${entry.tag}.sql`))).digest("hex"));
    }
    const migrationTable = await client.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS relation");
    if (!migrationTable.rows[0]?.relation) fail("database_not_initialized", "现有数据库没有智序版本记录。桌面入口不会初始化数据库或创建管理员。");
    const applied = await client.query("SELECT hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id");
    if (!inspectMigrationIntegrity(journal.entries, applied.rows, hashes).valid) fail("database_version_mismatch", "数据库版本与当前程序不匹配。请先完成受控更新；桌面入口不会自动迁移或修复原数据。");
    const core = await client.query(`SELECT
      NOT EXISTS(SELECT 1 FROM companies c WHERE NOT EXISTS(SELECT 1 FROM system_settings s WHERE s.company_id=c.id)) AS company_ready,
      EXISTS(SELECT 1 FROM users WHERE global_role='platform_admin') AS administrator_ready`);
    if (!core.rows[0]?.company_ready || !core.rows[0]?.administrator_ready) fail("database_bootstrap_required", "现有数据库核心记录不完整。为避免修改公司资料或管理员，已停止自动启动，请联系维护人员核对。");
    const legacy = await client.query(`SELECT
      EXISTS(SELECT 1 FROM companies WHERE bank_account_encrypted IS NOT NULL AND bank_account_encrypted<>'' AND bank_account_encrypted NOT LIKE 'v1:%') OR
      EXISTS(SELECT 1 FROM customer_tax_profiles WHERE bank_account_encrypted IS NOT NULL AND bank_account_encrypted<>'' AND bank_account_encrypted NOT LIKE 'v1:%') OR
      EXISTS(SELECT 1 FROM invoice_requests WHERE buyer_bank_account IS NOT NULL AND buyer_bank_account<>'' AND buyer_bank_account NOT LIKE 'v1:%') AS pending`);
    if (legacy.rows[0]?.pending) fail("database_legacy_update_required", "数据库还有待处理的旧加密资料。桌面入口不会自动改写，请先完成受控更新。");
    // Only booleans leave the database; no bank/account payload is read into logs or UI.
    const extractions = await client.query(`SELECT EXISTS(SELECT 1 FROM source_documents WHERE
      CASE WHEN extraction_json IS NOT NULL AND pg_input_is_valid(extraction_json,'jsonb') THEN
        jsonb_typeof(extraction_json::jsonb->'bankAccount')='string' AND
        btrim(extraction_json::jsonb->>'bankAccount')<>'' AND btrim(extraction_json::jsonb->>'bankAccount') NOT LIKE 'v1:%'
      ELSE false END) AS pending`);
    if (extractions.rows[0]?.pending) fail("database_legacy_update_required", "数据库还有待处理的旧采集资料。桌面入口不会自动改写，请先完成受控更新。");
    await client.query("COMMIT");
    return { migrationCount: journal.entries.length };
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (error instanceof DesktopBackendError) throw error;
    fail("database_check_failed", "无法只读验证现有数据库。可能是连接配置、数据库版本或既有结构异常；没有执行初始化或修复。");
  } finally { client?.release(); await pool.end(); }
}

function secretRedactor(env) {
  const values = Object.entries(env).filter(([key, value]) => /PASSWORD|SECRET|TOKEN|API_KEY|ENCRYPTION_KEY|DATABASE_URL/i.test(key) && String(value).length >= 6).map(([, value]) => String(value));
  try { const url = new URL(env.DATABASE_URL); if (url.password) values.push(decodeURIComponent(url.password)); } catch {}
  return line => {
    let safe = line;
    for (const value of values.sort((a, b) => b.length - a.length)) safe = safe.split(value).join("[redacted]");
    return safe.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "postgresql://[redacted]").replace(/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,]+/gi, "$1[redacted]");
  };
}

/** Separate hidden supervisor keeps pipe redaction and Next alive after closing a desktop window. */
async function superviseNext(projectRoot, port) {
  const logfile = path.join(projectRoot, "work", "desktop-runtime", "next.log");
  const redact = secretRedactor(process.env);
  let total = 0, writing = Promise.resolve();
  const log = value => {
    const text = `${new Date().toISOString()} ${redact(String(value)).slice(0, 16_384)}\n`;
    total += Buffer.byteLength(text);
    if (total <= 10_000_000) writing = writing.then(() => appendFile(logfile, text, "utf8")).catch(() => {});
  };
  log("Desktop-owned Next process starting (loopback only).");
  const child = spawn(process.execPath, [path.join(projectRoot, "node_modules", "next", "dist", "bin", "next"), "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: projectRoot, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) { log(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > 32_768) { log("[oversized output omitted]"); pending = ""; }
    });
    stream.on("end", () => { if (pending) log(pending); });
  }
  child.once("error", () => { log("Next process could not be started."); process.exitCode = 1; });
  child.once("exit", code => { log(`Next process exited: ${Number.isInteger(code) ? code : "signal"}.`); process.exitCode = code || 0; });
  const stop = () => { if (child.exitCode === null) child.kill("SIGTERM"); };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
}

async function startNext(projectRoot, port, env) {
  const next = path.join(projectRoot, "node_modules", "next", "dist", "bin", "next");
  const node = process.platform === "win32" && path.basename(process.execPath).toLowerCase() !== "node.exe"
    ? path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe") : process.execPath;
  if (!await fileExists(next) || !await fileExists(node)) fail("runtime_missing", "缺少本地 Node.js 或 Next.js 运行环境，请恢复项目依赖；不会自动下载或安装。");
  const child = spawn(node, [SELF, "--supervise-next", projectRoot, String(port)], { cwd: projectRoot, env, detached: true, windowsHide: true, stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", () => reject(new DesktopBackendError("next_start_failed", "无法启动本地后台，请检查运行程序及目录权限。")));
  });
  child.unref();
  return child;
}

/** A live handle, never a PID loaded from disk: only this invocation's own Next tree can be stopped. */
function backendHandle(url, reused, child, postgres) {
  return {
    url: url.origin, reused, owned: { next: Boolean(child), postgres },
    async dispose({ stopOwnedNext = false } = {}) {
      // PostgreSQL is intentionally left running: other app windows/processes may share it.
      if (!stopOwnedNext || !child || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === "win32") {
        // No /F: never forcibly kill a database, unrelated service, or unknown/reused PID.
        await new Promise(resolve => {
          const stop = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T"], { windowsHide: true, stdio: "ignore" });
          stop.once("error", resolve); stop.once("exit", resolve);
        });
      } else child.kill("SIGTERM");
    },
  };
}

export async function ensureBackend({ serverUrl = DEFAULT_URL, projectRoot, onProgress = () => {} } = {}) {
  const url = desktopServerUrl(serverUrl);
  if (!projectRoot || !path.isAbsolute(projectRoot)) fail("project_root_invalid", "桌面程序找不到项目目录。");
  const root = await realpath(projectRoot).catch(() => fail("project_root_invalid", "桌面程序的项目目录不存在。"));
  const progress = (phase, message) => { try { onProgress({ phase, message }); } catch {} };
  progress("checking", "正在检查本地智序服务…");
  let health = await probeDesktopHealth(url.origin);
  const existed = health.ready || await portListening(Number(url.port));
  if (existed && !health.ready) {
    progress("checking", "本地端口已有程序，正在确认是否为智序服务…");
    for (let attempt = 0; attempt < 10 && !health.ready; attempt++) { await delay(500); health = await probeDesktopHealth(url.origin); }
    if (!health.ready) fail("port_not_zhixu", "本地端口已被占用，但未返回健康的智序服务。不会关闭现有程序或重复启动后台，请查看原后台状态。");
  }
  const config = await readConfiguration(root);
  // Next may expose the internal request URL as localhost while Electron opens
  // 127.0.0.1. Both explicit loopback names must share the configured dev port.
  // Production origin policy is not changed by this development launcher.
  if (config.env.APP_ENV === "development") {
    config.env.AUTH_TRUSTED_ORIGINS = desktopTrustedOrigins(url.origin, config.env.AUTH_TRUSTED_ORIGINS);
  }
  const logDirectory = path.join(root, "work", "desktop-runtime");
  await mkdir(logDirectory, { recursive: true });
  const postgresOwned = await ensureExistingPostgres(config, logDirectory, progress);
  progress("database-check", "正在只读核对已有数据库和程序版本…");
  await verifyExistingDatabase(root, config);
  if (health.ready) { progress("ready", "已连接正在运行的智序服务。"); return backendHandle(url, true, null, postgresOwned); }
  // A separate launch may have won while the database checks ran; do not compete with it.
  if (await portListening(Number(url.port))) {
    health = await probeDesktopHealth(url.origin, 5000);
    if (!health.ready) fail("port_became_occupied", "本地端口在启动检查期间被占用，未启动第二个后台。请重试。");
    return backendHandle(url, true, null, postgresOwned);
  }
  progress("starting", "正在启动本地后台，首次编译可能需要片刻…");
  const child = await startNext(root, Number(url.port), config.env);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) fail("next_exited", "本地后台启动后退出，请查看 work/desktop-runtime/next.log。");
    if ((await probeDesktopHealth(url.origin, 3000)).ready) { progress("ready", "本地智序服务已就绪。"); return backendHandle(url, false, child, postgresOwned); }
    await delay(700);
  }
  fail("next_start_timeout", "本地后台尚未就绪。后台未被强制结束；请查看 work/desktop-runtime/next.log 后重试，避免重复启动。");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url && process.argv[2] === "--supervise-next") {
  const root = path.resolve(process.argv[3] || ""), port = Number(process.argv[4]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !await fileExists(path.join(root, "package.json"))) process.exitCode = 1;
  else await superviseNext(root, port);
}
