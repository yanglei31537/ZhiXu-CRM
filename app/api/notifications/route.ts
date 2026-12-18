import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";

type NotificationSection = "review" | "customers" | "orders" | "tax" | "system";
type NotificationTone = "red" | "amber" | "blue";
type NotificationItem = {
  id: string;
  kind: "review" | "customer" | "order" | "invoice" | "reconciliation";
  title: string;
  detail: string;
  createdAt: string;
  section: NotificationSection;
  tone: NotificationTone;
};

type Database = Awaited<ReturnType<typeof ensureDatabase>>;

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const notificationKeyPattern = /^[a-z][a-z0-9_-]*:[A-Za-z0-9._-]{1,120}$/;

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"));
    if (!companyId) return Response.json({ error: "公司编号无效" }, { status: 400, headers: noStoreHeaders });
    const auth = await requireCompanyPermission(request, companyId, "company.read");
    const db = await ensureDatabase();
    const collected = await collectNotifications(db, companyId, auth.permissions);
    const readKeys = await loadReadKeys(db, companyId, auth.user.id, collected.items.map(item => item.id));
    const allItems = collected.items.map(item => ({ ...item, read: readKeys.has(item.id) }));
    const unreadCount = allItems.filter(item => !item.read).length;
    const items = allItems
      .sort((left, right) => Number(left.read) - Number(right.read) || Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, 50);
    return Response.json({ notifications: items, unreadCount, hasMore: allItems.length > 50 }, { headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    let payload: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_payload");
      payload = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: "通知已读参数格式不正确" }, { status: 400, headers: noStoreHeaders });
    }
    const companyId = positiveInteger(payload.companyId);
    if (!companyId) return Response.json({ error: "公司编号无效" }, { status: 400, headers: noStoreHeaders });
    const auth = await requireCompanyPermission(request, companyId, "company.read");
    if (!Array.isArray(payload.keys) || payload.keys.length > 100) {
      return Response.json({ error: "通知编号列表无效" }, { status: 400, headers: noStoreHeaders });
    }
    const requestedKeys = [...new Set(payload.keys.map(value => String(value)).filter(value => notificationKeyPattern.test(value)))];
    if (requestedKeys.length !== payload.keys.length) {
      return Response.json({ error: "通知编号格式不正确" }, { status: 400, headers: noStoreHeaders });
    }
    if (requestedKeys.length === 0) return Response.json({ ok: true, readKeys: [] }, { headers: noStoreHeaders });

    const db = await ensureDatabase();
    const visible = await collectNotifications(db, companyId, auth.permissions);
    const allowedKeys = new Set(visible.items.map(item => item.id));
    const readKeys = requestedKeys.filter(key => allowedKeys.has(key));
    const staleKeys = requestedKeys.filter(key => !allowedKeys.has(key));
    if (readKeys.length > 0) await db.batch(readKeys.map(key => db.prepare(`INSERT INTO notification_receipts (company_id,user_id,notification_key,read_at)
        VALUES (?,?,?,CURRENT_TIMESTAMP)
        ON CONFLICT (company_id,user_id,notification_key) DO UPDATE SET read_at=CURRENT_TIMESTAMP`)
        .bind(companyId, auth.user.id, key)));
    return Response.json({ ok: true, readKeys, staleKeys }, { headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error);
  }
}

async function collectNotifications(db: Database, companyId: number, permissions: readonly string[]) {
  const items: NotificationItem[] = [];

  if (permissions.includes("reviews.approve")) {
    const result = await db.prepare(`SELECT r.id,r.risk_count,r.created_at,d.original_name,COALESCE(c.name,'未匹配客户') AS customer_name
      FROM review_tasks r
      JOIN source_documents d ON d.id=r.source_document_id AND d.company_id=r.company_id
      LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id
      WHERE r.company_id=? AND r.status='pending'
      ORDER BY r.created_at DESC,r.id DESC LIMIT 51`).bind(companyId).all<Record<string, unknown>>();
    for (const row of result.results) {
      const riskCount = Number(row.risk_count ?? 0);
      items.push({
        id: `review:${String(row.id)}`,
        kind: "review",
        title: `订单待审核：${String(row.original_name ?? "未命名文件")}`,
        detail: `${String(row.customer_name ?? "未匹配客户")} · ${riskCount > 0 ? `${riskCount} 个风险字段` : "等待人工确认"}`,
        createdAt: timestamp(row.created_at),
        section: "review",
        tone: riskCount > 0 ? "red" : "amber",
      });
    }
  }

  if (permissions.includes("records.correct")) {
    const result = await db.prepare(`SELECT id,name,updated_at FROM customers
      WHERE company_id=? AND status='needs_update'
      ORDER BY updated_at DESC,id DESC LIMIT 51`).bind(companyId).all<Record<string, unknown>>();
    for (const row of result.results) items.push({
      id: `customer:${Number(row.id)}-${eventVersion(row.updated_at)}`,
      kind: "customer",
      title: `客户资料待确认：${String(row.name ?? "未命名客户")}`,
      detail: "开票或税务资料存在待核对信息",
      createdAt: timestamp(row.updated_at),
      section: "customers",
      tone: "amber",
    });
  }

  if (permissions.includes("records.correct")) {
    const result = await db.prepare(`SELECT o.id,o.order_number,o.updated_at,c.name AS customer_name
      FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      WHERE o.company_id=? AND o.status='exception'
      ORDER BY o.updated_at DESC,o.id DESC LIMIT 51`).bind(companyId).all<Record<string, unknown>>();
    for (const row of result.results) items.push({
      id: `order:${Number(row.id)}-${eventVersion(row.updated_at)}`,
      kind: "order",
      title: `异常订单：${String(row.order_number ?? "未编号")}`,
      detail: `${String(row.customer_name ?? "未知客户")} · 请检查订单状态`,
      createdAt: timestamp(row.updated_at),
      section: "orders",
      tone: "red",
    });
  }

  if (permissions.includes("records.correct")) {
    const reconciliations = await db.prepare(`SELECT r.id,r.created_at,o.order_number FROM invoice_reconciliations r
      JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id
      WHERE r.company_id=? AND r.status='pending'
      ORDER BY r.created_at DESC,r.id DESC LIMIT 51`).bind(companyId).all<Record<string, unknown>>();
    for (const row of reconciliations.results) items.push({
      id: `reconciliation:${String(row.id)}`,
      kind: "reconciliation",
      title: `开票校正待对账：${String(row.order_number ?? "未编号订单")}`,
      detail: "已开票订单发生资料校正，请完成票单核对",
      createdAt: timestamp(row.created_at),
      section: "tax",
      tone: "red",
    });
  }

  if (permissions.includes("invoices.issue")) {
    const invoices = await db.prepare(`SELECT ir.id,ir.request_number,ir.requested_at,ir.buyer_name,o.order_number FROM invoice_requests ir
      JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
      WHERE ir.company_id=? AND ir.status='requested'
      ORDER BY ir.requested_at DESC,ir.id DESC LIMIT 51`).bind(companyId).all<Record<string, unknown>>();
    for (const row of invoices.results) items.push({
      id: `invoice:${Number(row.id)}`,
      kind: "invoice",
      title: `开票申请待处理：${String(row.request_number ?? row.order_number ?? "未编号")}`,
      detail: `${String(row.buyer_name ?? "未知购方")} · 等待财务处理`,
      createdAt: timestamp(row.requested_at),
      section: "tax",
      tone: "blue",
    });
  }

  return { items: items.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)) };
}

async function loadReadKeys(db: Database, companyId: number, userId: number, keys: string[]) {
  if (keys.length === 0) return new Set<string>();
  const placeholders = keys.map(() => "?").join(",");
  const result = await db.prepare(`SELECT notification_key FROM notification_receipts
    WHERE company_id=? AND user_id=? AND notification_key IN (${placeholders})`)
    .bind(companyId, userId, ...keys).all<Record<string, unknown>>();
  return new Set(result.results.map(row => String(row.notification_key)));
}

function positiveInteger(value: unknown) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function timestamp(value: unknown) {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function eventVersion(value: unknown) {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "0" : String(date.getTime());
}
