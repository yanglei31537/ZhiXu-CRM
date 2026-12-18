#!/usr/bin/env node

/**
 * 单公司业务数据受控清理器。
 *
 * 安全边界：
 * - 默认只演练；提交必须同时提供 --commit、规范且精确的公司税号和明确的操作人用户名。
 * - 仅清理显式白名单中的公司级业务表；公司、账号、成员/RBAC、会话和配置均不修改。
 * - audit_logs、email_delivery_logs 等可追溯记录不删除；若不可变投递记录仍引用业务单据则拒绝清理。
 * - 不读取 .env 文件、不输出连接串、税号、用户名、公司名称、凭据或业务行内容。
 * - 本脚本只处理 PostgreSQL 行数据，不删除对象存储或本地存储中的源文件。
 */

import process from "node:process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import pg from "pg";

export const COMPANY_BUSINESS_RESET_VERSION = 1;

export const RESET_DELETE_ORDER = Object.freeze([
  "invoice_reconciliations",
  "invoice_deliveries",
  "invoice_requests",
  "order_items",
  "data_import_rows",
  "document_extraction_rows",
  "review_tasks",
  "orders",
  "data_import_batches",
  "inventory_document_lines",
  "inventory_documents",
  "inventory_balances",
  "migration_results",
  "migration_issues",
  "migration_records",
  "migration_files",
  "migration_projects",
  "employee_permission_proposals",
  "product_external_codes",
  "products",
  "employees",
  "customer_org_units",
  "customers",
  "customer_groups",
  "company_departments",
  "warehouses",
  "suppliers",
  "product_brands",
  "product_categories",
  "source_documents",
]);

export const PRESERVED_COMPANY_TABLES = Object.freeze([
  // Assistant history is a dated snapshot; it must not silently disappear in a business reset.
  "ai_conversations",
  "ai_tasks",
  "audit_logs",
  "company_members",
  "custom_field_definitions",
  "email_delivery_logs",
  "email_service_configs",
  "invoice_provider_configs",
  "maintenance_action_plans",
  "notification_receipts",
  "service_configs",
  "system_settings",
]);

// Existing invoice guards and the operational document chains below must be
// retained. This legacy reset tool is not a reversal/return workflow.
export const PROTECTED_TRACE_TABLES = Object.freeze([
  "warehouse_locations",
  "warehouse_location_versions",
  "warehouse_location_requests",
  "operation_request_fences",
  "production_material_returns",
  "production_material_return_lines",
  "inventory_stocktakes",
  "inventory_stocktake_lines",
  "inventory_stocktake_versions",
  "inventory_stocktake_requests",
  "production_bom_revisions",
  "production_work_order_revisions",
  "production_bom_origins",
  "production_work_order_origins",
  "migration_order_groups",
  "migration_order_outputs",
  "migration_order_sources",
  "inventory_openings",
  "inventory_opening_lines",
  "inventory_opening_requests",
  "order_opening_balances",
  "order_opening_requests",
  "migration_workspace_requests",
  "migration_record_versions",
  "migration_entity_links",
  "invoice_delivery_attempts",
  "purchase_orders",
  "purchase_order_lines",
  "purchase_receipts",
  "purchase_receipt_lines",
  "purchase_requests",
  "purchase_order_copies",
  "purchase_order_closures",
  "purchase_order_versions",
  "sales_shipments",
  "sales_shipment_lines",
  "sales_fulfillment_requests",
  "sales_stock_reservations",
  "sales_stock_reservation_events",
  "crm_contacts",
  "crm_opportunities",
  "crm_activities",
  "crm_record_versions",
  "crm_mutation_requests",
  "cash_accounts",
  "settlement_bills",
  "settlement_payments",
  "settlement_requests",
  "sales_quotations",
  "sales_quotation_lines",
  "sales_quotation_versions",
  "sales_quotation_requests",
  "inventory_returns",
  "inventory_return_lines",
  "inventory_return_requests",
  "settlement_return_credits",
  "settlement_credit_allocations",
  "inventory_movements",
  "inventory_adjustment_requests",
  "inventory_transfers",
  "inventory_transfer_lines",
  "inventory_transfer_requests",
  "order_create_requests",
  "production_boms",
  "production_bom_lines",
  "production_work_orders",
  "production_work_order_lines",
  "production_issues",
  "production_issue_lines",
  "production_completions",
  "production_requests",
]);

export const EXPECTED_COMPANY_SCOPED_TABLES = Object.freeze([
  ...new Set([...RESET_DELETE_ORDER, ...PRESERVED_COMPANY_TABLES, ...PROTECTED_TRACE_TABLES]),
].sort());

export class CompanyBusinessResetError extends Error {
  constructor(message, code = "company_business_reset_failed") {
    super(message);
    this.name = "CompanyBusinessResetError";
    this.code = code;
  }
}

export function parseResetArguments(argv) {
  const values = Array.from(argv ?? []);
  if (values.includes("--help") || values.includes("-h")) return { help: true };
  const known = new Set(["--commit"]);
  const keyed = new Set(["--company-tax", "--actor-username"]);
  const seen = new Set();
  const parsed = { help: false, commit: false, companyTax: "", actorUsername: "" };

  for (const argument of values) {
    if (argument === "--commit") {
      if (seen.has(argument)) throw new CompanyBusinessResetError("命令参数不能重复", "duplicate_argument");
      seen.add(argument);
      parsed.commit = true;
      continue;
    }
    const match = argument.match(/^(--[^=]+)=(.*)$/s);
    if (!match || !keyed.has(match[1])) {
      if (!known.has(argument)) throw new CompanyBusinessResetError("存在不支持的命令参数", "invalid_argument");
      continue;
    }
    if (seen.has(match[1])) throw new CompanyBusinessResetError("命令参数不能重复", "duplicate_argument");
    seen.add(match[1]);
    if (match[1] === "--company-tax") parsed.companyTax = match[2];
    if (match[1] === "--actor-username") parsed.actorUsername = match[2];
  }

  const canonicalTax = parsed.companyTax.trim().toUpperCase();
  if (!canonicalTax || parsed.companyTax !== canonicalTax || !/^[0-9A-Z]{15,20}$/.test(canonicalTax)) {
    throw new CompanyBusinessResetError("--company-tax 必须是未带空格、已大写且格式有效的精确公司税号", "invalid_company_tax_confirmation");
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(parsed.actorUsername)) {
    throw new CompanyBusinessResetError("--actor-username 必须是明确且格式有效的登录用户名", "invalid_actor_username");
  }
  return parsed;
}

export async function executeCompanyBusinessReset(client, input) {
  const commit = input?.commit === true;
  const companyTax = String(input?.companyTax ?? "");
  const actorUsername = String(input?.actorUsername ?? "");
  // Reuse the CLI validator so programmatic callers cannot bypass confirmations.
  parseResetArguments([
    ...(commit ? ["--commit"] : []),
    `--company-tax=${companyTax}`,
    `--actor-username=${actorUsername}`,
  ]);

  let transactionOpen = false;
  let operationStage = "transaction_start";
  try {
    if (commit) {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      await client.query("SET LOCAL lock_timeout = '15s'");
      await client.query("SET LOCAL statement_timeout = '30min'");
    } else {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5min'");
    }
    transactionOpen = true;

    operationStage = "schema_check";
    await assertCompatibleSchema(client);
    operationStage = "company_and_actor_lock";
    const company = await resolveCompany(client, companyTax, commit);
    const companyId = Number(company.id);
    await client.query(
      commit
        ? "SELECT pg_advisory_xact_lock(hashtext('zhixu-company-business-reset-v1'), $1)"
        : "SELECT pg_advisory_xact_lock_shared(hashtext('zhixu-company-business-reset-v1'), $1)",
      [companyId],
    );
    const actor = await resolveAuthorizedActor(client, companyId, actorUsername, commit);

    operationStage = "pre_delete_counts";
    const beforeDelete = await countCompanyRows(client, RESET_DELETE_ORDER, companyId);
    const preservedBefore = await countCompanyRows(client, PRESERVED_COMPANY_TABLES, companyId);
    const protectedTrace = await countCompanyRows(client, PROTECTED_TRACE_TABLES, companyId);
    const taxProfilesBefore = await countCustomerTaxProfiles(client, companyId);
    const linkedEmailDeliveries = await countLinkedEmailDeliveries(client, companyId);
    const blockers = buildTraceBlockers(protectedTrace, linkedEmailDeliveries);

    const preview = {
      status: blockers.length ? "dry_run_blocked" : "dry_run_ready",
      mode: "dry-run",
      companyId,
      actorAuthorized: true,
      canCommit: blockers.length === 0,
      rowsToDelete: { ...beforeDelete, customer_tax_profiles: taxProfilesBefore },
      rowsPreserved: preservedBefore,
      protectedTraceRows: { ...protectedTrace, linked_email_delivery_logs: linkedEmailDeliveries },
      blockers,
      sourceFilesTouched: false,
    };

    if (!commit) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return preview;
    }
    if (blockers.length) {
      throw new CompanyBusinessResetError("存在不可变业务追溯记录，未清理任何数据", "protected_trace_data_present");
    }

    const deleted = {};
    for (const table of RESET_DELETE_ORDER) {
      operationStage = `delete_${table}`;
      if (table === "customers") {
        const taxProfiles = await client.query(`DELETE FROM "customer_tax_profiles"
          WHERE customer_id IN (SELECT id FROM "customers" WHERE company_id=$1)`, [companyId]);
        deleted.customer_tax_profiles = Number(taxProfiles.rowCount ?? 0);
        if (deleted.customer_tax_profiles !== taxProfilesBefore) {
          throw new CompanyBusinessResetError("客户开票资料清理数量不一致，已安全回滚", "tax_profile_delete_count_mismatch");
        }
      }
      const result = await client.query(`DELETE FROM "${table}" WHERE company_id=$1`, [companyId]);
      deleted[table] = Number(result.rowCount ?? 0);
      if (deleted[table] !== beforeDelete[table]) {
        throw new CompanyBusinessResetError("清理数量在事务中发生变化，已安全回滚", "delete_count_mismatch");
      }
    }

    operationStage = "post_delete_counts";
    const remaining = await countCompanyRows(client, RESET_DELETE_ORDER, companyId);
    const taxProfilesRemaining = await countCustomerTaxProfiles(client, companyId);
    if (Object.values(remaining).some(value => value !== 0) || taxProfilesRemaining !== 0) {
      throw new CompanyBusinessResetError("清理后仍有业务数据，已安全回滚", "business_rows_remain");
    }

    operationStage = "preserved_data_check";
    const preservedAfterBeforeAudit = await countCompanyRows(client, PRESERVED_COMPANY_TABLES, companyId);
    assertPreservedCounts(preservedBefore, preservedAfterBeforeAudit);

    const auditDetail = {
      schemaVersion: COMPANY_BUSINESS_RESET_VERSION,
      resetKind: "company_business_data_before_master_migration",
      deletedRows: deleted,
      preservedTableCount: PRESERVED_COMPANY_TABLES.length,
      sourceFilesTouched: false,
      accountsAndPermissionsTouched: false,
    };
    operationStage = "audit_insert";
    await client.query(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES ($1,$2,$3,'reset_company_business_data','company',$4,$5)`, [
      companyId,
      Number(actor.id),
      String(actor.display_name),
      String(companyId),
      JSON.stringify(auditDetail),
    ]);

    operationStage = "post_audit_check";
    const preservedAfterAudit = await countCompanyRows(client, PRESERVED_COMPANY_TABLES, companyId);
    for (const table of PRESERVED_COMPANY_TABLES) {
      const expected = table === "audit_logs" ? preservedBefore[table] + 1 : preservedBefore[table];
      if (preservedAfterAudit[table] !== expected) {
        throw new CompanyBusinessResetError("保留数据校验失败，已安全回滚", "preserved_data_changed");
      }
    }

    operationStage = "commit";
    await client.query("COMMIT");
    transactionOpen = false;
    return {
      status: "committed",
      mode: "commit",
      companyId,
      actorAuthorized: true,
      deletedRows: deleted,
      rowsPreserved: preservedAfterAudit,
      auditRecorded: true,
      sourceFilesTouched: false,
      accountsAndPermissionsTouched: false,
    };
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    if (error && typeof error === "object") error.safeResetStage = operationStage;
    throw error;
  }
}

export async function assertCompatibleSchema(client) {
  const inventory = await client.query(`SELECT table_name
    FROM information_schema.columns
    WHERE table_schema='public' AND column_name='company_id'
    ORDER BY table_name`);
  const actual = inventory.rows.map(row => String(row.table_name)).sort();
  const missing = EXPECTED_COMPANY_SCOPED_TABLES.filter(table => !actual.includes(table));
  const unknown = actual.filter(table => !EXPECTED_COMPANY_SCOPED_TABLES.includes(table));
  if (missing.length || unknown.length) {
    throw new CompanyBusinessResetError("数据库结构与清理白名单不一致，拒绝继续", "schema_allowlist_mismatch");
  }
  const auxiliary = await client.query(`SELECT
    to_regclass('public.customer_tax_profiles') AS customer_tax_profiles,
    to_regclass('public.audit_logs') AS audit_logs`);
  if (!auxiliary.rows[0]?.customer_tax_profiles || !auxiliary.rows[0]?.audit_logs) {
    throw new CompanyBusinessResetError("数据库缺少必要的追溯或客户开票资料表", "required_table_missing");
  }
}

async function resolveCompany(client, companyTax, commit) {
  const result = await client.query(
    `SELECT id FROM companies WHERE tax_number=$1 AND status='active'${commit ? " FOR UPDATE" : ""}`,
    [companyTax],
  );
  if (result.rowCount !== 1) {
    throw new CompanyBusinessResetError("精确税号未匹配到唯一的启用公司，拒绝继续", "company_confirmation_failed");
  }
  return result.rows[0];
}

async function resolveAuthorizedActor(client, companyId, actorUsername, commit) {
  const result = await client.query(`SELECT u.id,u.display_name,cm.role
    FROM users u JOIN company_members cm ON cm.user_id=u.id
    WHERE cm.company_id=$1 AND u.username=$2 AND u.status='active' AND cm.status='active'
      AND cm.role IN ('owner','admin')${commit ? " FOR SHARE OF u,cm" : ""}`, [companyId, actorUsername]);
  if (result.rowCount !== 1) {
    throw new CompanyBusinessResetError("操作人不是该公司的启用所有者或管理员，拒绝继续", "actor_not_authorized");
  }
  return result.rows[0];
}

async function countCompanyRows(client, tables, companyId) {
  const counts = {};
  for (const table of tables) {
    const result = await client.query(`SELECT COUNT(*)::bigint AS count FROM "${table}" WHERE company_id=$1`, [companyId]);
    counts[table] = safeCount(result.rows[0]?.count);
  }
  return counts;
}

async function countCustomerTaxProfiles(client, companyId) {
  const result = await client.query(`SELECT COUNT(*)::bigint AS count FROM "customer_tax_profiles" p
    WHERE EXISTS (SELECT 1 FROM "customers" c WHERE c.id=p.customer_id AND c.company_id=$1)`, [companyId]);
  return safeCount(result.rows[0]?.count);
}

async function countLinkedEmailDeliveries(client, companyId) {
  const result = await client.query(`SELECT COUNT(*)::bigint AS count FROM "email_delivery_logs"
    WHERE company_id=$1 AND invoice_request_id IS NOT NULL`, [companyId]);
  return safeCount(result.rows[0]?.count);
}

function safeCount(value) {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CompanyBusinessResetError("数据库计数超出安全范围", "unsafe_row_count");
  }
  return parsed;
}

function buildTraceBlockers(protectedTrace, linkedEmailDeliveries) {
  const blockers = [];
  for (const table of PROTECTED_TRACE_TABLES) {
    if (table !== "invoice_delivery_attempts" && protectedTrace[table] > 0) {
      blockers.push({ code: `${table}_present`, count: protectedTrace[table] });
    }
  }
  if ((protectedTrace.invoice_delivery_attempts ?? 0) > 0) {
    blockers.push({ code: "invoice_delivery_attempts_present", count: protectedTrace.invoice_delivery_attempts });
  }
  if (linkedEmailDeliveries > 0) {
    blockers.push({ code: "invoice_email_delivery_logs_present", count: linkedEmailDeliveries });
  }
  return blockers;
}

function assertPreservedCounts(before, after) {
  for (const table of PRESERVED_COMPANY_TABLES) {
    if (before[table] !== after[table]) {
      throw new CompanyBusinessResetError("保留数据在事务中发生变化，已安全回滚", "preserved_data_changed");
    }
  }
}

function sslConfig(environment) {
  const mode = environment.DB_SSL_MODE ?? "disable";
  if (!new Set(["disable", "require", "verify-ca", "verify-full"]).has(mode)) {
    throw new CompanyBusinessResetError("DB_SSL_MODE 配置无效", "invalid_db_ssl_mode");
  }
  if (mode === "disable") return false;
  const ca = environment.DB_SSL_CA?.replaceAll("\\n", "\n").trim();
  if ((mode === "verify-ca" || mode === "verify-full") && !ca) {
    throw new CompanyBusinessResetError("校验型数据库 TLS 模式缺少 CA", "db_ssl_ca_missing");
  }
  return { ca: ca || undefined, rejectUnauthorized: mode === "verify-ca" || mode === "verify-full" };
}

export function resetHelp() {
  return [
    "用法：node scripts/reset-company-business-data.mjs --company-tax=<精确公司税号> --actor-username=<所有者或管理员用户名> [--commit]",
    "默认：仅演练并输出脱敏计数，不修改数据库。",
    "提交：加 --commit；整个清理在单个串行化事务中完成，任何失败都会回滚。",
    "保留：公司、账号、公司成员/RBAC、会话、系统/AI/开票/邮件配置、自定义字段和审计记录。",
  ].join("\n");
}

async function main() {
  const options = parseResetArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${resetHelp()}\n`);
    return;
  }
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new CompanyBusinessResetError("缺少 DATABASE_URL", "database_url_missing");
  if (!/^postgres(?:ql)?:\/\//i.test(connectionString)) {
    throw new CompanyBusinessResetError("DATABASE_URL 必须是 PostgreSQL 连接串", "invalid_database_url");
  }
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    ssl: sslConfig(process.env),
    application_name: "zhixu-controlled-company-business-reset",
  });
  let client;
  try {
    client = await pool.connect();
    const report = await executeCompanyBusinessReset(client, options);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    client?.release();
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  main().catch(error => {
    const known = error instanceof CompanyBusinessResetError;
    const diagnostic = process.env.RESET_SAFE_DIAGNOSTIC === "1" ? {
      stage: safeDiagnosticToken(error?.safeResetStage),
      databaseCode: safeDiagnosticToken(known ? "" : error?.code),
      table: safeDiagnosticToken(error?.table),
      constraint: safeDiagnosticToken(error?.constraint),
      routine: safeDiagnosticToken(error?.routine),
    } : undefined;
    process.stderr.write(`${JSON.stringify({
      status: "failed",
      code: known ? error.code : "unexpected_failure",
      message: known ? error.message : "操作失败，事务已回滚；未输出底层连接或数据详情",
      ...(diagnostic ? { diagnostic } : {}),
    })}\n`);
    process.exitCode = 1;
  });
}

function safeDiagnosticToken(value) {
  const token = String(value ?? "");
  return /^[A-Za-z0-9_:-]{0,128}$/.test(token) ? token : "";
}
