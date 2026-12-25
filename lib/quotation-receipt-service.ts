import { createHash, randomBytes } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, type CompanyAuthContext } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, requiredText, safeAuditJson } from "./enterprise-api-security";
import { validateQuotationSnapshot } from "./quotation-output";
import { compareReceiptQuotes, conversionBlockedBy, receiptSnapshot, type CurrentReceipt, type Decision, type ReceiptDetail, type ReceiptEvent,
  type ReceiptSnapshot, type ReceiptState, type ReceiptSummary } from "./quotation-receipts";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Identity = { companyId: number; id: number; revision: number };
const bad = (message = "请求参数无效") => new AuthError(message, 400, "receipt_invalid");
const conflict = () => new AuthError("报价或回执已变化，请刷新后重试", 409, "receipt_conflict");
const missing = () => new AuthError("找不到该公司下的报价或版本", 404, "receipt_missing");
const unavailable = () => new AuthError("链接已失效或已回复，请联系报价方核实。", 410, "receipt_unavailable");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function receiptId(value: unknown, allowZero = false) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^(?:0|[1-9]\d{0,9})$/.test(String(value))
    || Number(value) > 2147483647 || (!allowZero && !Number(value))) throw bad();
  return Number(value);
}

function saved(value: unknown) {
  return typeof value === "string" ? JSON.parse(value) : value;
}
function checkedPublicSnapshot(raw: unknown, id: number, revision: number) {
  const value = saved(raw);
  const q = validateQuotationSnapshot({ ...value, id, status: "approved" }, id, revision);
  return receiptSnapshot(q, requiredText(value.seller, "报价方", 500), true);
}

const latestEvent = `LEFT JOIN LATERAL (SELECT id,kind,decision,expires_on FROM quotation_receipt_events
  WHERE company_id=q.company_id AND quotation_id=q.id AND revision=q.revision ORDER BY id DESC LIMIT 1) e ON true`;
const summaryQuery = `SELECT q.id, q.quote_number, q.revision, q.valid_until::text AS valid_until, q.status,
  q.created_by_user_id, c.name AS seller, v.snapshot_json->>'customerName' AS customer_name,
  e.id AS last_id, e.kind, e.decision, e.expires_on::text AS expires_on
  FROM sales_quotations q JOIN companies c ON c.id=q.company_id AND c.status='active'
  JOIN sales_quotation_versions v ON v.company_id=q.company_id AND v.quotation_id=q.id AND v.revision=q.revision
  ${latestEvent}`;

function state(row: Row, today: string): ReceiptState {
  if (["converted", "cancelled"].includes(String(row.status)) || String(row.valid_until) < today) return "invalid";
  if (row.status !== "approved") return "unavailable";
  if (row.decision) return row.decision as Decision;
  if (row.kind === "revoke") return "revoked";
  if (row.kind === "issue") return String(row.expires_on) < today ? "expired" : "issued";
  return "pending";
}
// The quotation dialog needs a verdict for one exact revision, not recipient
// names, free text, the saved document or any other version's decision.
export async function currentReceipt(db: Db, ref: Identity): Promise<CurrentReceipt> {
  const row = await db.prepare(`SELECT q.revision,q.status,q.valid_until::text AS valid_until,
    e.kind,e.decision,e.expires_on::text AS expires_on FROM sales_quotations q ${latestEvent}
    WHERE q.company_id=? AND q.id=?`).bind(ref.companyId, ref.id).first<Row>();
  if (!row) throw missing();
  if (Number(row.revision) !== ref.revision) throw conflict();
  return { revision: ref.revision, state: state(row, businessToday()), expiresOn: row.expires_on ? String(row.expires_on) : null };
}

// The caller already holds the same quotation row lock as link/reply writers.
// A new SELECT after that lock observes the latest committed reply.
export async function checkConversionReceipt(tx: Db, ref: Identity) {
  const current = await currentReceipt(tx, ref);
  const blocked = conversionBlockedBy(current.state);
  if (blocked) throw new AuthError(blocked, 409, "quotation_receipt_" + current.state);
}
function summary(row: Row, today: string): ReceiptSummary {
  return {
    id: Number(row.id), quoteNumber: String(row.quote_number), customerName: String(row.customer_name),
    revision: Number(row.revision), status: String(row.status), validUntil: String(row.valid_until),
    lastId: Number(row.last_id ?? 0), state: state(row, today), expiresOn: row.expires_on ? String(row.expires_on) : null,
  };
}
async function version(db: Db, { companyId, id, revision }: Identity) {
  const row = await db.prepare("SELECT snapshot_json FROM sales_quotation_versions WHERE company_id=? AND quotation_id=? AND revision=?")
    .bind(companyId, id, revision).first<Row>();
  if (!row) throw missing();
  return validateQuotationSnapshot(saved(row.snapshot_json), id, revision);
}

async function timeline(db: Db, companyId: number, id: number, before: number) {
  const rows = await db.prepare(`SELECT id,kind,revision,link_id,decision,actor_name,respondent,memo,created_at,expires_on::text AS expires_on
    FROM quotation_receipt_events WHERE company_id=? AND quotation_id=? AND (?=0 OR id<?) ORDER BY id DESC LIMIT 21`)
    .bind(companyId, id, before, before).all<Row>();
  const events = rows.results.slice(0, 20).map((e): ReceiptEvent => ({
    id: Number(e.id), kind: e.kind as ReceiptEvent["kind"], revision: Number(e.revision), linkId: e.link_id ? Number(e.link_id) : null,
    decision: e.decision as Decision | null, actor: String(e.actor_name), respondent: String(e.respondent),
    memo: String(e.memo), createdAt: new Date(String(e.created_at)).toISOString(), expiresOn: e.expires_on ? String(e.expires_on) : null,
  }));
  return { events, hasOlder: rows.results.length > events.length };
}

export async function readReceipts(db: Db, companyId: number, params: URLSearchParams) {
  const today = businessToday();
  if (params.has("statusRevision")) {
    return currentReceipt(db, { companyId, id: receiptId(params.get("id")), revision: receiptId(params.get("statusRevision")) });
  }
  if (!params.has("id")) {
    const search = optionalText(params.get("q"), "搜索词", 120);
    const pattern = "%" + search.replace(/[\\%_]/g, "\\$&") + "%";
    const page = Math.min(receiptId(params.get("page") ?? 1), 100000);
    const rows = await db.prepare(summaryQuery + ` WHERE q.company_id=?
      AND (?='' OR q.quote_number ILIKE ? OR (v.snapshot_json->>'customerName') ILIKE ?)
      ORDER BY (q.status='approved' AND q.valid_until>=?::date) DESC, q.updated_at DESC, q.id DESC LIMIT 21 OFFSET ?`)
      .bind(companyId, search, pattern, pattern, today, (page - 1) * 20).all<Row>();
    return { rows: rows.results.slice(0, 20).map(row => summary(row, today)), hasMore: rows.results.length > 20 };
  }
  const id = receiptId(params.get("id"));
  if (params.has("event")) {
    const row = await db.prepare(`SELECT revision,snapshot_json FROM quotation_receipt_events
      WHERE company_id=? AND quotation_id=? AND id=? AND snapshot_json IS NOT NULL`)
      .bind(companyId, id, receiptId(params.get("event"))).first<Row>();
    if (!row) throw missing();
    return { snapshot: checkedPublicSnapshot(row.snapshot_json, id, Number(row.revision)) };
  }
  if (params.has("before")) return timeline(db, companyId, id, receiptId(params.get("before")));
  if (params.has("from") || params.has("to")) {
    const from = receiptId(params.get("from")), to = receiptId(params.get("to"));
    if (from === to) throw bad("请选择两个不同版本");
    const a = await version(db, { companyId, id, revision: from });
    const b = await version(db, { companyId, id, revision: to });
    return { changes: compareReceiptQuotes(a, b) };
  }
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    const row = await tx.prepare(summaryQuery + " WHERE q.company_id=? AND q.id=?").bind(companyId, id).first<Row>();
    if (!row) throw missing();
    const current = summary(row, today);
    const quote = await version(tx, { companyId, id, revision: current.revision });
    const versions = await tx.prepare(`SELECT revision,action FROM sales_quotation_versions
      WHERE company_id=? AND quotation_id=? ORDER BY revision DESC LIMIT 100`).bind(companyId, id).all<Row>();
    const deadline = businessToday(new Date(Date.now() + 29 * 86400000));
    const result: ReceiptDetail = {
      ...current, ownerId: Number(row.created_by_user_id), today, deadline: current.validUntil < deadline ? current.validUntil : deadline,
      snapshot: receiptSnapshot(quote, String(row.seller), true),
      versions: versions.results.map(item => ({ revision: Number(item.revision), action: String(item.action) })),
      ...await timeline(tx, companyId, id, 0),
    };
    return result;
  });
}

// All writers take company and quotation locks in the original quotation service's order.
// Read the latest event only AFTER waiting on those locks (READ COMMITTED).
async function lockCurrent(db: Db, ref: Identity) {
  const company = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(ref.companyId).first();
  if (!company) return null;
  const quote = await db.prepare("SELECT revision FROM sales_quotations WHERE company_id=? AND id=? FOR UPDATE")
    .bind(ref.companyId, ref.id).first<Row>();
  if (!quote || Number(quote.revision) !== ref.revision) return null;
  return db.prepare(summaryQuery + " WHERE q.company_id=? AND q.id=?").bind(ref.companyId, ref.id).first<Row>();
}

type Reply = { decision: Decision; respondent: string; memo: string };
function reply(body: Row, offline: boolean): Reply {
  const decision = enumValue(body.decision, ["accept", "decline", "revise"] as const, "回执选择");
  const respondent = requiredText(body.respondent, "回复人", 80);
  const memo = offline || decision === "revise" ? requiredText(body.memo, offline ? "回执来源及说明" : "修改要求", 500)
    : optionalText(body.memo, "回复说明", 500);
  if (/[\u0000-\u001f\u007f]/.test(respondent) || memo.includes("\0")) throw bad("回复中有无效字符");
  return { respondent, decision, memo };
}

type EventInput = {
  kind: ReceiptEvent["kind"]; actor: { id: number; displayName: string } | null;
  snapshot?: ReceiptSnapshot; linkId?: number; expiresOn?: string; tokenHash?: string; reply?: Reply; reason?: string;
};
async function recordEvent(db: Db, ref: Identity, input: EventInput) {
  const actor = input.actor?.displayName ?? "外部链接持有人（身份未核验）";
  const actorId = input.actor?.id ?? null;
  const created = await db.prepare(`INSERT INTO quotation_receipt_events(company_id,quotation_id,revision,
    kind,actor_user_id,actor_name,expires_on,token_hash,link_id,decision,respondent,memo,snapshot_json)
    VALUES (?,?,?,?,?,?,?::date,?,?,?,?,?,?::jsonb) RETURNING id,created_at`)
    .bind(ref.companyId, ref.id, ref.revision, input.kind, actorId, actor, input.expiresOn ?? null, input.tokenHash ?? null,
      input.linkId ?? null, input.reply?.decision ?? null, input.reply?.respondent ?? "", input.reply?.memo ?? input.reason ?? "",
      input.snapshot ? JSON.stringify(input.snapshot) : null).first<Row>();
  if (!created) throw conflict();
  const eventId = Number(created.id);
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,'sales_quotation',?,?)`)
    .bind(ref.companyId, actorId, actor, "receipt_" + input.kind, String(ref.id), safeAuditJson({
      eventId, revision: ref.revision, linkId: input.linkId, decision: input.reply?.decision, expiresOn: input.expiresOn,
    })).run();
  return { eventId, createdAt: new Date(String(created.created_at)).toISOString() };
}

export async function changeReceipt(db: Db, auth: CompanyAuthContext, body: Row) {
  const ref = { companyId: receiptId(body.companyId), id: receiptId(body.id), revision: receiptId(body.revision) };
  const lastId = receiptId(body.lastId, true);
  const kind = enumValue(body.action, ["issue", "revoke", "offline"] as const, "回签操作");
  assertOnlyKeys(body, ["companyId", "id", "revision", "lastId", "action",
    ...(kind === "issue" ? ["expiresOn", "shareNotes"] : kind === "offline" ? ["shareNotes", "decision", "respondent", "memo"] : ["reason"])]);
  if (auth.membership.companyId !== ref.companyId || !auth.permissions.includes("quotations.read")
    || !auth.permissions.includes("orders.read") || !auth.permissions.includes("orders.write")
    || (kind === "issue" && !auth.permissions.includes("reports.export"))) {
    throw new AuthError("当前账号没有此回签操作权限", 403, "receipt_permission");
  }
  return db.transaction(async tx => {
    const row = await lockCurrent(tx, ref);
    if (!row || Number(row.last_id ?? 0) !== lastId) throw conflict();
    if (Number(row.created_by_user_id) !== auth.user.id && !auth.permissions.includes("records.correct")) {
      throw new AuthError("只有制单人或管理员能操作回签", 403, "receipt_owner");
    }
    const now = new Date(), today = businessToday(now), current = state(row, today);
    const actor = auth.user;
    if (kind === "revoke") {
      if (current !== "issued") throw conflict();
      return recordEvent(tx, ref, { kind, actor, linkId: lastId, reason: requiredText(body.reason, "撤销原因", 500) });
    }
    if (!["pending", "revoked", "expired"].includes(current)) throw conflict();
    if (typeof body.shareNotes !== "boolean") throw bad();
    const q = await version(tx, ref);
    if (q.status !== "approved" || q.validUntil !== row.valid_until) throw conflict();
    const snapshot = receiptSnapshot(q, String(row.seller), body.shareNotes);
    if (kind === "offline") return recordEvent(tx, ref, { kind, actor, snapshot, reply: reply(body, true) });
    const expiresOn = body.expiresOn;
    if (!isStrictCalendarDate(expiresOn) || expiresOn < today || expiresOn > q.validUntil
      || expiresOn > businessToday(new Date(now.getTime() + 29 * 86400000))) throw bad("截止日期须在今天起 30 天内，且不能超过报价有效期");
    const token = randomBytes(32).toString("base64url");
    const result = await recordEvent(tx, ref, { kind, actor, snapshot, expiresOn, tokenHash: digest(token) });
    return { ...result, token };
  });
}

export async function externalReceipt(db: Db, body: Row) {
  const action = enumValue(body.action, ["view", "respond"] as const, "操作");
  assertOnlyKeys(body, action === "view" ? ["action", "token"] : ["action", "token", "respondent", "decision", "memo"]);
  const token = body.token;
  if (typeof token !== "string" || !/^[\w-]{43}$/.test(token)) throw unavailable();
  const response = action === "respond" ? reply(body, false) : null;
  return db.transaction(async tx => {
    const link = await tx.prepare(`SELECT id, company_id, quotation_id, revision, snapshot_json
      FROM quotation_receipt_events WHERE kind='issue' AND token_hash=?`).bind(digest(token)).first<Row>();
    if (!link) throw unavailable();
    const ref = { companyId: Number(link.company_id), id: Number(link.quotation_id), revision: Number(link.revision) };
    const row = await lockCurrent(tx, ref);
    if (!row || Number(row.last_id) !== Number(link.id) || state(row, businessToday()) !== "issued") throw unavailable();
    const snapshot = checkedPublicSnapshot(link.snapshot_json, ref.id, ref.revision);
    if (snapshot.validUntil !== row.valid_until || snapshot.quoteNumber !== row.quote_number) throw unavailable();
    if (!response) return { snapshot, expiresOn: String(row.expires_on) };
    const event = await recordEvent(tx, ref, { kind: "online", actor: null, linkId: Number(link.id), snapshot, reply: response });
    return { confirmed: true, createdAt: event.createdAt };
  });
}
