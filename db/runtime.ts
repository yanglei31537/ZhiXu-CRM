import { Pool, types as pgTypes, type PoolConfig } from "pg";
import { access } from "node:fs/promises";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { PostgresDatabase } from "./postgres-compat";
import { assertPasswordStrength, hashPassword } from "../lib/passwords";
import { decryptStoredBankAccount, encryptSecret, protectExtractionBankAccount } from "../lib/secrets";
import { isLocalDesktopRuntime } from "../lib/local-desktop-mode";

export type RuntimeEnv = NodeJS.ProcessEnv & {
  DATABASE_URL?: string;
  DB_SSL_MODE?: "disable" | "require" | "verify-ca" | "verify-full";
  DB_SSL_CA?: string;
  DB_POOL_MAX?: string;
  DB_CONNECTION_TIMEOUT_MS?: string;
  DB_IDLE_TIMEOUT_MS?: string;
  DB_STATEMENT_TIMEOUT_MS?: string;
  VISION_API_URL?: string;
  VISION_API_KEY?: string;
  DATA_ENCRYPTION_KEY?: string;
  DEMO_MODE?: string;
  APP_ENV?: string;
  AI_SERVICE_ALLOWED_HOSTS?: string;
  INVOICE_PROVIDER_ALLOWED_HOSTS?: string;
  EMAIL_SMTP_ALLOWED_HOSTS?: string;
  EMAIL_SMTP_ALLOWED_PORTS?: string;
  INITIAL_ADMIN_USERNAME?: string;
  INITIAL_ADMIN_PASSWORD?: string;
  MIGRATIONS_PATH?: string;
  AUTH_SESSION_TTL_HOURS?: string;
  AUTH_REMEMBER_TTL_DAYS?: string;
  AUTH_COOKIE_SECURE?: string;
  AUTH_IP_HASH_KEY?: string;
  AUTH_TRUSTED_ORIGINS?: string;
};

// node-postgres returns bigint/numeric as strings by default. Existing APIs
// expect D1-like numbers; the application does not store values near JS limits.
pgTypes.setTypeParser(20, value => Number(value));
pgTypes.setTypeParser(1700, value => Number(value));
pgTypes.setTypeParser(1082, value => value);
pgTypes.setTypeParser(1114, value => value);
pgTypes.setTypeParser(1184, value => value);

const globalDatabase = globalThis as typeof globalThis & {
  __systemManagementPool?: Pool;
  __systemManagementDatabase?: PostgresDatabase;
};

export function getRuntimeEnv(): RuntimeEnv {
  return process.env as RuntimeEnv;
}

export function getPostgresPool() {
  if (globalDatabase.__systemManagementPool) return globalDatabase.__systemManagementPool;

  const env = getRuntimeEnv();
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("PostgreSQL 未配置：请设置阿里云 RDS 的 DATABASE_URL");
  }

  const pool = new Pool({
    connectionString,
    max: boundedInteger(env.DB_POOL_MAX, 10, 1, 50),
    connectionTimeoutMillis: boundedInteger(env.DB_CONNECTION_TIMEOUT_MS, 10_000, 1_000, 60_000),
    idleTimeoutMillis: boundedInteger(env.DB_IDLE_TIMEOUT_MS, 30_000, 1_000, 300_000),
    statement_timeout: boundedInteger(env.DB_STATEMENT_TIMEOUT_MS, 30_000, 1_000, 300_000),
    application_name: "system-management",
    ssl: createSslConfig(env),
  });
  pool.on("error", error => console.error("PostgreSQL 连接池发生空闲连接错误", error));
  globalDatabase.__systemManagementPool = pool;
  return pool;
}

export function getDatabase() {
  globalDatabase.__systemManagementDatabase ??= new PostgresDatabase(getPostgresPool());
  return globalDatabase.__systemManagementDatabase;
}

let initialization: Promise<PostgresDatabase> | undefined;

export function ensureDatabase() {
  initialization ??= initializeDatabase().catch(error => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

async function initializeDatabase() {
  await applyDatabaseMigrations();
  const db = getDatabase();
  await ensureCoreRecords(db);
  await migrateLegacyBankAccounts(db);
  await migrateLegacyExtractionBankAccounts(db);
  return db;
}

async function applyDatabaseMigrations() {
  const configuredPath = getRuntimeEnv().MIGRATIONS_PATH?.trim();
  const migrationsFolder = configuredPath
    ? path.resolve(/* turbopackIgnore: true */ configuredPath)
    : path.join(process.cwd(), "drizzle-postgres");
  await access(path.join(migrationsFolder, "meta", "_journal.json"));
  const client = await getPostgresPool().connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('system-management-drizzle-migrations-v1'))");
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('system-management-drizzle-migrations-v1'))").catch(() => undefined);
    client.release();
  }
}

async function ensureCoreRecords(db: PostgresDatabase) {
  // Fail fast even when no company exists and no business records are written.
  await encryptSecret("configuration-check");
  return db.transaction(async transaction => {
    // Serialize first-run bootstrap across application replicas. Once any
    // platform administrator exists, startup is strictly read-only for roles.
    await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-core-bootstrap-v2'))").run();
    const platformAdmin = await transaction.prepare("SELECT id FROM users WHERE global_role='platform_admin' ORDER BY id LIMIT 1")
      .first<{ id: number }>();
    if (platformAdmin) return;

    const env = getRuntimeEnv();
    const username = (env.INITIAL_ADMIN_USERNAME?.trim() || "admin").toLocaleLowerCase();
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) throw new Error("INITIAL_ADMIN_USERNAME 格式无效");
    const candidate = await transaction.prepare("SELECT id FROM users WHERE lower(username)=lower(?)")
      .bind(username).first<{ id: number }>();
    if (candidate) {
      throw new Error("系统尚无平台管理员，但初始用户名已被占用。请更改 INITIAL_ADMIN_USERNAME 或由数据库管理员恢复权限");
    }

    const password = env.INITIAL_ADMIN_PASSWORD ?? "";
    if (!password) throw new Error("首次启动必须配置 INITIAL_ADMIN_PASSWORD，创建管理员后可移除该环境变量");
    assertPasswordStrength(password, username);
    const passwordHash = await hashPassword(password);
    const user = await transaction.prepare(`INSERT INTO users
      (username,display_name,password_hash,must_change_password,global_role,role,status)
      VALUES (?,?,?,1,'platform_admin','admin','active') RETURNING id`)
      .bind(username, "系统管理员", passwordHash).first<{ id: number }>();
    if (!user) throw new Error("默认账号创建失败");

    // Only a company inserted here can receive an owner or sample records.
    // An existing company (even one using the demo tax number) is never claimed.
    if (env.DEMO_MODE !== "true" || env.APP_ENV === "production" || isLocalDesktopRuntime()) return;
    const company = await transaction.prepare(`INSERT INTO companies (name,short_name,tax_number,status)
      SELECT ?,?,?,'active' WHERE NOT EXISTS (SELECT 1 FROM companies)
      ON CONFLICT (tax_number) DO NOTHING RETURNING id`)
      .bind("智序虚构演示公司", "演示公司", "DEMO00000000000001").first<{ id: number }>();
    if (!company) return;
    await transaction.prepare("INSERT INTO system_settings (company_id) VALUES (?)").bind(company.id).run();
    await transaction.prepare(`INSERT INTO company_members (company_id,user_id,role,status)
      VALUES (?,?,'owner','active')`).bind(company.id, user.id).run();
    await seedDatabase(transaction, company.id);
  });
}

async function migrateLegacyBankAccounts(db: PostgresDatabase) {
  const stores = [
    { table: "companies", column: "bank_account_encrypted" },
    { table: "customer_tax_profiles", column: "bank_account_encrypted" },
    { table: "invoice_requests", column: "buyer_bank_account" },
  ] as const;

  for (const store of stores) {
    const rows = await db.prepare(`SELECT id,${store.column} AS stored_value FROM ${store.table}
      WHERE ${store.column} IS NOT NULL AND ${store.column}<>'' AND ${store.column} NOT LIKE 'v1:%'`)
      .all<{ id: number; stored_value: string }>();
    const replacements = await Promise.all(rows.results.map(async row => ({
      id: Number(row.id),
      previous: String(row.stored_value),
      encrypted: await encryptSecret(await decryptStoredBankAccount(String(row.stored_value))),
    })));
    if (!replacements.length) continue;
    await db.batch(replacements.map(item => db.prepare(`UPDATE ${store.table} SET ${store.column}=?
      WHERE id=? AND ${store.column}=?`).bind(item.encrypted, item.id, item.previous)));
  }
}

async function migrateLegacyExtractionBankAccounts(db: PostgresDatabase) {
  const rows = await db.prepare(`SELECT id,extraction_json FROM source_documents
    WHERE extraction_json IS NOT NULL AND extraction_json<>'' AND extraction_json LIKE '%"bankAccount"%'`)
    .all<{ id: string; extraction_json: string }>();
  const replacements: Array<{ id: string; previous: string; protectedValue: string }> = [];
  for (const row of rows.results) {
    const previous = String(row.extraction_json);
    let extraction: Record<string, unknown>;
    try {
      const parsed = JSON.parse(previous) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      extraction = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const account = extraction.bankAccount;
    if (typeof account !== "string" || !account.trim() || account.trim().startsWith("v1:")) continue;
    replacements.push({
      id: String(row.id),
      previous,
      protectedValue: JSON.stringify(await protectExtractionBankAccount(extraction)),
    });
  }
  if (!replacements.length) return;
  await db.batch(replacements.map(item => db.prepare(`UPDATE source_documents SET extraction_json=?
    WHERE id=? AND extraction_json=?`).bind(item.protectedValue, item.id, item.previous)));
}

async function seedDatabase(db: PostgresDatabase, companyId: number) {
  // The caller has just created this demonstration company in the same transaction.
  const group = await db.prepare(`INSERT INTO customer_groups (company_id,code,name)
    VALUES (?,'DEMO-GROUP','虚构演示客户组') RETURNING id`).bind(companyId).first<{ id: number }>();
  if (!group) throw new Error("创建演示客户组失败");
  await db.prepare(`INSERT INTO customers (company_id,customer_group_id,is_primary,code,name,tax_number)
    VALUES (?,?,1,'DEMO-BUYER','虚构演示采购方','DEMO00000000000002')`).bind(companyId, group.id).run();
  await db.prepare(`INSERT INTO audit_logs (company_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,'系统','seed','database','public-demo-v1',?)`)
    .bind(companyId, JSON.stringify({ customers: 1 })).run();
}

function createSslConfig(env: RuntimeEnv): PoolConfig["ssl"] {
  const mode = env.DB_SSL_MODE ?? "disable";
  if (mode === "disable") return false;
  const ca = env.DB_SSL_CA?.replace(/\\n/g, "\n").trim();
  return {
    ca: ca || undefined,
    rejectUnauthorized: mode === "verify-ca" || mode === "verify-full",
  };
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

export function createId(prefix: string) {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase();
  return `${prefix}-${date}-${random}`;
}

export function jsonError(error: unknown, fallback = "服务器处理失败", status = 500) {
  const requestId = crypto.randomUUID();
  console.error(`[${requestId}]`, error);
  const details = error as { status?: unknown; code?: unknown; message?: unknown; retryAfter?: unknown };
  // Only these known database constraints get a public explanation. Never expose
  // SQL text, object names or arbitrary PostgreSQL exception messages.
  const openingCutoff = details?.code === "P0048" && details?.message === "inventory_opening_cutoff";
  const stocktakeUnitLocked = details?.code === "P0055" && details?.message === "stocktake_product_unit_locked";
  const errorStatus = Number(details?.status);
  const resolvedStatus = openingCutoff || stocktakeUnitLocked ? 409 : Number.isInteger(errorStatus) && errorStatus >= 400 && errorStatus <= 599 ? errorStatus : status;
  const message = openingCutoff ? "该仓库已承接截止日期初库存，正常收发货必须晚于截止日；请核对单据业务日期" : stocktakeUnitLocked ? "商品已有盘点快照，不能修改计量单位；请保留原商品并另建使用新单位的商品档案" : resolvedStatus >= 500 ? fallback : error instanceof Error ? error.message : fallback;
  const headers = new Headers();
  const retryAfter = Number(details?.retryAfter);
  if (resolvedStatus === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
    headers.set("Retry-After", String(Math.ceil(retryAfter)));
  }
  return Response.json({
    error: message,
    code: openingCutoff ? "inventory_opening_cutoff" : stocktakeUnitLocked ? "stocktake_product_unit_locked" : typeof details?.code === "string" ? details.code : undefined,
    requestId,
  }, { status: resolvedStatus, headers });
}

export function maskPhone(value: string | null) {
  if (!value || value.length < 7) return value ?? "";
  return `${value.slice(0, 3)}****${value.slice(-4)}`;
}
