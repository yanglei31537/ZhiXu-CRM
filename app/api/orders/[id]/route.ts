import { createId, ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { normalizeHistoricalOrderDate } from "../../../../lib/business-date";
import { loadOrgUnitPath } from "../../../../lib/customer-organization";
import { bankAccountForResponse } from "../../../../lib/secrets";
import { OrderCorrectionInputError, orderCorrectionScaled as correctionScaled, orderCorrectionDecimal as correctionDecimal, orderCorrectionFixed, orderCorrectionTaxSplit as correctionTaxSplit, orderCorrectionTotals } from "../../../../lib/order-correction-math";
import { getOrderMigrationProvenance } from "../../../../lib/order-migration-provenance";
import { compactOrderAuditDetail, loadOrderAuditSummaries } from "../../../../lib/order-item-history";
import { assertOrderReservationEditable } from "../../../../lib/sales-reservation-order-guard";
import { customerCreditPolicy, enforceOrderCredit, lockCreditLedger } from "../../../../lib/order-credit";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "订单编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const order = await db.prepare(`SELECT o.*,g.code AS group_code,g.name AS group_name,c.code AS customer_code,c.name AS customer_name,c.tax_number,c.contact_name,c.contact_phone,
      u.code AS org_unit_code,u.name AS org_unit_name,u.unit_type AS org_unit_type,
      p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted,
      d.original_name AS source_name,d.content_type AS source_type,d.created_at AS source_created_at
      FROM orders o JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
      JOIN customers c ON c.id=o.customer_id AND c.customer_group_id=o.customer_group_id AND c.company_id=o.company_id
      LEFT JOIN customer_org_units u ON u.id=o.org_unit_id AND u.customer_id=o.customer_id AND u.customer_group_id=o.customer_group_id AND u.company_id=o.company_id
      LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id
      LEFT JOIN source_documents d ON d.id=o.source_document_id AND d.company_id=o.company_id WHERE o.id=?`).bind(id).first<Record<string, unknown>>();
    if (!order) return Response.json({ error: "订单不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, Number(order.company_id), "orders.read");
    const beforeAuditId = optionalPositiveInteger(new URL(request.url).searchParams.get("beforeAuditId"));
    if (beforeAuditId === false) return Response.json({ error: "修改历史游标无效" }, { status: 400 });
    const auditPromise = auth.permissions.includes("audit.read")
      ? loadOrderAuditSummaries(db, Number(order.company_id), id, beforeAuditId)
      : { results: [] as Record<string, unknown>[] };
    const [auditResult, itemResult, orgUnitPath, postedReferences, migrationProvenance] = await Promise.all([
      Promise.resolve(auditPromise),
      db.prepare(`SELECT i.id,i.line_number,i.product_id,i.product_code,i.product_name,i.specification,i.quantity::text,i.unit,i.unit_price::text,
          i.amount_excluding_tax::text,i.tax_amount::text,i.amount_including_tax::text,i.tax_rate::text,
          COALESCE(ms.source_document_id,i.source_document_id) AS source_document_id,
          COALESCE(ms.source_row_number,dir.source_row_number,i.source_row_number) AS source_row_number,
          COALESCE(ms.source_sheet,dir.source_sheet) AS source_sheet
        FROM order_items i
        LEFT JOIN migration_order_sources ms ON ms.order_item_id=i.id AND ms.order_id=i.order_id AND ms.company_id=i.company_id
        LEFT JOIN data_import_batches dib ON dib.source_document_id=i.source_document_id AND dib.company_id=i.company_id
        LEFT JOIN data_import_rows dir ON dir.batch_id=dib.id AND dir.company_id=i.company_id AND dir.id=i.source_row_number
        WHERE i.order_id=? AND i.company_id=? ORDER BY i.line_number,i.id`).bind(id, Number(order.company_id)).all<Record<string, unknown>>(),
      loadOrgUnitPath(db, Number(order.company_id), order.org_unit_id == null ? null : Number(order.org_unit_id)),
      db.prepare(`SELECT
        EXISTS (SELECT 1 FROM sales_shipments WHERE order_id=? AND company_id=?) AS has_shipments,
        EXISTS (SELECT 1 FROM settlement_bills WHERE order_id=? AND company_id=?) AS has_settlements`)
        .bind(id, Number(order.company_id), id, Number(order.company_id)).first<{ has_shipments: boolean; has_settlements: boolean }>(),
      getOrderMigrationProvenance(db, Number(order.company_id), id),
    ]);
    const auditHasMore = auditResult.results.length > 50;
    const auditRows = auditResult.results.slice(0, 50);
    const audit = auditRows.map(row => ({ id: Number(row.id), actorUserId: row.actor_user_id == null ? null : Number(row.actor_user_id), actor: String(row.actor ?? "系统"), action: String(row.action ?? ""), createdAt: String(row.created_at ?? ""), detail: compactOrderAuditDetail(row.detail_json) }));
    const revealBankAccount = auth.permissions.includes("customers.write") || auth.permissions.includes("invoices.request");
    const buyerBankAccount = await bankAccountForResponse(String(order.bank_account_encrypted ?? ""), revealBankAccount);
    const items = itemResult.results.map(row => ({
      id: Number(row.id), lineNumber: Number(row.line_number), productId: row.product_id == null ? null : Number(row.product_id), productCode: String(row.product_code ?? ""),
      productName: String(row.product_name), specification: String(row.specification ?? ""), quantity: String(row.quantity),
      unit: String(row.unit ?? ""), unitPrice: String(row.unit_price), amountExcludingTax: String(row.amount_excluding_tax),
      taxAmount: String(row.tax_amount), amountIncludingTax: String(row.amount_including_tax), taxRate: String(row.tax_rate),
      sourceDocumentId: String(row.source_document_id ?? ""), sourceSheet: String(row.source_sheet ?? ""), sourceRow: row.source_row_number == null ? null : Number(row.source_row_number),
    }));
    const correctionBlockedReason = postedReferences?.has_shipments || postedReferences?.has_settlements
      ? "此订单已有出库或账款记录，来源信息已锁定；更正必须保留原单并通过退货、冲销和更正单据处理。" : "";
    return Response.json({ order: { migrationProvenance, migrationMode: String(order.migration_mode ?? "live"), correctionBlockedReason, hasShipments: Boolean(postedReferences?.has_shipments), hasSettlements: Boolean(postedReferences?.has_settlements), id:Number(order.id), no:String(order.order_number), groupId:Number(order.customer_group_id), groupCode:String(order.group_code), groupName:String(order.group_name), entityId:Number(order.customer_id), entityName:String(order.customer_name), customerId:Number(order.customer_id), customerCode:String(order.customer_code), customerName:String(order.customer_name), customerTaxNumber:String(order.tax_number ?? ""), orgUnitId:order.org_unit_id == null ? null : Number(order.org_unit_id), orgUnitCode:String(order.org_unit_code ?? ""), orgUnitName:String(order.org_unit_name ?? ""), orgUnitType:String(order.org_unit_type ?? ""), orgUnitPath, contactName:String(order.contact_name ?? ""), contactPhone:String(order.contact_phone ?? ""), customerOrderNumber:String(order.customer_order_number ?? ""), orderDate:String(order.order_date), amountExcludingTax:Number(order.amount_excluding_tax), taxAmount:Number(order.tax_amount), amountIncludingTax:Number(order.amount_including_tax), taxRate:Number(order.tax_rate), status:String(order.status), invoiceStatus:String(order.invoice_status), paymentStatus:String(order.payment_status), revision:Number(order.revision ?? 1), sourceDocumentId:String(order.source_document_id ?? ""), sourceName:String(order.source_name ?? "手工录入"), sourceType:String(order.source_type ?? ""), sourceCreatedAt:String(order.source_created_at ?? ""), createdAt:String(order.created_at), updatedAt:String(order.updated_at ?? order.created_at), items, buyerProfile: { name:String(order.customer_name), taxNumber:String(order.tax_number ?? ""), invoiceAddress:String(order.invoice_address ?? ""), invoicePhone:String(order.invoice_phone ?? order.contact_phone ?? ""), contactPhone:String(order.contact_phone ?? ""), bankName:String(order.bank_name ?? ""), bankAccount:buyerBankAccount } }, audit, auditHasMore, auditNextCursor: auditHasMore && auditRows.length ? Number(auditRows[auditRows.length - 1].id) : null });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "订单编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await readOrderCorrectionRequest(request);
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的修改原因" }, { status: 400 });
    const allowedStatus = ["pending_review", "stored", "completed", "exception", "cancelled"];
    const allowedPayment = ["unpaid", "partial", "paid"];
    if (Object.hasOwn(payload, "invoiceStatus")) {
      return Response.json({ error: "开票状态只能通过开票申请流程变更" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM orders WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "订单不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const expectedRevision = Number(payload.revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) return Response.json({ error: "订单版本无效，请重新打开后再修改" }, { status: 400 });
    const existingItemResult = await db.prepare(`SELECT id,line_number,product_id,product_code,product_name,specification,quantity::text AS quantity,unit,unit_price::text AS unit_price,
      amount_excluding_tax::text AS amount_excluding_tax,tax_amount::text AS tax_amount,amount_including_tax::text AS amount_including_tax,tax_rate::text AS tax_rate,source_document_id,source_row_number
      FROM order_items WHERE order_id=? AND company_id=? ORDER BY line_number,id`).bind(id, companyId).all<RawOrderItem>();
    const existingItems = existingItemResult.results;
    const submittedItems = payload.items === undefined ? undefined : parseOrderItemCorrections(payload.items);
    if (submittedItems === false) return Response.json({ error: "订单商品明细无效；每行必须保留原编号并填写完整的商品、数量、单价、含税金额和税率" }, { status: 400 });
    if (!existingItems.length && submittedItems?.length) {
      return Response.json({ error: "当前仅支持校正已有商品行；无明细的历史订单请继续修改订单金额和税率" }, { status: 400 });
    }
    const correctedItems = existingItems.length
      ? submittedItems === undefined ? existingItems.map(orderItemSnapshot) : reconcileOrderItemCorrections(existingItems, submittedItems)
      : [];
    if (correctedItems === false) return Response.json({ error: "商品明细行不能增加、删除或替换；请刷新订单后逐行校正" }, { status: 409 });
    if (correctedItems.length && !uniformItemTaxRate(correctedItems)) {
      return Response.json({ error: "同一订单的商品行税率必须一致；不同税率请拆分为不同订单" }, { status: 400 });
    }
    const customerId = payload.customerId === undefined ? Number(existing.customer_id) : Number(payload.customerId);
    const parsedOrgUnitId = payload.orgUnitId === undefined ? (existing.org_unit_id == null ? null : Number(existing.org_unit_id)) : optionalPositiveInteger(payload.orgUnitId);
    const customerOrderNumber = payload.customerOrderNumber === undefined ? String(existing.customer_order_number ?? "") : String(payload.customerOrderNumber ?? "").trim();
    const parsedOrderDate = normalizeHistoricalOrderDate(payload.orderDate === undefined ? String(existing.order_date) : payload.orderDate);
    const orderDate = parsedOrderDate.value;
    const itemTotals = correctedItems.length ? summarizeOrderItems(correctedItems) : null;
    if (itemTotals && payload.amountIncludingTax !== undefined && correctionScaled(payload.amountIncludingTax, 2, "订单含税金额") !== correctionScaled(itemTotals.amountIncludingTax, 2, "明细合计")) {
      return Response.json({ error: "订单含税金额由商品明细自动汇总，请直接校正商品行" }, { status: 400 });
    }
    if (itemTotals && payload.taxRate !== undefined && correctionScaled(payload.taxRate, 6, "订单税率") !== correctionScaled(itemTotals.taxRate, 6, "明细税率")) {
      return Response.json({ error: "订单税率由商品明细自动汇总，请直接校正商品行" }, { status: 400 });
    }
    const amountIncludingTax = itemTotals?.amountIncludingTax ?? correctionDecimal(payload.amountIncludingTax === undefined ? existing.amount_including_tax : payload.amountIncludingTax, 2, "订单含税金额");
    const taxRate = itemTotals?.taxRate ?? correctionDecimal(payload.taxRate === undefined ? existing.tax_rate : payload.taxRate, 6, "订单税率");
    const status = payload.status === undefined ? String(existing.status) : String(payload.status);
    const paymentStatus = payload.paymentStatus === undefined ? String(existing.payment_status) : String(payload.paymentStatus);
    if (parsedOrderDate.issue === "future") return Response.json({ error: "订单日期不能晚于北京时间今天" }, { status: 400 });
    if (!Number.isInteger(customerId) || customerId <= 0 || parsedOrgUnitId === false || customerOrderNumber.length > 120 || parsedOrderDate.issue !== null
      || (correctionScaled(amountIncludingTax, 2, "订单含税金额") === BigInt(0) && existing.migration_mode === "live") || correctionScaled(taxRate, 6, "订单税率") > BigInt(1_000_000)
      || !allowedStatus.includes(status) || !allowedPayment.includes(paymentStatus)) {
      return Response.json({ error: "订单资料不完整、日期无效或税率超出 0-100% 范围" }, { status: 400 });
    }
    if (paymentStatus !== String(existing.payment_status)) return Response.json({ error: "回款状态由应收应付中的实际收款记录自动计算，不能手动改为已收款。历史期初款项需先核对迁移。", code: "payment_status_derived" }, { status: 409 });
    const targetCustomer = await db.prepare(`SELECT c.customer_group_id FROM customers c
      JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
      WHERE c.id=? AND c.company_id=?`).bind(customerId, companyId).first<{ customer_group_id: number }>();
    if (!targetCustomer) return Response.json({ error: "目标采购主体不存在或不属于当前公司" }, { status: 409 });
    const customerGroupId = Number(targetCustomer.customer_group_id);
    const orgUnitId = parsedOrgUnitId as number | null;
    const unchangedMoney = amountIncludingTax === correctionDecimal(existing.amount_including_tax, 2, "原含税金额") && taxRate === correctionDecimal(existing.tax_rate, 6, "原税率");
    const correctedMoney = correctionTaxSplit(amountIncludingTax, taxRate);
    const amountExcludingTax = itemTotals?.amountExcludingTax ?? (unchangedMoney ? correctionDecimal(existing.amount_excluding_tax, 2, "原未税金额") : correctedMoney.amountExcludingTax);
    const taxAmount = itemTotals?.taxAmount ?? (unchangedMoney ? correctionDecimal(existing.tax_amount, 2, "原税额") : correctedMoney.taxAmount);
    const before = orderSnapshot(existing);
    const after: Record<string, unknown> = { ...before, customerGroupId, customerId, orgUnitId, customerOrderNumber, orderDate, amountExcludingTax, taxAmount, amountIncludingTax, taxRate, status, paymentStatus };
    const beforeItems = existingItems.map(orderItemSnapshot);
    const afterItems = correctedItems;
    const itemsChanged = !sameOrderItems(beforeItems, afterItems);
    const changedFields = Object.keys(after).filter(field => before[field] !== after[field]);
    if (itemsChanged) changedFields.push("items");
    if (!changedFields.length) return Response.json({ error: "订单资料没有发生变化，无需保存" }, { status: 400 });
    const invoiceSensitiveCorrection = existing.migration_mode === "live" && changedFields.some(field => ["customerGroupId", "customerId", "customerOrderNumber", "orderDate", "amountExcludingTax", "taxAmount", "amountIncludingTax", "taxRate", "status", "items"].includes(field));
    if (String(existing.invoice_status) === "requested" && invoiceSensitiveCorrection) {
      return Response.json({ error: "该订单存在处理中开票申请，请先撤回或完成开票流程后再校正票面相关资料。", code: "invoice_request_pending" }, { status: 409 });
    }
    if (String(existing.invoice_status) === "reconciliation_required" && invoiceSensitiveCorrection) {
      return Response.json({ error: "该订单已有待处理的开票校正对账任务，请先完成对账后再修改票面相关资料。", code: "invoice_reconciliation_pending" }, { status: 409 });
    }
    const requiresInvoiceReconciliation = String(existing.invoice_status) === "issued" && invoiceSensitiveCorrection;
    if (requiresInvoiceReconciliation && payload.confirmInvoiceReconciliation !== true) {
      return Response.json({ error: "该订单已经开票。修改金额或税率前必须确认后续通过红冲/重开发票完成票单核对。", code: "invoice_reconciliation_required" }, { status: 409 });
    }
    const originalCredit = existing.migration_mode === "live" && customerId === Number(existing.customer_id) && ["stored","completed"].includes(String(existing.status))
      ? correctionScaled(existing.amount_including_tax,2,"原含税金额") : BigInt(0);
    const creditIncrease = existing.migration_mode === "live" && ["stored","completed"].includes(status)
      ? correctionScaled(amountIncludingTax,2,"含税金额") - originalCredit : BigInt(0);
    const outcome = await db.transaction(async transaction => {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
      // Preserve settlement's lock order (ledger before the source order).
      if (creditIncrease > BigInt(0) && (await customerCreditPolicy(transaction,companyId,customerId,"edit")).enabled) {
        await lockCreditLedger(transaction,companyId);
      }
      const locked = await transaction.prepare("SELECT status,payment_status FROM orders WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ status: string; payment_status: string }>();
      if (!locked) return "missing" as const;
      if (locked.status === "cancelled" && status === "cancelled") return "unchanged_cancelled" as const;
      const versionRow = await transaction.prepare("SELECT revision,invoice_status FROM orders WHERE id=? AND company_id=?")
        .bind(id, companyId).first<{ revision: number; invoice_status: string }>();
      if (!versionRow || Number(versionRow.revision) !== expectedRevision) return "conflict" as const;
      await assertOrderReservationEditable(transaction, companyId, id, afterItems);
      // The source order lock is shared with shipment posting. Once posted,
      // editing the source cannot be allowed to rewrite stock history.
      const postedShipment = await transaction.prepare("SELECT id FROM sales_shipments WHERE order_id=? AND company_id=? LIMIT 1")
        .bind(id, companyId).first();
      if (postedShipment) return "shipment_posted" as const;
      const postedBill = await transaction.prepare("SELECT id FROM settlement_bills WHERE order_id=? AND company_id=? LIMIT 1")
        .bind(id, companyId).first();
      if (postedBill) return "settlement_posted" as const;
      const lockedItemResult = await transaction.prepare(`SELECT id,line_number,product_id,product_code,product_name,specification,quantity::text AS quantity,unit,unit_price::text AS unit_price,
        amount_excluding_tax::text AS amount_excluding_tax,tax_amount::text AS tax_amount,amount_including_tax::text AS amount_including_tax,tax_rate::text AS tax_rate,source_document_id,source_row_number
        FROM order_items WHERE order_id=? AND company_id=? ORDER BY line_number,id FOR UPDATE`).bind(id, companyId).all<RawOrderItem>();
      if (!sameOrderItems(lockedItemResult.results.map(orderItemSnapshot), beforeItems)) return "conflict" as const;
      const pendingReconciliation = invoiceSensitiveCorrection
        ? await transaction.prepare("SELECT id FROM invoice_reconciliations WHERE company_id=? AND order_id=? AND status='pending' FOR UPDATE")
          .bind(companyId, id).first<{ id: string }>()
        : null;
      if (pendingReconciliation || (versionRow.invoice_status === "reconciliation_required" && invoiceSensitiveCorrection)) return "reconciliation_pending" as const;
      if (versionRow.invoice_status === "requested" && invoiceSensitiveCorrection) return "invoice_pending" as const;
      if (versionRow.invoice_status === "issued" && invoiceSensitiveCorrection && payload.confirmInvoiceReconciliation !== true) return "invoice_reconciliation" as const;
      const currentRequiresInvoiceReconciliation = versionRow.invoice_status === "issued" && invoiceSensitiveCorrection;
      const originalInvoice = currentRequiresInvoiceReconciliation
        ? await transaction.prepare(`SELECT ir.id,ir.request_number,ir.invoice_number,
            ir.invoice_number AS effective_invoice_number
          FROM invoice_requests ir WHERE ir.company_id=? AND ir.order_id=? AND ir.status='issued'
          ORDER BY ir.issued_at DESC,ir.id DESC LIMIT 1 FOR UPDATE`)
          .bind(companyId, id).first<{ id: number; request_number: string; invoice_number: string | null; effective_invoice_number: string | null }>()
        : null;
      if (currentRequiresInvoiceReconciliation && (!originalInvoice || !String(originalInvoice.effective_invoice_number ?? "").trim())) return "invoice_record_missing" as const;
      const customer = await transaction.prepare(`SELECT c.id,c.status,c.customer_group_id,g.status AS group_status
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.id=? AND c.company_id=? FOR UPDATE OF c,g`)
        .bind(customerId, companyId).first<{ id: number; status: string; customer_group_id: number; group_status: string }>();
      if (!customer || Number(customer.customer_group_id) !== customerGroupId
        || ((customer.status === "archived" || customer.group_status === "archived") && customerId !== Number(existing.customer_id))) return "invalid_customer" as const;
      if (orgUnitId) {
        const unit = await transaction.prepare(`SELECT id,status FROM customer_org_units
          WHERE id=? AND company_id=? AND customer_group_id=? AND customer_id=? FOR UPDATE`)
          .bind(orgUnitId, companyId, customerGroupId, customerId).first<{ id: number; status: string }>();
        if (!unit || (unit.status === "archived" && orgUnitId !== Number(existing.org_unit_id ?? 0))) return "invalid_unit" as const;
      }
      if (customerOrderNumber) {
        const duplicate = await transaction.prepare(`SELECT id FROM orders
          WHERE company_id=? AND customer_id=? AND customer_order_number=?
            AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=? AND id<>?`)
          .bind(companyId, customerId, customerOrderNumber, orgUnitId, orderDate, taxRate, id).first();
        if (duplicate) return "duplicate" as const;
      }
      const nextInvoiceStatus = currentRequiresInvoiceReconciliation ? "reconciliation_required" : versionRow.invoice_status;
      if (creditIncrease > BigInt(0)) {
        await enforceOrderCredit(transaction, {companyId,customerId,actorId:auth.user.id,
          channel:"correction",amount:orderCorrectionFixed(creditIncrease,2)},id,auth.user.displayName,[]);
      }
      const updated = await transaction.prepare(`UPDATE orders SET customer_group_id=?,customer_id=?,org_unit_id=?,customer_order_number=?,order_date=?,
        amount_excluding_tax=?,tax_amount=?,amount_including_tax=?,tax_rate=?,status=?,payment_status=?,
        invoice_status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revision=? RETURNING revision`)
        .bind(customerGroupId, customerId, orgUnitId, customerOrderNumber || null, orderDate, amountExcludingTax, taxAmount, amountIncludingTax, taxRate, status, paymentStatus, nextInvoiceStatus, id, companyId, expectedRevision)
        .first<{ revision: number }>();
      if (!updated) throw new OrderCorrectionInputError("订单版本变化，请刷新重试",409);
      if (itemsChanged) {
        const previousItems = new Map(beforeItems.map(item => [item.id, item]));
        for (const item of afterItems) {
          if (sameOrderItems([previousItems.get(item.id)!], [item])) continue;
          const updatedItem = await transaction.prepare(`UPDATE order_items SET product_id=?,product_code=?,product_name=?,specification=?,quantity=?,unit=?,unit_price=?,
            amount_excluding_tax=?,tax_amount=?,amount_including_tax=?,tax_rate=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND order_id=? AND company_id=? RETURNING id`).bind(
            item.productId, item.productCode || null, item.productName, item.specification || null, item.quantity, item.unit || null, item.unitPrice,
            item.amountExcludingTax, item.taxAmount, item.amountIncludingTax, item.taxRate, item.id, id, companyId,
          ).first<{ id: number }>();
          if (!updatedItem) throw new Error("订单商品明细校正失败，事务已回滚");
        }
      }
      const reconciliationTaskId = currentRequiresInvoiceReconciliation ? createId("REC") : null;
      const committedBefore = { ...before, invoiceStatus: versionRow.invoice_status };
      const committedAfter = { ...after, invoiceStatus: nextInvoiceStatus };
      const auditChangedFields = currentRequiresInvoiceReconciliation ? [...changedFields, "invoiceStatus"] : changedFields;
      const correctionAudit = await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?) RETURNING id")
        .bind(companyId, auth.user.id, auth.user.displayName, "correct", "order", String(id), JSON.stringify({ reason, changedFields: auditChangedFields, before: committedBefore, after: committedAfter, beforeItems, afterItems, previousRevision: expectedRevision, nextRevision: Number(updated.revision), requiresInvoiceReconciliation: currentRequiresInvoiceReconciliation, reconciliationTaskId: reconciliationTaskId ?? undefined })).first<{ id: number }>();
      if (!correctionAudit) throw new Error("订单校正审计记录创建失败");
      if (currentRequiresInvoiceReconciliation && reconciliationTaskId && originalInvoice) {
        await transaction.prepare(`INSERT INTO invoice_reconciliations
          (id,company_id,order_id,original_invoice_request_id,status,correction_audit_id,correction_reason,old_invoice_number)
          VALUES (?,?,?,?,'pending',?,?,?)`).bind(
          reconciliationTaskId,
          companyId,
          id,
          Number(originalInvoice.id),
          Number(correctionAudit.id),
          reason,
          String(originalInvoice.effective_invoice_number),
        ).run();
      }
      return { kind: "updated" as const, revision: Number(updated.revision), requiresInvoiceReconciliation: currentRequiresInvoiceReconciliation, reconciliationTaskId };
    });
    if (outcome === "missing") return Response.json({ error: "订单不存在" }, { status: 404 });
    if (outcome === "shipment_posted") return Response.json({ error: "订单已有实际出库记录，不能直接更改来源单据。请通过退货和更正单据处理，原订单与库存流水会保留。", code: "shipment_posted" }, { status: 409 });
    if (outcome === "settlement_posted") return Response.json({ error: "订单已有往来账款记录，不能直接修改来源金额或归属；请通过账款冲销和更正流程处理。", code: "settlement_posted" }, { status: 409 });
    if (outcome === "conflict") return Response.json({ error: "订单已被其他工作人员修改，请重新打开后再编辑" }, { status: 409 });
    if (outcome === "invalid_customer") return Response.json({ error: "目标客户不存在、已归档或不属于当前公司" }, { status: 409 });
    if (outcome === "invalid_unit") return Response.json({ error: "目标部门不存在、已归档或不属于所选采购主体" }, { status: 409 });
    if (outcome === "duplicate") return Response.json({ error: "当前公司已存在相同客户订单号、部门、日期和税率的订单" }, { status: 409 });
    if (outcome === "unchanged_cancelled") return Response.json({ error: "订单已经取消；如需恢复，请选择新的订单状态并填写恢复原因" }, { status: 409 });
    if (outcome === "invoice_pending") return Response.json({ error: "该订单存在处理中开票申请，请先撤回或完成开票流程后再校正票面相关资料。", code: "invoice_request_pending" }, { status: 409 });
    if (outcome === "reconciliation_pending") return Response.json({ error: "该订单已有待处理的开票校正对账任务，请先完成对账。", code: "invoice_reconciliation_pending" }, { status: 409 });
    if (outcome === "invoice_record_missing") return Response.json({ error: "订单标记为已开票，但没有可追溯的原开票记录或发票号码；请先由管理员核对数据。", code: "issued_invoice_record_missing" }, { status: 409 });
    if (outcome === "invoice_reconciliation") return Response.json({ error: "该订单已经开票。请确认后续通过红冲/重开发票完成票单核对。", code: "invoice_reconciliation_required" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision, requiresInvoiceReconciliation: outcome.requiresInvoiceReconciliation, reconciliationTaskId: outcome.reconciliationTaskId });
  } catch (error) {
    if ((error as { code?: unknown; constraint?: unknown })?.code === "23505" && String((error as { constraint?: unknown }).constraint ?? "").includes("invoice_reconciliations_pending_order")) {
      return Response.json({ error: "该订单已有待处理的开票校正对账任务，请先完成对账。", code: "invoice_reconciliation_pending" }, { status: 409 });
    }
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "当前公司已存在相同客户订单号" }, { status: 409 });
    return jsonError(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "订单编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => ({})) as Record<string, unknown>;
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的取消原因" }, { status: 400 });
    const expectedRevision = Number(payload.revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) return Response.json({ error: "订单版本无效，请重新打开后再取消" }, { status: 400 });
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM orders WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "订单不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const outcome = await db.transaction(async transaction => {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
      const order = await transaction.prepare("SELECT status,invoice_status,revision,migration_mode FROM orders WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ status: string; invoice_status: string; revision: number; migration_mode: string }>();
      if (!order) return "missing" as const;
      if (order.status === "cancelled") return "cancelled" as const;
      if (order.migration_mode !== "archive_only" && ["requested", "issued", "reconciliation_required"].includes(order.invoice_status)) return "invoiced" as const;
      if (Number(order.revision) !== expectedRevision) return "conflict" as const;
      await assertOrderReservationEditable(transaction, companyId, id);
      const postedShipment = await transaction.prepare("SELECT id FROM sales_shipments WHERE order_id=? AND company_id=? LIMIT 1")
        .bind(id, companyId).first();
      if (postedShipment) return "shipment_posted" as const;
      const postedBill = await transaction.prepare("SELECT id FROM settlement_bills WHERE order_id=? AND company_id=? LIMIT 1")
        .bind(id, companyId).first();
      if (postedBill) return "settlement_posted" as const;
      const updated = await transaction.prepare("UPDATE orders SET status='cancelled',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND (invoice_status='pending' OR migration_mode='archive_only') AND revision=? RETURNING revision")
        .bind(id, companyId, expectedRevision).first<{ revision: number }>();
      if (!updated) return "conflict" as const;
      const before = orderSnapshot(existing);
      const after = { ...before, status: "cancelled" };
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "cancel", "order", String(id), JSON.stringify({ reason, changedFields: ["status"], before, after, previousRevision: expectedRevision, nextRevision: Number(updated.revision), requiresInvoiceReconciliation: false })).run();
      return { kind: "ok" as const, revision: Number(updated.revision) };
    });
    if (outcome === "missing") return Response.json({ error: "订单不存在" }, { status: 404 });
    if (outcome === "cancelled") return Response.json({ error: "订单已经取消" }, { status: 409 });
    if (outcome === "shipment_posted") return Response.json({ error: "订单已有实际出库记录，不能直接取消。请先处理退货与相关账款，保留原单据和库存流水。", code: "shipment_posted" }, { status: 409 });
    if (outcome === "settlement_posted") return Response.json({ error: "订单已有往来账款记录，不能直接取消；请通过账款冲销和更正流程处理。", code: "settlement_posted" }, { status: 409 });
    if (outcome === "invoiced") return Response.json({ error: "订单已有开票申请或已开票，请先通过开票流程处理" }, { status: 409 });
    if (outcome === "conflict") return Response.json({ error: "订单已被其他工作人员修改，请重新打开后再取消" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision });
  } catch (error) { return jsonError(error); }
}

function correctionReason(value: unknown) {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason.length >= 4 && reason.length <= 500 ? reason : "";
}


function orderSnapshot(order: Record<string, unknown>): Record<string, unknown> {
  return {
    customerGroupId: Number(order.customer_group_id),
    customerId: Number(order.customer_id),
    orgUnitId: order.org_unit_id == null ? null : Number(order.org_unit_id),
    customerOrderNumber: String(order.customer_order_number ?? ""),
    orderDate: String(order.order_date),
    amountExcludingTax: correctionDecimal(order.amount_excluding_tax, 2, "未税金额"),
    taxAmount: correctionDecimal(order.tax_amount, 2, "税额"),
    amountIncludingTax: correctionDecimal(order.amount_including_tax, 2, "含税金额"),
    taxRate: correctionDecimal(order.tax_rate, 6, "税率"),
    status: String(order.status),
    invoiceStatus: String(order.invoice_status),
    paymentStatus: String(order.payment_status),
  };
}

type RawOrderItem = {
  id: number;
  line_number: number;
  product_id: number | null;
  product_code: string | null;
  product_name: string;
  specification: string | null;
  quantity: string | number;
  unit: string | null;
  unit_price: string | number;
  amount_excluding_tax: string | number;
  tax_amount: string | number;
  amount_including_tax: string | number;
  tax_rate: string | number;
  source_document_id: string | null;
  source_row_number: number | null;
};

type OrderItemSnapshot = {
  id: number;
  productId: number | null;
  lineNumber: number;
  productCode: string;
  productName: string;
  specification: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  amountExcludingTax: string;
  taxAmount: string;
  amountIncludingTax: string;
  taxRate: string;
  sourceDocumentId: string;
  sourceRowNumber: number | null;
};

type OrderItemCorrection = Omit<OrderItemSnapshot, "productId" | "lineNumber" | "sourceDocumentId" | "sourceRowNumber">;

function orderItemSnapshot(row: RawOrderItem): OrderItemSnapshot {
  return {
    id: Number(row.id), productId: row.product_id == null ? null : Number(row.product_id), lineNumber: Number(row.line_number), productCode: String(row.product_code ?? ""),
    productName: String(row.product_name), specification: String(row.specification ?? ""), quantity: correctionDecimal(row.quantity, 4, "数量"),
    unit: String(row.unit ?? ""), unitPrice: correctionDecimal(row.unit_price, 4, "含税单价"), amountExcludingTax: correctionDecimal(row.amount_excluding_tax, 2, "未税金额"),
    taxAmount: correctionDecimal(row.tax_amount, 2, "税额"), amountIncludingTax: correctionDecimal(row.amount_including_tax, 2, "含税金额"), taxRate: correctionDecimal(row.tax_rate, 6, "税率"),
    sourceDocumentId: String(row.source_document_id ?? ""), sourceRowNumber: row.source_row_number == null ? null : Number(row.source_row_number),
  };
}

function parseOrderItemCorrections(value: unknown): OrderItemCorrection[] | false {
  if (!Array.isArray(value)) return false;
  if (value.length > 5000) throw new OrderCorrectionInputError("单次最多校正5000条原有商品行，不会截取部分明细");
  const items: OrderItemCorrection[] = [];
  const ids = new Set<number>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const raw = entry as Record<string, unknown>;
    const id = Number(raw.id);
    const productCode = String(raw.productCode ?? "").trim();
    const productName = String(raw.productName ?? "").trim();
    const specification = String(raw.specification ?? "").trim();
    const quantity = correctionDecimal(raw.quantity, 4, "数量");
    const unit = String(raw.unit ?? "").trim();
    const unitPrice = correctionDecimal(raw.unitPrice, 4, "含税单价");
    const amountIncludingTax = correctionDecimal(raw.amountIncludingTax, 2, "含税金额");
    const taxRate = correctionDecimal(raw.taxRate, 6, "税率");
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || !productName || productName.length > 200
      || productCode.length > 100 || specification.length > 200 || unit.length > 32
      || correctionScaled(quantity, 4, "数量") === BigInt(0)
      || correctionScaled(taxRate, 6, "税率") > BigInt(1_000_000)) return false;
    ids.add(id);
    const money = correctionTaxSplit(amountIncludingTax, taxRate);
    items.push({ id, productCode, productName, specification, quantity, unit, unitPrice, ...money, amountIncludingTax, taxRate });
  }
  return items;
}

function reconcileOrderItemCorrections(existing: RawOrderItem[], submitted: OrderItemCorrection[]): OrderItemSnapshot[] | false {
  if (existing.length !== submitted.length) return false;
  const submittedById = new Map(submitted.map(item => [item.id, item]));
  if (submittedById.size !== existing.length || existing.some(item => !submittedById.has(Number(item.id)))) return false;
  return existing.map(raw => {
    const item = submittedById.get(Number(raw.id))!;
    const unchangedMoney = item.amountIncludingTax === correctionDecimal(raw.amount_including_tax, 2, "原含税金额") && item.taxRate === correctionDecimal(raw.tax_rate, 6, "原税率");
    return {
      ...item,
      // Descriptive/header corrections must not rewrite the original source tax split.
      ...(unchangedMoney ? { amountExcludingTax: correctionDecimal(raw.amount_excluding_tax, 2, "原未税金额"), taxAmount: correctionDecimal(raw.tax_amount, 2, "原税额") } : {}),
      // Changing a snapshot must not silently keep the identity of another SKU.
      // Only an unchanged product snapshot retains its inventory relationship.
      productId: item.productCode === String(raw.product_code ?? "") && item.productName === raw.product_name
        && item.specification === String(raw.specification ?? "") && item.unit === String(raw.unit ?? "")
        ? raw.product_id == null ? null : Number(raw.product_id) : null,
      lineNumber: Number(raw.line_number),
      sourceDocumentId: String(raw.source_document_id ?? ""),
      sourceRowNumber: raw.source_row_number == null ? null : Number(raw.source_row_number),
    };
  });
}

function uniformItemTaxRate(items: OrderItemSnapshot[]) {
  return items.every(item => item.taxRate === items[0].taxRate);
}

function summarizeOrderItems(items: OrderItemSnapshot[]) {
  return orderCorrectionTotals(items);
}

function sameOrderItems(before: OrderItemSnapshot[], after: OrderItemSnapshot[]) {
  return before.length === after.length && before.every((item, index) => {
    const next = after[index];
    return Object.keys(item).every(key => item[key as keyof OrderItemSnapshot] === next[key as keyof OrderItemSnapshot]);
  });
}

const MAX_ORDER_CORRECTION_BYTES = 16 * 1024 * 1024;
async function readOrderCorrectionRequest(request: Request): Promise<Record<string, unknown>> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new OrderCorrectionInputError("请求长度无效");
  if (length !== null && Number(length) > MAX_ORDER_CORRECTION_BYTES) throw new OrderCorrectionInputError("订单校正请求不能超过16 MiB", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new OrderCorrectionInputError("校正请求不能为空");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_ORDER_CORRECTION_BYTES) { await reader.cancel(); throw new OrderCorrectionInputError("订单校正请求不能超过16 MiB", 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new OrderCorrectionInputError("校正请求必须是有效UTF-8 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OrderCorrectionInputError("校正请求必须是对象");
  return value as Record<string, unknown>;
}

function optionalPositiveInteger(value: unknown): number | false | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}
