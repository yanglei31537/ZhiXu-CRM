import type { PostgresDatabase } from "../db/postgres-compat";
import { createId } from "../db/runtime";
import { AuthError, isCompanyRole, permissionsForMembership, type CompanyPermission } from "./auth";
import { businessToday, isStrictCalendarDate, normalizeHistoricalOrderDate } from "./business-date";
import { optionalPositiveInteger } from "./customer-organization";
import { parseOrderCreateRequest, recordOrderCreate, replayOrderCreate } from "./order-create-idempotency";
import { loadSalesFields, prepareSalesFields } from "./sales-field-store";
import { parseSalesOrderLines, sumSalesOrderLines, type SalesOrderLine } from "./sales-order-lines";
import { mutateSettlements } from "./settlement-service";
import { enforceOrderCredit } from "./order-credit";

type Actor = { id: number; displayName: string };
type Source = "ai_assistant";
type Receipt = {
  receivable?: {id:number;billNumber:string;dueDate:string;amount:string};
  order: {
    id: number; orderNumber: string; customerGroupId: number; groupName: string;
    customerId: number; orgUnitId: number | null; amountExcludingTax: number;
    amountIncludingTax: number; taxAmount: number;
    items: Array<SalesOrderLine & {id: number; lineNumber: number}>;
  };
  idempotencyProtected: boolean;
  replayed: boolean;
};

export class OrderCreateError extends AuthError {}

/** Parse before opening the interactive form's transaction. The assistant uses the same validation. */
export function prepareSalesOrder(payload: Record<string, unknown>, actorId: number) {
  const requestIdentity = parseOrderCreateRequest(payload, actorId);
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
  if (parsedOrderDate.issue === "future") throw new RangeError("订单日期不能晚于北京时间今天");
  if (!Number.isInteger(companyId) || companyId <= 0 || !Number.isInteger(customerId) || customerId <= 0 || orgUnitId === false
    || parsedOrderDate.issue !== null || customerOrderNumber.length > 120 || !Number.isFinite(amountIncludingTax) || amountIncludingTax <= 0
    || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) throw new RangeError("订单参数不完整、日期无效或税率超出 0-100% 范围");
  if (payload.amountIncludingTax !== undefined && !/^\d{1,12}(?:\.\d{1,2})?$/.test(String(payload.amountIncludingTax).trim()))
    throw new RangeError("含税金额最多两位小数");
  if (items.length && payload.amountIncludingTax !== undefined && itemAmountIncludingTax !== statedAmountIncludingTax) {
    throw new RangeError(`商品明细含税合计 ${itemAmountIncludingTax.toFixed(2)} 与订单含税总额 ${statedAmountIncludingTax.toFixed(2)} 不一致`);
  }
  const credit = Object.hasOwn(payload, "creditDueDate");
  return { actorId, requestIdentity, customerId, orgUnitId, companyId, taxRate, items, totals,
    amountIncludingTax, orderDate, customerOrderNumber, credit, payload };
}

/** Runs inside the caller's transaction. Always use the authenticated actor, never model-supplied IDs. */
export async function createSalesOrder(
  transaction: PostgresDatabase, companyId: number, actor: Actor,
  payload: Record<string, unknown>, source?: Source,
): Promise<Receipt> {
  if (payload.companyId !== undefined && Number(payload.companyId) !== companyId)
    throw new AuthError("订单所属公司不一致", 403, "company_access_denied");
  const order = prepareSalesOrder({ ...payload, companyId }, actor.id);
  return commitPreparedSalesOrder(transaction, order, source);
}

export async function commitPreparedSalesOrder(
  transaction: PostgresDatabase, order: ReturnType<typeof prepareSalesOrder>, source?: Source,
): Promise<Receipt> {
  const { actorId, requestIdentity, customerId, orgUnitId, companyId, taxRate, items, totals,
    amountIncludingTax, orderDate, customerOrderNumber, credit, payload } = order;
  // Prevent an intervening role change, disabled account or changed company from authorizing a stale draft.
  const member = await transaction.prepare(`SELECT u.display_name,m.role,m.access_policy FROM company_members m
    JOIN companies c ON c.id=m.company_id JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active'
      AND u.status='active' AND u.must_change_password=0 FOR SHARE OF m,u,c`)
    .bind(companyId, actorId).first<{display_name:string;role:string;access_policy:unknown}>();
  if (!member || !isCompanyRole(member.role))
    throw new AuthError("你不是该公司的有效成员",403,"company_access_denied");
  const permissions = permissionsForMembership(member.role,member.access_policy);
  const required: CompanyPermission[] = ["orders.write"];
  if (source === "ai_assistant") required.push("company.read","orders.read","customers.read","products.read");
  if (required.some(permission => !permissions.includes(permission)))
    throw new AuthError("当前角色没有执行此操作的权限",403,"permission_denied");
  const actor = { id: actorId, displayName: member.display_name };
  if (source === "ai_assistant") {
    if (!requestIdentity || !isStrictCalendarDate(payload.orderDate) || !/^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(String(payload.taxRate)))
      throw new RangeError("请核对订单日期、税率和提交编号");
    if (!items.length || items.some(item => !item.productId))
      throw new RangeError("请先确认每行商品，再提交订单");
  }
  if (credit) {
    if (!permissions.includes("payments.write")) throw new AuthError("同时确认赊销应收需要收付款权限",403,"permission_denied");
    if (!requestIdentity || typeof payload.creditDueDate !== "string" || !payload.creditDueDate.trim()) throw new RangeError("赊销需填写到期日并提供本次请求编号");
  }
  const orderNumber = createId("SO");
  const amountExcludingTax = items.length
    ? totals.amountExcludingTax
    : round(amountIncludingTax / (1 + taxRate));
  const taxAmount = items.length
    ? totals.taxAmount
    : round(amountIncludingTax - amountExcludingTax);
  if (requestIdentity) {
    const response = await replayOrderCreate(transaction, companyId, requestIdentity);
    if (response) return response as Receipt;
  }
  const orderFields = await prepareSalesFields(await loadSalesFields(transaction,companyId,"order",payload.orderFieldVersion),payload.customValues);
  if (orderFields.credit && !credit) throw new RangeError("此订单触发赊销规则，请填写应收到期日");
  const lineFields = items.length ? await loadSalesFields(transaction,companyId,"order_item",payload.itemFieldVersion) : null;
  const customer = await transaction.prepare(`SELECT c.id,c.customer_group_id,g.name AS group_name
    FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.id=? AND c.company_id=? AND c.status!='archived' AND g.status!='archived' FOR UPDATE OF c,g`)
    .bind(customerId, companyId).first<{ id: number; customer_group_id: number; group_name: string }>();
  if (!customer) throw new OrderCreateError("客户不存在或不属于当前公司", 404, "missing_customer");
  if (orgUnitId) {
    const unit = await transaction.prepare(`SELECT id FROM customer_org_units
      WHERE id=? AND company_id=? AND customer_group_id=? AND customer_id=? AND status!='archived' FOR UPDATE`)
      .bind(orgUnitId, companyId, customer.customer_group_id, customerId).first();
    if (!unit) throw new OrderCreateError("采购部门不存在、已归档或不属于所选采购主体", 409, "invalid_unit");
  }
  if (customerOrderNumber) {
    const duplicate = await transaction.prepare(`SELECT id,order_number FROM orders
      WHERE company_id=? AND customer_id=? AND customer_order_number=?
        AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=?`)
      .bind(companyId, customerId, customerOrderNumber, orgUnitId, orderDate, taxRate)
      .first<{ id: number; order_number: string }>();
    if (duplicate) throw new OrderCreateError(`相同客户订单号、部门、日期和税率的订单已入库：${duplicate.order_number}`, 409, "duplicate_order");
  }
  // Lock canonical products before creating the order. A product from another
  // company or an archived product must never be used as a stock identity.
  for (const item of items) {
    if (item.productId === null) continue;
    const product = await transaction.prepare(`SELECT id,code,name,specification,unit FROM products
      WHERE id=? AND company_id=? AND status='active' FOR SHARE`).bind(item.productId, companyId)
      .first<{ id: number; code: string; name: string; specification: string | null; unit: string | null }>();
    if (!product) throw new AuthError("所选商品不存在、已停用或不属于当前公司", 409, "invalid_product");
    if (source === "ai_assistant" && (item.productName !== product.name ||
        (item.productCode && item.productCode !== product.code) || (item.unit && item.unit !== product.unit)))
      throw new AuthError("商品资料已变化，请重新核对订单", 409, "order_product_changed");
    item.productCode = product.code; item.productName = product.name;
    item.specification = product.specification ?? ""; item.unit = product.unit ?? "";
  }
  const result = await transaction.prepare(`INSERT INTO orders (company_id,order_number,customer_group_id,customer_id,org_unit_id,customer_order_number,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status,custom_values,sales_field_rules)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'stored','pending','unpaid',?::jsonb,?::jsonb) RETURNING id,revision,amount_including_tax::text AS gross`).bind(companyId, orderNumber, customer.customer_group_id, customerId, orgUnitId, customerOrderNumber || null, orderDate, amountExcludingTax, taxAmount, amountIncludingTax, taxRate,orderFields.encrypted,orderFields.rules).first<{ id:number; revision:number; gross:string }>();
  if (!result) throw new Error("订单创建失败");
  await enforceOrderCredit(transaction, { companyId, customerId, actorId, amount: result.gross,
    channel: source === "ai_assistant" ? "ai" : "manual" }, result.id, actor.displayName);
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
    const billResult = await mutateSettlements(transaction, companyId, actor, {
      companyId, action:"create_bill", requestId:"credit_sale_" + result.id,
      sourceType:"sales_order", sourceId:Number(result.id), expectedSourceRevision:Number(result.revision),
      businessDate:orderDate, dueDate:payload.creditDueDate, amount:result.gross, notes:"赊销 · 开单确认应收"
    }) as Record<string,unknown>;
    const bill = billResult.bill as NonNullable<typeof receivable>;
    if (billResult.replayed || !bill?.id) throw new AuthError("应收确认冲突，请核对原始单据",409,"credit_conflict");
    receivable = {id:bill.id,billNumber:bill.billNumber,dueDate:bill.dueDate,amount:bill.amount};
  }
  await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, actor.id, actor.displayName, "create", "order", String(result.id), JSON.stringify({ ...(source ? { source, requestId: requestIdentity?.requestId } : {}), orderNumber, amountIncludingTax, receivableId:receivable?.id, itemCount: createdItems.length, companyId, customerGroupId: Number(customer.customer_group_id), customerId, orgUnitId })).run();
  const response = { ...(receivable ? { receivable } : {}), order: { id: Number(result.id), orderNumber, customerGroupId: Number(customer.customer_group_id), groupName: String(customer.group_name), customerId, orgUnitId, amountExcludingTax, amountIncludingTax, taxAmount, items: createdItems }, idempotencyProtected: requestIdentity !== null, replayed: false };
  if (requestIdentity) await recordOrderCreate(transaction, companyId, requestIdentity, Number(result.id), actor.id, response);
  return response;
}

function round(value: number) { return Math.round(value * 100) / 100; }
