import { storeBusinessFields } from "./business-fields";
import { plainObject, protectDefinedCustomValues } from "./enterprise-api-security";
import { readBoundedFormRequest, validatePaperFile } from "./bounded-form-request";
import { createId, ensureDatabase, jsonError } from "../db/runtime";
import { extractOrder, type OrderExtraction, type OrderExtractionRow } from "./order-extractor";
import { reconcileExtractionRows } from "./order-extraction-reconcile";
import { getObjectStorage, type ObjectStorage } from "./storage";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "./auth";
import { encryptSecret, extractionForResponse, protectExtractionBankAccount } from "./secrets";
import { normalizeImage, ImageInputError } from "./safe-image";

const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

export type IntakeReceipt = { documentId: string; reviewId: string; provider: string; riskCount: number; extraction: OrderExtraction };

export async function processIntake(request: Request, onStored?: (db: IntakeDatabase, receipt: IntakeReceipt) => Promise<void>) {
  let storage: ObjectStorage | undefined;
  let objectKey = "";
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > 22 * 1024 * 1024) {
      return Response.json({ error: "上传请求大小超过 22MB 限制" }, { status: 413 });
    }
    const form = await readBoundedFormRequest(request);
    const file = form.get("file");
    const companyId = Number(form.get("companyId"));
    if (!(file instanceof File)) return Response.json({ error: "请选择订单文件" }, { status: 400 });
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (!allowedTypes.has(file.type)) return Response.json({ error: "仅支持 JPG、PNG、WebP 或 PDF 文件" }, { status: 415 });
    if (file.size <= 0 || file.size > 20 * 1024 * 1024) return Response.json({ error: "文件大小必须在 20MB 以内" }, { status: 413 });

    const auth = await requireCompanyPermission(request, companyId, "intake.create");
    await validatePaperFile(file);
    const db = await ensureDatabase();
    const company = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active'").bind(companyId).first();
    if (!company) return Response.json({ error: "公司不存在或已停用" }, { status: 404 });
    // Internal notes stay out of the extractor input and the raw extraction.
    const raw = form.get("businessFields");
    let fields:Record<string,unknown>|undefined;
    if (raw!==null) {
      if (typeof raw!=="string" || raw.length>65536) return Response.json({error:"采集字段过大"},{status:400});
      try { fields=plainObject(JSON.parse(raw)); }
      catch {return Response.json({error:"采集字段格式无效"},{status:400});}
      await protectDefinedCustomValues(db,companyId,"intake_review",fields);
    }
    const documentId = createId("DOC");
    const reviewId = createId("RV");
    const safeName = file.name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(-120);
    objectKey = `companies/${companyId}/orders/${new Date().toISOString().slice(0, 10)}/${documentId}-${safeName}`;
    const original = await file.arrayBuffer();
    const preview = file.type === "application/pdf" ? null
      : await encryptSecret((await normalizeImage(new Uint8Array(original), file.type, "paper")).toString("base64"));
    storage = getObjectStorage();
    await storage.put(objectKey, original, {
      contentType: file.type,
      originalName: file.name,
      metadata: { documentId },
    });

    let provider = "demo-extractor";
    let extraction;
    try {
      const result = await extractOrder(file, companyId);
      provider = result.provider;
      extraction = result.extraction;
    } catch (error) {
      await cleanupFile(storage, objectKey);
      objectKey = "";
      const message = error instanceof Error ? error.message : "AI 服务调用失败，请检查服务配置";
      return Response.json({ error: message }, { status: 502 });
    }
    const resolvedRows = await resolveExtractionRows(db, companyId, extraction);
    const reconciliation = reconcileExtractionRows(resolvedRows.map(row => ({
      rowKey: row.extraction.rowKey,
      rowNumber: row.extraction.rowNumber,
      rowType: row.extraction.rowType,
      amountIncludingTax: row.extraction.amountIncludingTax,
      customerGroupId: row.customerGroupId,
      customerId: row.customerId,
      orgUnitId: row.orgUnitId,
    })));
    const matchedCustomers = new Map(resolvedRows.filter(row => row.customerId != null).map(row => [row.customerId, row]));
    const customer = matchedCustomers.size === 1
      ? (() => { const row = matchedCustomers.values().next().value as ResolvedExtractionRow; return { id: row.customerId as number, code: row.customerCode, name: row.customerName }; })()
      : null;
    const riskCount = resolvedRows.reduce((sum, row) => sum + row.riskCount, 0) + reconciliation.issues.length;
    const protectedExtraction = await protectExtractionBankAccount(extraction);
    const responseExtraction = await extractionForResponse(extraction, auth.permissions.includes("reviews.approve"));
    const writes = [
      db.prepare("INSERT INTO source_documents (id,company_id,object_key,original_name,content_type,size,status,extraction_json) VALUES (?,?,?,?,?,?,'extracted',?)").bind(documentId, companyId, objectKey, file.name, file.type, file.size, JSON.stringify(protectedExtraction)),
      db.prepare("INSERT INTO review_tasks (id,company_id,source_document_id,customer_id,risk_count,status,assignee) VALUES (?,?,?,?,?,'pending',?)").bind(reviewId, companyId, documentId, customer?.id ?? null, riskCount, auth.user.displayName),
      ...resolvedRows.map(row => {
        const amountExcludingTax = round(row.extraction.amountIncludingTax / (1 + row.extraction.taxRate));
        const taxAmount = round(row.extraction.amountIncludingTax - amountExcludingTax);
        return db.prepare(`INSERT INTO document_extraction_rows
          (company_id,source_document_id,source_row_number,row_key,row_type,customer_group_id,customer_id,org_unit_id,
           customer_order_number,order_date,product_code,product_name,specification,quantity,unit,unit_price,
           amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,raw_json,confidence,risk_count,status)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`).bind(
          companyId, documentId, row.extraction.rowNumber, row.extraction.rowKey, row.extraction.rowType,
          row.customerGroupId, row.customerId, row.orgUnitId, row.extraction.customerOrderNumber || null,
          row.extraction.orderDate || null, row.extraction.productCode || null, row.extraction.productName || null,
          row.extraction.specification || null, row.extraction.quantity ?? null, row.extraction.unit || null,
          row.extraction.unitPriceIncludingTax ?? null, amountExcludingTax, taxAmount, row.extraction.amountIncludingTax,
          row.extraction.taxRate, JSON.stringify(row.extraction), row.extraction.confidence, row.riskCount,
        );
      }),
      db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, auth.user.displayName, "upload_and_extract", "document", documentId, JSON.stringify({ reviewId, provider, riskCount, rowCount: resolvedRows.length, detailCount: reconciliation.detailCount, reconciliationIssues: reconciliation.issues.length, ...(onStored ? { source: "ai_assistant" } : { objectKey }) })),
    ];
    await requireCompanyPermission(request, companyId, "intake.create");
    await db.transaction(async tx => {
      await tx.batch(writes);
      if (preview) {
        await tx.prepare("INSERT INTO capture_images(company_id,document_id,actor_id,origin,preview_encrypted) VALUES (?,?,?,?,?)")
          .bind(companyId,documentId,auth.user.id,onStored ? "ai_assistant" : "intake",preview).run();
      }
      if (fields) await storeBusinessFields(tx,companyId,"intake_review",reviewId,fields);
      if (onStored) await onStored(tx, { documentId, reviewId, provider, riskCount, extraction });
    });
    objectKey = "";
    return Response.json({
      documentId, reviewId, stored: true, status: "extracted",
      extraction: {
        ...responseExtraction,
        rows: resolvedRows.map(row => ({ ...row.extraction, customerGroupId: row.customerGroupId, customerId: row.customerId, orgUnitId: row.orgUnitId, matchRiskCount: row.riskCount })),
      },
      customer, riskCount, provider,
      reconciliation: { ok: reconciliation.ok, detailCount: reconciliation.detailCount, detailAmount: reconciliation.detailAmount, issues: reconciliation.issues },
    }, { status: 201 });
  } catch (error) {
    await cleanupFile(storage, objectKey);
    if (error instanceof ImageInputError) return Response.json({error:error.message}, {status:error.status});
    return jsonError(error);
  }
}

type IntakeDatabase = Awaited<ReturnType<typeof ensureDatabase>>;
type MatchedCustomer = { id: number; customer_group_id: number; code: string; name: string };
type ResolvedExtractionRow = {
  extraction: OrderExtractionRow;
  customerGroupId: number | null;
  customerId: number | null;
  orgUnitId: number | null;
  customerCode: string;
  customerName: string;
  riskCount: number;
};

async function resolveExtractionRows(db: IntakeDatabase, companyId: number, extraction: OrderExtraction) {
  const resolved: ResolvedExtractionRow[] = [];
  for (const row of extraction.rows) {
    let customer: MatchedCustomer | null = null;
    if (row.taxNumber) {
      customer = await db.prepare(`SELECT id,customer_group_id,code,name FROM customers
        WHERE company_id=? AND tax_number=? AND status!='archived' ORDER BY id LIMIT 1`)
        .bind(companyId, row.taxNumber).first<MatchedCustomer>() ?? null;
    }
    let orgUnitId: number | null = null;
    let departmentRisk = 0;
    if (row.departmentName && customer) {
      const units = await db.prepare(`SELECT id FROM customer_org_units WHERE company_id=? AND customer_group_id=? AND customer_id=?
        AND status='active' AND lower(btrim(name))=lower(btrim(?)) ORDER BY id LIMIT 2`)
        .bind(companyId, customer.customer_group_id, customer.id, row.departmentName).all<{ id: number }>();
      if (units.results.length === 1) orgUnitId = Number(units.results[0].id);
      else departmentRisk += 1;
    } else if (row.departmentName) departmentRisk += 1;
    const confidenceRisk = (row.confidence < 0.8 ? 1 : 0)
      + Object.values(row.fieldConfidence).filter(value => value < 0.8).length;
    const entityRisk = row.rowType === "detail" && !customer ? 1 : 0;
    resolved.push({
      extraction: row,
      customerGroupId: customer ? Number(customer.customer_group_id) : null,
      customerId: customer ? Number(customer.id) : null,
      orgUnitId,
      customerCode: customer?.code ?? "",
      customerName: customer?.name ?? row.customerName,
      riskCount: confidenceRisk + entityRisk + departmentRisk,
    });
  }

  // Control rows often omit repeated entity/department cells. Infer their
  // reconciliation scope only when the detail rows make that scope unique.
  for (const row of resolved.filter(item => item.extraction.rowType !== "detail" && item.customerGroupId == null)) {
    const details = resolved.filter(item => item.extraction.rowType === "detail");
    const departmentName = normalizeName(row.extraction.departmentName);
    const scoped = departmentName
      ? details.filter(item => normalizeName(item.extraction.departmentName) === departmentName)
      : details;
    const groups = uniqueNumbers(scoped.map(item => item.customerGroupId));
    const customers = uniqueNumbers(scoped.map(item => item.customerId));
    const units = uniqueNumbers(scoped.map(item => item.orgUnitId));
    if (groups.length === 1) row.customerGroupId = groups[0];
    if (row.extraction.rowType === "subtotal" && customers.length === 1) row.customerId = customers[0];
    if (row.extraction.rowType === "subtotal" && departmentName && units.length === 1) row.orgUnitId = units[0];
    if (!row.customerGroupId || (row.extraction.rowType === "subtotal" && departmentName && !row.orgUnitId)) row.riskCount += 1;
  }
  return resolved;
}

function uniqueNumbers(values: Array<number | null>) {
  return [...new Set(values.filter((value): value is number => value != null))];
}

function normalizeName(value: string) { return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("zh-CN"); }
function round(value: number) { return Math.round((value + Number.EPSILON) * 100) / 100; }

async function cleanupFile(storage: ObjectStorage | undefined, objectKey: string) {
  if (!storage || !objectKey) return;
  try { await storage.delete(objectKey); }
  catch (error) { console.error("订单源文件清理失败", error); }
}

