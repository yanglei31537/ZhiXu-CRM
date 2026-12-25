import { createId, ensureDatabase, jsonError } from "../../../../../db/runtime";
import { validateExtraction, type OrderExtraction, type OrderExtractionRow } from "../../../../../lib/order-extractor";
import { reconcileExtractionRows } from "../../../../../lib/order-extraction-reconcile";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { extractionForResponse, protectExtractionBankAccount } from "../../../../../lib/secrets";
import { buildSplitCustomerOrderNumber } from "../../../../../lib/order-number";
import { enforceOrderCredit } from "../../../../../lib/order-credit";

type RouteContext = { params: Promise<{ id: string }> };
type ReviewDatabase = Awaited<ReturnType<typeof ensureDatabase>>;
type LockedExtractionRow = { id: number; row_key: string; source_row_number: number; status: string; posted_order_id: number | null; posted_order_item_id: number | null };
type CustomerMatch = { id: number; customer_group_id: number; code: string; name: string; tax_number: string | null; status: string; newlyCreated?: boolean; groupCode?: string; groupName?: string };
type ApprovalRow = {
  extractionRowId: number;
  extraction: OrderExtractionRow;
  customerGroupId: number | null;
  customerId: number | null;
  orgUnitId: number | null;
  customerCreated?: boolean;
  customerCode?: string;
  customerName?: string;
  groupCode?: string;
  groupName?: string;
};
type RowSelection = { customerId: number | null; orgUnitId: number | null };

const TOP_LEVEL_CORRECTION_FIELDS = new Set([
  "schemaVersion", "documentType", "customerName", "taxNumber", "customerOrderNumber", "orderDate",
  "amountIncludingTax", "taxRate", "bankName", "bankAccount", "confidence", "fieldConfidence", "rows",
]);
const allowedCorrectionFields = TOP_LEVEL_CORRECTION_FIELDS;
const EDITABLE_TOP_LEVEL_FIELDS = new Set(["customerName", "taxNumber", "customerOrderNumber", "orderDate", "amountIncludingTax", "taxRate", "bankName", "bankAccount", "documentType"]);
const ROW_CORRECTION_FIELDS = new Set([
  "extractionRowId", "rowKey", "rowNumber", "rowType", "customerName", "taxNumber", "departmentName",
  "customerOrderNumber", "orderDate", "productCode", "productName", "specification", "unit", "quantity",
  "unitPriceIncludingTax", "amountIncludingTax", "taxRate", "confidence", "fieldConfidence",
  "customerGroupId", "customerId", "orgUnitId", "riskCount", "status",
]);
const EDITABLE_ROW_FIELDS = new Set([
  "rowType", "customerName", "taxNumber", "departmentName", "customerOrderNumber", "orderDate", "productCode",
  "productName", "specification", "unit", "quantity", "unitPriceIncludingTax", "amountIncludingTax", "taxRate",
]);

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const reviewId = (await context.params).id;
    if (!reviewId) return Response.json({ error: "审核任务编号无效" }, { status: 400 });
    await requireUser(request);
    const corrections = await request.json().catch(() => ({})) as Record<string, unknown>;
    if (!corrections || typeof corrections !== "object" || Array.isArray(corrections)) return Response.json({ error: "审核修正数据格式无效" }, { status: 400 });
    if (Object.keys(corrections).some(field => !allowedCorrectionFields.has(field))) return Response.json({ error: "审核修正包含不允许的字段" }, { status: 400 });

    const db = await ensureDatabase();
    const review = await db.prepare(`SELECT r.*,d.extraction_json,d.id AS document_id FROM review_tasks r
      JOIN source_documents d ON d.id=r.source_document_id AND d.company_id=r.company_id WHERE r.id=?`)
      .bind(reviewId).first<Record<string, unknown>>();
    if (!review) return Response.json({ error: "审核任务不存在" }, { status: 404 });
    const companyId = Number(review.company_id);
    const auth = await requireCompanyPermission(request, companyId, "reviews.approve");
    const revealedOriginal = await extractionForResponse(JSON.parse(String(review.extraction_json ?? "{}")) as OrderExtraction, true);
    let original: OrderExtraction;
    try { original = validateExtraction(revealedOriginal); }
    catch (error) { return Response.json({ error: error instanceof Error ? `历史识别结果无效：${error.message}` : "历史识别结果无效" }, { status: 409 }); }
    let corrected: { extraction: OrderExtraction; selections: Map<string, RowSelection> };
    try { corrected = normalizeApprovalInput(original, corrections); }
    catch (error) { return Response.json({ error: error instanceof Error ? error.message : "审核修正数据无效" }, { status: 400 }); }
    const protectedExtraction = await protectExtractionBankAccount(corrected.extraction);

    const outcome = await db.transaction(async transaction => {
      const lockedReview = await transaction.prepare(`SELECT r.status,r.source_document_id FROM review_tasks r
        JOIN source_documents d ON d.id=r.source_document_id AND d.company_id=r.company_id
        WHERE r.id=? AND r.company_id=? FOR UPDATE OF r`).bind(reviewId, companyId)
        .first<{ status: string; source_document_id: string }>();
      if (!lockedReview) throw new ApprovalBusinessError("审核任务不存在", 404, "missing_review");
      if (lockedReview.status !== "pending") throw new ApprovalBusinessError("该任务已经处理", 409, "review_already_processed");
      let lockedRowsResult = await transaction.prepare(`SELECT id,row_key,source_row_number,status,posted_order_id,posted_order_item_id
        FROM document_extraction_rows WHERE company_id=? AND source_document_id=? ORDER BY source_row_number FOR UPDATE`)
        .bind(companyId, lockedReview.source_document_id).all<LockedExtractionRow>();
      if (!lockedRowsResult.results.length) {
        for (const row of corrected.extraction.rows) {
          const amountExcludingTax = round(row.amountIncludingTax / (1 + row.taxRate));
          await transaction.prepare(`INSERT INTO document_extraction_rows
            (company_id,source_document_id,source_row_number,row_key,row_type,customer_order_number,order_date,product_code,
             product_name,specification,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,
             raw_json,confidence,risk_count,status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending')`)
            .bind(companyId, lockedReview.source_document_id, row.rowNumber, row.rowKey, row.rowType,
              row.customerOrderNumber || null, row.orderDate || null, row.productCode || null, row.productName || null,
              row.specification || null, row.quantity ?? null, row.unit || null, row.unitPriceIncludingTax ?? null,
              amountExcludingTax, round(row.amountIncludingTax - amountExcludingTax), row.amountIncludingTax, row.taxRate,
              JSON.stringify(row), row.confidence, 1).run();
        }
        lockedRowsResult = await transaction.prepare(`SELECT id,row_key,source_row_number,status,posted_order_id,posted_order_item_id
          FROM document_extraction_rows WHERE company_id=? AND source_document_id=? ORDER BY source_row_number FOR UPDATE`)
          .bind(companyId, lockedReview.source_document_id).all<LockedExtractionRow>();
      }
      const lockedRows = lockedRowsResult.results;
      if (lockedRows.length !== corrected.extraction.rows.length) throw new ApprovalBusinessError("解析行已发生变化，请重新打开审核任务", 409, "extraction_rows_changed");
      const lockedByKey = new Map(lockedRows.map(row => [String(row.row_key), row]));
      for (const row of lockedRows) {
        if (row.status !== "pending" || row.posted_order_id != null || row.posted_order_item_id != null) {
          throw new ApprovalBusinessError("解析行已经入库，不能重复生成订单", 409, "extraction_row_already_posted");
        }
      }
      for (const row of corrected.extraction.rows) {
        const locked = lockedByKey.get(row.rowKey);
        if (!locked || Number(locked.source_row_number) !== row.rowNumber) throw new ApprovalBusinessError("解析行标识不一致，请重新识别文件", 409, "extraction_row_identity_changed");
      }

      const approvalRows = await resolveApprovalRows(
        transaction,
        companyId,
        corrected.extraction,
        corrected.selections,
        lockedByKey,
        protectedExtraction,
      );
      const reconciliation = reconcileExtractionRows(approvalRows.map(row => ({
        rowKey: row.extraction.rowKey,
        rowNumber: row.extraction.rowNumber,
        rowType: row.extraction.rowType,
        amountIncludingTax: row.extraction.amountIncludingTax,
        customerGroupId: row.customerGroupId,
        customerId: row.customerId,
        orgUnitId: row.orgUnitId,
      })));
      if (!reconciliation.ok) {
        throw new ApprovalBusinessError(`总表金额对账未通过：${reconciliation.issues.map(issue => issue.message).join("；")}`, 409, "summary_reconciliation_failed", reconciliation.issues);
      }

      const createdCustomerRows = [...new Map(approvalRows.filter(row => row.customerCreated && row.customerId).map(row => [row.customerId, row])).values()];
      for (const row of createdCustomerRows) {
        await transaction.batch([
          transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
            .bind(companyId, auth.user.id, auth.user.displayName, "create", "customer_group", String(row.customerGroupId), JSON.stringify({ code: row.groupCode, name: row.groupName, source: "review", reviewId })),
          transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
            .bind(companyId, auth.user.id, auth.user.displayName, "create", "customer", String(row.customerId), JSON.stringify({ code: row.customerCode, name: row.customerName, source: "review", reviewId, customerGroupId: row.customerGroupId })),
        ]);
      }

      const detailRows = approvalRows.filter(row => row.extraction.rowType === "detail");
      const groups = groupDetailRows(detailRows);
      const createdOrders: Array<{ id: number; orderNumber: string; customerId: number; customerCode: string; amountIncludingTax: number; taxAmount: number; sourceCustomerOrderNumber: string; storedCustomerOrderNumber: string }> = [];
      for (const group of groups) {
        if (group.customerOrderNumber) {
          const legacySplitCustomerOrderNumber = buildSplitCustomerOrderNumber(
            group.customerOrderNumber, group.orgUnitId, group.taxRate, group.orderDate,
          );
          const duplicate = await transaction.prepare(`SELECT order_number FROM orders
            WHERE company_id=? AND customer_id=? AND customer_order_number IN (?,?)
              AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=?
            ORDER BY id LIMIT 1`).bind(
            companyId, group.customerId, group.customerOrderNumber, legacySplitCustomerOrderNumber,
            group.orgUnitId, group.orderDate, group.taxRate,
          ).first<{ order_number: string }>();
          if (duplicate) throw new ApprovalBusinessError(`采购主体的客户订单号已入库：${duplicate.order_number}`, 409, "duplicate_customer_order_number");
        }
        const orderNumber = createId("SO");
        const amountIncludingTax = round(group.rows.reduce((sum, row) => sum + row.extraction.amountIncludingTax, 0));
        const amountExcludingTax = round(group.rows.reduce((sum, row) => sum + round(row.extraction.amountIncludingTax / (1 + row.extraction.taxRate)), 0));
        const taxAmount = round(amountIncludingTax - amountExcludingTax);
        const order = await transaction.prepare(`INSERT INTO orders
          (company_id,order_number,customer_group_id,customer_id,org_unit_id,source_document_id,customer_order_number,
           order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'stored','pending','unpaid') RETURNING id`)
          .bind(companyId, orderNumber, group.customerGroupId, group.customerId, group.orgUnitId, lockedReview.source_document_id,
            group.customerOrderNumber || null, group.orderDate, amountExcludingTax, taxAmount, amountIncludingTax, group.taxRate)
          .first<{ id: number }>();
        if (!order) throw new Error("订单创建失败");
        for (let index = 0; index < group.rows.length; index += 1) {
          const row = group.rows[index];
          const quantity = row.extraction.quantity ?? 1;
          const unitPrice = row.extraction.unitPriceIncludingTax ?? roundScale(row.extraction.amountIncludingTax / quantity, 4);
          const lineExcludingTax = round(row.extraction.amountIncludingTax / (1 + row.extraction.taxRate));
          const lineTax = round(row.extraction.amountIncludingTax - lineExcludingTax);
          const item = await transaction.prepare(`INSERT INTO order_items
            (company_id,order_id,extraction_row_id,line_number,product_code,product_name,specification,quantity,unit,unit_price,
             amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,source_document_id,source_row_number)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
            .bind(companyId, Number(order.id), row.extractionRowId, index + 1, row.extraction.productCode || null,
              row.extraction.productName || "订单金额", row.extraction.specification || null, quantity, row.extraction.unit || "项",
              unitPrice, lineExcludingTax, lineTax, row.extraction.amountIncludingTax, row.extraction.taxRate,
              lockedReview.source_document_id, row.extraction.rowNumber).first<{ id: number }>();
          if (!item) throw new Error("订单明细创建失败");
          await transaction.prepare(`UPDATE document_extraction_rows SET row_type=?,customer_group_id=?,customer_id=?,org_unit_id=?,
            customer_order_number=?,order_date=?,product_code=?,product_name=?,specification=?,quantity=?,unit=?,unit_price=?,
            amount_excluding_tax=?,tax_amount=?,amount_including_tax=?,tax_rate=?,raw_json=?,confidence=?,risk_count=0,status='posted',
            posted_order_id=?,posted_order_item_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='pending'`)
            .bind(row.extraction.rowType, row.customerGroupId, row.customerId, row.orgUnitId, row.extraction.customerOrderNumber || null,
              row.extraction.orderDate, row.extraction.productCode || null, row.extraction.productName || null,
              row.extraction.specification || null, row.extraction.quantity ?? null, row.extraction.unit || null,
              row.extraction.unitPriceIncludingTax ?? null, lineExcludingTax, lineTax, row.extraction.amountIncludingTax,
              row.extraction.taxRate, JSON.stringify(row.extraction), row.extraction.confidence, Number(order.id), Number(item.id),
              row.extractionRowId, companyId).run();
        }
        const customer = await transaction.prepare("SELECT code FROM customers WHERE id=? AND company_id=?").bind(group.customerId, companyId).first<{ code: string }>();
        createdOrders.push({ id: Number(order.id), orderNumber, customerId: group.customerId, customerCode: String(customer?.code ?? ""), amountIncludingTax, taxAmount, sourceCustomerOrderNumber: group.customerOrderNumber, storedCustomerOrderNumber: group.customerOrderNumber });
      }

      // A review is one atomic submission, even when split by tax rate or
      // department. Authorize the full customer subtotal once per submission.
      const creditBatches = new Map<number, {ids:number[]; cents:bigint}>();
      for (const order of createdOrders) {
        const batch = creditBatches.get(order.customerId) ?? {ids:[],cents:BigInt(0)};
        batch.ids.push(order.id);
        batch.cents += BigInt(order.amountIncludingTax.toFixed(2).replace(".",""));
        creditBatches.set(order.customerId,batch);
      }
      for (const [customerId,batch] of creditBatches) {
        const amount = String(batch.cents / BigInt(100)) + "." + String(batch.cents % BigInt(100)).padStart(2,"0");
        await enforceOrderCredit(transaction, {companyId,customerId,actorId:auth.user.id,channel:"review",amount},
          batch.ids[0],auth.user.displayName,batch.ids);
      }

      for (const row of approvalRows.filter(item => item.extraction.rowType !== "detail")) {
        const amountExcludingTax = round(row.extraction.amountIncludingTax / (1 + row.extraction.taxRate));
        const taxAmount = round(row.extraction.amountIncludingTax - amountExcludingTax);
        await transaction.prepare(`UPDATE document_extraction_rows SET row_type=?,customer_group_id=?,customer_id=?,org_unit_id=?,
          customer_order_number=?,order_date=?,product_code=?,product_name=?,specification=?,quantity=?,unit=?,unit_price=?,
          amount_excluding_tax=?,tax_amount=?,amount_including_tax=?,tax_rate=?,raw_json=?,confidence=?,risk_count=0,status='reviewed',
          updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='pending'`)
          .bind(row.extraction.rowType, row.customerGroupId, row.customerId, row.orgUnitId, row.extraction.customerOrderNumber || null,
            row.extraction.orderDate || null, row.extraction.productCode || null, row.extraction.productName || null,
            row.extraction.specification || null, row.extraction.quantity ?? null, row.extraction.unit || null,
            row.extraction.unitPriceIncludingTax ?? null, amountExcludingTax, taxAmount, row.extraction.amountIncludingTax,
            row.extraction.taxRate, JSON.stringify(row.extraction), row.extraction.confidence, row.extractionRowId, companyId).run();
      }

      await transaction.batch([
        transaction.prepare("UPDATE review_tasks SET customer_id=?,status='approved',reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='pending'")
          .bind(createdOrders.length === 1 ? createdOrders[0].customerId : null, reviewId, companyId),
        transaction.prepare("UPDATE source_documents SET status='stored',extraction_json=? WHERE id=? AND company_id=?")
          .bind(JSON.stringify(protectedExtraction), lockedReview.source_document_id, companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, "approve", "review", reviewId, JSON.stringify({
            orderNumbers: createdOrders.map(order => order.orderNumber), orderCount: createdOrders.length,
            customerOrderNumberMappings: createdOrders.map(order => ({ orderNumber: order.orderNumber, source: order.sourceCustomerOrderNumber, stored: order.storedCustomerOrderNumber })),
            detailCount: reconciliation.detailCount, amountIncludingTax: reconciliation.detailAmount, companyId,
          })),
      ]);
      return { createdOrders, reconciliation };
    });

    return Response.json({
      order: outcome.createdOrders[0] ?? null,
      orders: outcome.createdOrders,
      reconciliation: { detailCount: outcome.reconciliation.detailCount, detailAmount: outcome.reconciliation.detailAmount },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof ApprovalBusinessError) return Response.json({ error: error.message, code: error.code, issues: error.issues }, { status: error.status });
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "解析行或客户订单号已入库，请刷新后重试", code: "duplicate_posting" }, { status: 409 });
    return jsonError(error);
  }
}

function normalizeApprovalInput(original: OrderExtraction, corrections: Record<string, unknown>) {
  const mergedTop: Record<string, unknown> = { ...original };
  for (const field of EDITABLE_TOP_LEVEL_FIELDS) if (Object.hasOwn(corrections, field)) mergedTop[field] = corrections[field];
  const originalRows = Array.isArray(original.rows) ? original.rows : [];
  const submittedRows = Object.hasOwn(corrections, "rows") ? corrections.rows : originalRows;
  if (!Array.isArray(submittedRows) || submittedRows.length !== originalRows.length) throw new Error("审核不能增加或删除源表行，请重新识别文件");
  const originalByKey = new Map(originalRows.map(row => [row.rowKey, row]));
  const selections = new Map<string, RowSelection>();
  const mergedRows = submittedRows.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`第 ${index + 1} 行修正数据无效`);
    const submitted = value as Record<string, unknown>;
    if (Object.keys(submitted).some(field => !ROW_CORRECTION_FIELDS.has(field))) throw new Error(`第 ${index + 1} 行包含不允许的字段`);
    const rowKey = String(submitted.rowKey ?? originalRows[index]?.rowKey ?? "");
    const source = originalByKey.get(rowKey);
    if (!source || Number(submitted.rowNumber ?? source.rowNumber) !== source.rowNumber) throw new Error(`第 ${index + 1} 行源行标识不能修改`);
    const row: Record<string, unknown> = { ...source };
    for (const field of EDITABLE_ROW_FIELDS) if (Object.hasOwn(submitted, field)) row[field] = submitted[field];
    if (originalRows.length === 1 && source.rowType === "detail") {
      for (const field of ["customerName", "taxNumber", "customerOrderNumber", "orderDate", "amountIncludingTax", "taxRate"]) {
        if (Object.hasOwn(corrections, field) && (!Object.hasOwn(submitted, field) || submitted[field] === source[field as keyof OrderExtractionRow])) row[field] = corrections[field];
      }
    }
    const customerId = optionalId(submitted.customerId);
    const orgUnitId = optionalId(submitted.orgUnitId);
    selections.set(rowKey, { customerId, orgUnitId });
    return row;
  });
  return { extraction: validateExtraction({ ...mergedTop, rows: mergedRows }), selections };
}

async function resolveApprovalRows(
  db: ReviewDatabase,
  companyId: number,
  extraction: OrderExtraction,
  selections: Map<string, RowSelection>,
  lockedByKey: Map<string, LockedExtractionRow>,
  protectedExtraction: OrderExtraction,
) {
  const rows: ApprovalRow[] = [];
  const details = extraction.rows.filter(row => row.rowType === "detail");
  const allowCreateCustomer = extraction.documentType === "single_order" && details.length === 1;
  for (const row of details) {
    const selection = selections.get(row.rowKey) ?? { customerId: null, orgUnitId: null };
    let customer = await matchCustomer(db, companyId, row, selection.customerId);
    if (!customer && allowCreateCustomer) customer = await createCustomerGroupAndPrimaryEntity(db, companyId, extraction, protectedExtraction);
    if (!customer) throw new ApprovalBusinessError(`第 ${row.rowNumber} 行采购主体未匹配；总表审核不会静默新建主体`, 409, "unmatched_purchasing_entity");
    const orgUnitId = await resolveOrgUnit(db, companyId, customer, row, selection.orgUnitId);
    rows.push({
      extractionRowId: Number(lockedByKey.get(row.rowKey)?.id), extraction: row,
      customerGroupId: Number(customer.customer_group_id), customerId: Number(customer.id), orgUnitId,
      customerCreated: customer.newlyCreated === true, customerCode: customer.code, customerName: customer.name,
      groupCode: customer.groupCode, groupName: customer.groupName,
    });
  }

  for (const control of extraction.rows.filter(row => row.rowType !== "detail")) {
    const selection = selections.get(control.rowKey) ?? { customerId: null, orgUnitId: null };
    let customer = await matchCustomer(db, companyId, control, selection.customerId);
    const departmentName = normalizeName(control.departmentName);
    const sameDepartment = departmentName ? rows.filter(row => normalizeName(row.extraction.departmentName) === departmentName) : rows;
    if (!customer) {
      const customerIds = uniqueNumbers(sameDepartment.map(row => row.customerId));
      if (control.rowType === "subtotal" && customerIds.length === 1) {
        customer = await db.prepare("SELECT id,customer_group_id,code,name,tax_number,status FROM customers WHERE id=? AND company_id=?")
          .bind(customerIds[0], companyId).first<CustomerMatch>() ?? null;
      }
    }
    const groupIds = uniqueNumbers(sameDepartment.map(row => row.customerGroupId));
    const customerGroupId = customer ? Number(customer.customer_group_id) : groupIds.length === 1 ? groupIds[0] : null;
    let orgUnitId: number | null = null;
    if (customer && control.departmentName) orgUnitId = await resolveOrgUnit(db, companyId, customer, control, selection.orgUnitId);
    else if (control.rowType === "subtotal" && departmentName) {
      const unitIds = uniqueNumbers(sameDepartment.map(row => row.orgUnitId));
      if (unitIds.length === 1) orgUnitId = unitIds[0];
      else throw new ApprovalBusinessError(`第 ${control.rowNumber} 行部门小计无法确定唯一部门`, 409, "ambiguous_subtotal_scope");
    }
    if (!customerGroupId) throw new ApprovalBusinessError(`第 ${control.rowNumber} 行汇总范围不明确`, 409, "ambiguous_control_scope");
    rows.push({ extractionRowId: Number(lockedByKey.get(control.rowKey)?.id), extraction: control, customerGroupId, customerId: customer ? Number(customer.id) : null, orgUnitId });
  }
  return rows;
}

async function matchCustomer(db: ReviewDatabase, companyId: number, row: OrderExtractionRow, selectedCustomerId: number | null) {
  if (selectedCustomerId) {
    const selected = await db.prepare(`SELECT id,customer_group_id,code,name,tax_number,status FROM customers
      WHERE id=? AND company_id=? AND status!='archived' FOR UPDATE`).bind(selectedCustomerId, companyId).first<CustomerMatch>();
    if (!selected) throw new ApprovalBusinessError(`第 ${row.rowNumber} 行选择的采购主体不存在或已归档`, 409, "invalid_purchasing_entity");
    if (row.taxNumber && selected.tax_number !== row.taxNumber) throw new ApprovalBusinessError(`第 ${row.rowNumber} 行税号与所选采购主体不一致，请先校正税号`, 409, "entity_tax_number_mismatch");
    return selected;
  }
  if (!row.taxNumber) return null;
  return await db.prepare(`SELECT id,customer_group_id,code,name,tax_number,status FROM customers
    WHERE company_id=? AND tax_number=? AND status!='archived' ORDER BY id LIMIT 1 FOR UPDATE`)
    .bind(companyId, row.taxNumber).first<CustomerMatch>() ?? null;
}

async function resolveOrgUnit(db: ReviewDatabase, companyId: number, customer: CustomerMatch, row: OrderExtractionRow, selectedOrgUnitId: number | null) {
  if (selectedOrgUnitId) {
    const unit = await db.prepare(`SELECT id FROM customer_org_units WHERE id=? AND company_id=? AND customer_group_id=?
      AND customer_id=? AND status='active' FOR UPDATE`).bind(selectedOrgUnitId, companyId, customer.customer_group_id, customer.id).first<{ id: number }>();
    if (!unit) throw new ApprovalBusinessError(`第 ${row.rowNumber} 行选择的部门不属于当前采购主体`, 409, "invalid_department_scope");
    return Number(unit.id);
  }
  if (!row.departmentName) return null;
  const units = await db.prepare(`SELECT id FROM customer_org_units WHERE company_id=? AND customer_group_id=? AND customer_id=?
    AND status='active' AND lower(btrim(name))=lower(btrim(?)) ORDER BY id LIMIT 2 FOR UPDATE`)
    .bind(companyId, customer.customer_group_id, customer.id, row.departmentName).all<{ id: number }>();
  if (units.results.length !== 1) throw new ApprovalBusinessError(`第 ${row.rowNumber} 行部门“${row.departmentName}”未建立或匹配不唯一，请先维护客户组织架构`, 409, "unmatched_department");
  return Number(units.results[0].id);
}

async function createCustomerGroupAndPrimaryEntity(db: ReviewDatabase, companyId: number, extraction: OrderExtraction, protectedExtraction: OrderExtraction) {
  const row = extraction.rows.find(item => item.rowType === "detail");
  if (!row?.taxNumber || !row.customerName) throw new ApprovalBusinessError("新客户必须确认采购主体全称和统一社会信用代码", 400, "new_customer_identity_required");
  await db.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-customer-code'),?)").bind(companyId).run();
  const customer = await db.prepare("SELECT id,customer_group_id,code,name,tax_number,status FROM customers WHERE company_id=? AND tax_number=? FOR UPDATE")
    .bind(companyId, row.taxNumber).first<CustomerMatch>();
  if (customer?.status === "archived") throw new ApprovalBusinessError("匹配采购主体已归档，请先恢复客户档案", 409, "archived_purchasing_entity");
  if (customer) return customer;
  const sequence = await db.prepare(`SELECT COALESCE(MAX(CASE WHEN code ~ '^KH-[0-9]+$' THEN substring(code FROM 4)::bigint END),10000)+1 AS next_code
    FROM customers WHERE company_id=?`).bind(companyId).first<{ next_code: number }>();
  const customerCode = `KH-${sequence?.next_code ?? 10001}`;
  const groupCode = createId("CG");
  const groupName = extraction.customerName || row.customerName;
  const group = await db.prepare("INSERT INTO customer_groups (company_id,code,name,status) VALUES (?,?,?,'active') RETURNING id")
    .bind(companyId, groupCode, groupName).first<{ id: number }>();
  if (!group) throw new Error("客户归属公司创建失败");
  const createdCustomer = await db.prepare(`INSERT INTO customers (company_id,customer_group_id,is_primary,code,name,tax_number,status)
    VALUES (?,?,1,?,?,?,'active') RETURNING id,customer_group_id,code,name,tax_number,status`)
    .bind(companyId, Number(group.id), customerCode, row.customerName, row.taxNumber).first<CustomerMatch>();
  if (!createdCustomer) throw new Error("采购主体创建失败");
  await db.prepare(`INSERT INTO customer_tax_profiles (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted,version,approved_at)
    VALUES (?,'','',?,?,1,CURRENT_TIMESTAMP)`).bind(createdCustomer.id, String(protectedExtraction.bankName ?? ""), String(protectedExtraction.bankAccount ?? "")).run();
  return { ...createdCustomer, newlyCreated: true, groupCode, groupName };
}

function groupDetailRows(rows: ApprovalRow[]) {
  const groups = new Map<string, ApprovalOrderGroup>();
  for (const row of rows) {
    if (!row.customerGroupId || !row.customerId) throw new ApprovalBusinessError(`第 ${row.extraction.rowNumber} 行采购主体未确认`, 409, "unmatched_purchasing_entity");
    const key = [row.customerGroupId, row.customerId, row.orgUnitId ?? "", row.extraction.customerOrderNumber, row.extraction.orderDate, row.extraction.taxRate].join("|");
    const current = groups.get(key) ?? { customerGroupId: row.customerGroupId, customerId: row.customerId, orgUnitId: row.orgUnitId, customerOrderNumber: row.extraction.customerOrderNumber, orderDate: row.extraction.orderDate, taxRate: row.extraction.taxRate, rows: [] };
    current.rows.push(row);
    groups.set(key, current);
  }
  return [...groups.values()];
}

type ApprovalOrderGroup = {
  customerGroupId: number;
  customerId: number;
  orgUnitId: number | null;
  customerOrderNumber: string;
  orderDate: string;
  taxRate: number;
  rows: ApprovalRow[];
};

function optionalId(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) throw new Error("采购主体或部门编号无效");
  return numeric;
}

function uniqueNumbers(values: Array<number | null>) { return [...new Set(values.filter((value): value is number => value != null))]; }
function normalizeName(value: string) { return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("zh-CN"); }
function round(value: number) { return Math.round((value + Number.EPSILON) * 100) / 100; }
function roundScale(value: number, scale: number) { const factor = 10 ** scale; return Math.round((value + Number.EPSILON) * factor) / factor; }

class ApprovalBusinessError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: unknown;

  constructor(message: string, status: number, code: string, issues?: unknown) {
    super(message);
    this.name = "ApprovalBusinessError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}
