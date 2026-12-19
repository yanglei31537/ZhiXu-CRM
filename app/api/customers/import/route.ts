import { createHash } from "node:crypto";
import { createId, ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import {
  CUSTOMER_IMPORT_MAX_BYTES,
  CustomerImportFormatError,
  parseCustomerImportCsv,
  type CustomerImportValidationError,
} from "../../../../lib/customer-import";
import { encryptSecret } from "../../../../lib/secrets";
import { assistantImports } from "../../../../lib/ai-audit";

export const runtime = "nodejs";

const RESPONSE_ERROR_LIMIT = 100;
const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) {
      return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const auth = await requireCompanyPermission(request, companyId, "customers.write");
    const viaAssistant = assistantImports.has(request);
    const source = viaAssistant ? "ai_assistant" : undefined;
    const db = await ensureDatabase();
    const importId = createId("CIMP");
    const requestId = createId("REQ");

    const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLocaleLowerCase();
    if (contentType !== "text/csv" && contentType !== "application/csv") {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "unsupported_content_type");
      return Response.json({ error: "仅支持 UTF-8 编码的 CSV 文件" }, { status: 415, headers: NO_STORE_HEADERS });
    }

    const declaredLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > CUSTOMER_IMPORT_MAX_BYTES) {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "file_too_large");
      return Response.json({ error: `CSV 文件不能超过 ${formatByteLimit(CUSTOMER_IMPORT_MAX_BYTES)}` }, { status: 413, headers: NO_STORE_HEADERS });
    }

    const bytes = await request.arrayBuffer();
    if (bytes.byteLength === 0) {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "empty_file");
      return Response.json({ error: "CSV 文件为空" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    if (bytes.byteLength > CUSTOMER_IMPORT_MAX_BYTES) {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "file_too_large");
      return Response.json({ error: `CSV 文件不能超过 ${formatByteLimit(CUSTOMER_IMPORT_MAX_BYTES)}` }, { status: 413, headers: NO_STORE_HEADERS });
    }

    const fileSha256 = createHash("sha256").update(Buffer.from(bytes)).digest("hex");
    let csv: string;
    try {
      csv = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "invalid_utf8", { fileSha256 });
      return Response.json({ error: "CSV 必须使用 UTF-8 编码" }, { status: 400, headers: NO_STORE_HEADERS });
    }

    let parsed;
    try {
      parsed = parseCustomerImportCsv(csv);
    } catch (error) {
      if (!(error instanceof CustomerImportFormatError)) throw error;
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, error.code, { fileSha256 });
      return Response.json({ error: error.message, code: error.code, importedCount: 0 }, { status: error.code === "too_many_rows" ? 413 : 400, headers: NO_STORE_HEADERS });
    }

    if (parsed.errors.length) {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "validation_failed", {
        fileSha256,
        rowCount: parsed.rowCount,
        errorCount: parsed.errors.length,
      });
      return importErrorResponse("字段校验失败，未导入任何客户", 422, parsed.errors, parsed.rowCount);
    }

    let encryptedBankAccounts: string[];
    try {
      encryptedBankAccounts = await Promise.all(parsed.rows.map(row => encryptSecret(row.bankAccount)));
    } catch (error) {
      await writeImportFailure(request, db, companyId, auth.user.id, auth.user.displayName, importId, requestId, "encryption_failed", {
        fileSha256,
        rowCount: parsed.rowCount,
      });
      throw error;
    }

    const outcome = await db.transaction(async transaction => {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-customer-code'),?)").bind(companyId).run();
      const duplicateErrors: CustomerImportValidationError[] = [];
      for (const row of parsed.rows) {
        const duplicates = await transaction.prepare("SELECT name,tax_number FROM customers WHERE company_id=? AND (name=? OR tax_number=?)")
          .bind(companyId, row.name, row.taxNumber).all<Record<string, unknown>>();
        if (duplicates.results.some(item => String(item.name) === row.name)) {
          duplicateErrors.push({ row: row.rowNumber, field: "客户名称", message: "当前公司已存在同名客户" });
        }
        if (row.taxNumber && duplicates.results.some(item => String(item.tax_number ?? "") === row.taxNumber)) {
          duplicateErrors.push({ row: row.rowNumber, field: "统一社会信用代码", message: "当前公司已存在相同税号" });
        }
      }
      if (duplicateErrors.length) {
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
          VALUES (?,?,?,?,?,?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "bulk_import_failed", "customer_import", importId, JSON.stringify({
            success: false,
            reasonCode: "database_duplicate",
            source,
            requestId,
            fileSha256,
            rowCount: parsed.rowCount,
            errorCount: duplicateErrors.length,
          })).run();
        return { duplicateErrors, customers: [] as ImportedCustomer[] };
      }

      const sequence = await transaction.prepare(`SELECT COALESCE(MAX(
        CASE WHEN code ~ '^KH-[0-9]+$' THEN substring(code FROM 4)::bigint END
      ),10000)+1 AS next_code FROM customers WHERE company_id=?`).bind(companyId).first<{ next_code: number }>();
      const firstCode = Number(sequence?.next_code ?? 10001);
      const customers: ImportedCustomer[] = [];
      for (let index = 0; index < parsed.rows.length; index += 1) {
        const row = parsed.rows[index];
        const code = `KH-${firstCode + index}`;
        const groupResult = await transaction.prepare(`INSERT INTO customer_groups
          (company_id,code,name,status)
          VALUES (?,?,?,'active') RETURNING id`)
          .bind(companyId, code, row.name).first<{ id: number }>();
        if (!groupResult) throw new Error("客户归属公司创建失败");
        const customerGroupId = Number(groupResult.id);
        const customerStatus = row.taxNumber ? "active" : "needs_update";
        const result = await transaction.prepare(`INSERT INTO customers
          (company_id,customer_group_id,is_primary,code,name,tax_number,contact_name,contact_phone,status)
          VALUES (?,?,1,?,?,?,?,?,?) RETURNING id`)
          .bind(companyId, customerGroupId, code, row.name, row.taxNumber || null, row.contactName, row.contactPhone, customerStatus).first<{ id: number }>();
        if (!result) throw new Error("客户批量导入失败");
        const customerId = Number(result.id);
        await transaction.prepare(`INSERT INTO customer_tax_profiles
          (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted)
          VALUES (?,?,?,?,?)`).bind(customerId, row.invoiceAddress, row.invoicePhone, row.bankName, encryptedBankAccounts[index]).run();
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
          VALUES (?,?,?,?,?,?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "create", "customer", String(customerId), JSON.stringify({
            code,
            name: viaAssistant ? undefined : row.name,
            customerGroupId,
            ...(viaAssistant ? { source } : { source: "csv_import" }),
            importId,
            rowNumber: row.rowNumber,
            requestId,
          })).run();
        customers.push({ row: row.rowNumber, id: customerId, customerGroupId, code, name: row.name, taxNumber: row.taxNumber, status: customerStatus });
      }
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,?,?,?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "bulk_import", "customer_import", importId, JSON.stringify({
          success: true,
          source,
          requestId,
          fileSha256,
          rowCount: parsed.rowCount,
          importedCount: customers.length,
          firstCode: customers[0]?.code ?? "",
          lastCode: customers.at(-1)?.code ?? "",
        })).run();
      return { duplicateErrors, customers };
    });

    // The business audit committed in the same transaction. No second AI event.
    assistantImports.delete(request);
    if (outcome.duplicateErrors.length) {
      return importErrorResponse("发现已存在的客户，未导入任何记录", 409, outcome.duplicateErrors, parsed.rowCount);
    }
    return Response.json({
      import: {
        id: importId,
        rowCount: parsed.rowCount,
        importedCount: outcome.customers.length,
        customers: outcome.customers,
      },
    }, { status: 201, headers: NO_STORE_HEADERS });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "23505") {
      return Response.json({ error: "导入期间发现重复客户，未导入任何记录" }, { status: 409, headers: NO_STORE_HEADERS });
    }
    return jsonError(error, "客户批量导入失败");
  }
}

type ImportedCustomer = { row: number; id: number; customerGroupId: number; code: string; name: string; taxNumber: string; status: "active" | "needs_update" };
type ImportDatabase = Awaited<ReturnType<typeof ensureDatabase>>;

async function writeImportFailure(
  request: Request,
  db: ImportDatabase,
  companyId: number,
  actorUserId: number,
  actor: string,
  importId: string,
  requestId: string,
  reasonCode: string,
  detail: Record<string, unknown> = {},
) {
  await db.prepare(`INSERT INTO audit_logs
    (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?)`).bind(companyId, actorUserId, actor, "bulk_import_failed", "customer_import", importId, JSON.stringify({
      success: false,
      reasonCode,
    source: assistantImports.has(request) ? "ai_assistant" : undefined,
      requestId,
      ...detail,
    })).run();
  assistantImports.delete(request);
}

function importErrorResponse(message: string, status: number, errors: CustomerImportValidationError[], rowCount: number) {
  return Response.json({
    error: message,
    importedCount: 0,
    rowCount,
    errorCount: errors.length,
    errors: errors.slice(0, RESPONSE_ERROR_LIMIT),
    errorsTruncated: errors.length > RESPONSE_ERROR_LIMIT,
  }, { status, headers: NO_STORE_HEADERS });
}

function formatByteLimit(bytes: number) {
  return `${Math.floor(bytes / 1024)} KiB`;
}
