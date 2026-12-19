import { createId, ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { normalizeInvoiceItems, validateInvoiceItemTotals } from "../../../lib/invoice-providers";
import { decryptStoredBankAccount, encryptSecret } from "../../../lib/secrets";
import { cents, getInvoiceBalance } from "../../../lib/invoice-return-service";
import { assertLiveOrder } from "../../../lib/order-history-policy";
import { storeBusinessFields } from "../../../lib/business-fields";

const invoiceTypes = new Set(["vat_special", "vat_ordinary", "electronic_ordinary"]);
const invoiceStatuses = new Set(["requested", "issued", "rejected", "cancelled", "red_flushed"]);

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    const status = params.get("status")?.trim() ?? "";
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (status && !invoiceStatuses.has(status)) return Response.json({ error: "开票申请状态无效" }, { status: 400 });

    await requireCompanyPermission(request, companyId, "invoices.read");
    const db = await ensureDatabase();
    const baseSql = `SELECT ir.*,o.order_number,o.order_date,o.customer_id,c.name AS customer_name,c.code AS customer_code,
      d.status AS delivery_status,d.provider AS delivery_provider,d.provider_request_id,d.attempt_count,d.last_error_safe,d.last_synced_at,d.updated_at AS delivery_updated_at
      FROM invoice_requests ir
      JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN invoice_deliveries d ON d.invoice_request_id=ir.id AND d.company_id=ir.company_id
      WHERE ir.company_id=?`;
    const statement = status
      ? db.prepare(`${baseSql} AND ir.status=? ORDER BY ir.requested_at DESC,ir.id DESC`).bind(companyId, status)
      : db.prepare(`${baseSql} ORDER BY ir.requested_at DESC,ir.id DESC`).bind(companyId);
    const result = await statement.all<Record<string, unknown>>();
    return Response.json({ invoices: result.results.map(mapInvoice) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const companyId = Number(payload.companyId);
    const orderId = Number(payload.orderId);
    const invoiceType = String(payload.invoiceType ?? "vat_special").trim();
    const notes = String(payload.notes ?? "").trim().slice(0, 2000);
    const parsedItems = normalizeInvoiceItems(payload.invoiceItems);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (!Number.isInteger(orderId) || orderId <= 0) return Response.json({ error: "请选择待开票订单" }, { status: 400 });
    if (!invoiceTypes.has(invoiceType)) return Response.json({ error: "发票类型无效" }, { status: 400 });
    if (!parsedItems.items) return Response.json({ error: parsedItems.error }, { status: 422 });
    const invoiceItems = parsedItems.items;

    const auth = await requireCompanyPermission(request, companyId, "invoices.request");
    const requestedBy = auth.user.displayName;
    const db = await ensureDatabase();
    const createdRequest = await db.transaction(async transaction => {
    const order = await transaction.prepare(`SELECT o.id,o.company_id,o.order_number,o.status AS order_status,o.invoice_status,o.migration_mode,
      o.amount_including_tax,o.tax_amount,c.id AS customer_id,c.name AS customer_name,c.tax_number,c.status AS customer_status,
      c.contact_phone,p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted
      FROM orders o
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN customer_tax_profiles p ON p.id=(
        SELECT p2.id FROM customer_tax_profiles p2 WHERE p2.customer_id=c.id ORDER BY p2.version DESC,p2.id DESC LIMIT 1
      )
      WHERE o.id=? AND o.company_id=? FOR UPDATE OF o,c`).bind(orderId, companyId).first<Record<string, unknown>>();
    if (!order) throw requestError("订单不存在或不属于当前公司", 404);
    assertLiveOrder(order, "重新开票");
    if (!["stored", "completed"].includes(String(order.order_status))) throw requestError("仅已确认入账或已完成的订单可以申请开票，请先完成订单审核", 409);
    if (String(order.customer_status) === "archived") throw requestError("客户已归档，不能申请开票", 409);

    const duplicate = await transaction.prepare(`SELECT id,request_number,status FROM invoice_requests
      WHERE order_id=? AND company_id=? AND status IN ('requested','issued') ORDER BY id DESC LIMIT 1`).bind(orderId, companyId).first<Record<string, unknown>>();
    if (duplicate) {
      const message = String(duplicate.status) === "issued" ? "该订单已经开票" : "该订单已有处理中开票申请";
      throw requestError(message, 409);
    }
    if (String(order.invoice_status) !== "pending") throw requestError("该订单当前不是待开票状态", 409);

    const buyerName = String(order.customer_name ?? "").trim();
    const buyerTaxNumber = String(order.tax_number ?? "").trim().toUpperCase();
    const invoiceAddress = String(order.invoice_address ?? "").trim();
    const invoicePhone = String(order.invoice_phone ?? "").trim() || String(order.contact_phone ?? "").trim();
    const buyerBankName = String(order.bank_name ?? "").trim();
    const buyerBankAccount = await decryptStoredBankAccount(String(order.bank_account_encrypted ?? ""));
    const missing = [
      [buyerName, "购方名称"],
      [buyerTaxNumber, "购方税号"],
      [invoiceAddress, "开票地址"],
      [invoicePhone, "开票电话"],
      [buyerBankName, "开户行"],
      [buyerBankAccount, "银行账号"],
    ].filter(([value]) => !value).map(([, label]) => label);
    if (missing.length) throw requestError(`客户开票资料不完整：${missing.join("、")}`, 422);
    if (!/^[0-9A-Z]{15,20}$/.test(buyerTaxNumber)) throw requestError("客户统一社会信用代码格式不正确，请先完善客户档案", 422);
    const balance = await getInvoiceBalance(transaction, companyId, orderId);
    if (balance.amountIncludingTax === "0.00") throw requestError("该订单退货后无剩余开票金额", 409);
    if (invoiceItems.reduce((total, item) => total + cents(item.amountIncludingTax.toFixed(2)), BigInt(0)) !== cents(balance.amountIncludingTax)) {
      throw requestError(`明细含税金额必须等于退货后可开票金额 ${balance.amountIncludingTax}，不能使用原订单金额`, 422);
    }
    const itemTotalsError = validateInvoiceItemTotals(invoiceItems, Number(balance.amountIncludingTax), Number(balance.taxAmount));
    if (itemTotalsError) throw requestError(itemTotalsError, 422);

    const requestNumber = createId("INV");
    const buyerAddressPhone = `${invoiceAddress}；${invoicePhone}`;
    const encryptedBuyerBankAccount = await encryptSecret(buyerBankAccount);
      const [inserted] = await transaction.batch([
        transaction.prepare(`INSERT INTO invoice_requests (company_id,order_id,request_number,invoice_type,buyer_name,buyer_tax_number,buyer_address_phone,buyer_bank_name,buyer_bank_account,amount_including_tax,tax_amount,items_json,notes,status,requested_by)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'requested',?) RETURNING id`).bind(companyId, orderId, requestNumber, invoiceType, buyerName, buyerTaxNumber, buyerAddressPhone, buyerBankName, encryptedBuyerBankAccount, balance.amountIncludingTax, balance.taxAmount, JSON.stringify(invoiceItems), notes, requestedBy),
        transaction.prepare("UPDATE orders SET invoice_status='requested' WHERE id=? AND company_id=? AND invoice_status='pending' AND status IN ('stored','completed')").bind(orderId, companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, requestedBy, "create", "invoice_request", requestNumber, JSON.stringify({ orderId, orderNumber: order.order_number, invoiceType, balance })),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, requestedBy, "invoice_requested", "order", String(orderId), JSON.stringify({ requestNumber, invoiceType })),
      ]);
      const newInvoiceId = Number(inserted.results[0]?.id);
      if (!Number.isSafeInteger(newInvoiceId) || newInvoiceId < 1) throw requestError("未取得开票申请编号，请重新提交", 409);
      // Keep internal values separate from invoice items, audit records and provider snapshots.
      await storeBusinessFields(transaction, companyId, "invoice_request", newInvoiceId, payload.businessFields);
      return { requestNumber };
    });

    const requestNumber = createdRequest.requestNumber;
    const created = await db.prepare(`SELECT ir.*,o.order_number,o.order_date,o.customer_id,c.name AS customer_name,c.code AS customer_code,
      d.status AS delivery_status,d.provider AS delivery_provider,d.provider_request_id,d.attempt_count,d.last_error_safe,d.last_synced_at,d.updated_at AS delivery_updated_at
      FROM invoice_requests ir
      JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN invoice_deliveries d ON d.invoice_request_id=ir.id AND d.company_id=ir.company_id
      WHERE ir.request_number=? AND ir.company_id=?`).bind(requestNumber, companyId).first<Record<string, unknown>>();
    return Response.json({ invoice: created ? mapInvoice(created) : { requestNumber } }, { status: 201 });
  } catch (error) {
    if (isUniqueConstraintError(error)) return Response.json({ error: "该订单已有开票申请，请刷新后重试" }, { status: 409 });
    return jsonError(error);
  }
}

function mapInvoice(row: Record<string, unknown>) {
  const deliveryStatus = String(row.delivery_status ?? "");
  const deliveryUpdatedAt = String(row.delivery_updated_at ?? "");
  const canRetry = deliveryStatus === "failed" && String(row.status) === "requested";
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    requestNumber: String(row.request_number),
    orderId: Number(row.order_id),
    orderNumber: String(row.order_number),
    orderDate: String(row.order_date),
    customerId: Number(row.customer_id),
    customerCode: String(row.customer_code),
    customerName: String(row.buyer_name),
    buyerName: String(row.buyer_name),
    currentCustomerName: String(row.customer_name),
    invoiceType: String(row.invoice_type),
    amountIncludingTax: Number(row.amount_including_tax),
    taxAmount: Number(row.tax_amount),
    invoiceItems: safeInvoiceItems(row.items_json),
    notes: String(row.notes ?? ""),
    status: String(row.status),
    invoiceNumber: String(row.invoice_number ?? ""),
    requestedBy: String(row.requested_by),
    requestedAt: String(row.requested_at),
    issuedAt: String(row.issued_at ?? ""),
    delivery: row.delivery_status ? {
      status: deliveryStatus,
      provider: String(row.delivery_provider),
      providerRequestId: String(row.provider_request_id ?? ""),
      attemptCount: Number(row.attempt_count ?? 0),
      lastError: String(row.last_error_safe ?? ""),
      lastSyncedAt: String(row.last_synced_at ?? ""),
      updatedAt: deliveryUpdatedAt,
      canRetry,
    } : null,
  };
}

function safeInvoiceItems(value: unknown) {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function isUniqueConstraintError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/i.test(message);
}

function requestError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}
