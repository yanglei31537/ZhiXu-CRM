import type { ensureDatabase } from "../db/runtime";
import { AuthError } from "./auth";
import { purchaseRequestFingerprint } from "./purchasing-input";

type Db = Awaited<ReturnType<typeof ensureDatabase>>;

/** Older integrations may omit a key; the current interactive order form always supplies it. */
export function parseOrderCreateRequest(payload: Record<string, unknown>, actorId?: number) {
  if (!payload || Array.isArray(payload) || typeof payload !== "object") throw new AuthError("订单请求必须是一个对象", 400, "invalid_order_request");
  if (payload.requestId === undefined) return null;
  if (typeof payload.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(payload.requestId)) {
    throw new AuthError("订单请求编号无效，请重新打开新建订单窗口", 400, "invalid_order_request_id");
  }
  return { actorId, requestId: payload.requestId, requestHash: purchaseRequestFingerprint(payload) };
}

export async function replayOrderCreate(db: Db, companyId: number, identity: NonNullable<ReturnType<typeof parseOrderCreateRequest>>) {
  await db.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-order-create-v1'),?)").bind(companyId).run();
  const existing = await db.prepare("SELECT actor_user_id,request_hash,response_json FROM order_create_requests WHERE company_id=? AND request_id=?")
    .bind(companyId, identity.requestId).first<{ actor_user_id: number; request_hash: string; response_json: Record<string, unknown> }>();
  if (!existing) return null;
  if ((identity.actorId !== undefined && Number(existing.actor_user_id) !== identity.actorId) || existing.request_hash !== identity.requestHash) throw new AuthError("这次提交编号已用于另一份订单内容。请先确认原订单已入库，再关闭窗口重新新增；不要直接重复录入", 409, "order_request_conflict");
  return { ...existing.response_json, replayed: true };
}

export async function recordOrderCreate(db: Db, companyId: number, identity: NonNullable<ReturnType<typeof parseOrderCreateRequest>>, orderId: number, actorUserId: number, response: Record<string, unknown>) {
  await db.prepare("INSERT INTO order_create_requests(company_id,request_id,request_hash,order_id,actor_user_id,response_json) VALUES (?,?,?,?,?,?)")
    .bind(companyId, identity.requestId, identity.requestHash, orderId, actorUserId, JSON.stringify(response)).run();
}
