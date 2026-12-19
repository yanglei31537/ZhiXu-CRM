import { loadSalesFields, prepareSalesFields } from "../../../lib/sales-field-store";
import { mutateSettlements } from "../../../lib/settlement-service";
import { createId, ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { businessToday, normalizeHistoricalOrderDate } from "../../../lib/business-date";
import { optionalPositiveInteger } from "../../../lib/customer-organization";
import { parseSalesOrderLines, sumSalesOrderLines, type SalesOrderLine } from "../../../lib/sales-order-lines";

import { getOrderList } from "../../../lib/order-list-service";
import { noStore } from "../../../lib/enterprise-api-security";
import { parseOrderCreateRequest, recordOrderCreate, replayOrderCreate } from "../../../lib/order-create-idempotency";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    if (!/^[1-9]\d*$/.test(params.get("companyId") ?? "") || !Number.isSafeInteger(companyId)) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "orders.read");
    return noStore(Response.json(await getOrderList(await ensureDatabase(), companyId, params)));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const caller = await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const requestIdentity = parseOrderCreateRequest(payload,caller.user.id);
    const customerId = Number(payload.customerId);
    const orgUnitId = optionalPositiveInteger(payload.orgUnitId);
    const companyId = Number(payload.companyId);
    const taxRate = Number(payload.taxRate ?? 0.13);
    const items = parseSalesOrderLines(payload.items, taxRate);
    const totals = sumSalesOrderLines(items);
    const statedAmountIncludingTax = Number(payload.amountIncludingTax);
    const itemAmountIncludingTax = totals.amountIncludingTax;
    const amountIncludingTax = items.length ? itemAmountIncludingTax : statedAmountIncludingTax;
    const parsedOrderDate = normalizeHistoricalOrderDate(payload.orderDate ?? businessToday());
    const orderDate = parsedOrderDate.value;
    const customerOrderNumber = String(payload.customerOrderNumber ?? "").trim();
    if (parsedOrderDate.issue === "future") return Response.json({ error: "订单日期不能晚于北京时间今天" }, { status: 400 });
    if (!Number.isInteger(companyId) || companyId <= 0 || !Number.isInteger(customerId) || customerId <= 0 || orgUnitId === false
      || parsedOrderDate.issue !== null || customerOrderNumber.length > 120 || !Number.isFinite(amountIncludingTax) || amountIncludingTax <= 0
      || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) return Response.json({ error: "订单参数不完整、日期无效或税率超出 0-100% 范围" }, { status: 400 });
    if (payload.amountIncludingTax !== undefined && !/^\d{1,12}(?:\.\d{1,2})?$/.test(String(payload.amountIncludingTax).trim()))
      throw new RangeError("含税金额最多两位小数");
    if (items.length && payload.amountIncludingTax !== undefined && itemAmountIncludingTax !== statedAmountIncludingTax) {
      return Response.json({ error: `商品明细含税合计 ${itemAmountIncludingTax.toFixed(2)} 与订单含税总额 ${statedAmountIncludingTax.toFixed(2)} 不一致` }, { status: 400 });
    }
    const auth = await requireCompanyPermission(request, companyId, "orders.write");
    const credit = Object.hasOwn(payload,"creditDueDate");
    if (credit) {
      if (!auth.permissions.includes("payments.write")) throw new AuthError("同时确认赊销应收需要收付款权限",403,"permission_denied");
      if (!requestIdentity || typeof payload.creditDueDate !== "string" || !payload.creditDueDate.trim()) throw new RangeError("赊销需填写到期日并提供本次请求编号");
    }
    const db = await ensureDatabase();
    const orderNumber = createId("SO");
    const amountExcludingTax = items.length
      ? totals.amountExcludingTax
      : round(amountIncludingTax / (1 + taxRate));
    const taxAmount = items.length
      ? totals.taxAmount
      : round(amountIncludingTax - amountExcludingTax);
    const outcome = await db.transaction(async transaction => {
      if (requestIdentity) {
        const response = await replayOrderCreate(transaction, companyId, requestIdentity);
        if (response) return { kind: "replayed" as const, response };
      }
      const orderFields = await prepareSalesFields(await loadSalesFields(transaction,companyId,"order",payload.orderFieldVersion),payload.customValues);
      if (orderFields.credit && !credit) throw new RangeError("此订单触发赊销规则，请填写应收到期日");
      const lineFields = items.length ? await loadSalesFields(transaction,companyId,"order_item",payload.itemFieldVersion) : null;
      const customer = await transaction.prepare(`SELECT c.id,c.customer_group_id,g.name AS group_name
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.id=? AND c.company_id=? AND c.status!='archived' AND g.status!='archived' FOR UPDATE OF c,g`)
        .bind(customerId, companyId).first<{ id: number; customer_group_id: number; group_name: string }>();
      if (!customer) return { kind: "missing_customer" as const };
      if (orgUnitId) {
        const unit = await transaction.prepare(`SELECT id FROM customer_org_units
          WHERE id=? AND company_id=? AND customer_group_id=? AND customer_id=? AND status!='archived' FOR UPDATE`)
          .bind(orgUnitId, companyId, customer.customer_group_id, customerId).first();
        if (!unit) return { kind: "invalid_unit" as const };
      }
      if (customerOrderNumber) {
        const duplicate = await transaction.prepare(`SELECT id,order_number FROM orders
          WHERE company_id=? AND customer_id=? AND customer_order_number=?
            AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=?`)
          .bind(companyId, customerId, customerOrderNumber, orgUnitId, orderDate, taxRate)
          .first<{ id: number; order_number: string }>();
        if (duplicate) return { kind: "duplicate" as const, orderNumber: duplicate.order_number };
      }
      // Lock canonical products before creating the order. A product from another
      // company or an archived product must never be used as a stock identity.
      for (const item of items) {
        if (item.productId === null) continue;
        const product = await transaction.prepare(`SELECT id,code,name,specification,unit FROM products
          WHERE id=? AND company_id=? AND status='active' FOR SHARE`).bind(item.productId, companyId)
          .first<{ id: number; code: string; name: string; specification: string | null; unit: string | null }>();
        if (!product) throw new AuthError("所选商品不存在、已停用或不属于当前公司", 409, "invalid_product");
        item.productCode = product.code; item.productName = product.name;
        item.specification = product.specification ?? ""; item.unit = product.unit ?? "";
      }
      const result = await transaction.prepare(`INSERT INTO orders (company_id,order_number,customer_group_id,customer_id,org_unit_id,customer_order_number,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status,custom_values,sales_field_rules)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'stored','pending','unpaid',?::jsonb,?::jsonb) RETURNING id,revision,amount_including_tax::text AS gross`).bind(companyId, orderNumber, customer.customer_group_id, customerId, orgUnitId, customerOrderNumber || null, orderDate, amountExcludingTax, taxAmount, amountIncludingTax, taxRate,orderFields.encrypted,orderFields.rules).first<{ id:number; revision:number; gross:string }>();
      if (!result) throw new Error("订单创建失败");
      const createdItems: Array<SalesOrderLine & { id: number; lineNumber: number }> = [];
      for (const [index, item] of items.entries()) {
        const entry = (payload.items as Record<string,unknown>[])[index];
        const extra = await prepareSalesFields(lineFields!,entry.customValues);
        const insertedItem = await transaction.prepare(`INSERT INTO order_items
          (company_id,order_id,line_number,product_id,product_code,product_name,specification,quantity,unit,unit_price,
           amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,custom_values,sales_field_rules)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb,?::jsonb) RETURNING id`).bind(
          companyId, result.id, index + 1, item.productId, item.productCode || null, item.productName, item.specification || null,
          item.quantity, item.unit || null, item.unitPrice, item.amountExcludingTax, item.taxAmount, item.amountIncludingTax, item.taxRate, extra.encrypted,extra.rules,
        ).first<{ id: number }>();
        if (!insertedItem) throw new Error("订单明细创建失败");
        createdItems.push({ ...item, id: Number(insertedItem.id), lineNumber: index + 1 });
      }
      let receivable: {id:number;billNumber:string;dueDate:string;amount:string} | undefined;
      if (credit) {
        // The account ledger and order must commit together, including on retries.
        const billResult = await mutateSettlements(transaction, companyId, auth.user, {
          companyId, action:"create_bill", requestId:"credit_sale_" + result.id,
          sourceType:"sales_order", sourceId:Number(result.id), expectedSourceRevision:Number(result.revision),
          businessDate:orderDate, dueDate:payload.creditDueDate, amount:result.gross, notes:"赊销 · 开单确认应收"
        }) as Record<string,unknown>;
        const bill = billResult.bill as NonNullable<typeof receivable>;
        if (billResult.replayed || !bill?.id) throw new AuthError("应收确认冲突，请核对原始单据",409,"credit_conflict");
        receivable = {id:bill.id,billNumber:bill.billNumber,dueDate:bill.dueDate,amount:bill.amount};
      }
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, auth.user.displayName, "create", "order", String(result.id), JSON.stringify({ orderNumber, amountIncludingTax, receivableId:receivable?.id, itemCount: createdItems.length, companyId, customerGroupId: Number(customer.customer_group_id), customerId, orgUnitId })).run();
      const response = { ...(receivable ? { receivable } : {}), order: { id: Number(result.id), orderNumber, customerGroupId: Number(customer.customer_group_id), groupName: String(customer.group_name), customerId, orgUnitId, amountExcludingTax, amountIncludingTax, taxAmount, items: createdItems }, idempotencyProtected: requestIdentity !== null, replayed: false };
      if (requestIdentity) await recordOrderCreate(transaction, companyId, requestIdentity, Number(result.id), auth.user.id, response);
      return { kind: "created" as const, response };
    });
    if (outcome.kind === "missing_customer") return Response.json({ error: "客户不存在或不属于当前公司" }, { status: 404 });
    if (outcome.kind === "invalid_unit") return Response.json({ error: "采购部门不存在、已归档或不属于所选采购主体" }, { status: 409 });
    if (outcome.kind === "duplicate") return Response.json({ error: `相同客户订单号、部门、日期和税率的订单已入库：${outcome.orderNumber}` }, { status: 409 });
    return noStore(Response.json(outcome.response, { status: outcome.kind === "replayed" ? 200 : 201 }));
  } catch (error) {
    if (error instanceof RangeError) return Response.json({ error: error.message }, { status: 400 });
    if (isUniqueViolation(error)) return Response.json({ error: "相同客户订单号、部门、日期和税率的订单已存在，或系统订单编号重复" }, { status: 409 });
    return jsonError(error);
  }
}

function round(value: number) { return Math.round(value * 100) / 100; }

function isUniqueViolation(error: unknown) { return (error as { code?: unknown })?.code === "23505"; }
