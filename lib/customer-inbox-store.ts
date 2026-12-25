import { createHash, randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, permissionsForRole } from "./auth";
import { businessToday } from "./business-date";
import { mutateCrm } from "./crm-service";
import { validateEmailAddress } from "./email-service";

type Source = { companyId: number; revision: number; uidValidity: string; username: string; uid: number; actorId: number };
type Message = {
  from: string; subject: string; text: string; messageId: string;
  receivedAt: string; attachments: number; truncated: boolean;
};
type Scope = { companyId: number; userId: number; admin: boolean };
type Stored = { status: "stored" | "queued" | "skipped" | "duplicate"; id?: number };
type InboxRow = {
  id: number; customer_id: number; customer: string; code: string; contact: string; from_email: string;
  subject: string; body_text: string; received_at: Date | string; attachments: number;
  truncated: number; is_read: boolean; summary: string;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const pageSize = 20;

// PostgreSQL counts Unicode characters, not UTF-16 code units. Never cut a surrogate pair.
function clip(value: string, max: number) {
  return value.length <= max ? value : Array.from(value.slice(0, max * 2)).slice(0, max).join("");
}

export async function storeIncoming(db: PostgresDatabase, source: Source, message: Message): Promise<Stored> {
  const { companyId, revision, uidValidity, username, uid, actorId } = source;
  const from = message.from.trim();
  const when = new Date(message.receivedAt);
  // The IMAP reader rejects reports, malformed MIME and automatic headers.
  // Keep the persistence boundary safe for other ingestion callers as well.
  if (/^(?:mailer-daemon|postmaster|no[._-]?reply|do[._-]?not[._-]?reply)@/i.test(from) ||
      /^(?:自动回复|自动答复|已读回执|送达回执|自动回执|auto(?:matic)?[ -]?repl(?:y|ies)|out of office|delivery status notification|undeliverable)(?:[：:\s(（]|$)/i.test(message.subject.trim()) ||
      !message.text.replaceAll("\0", "").trim() || /[\r\n\0]/.test(message.messageId + uidValidity) ||
      message.messageId.length > 500 || from.length > 254) return { status: "skipped" };
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 4294967295 || !uidValidity.trim() || uidValidity.length > 128 ||
      validateEmailAddress(from) || !Number.isSafeInteger(message.attachments) || message.attachments < 0 ||
      message.attachments > 2147483647 || !Number.isFinite(when.getTime()) || when.getUTCFullYear() < 1900 ||
      when.getUTCFullYear() > 9998) return { status: "skipped" };
  const occurredDate = businessToday(when);
  if (occurredDate > businessToday()) return { status: "skipped" };

  return db.transaction<Stored>(async tx => {
    // Same lock order as mutateCrm. Contact creation/reassignment cannot race the
    // uniqueness test, and a second worker sees the first committed receipt.
    const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
    if (!company) return { status: "skipped" };
    const config = await tx.prepare(`SELECT cfg.host,cm.role,u.display_name FROM company_inbox_configs cfg
      JOIN company_members cm ON cm.company_id=cfg.company_id AND cm.user_id=cfg.updated_by_user_id
      JOIN users u ON u.id=cm.user_id
      WHERE cfg.company_id=? AND cfg.enabled=1 AND cfg.revision=? AND cfg.uid_validity=? AND cfg.username=?
        AND cfg.updated_by_user_id=? AND cm.status='active' AND cm.role IN ('owner','admin') AND u.status='active'
      FOR SHARE OF cfg,cm,u`)
      .bind(companyId, revision, uidValidity, username, actorId).first<{ host: string; role: "owner" | "admin"; display_name: string }>();
    if (!config) return { status: "skipped" };
    const permissions = permissionsForRole(config.role);
    if (!permissions.includes("services.write") || !permissions.includes("customers.write") || !permissions.includes("crm.read")) {
      return { status: "skipped" };
    }

    // IMAP UID is scoped to a mailbox and UIDVALIDITY. Message-ID survives a
    // mailbox reset. Missing IDs must not collapse distinct messages into one.
    const mailbox = digest(JSON.stringify([config.host.toLowerCase(), username]));
    const messageId = message.messageId.trim().replace(/^<([^<>]+)>$/, "$1").trim();
    const messageHash = messageId ? digest(messageId) : null;
    const identity = [companyId, mailbox, uidValidity, uid, messageHash];
    const duplicate = await tx.prepare(`SELECT id FROM customer_inbox_messages WHERE company_id=?
      AND ((mailbox_hash=? AND uid_validity=? AND uid=?) OR message_id_hash=?)
      UNION ALL SELECT id FROM crm_inbox_pending WHERE company_id=?
      AND ((mailbox_hash=? AND uid_validity=? AND uid=?) OR message_id_hash=?) LIMIT 1`)
      .bind(...identity, ...identity).first();
    if (duplicate) return { status: "duplicate" };
    const cleanText = message.text.replaceAll("\0", "");
    const body = clip(cleanText, 12000);
    const subject = clip(message.subject.replace(/[\r\n\0]/g, " "), 500);
    const truncated = message.truncated || body.length !== cleanText.length || subject.length !== message.subject.length;
    const queue = async (cause: "unknown" | "multiple" | "inactive"): Promise<Stored> => {
      const queued = await tx.prepare(`INSERT INTO crm_inbox_pending
        (company_id,mailbox_hash,uid_validity,uid,message_id_hash,from_email,subject,body_text,received_at,attachments,truncated,cause)
        VALUES (?,?,?,?,?,?,?,?,?::timestamptz,?,?,?) RETURNING id`)
        .bind(companyId, mailbox, uidValidity, uid, messageHash, from, subject, body, when.toISOString(),
          message.attachments, truncated ? 1 : 0, cause).first<{ id: number }>();
      if (!queued) throw new Error("pending_inbox_insert_failed");
      await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id)
        VALUES (?,?,?,'inbox_queue','crm_inbox_pending',?)`)
        .bind(companyId, actorId, config.display_name, String(queued.id)).run();
      // No CRM activity, recipient assignment or AI summary until a human verifies this message.
      return { status: "queued" };
    };

    // Count candidates before checking their owners. A second active contact
    // with a disabled owner still makes the sender ambiguous.
    const contacts = await tx.prepare(`SELECT ct.id,ct.customer_id,ct.owner_user_id FROM crm_contacts ct
      JOIN customers c ON c.company_id=ct.company_id AND c.id=ct.customer_id
      WHERE ct.company_id=? AND ct.status='active' AND ct.email<>'' AND lower(btrim(ct.email))=lower(?)
        AND c.status<>'archived' LIMIT 2 FOR SHARE OF ct,c`)
      .bind(companyId, from).all<{ id: number; customer_id: number; owner_user_id: number }>();
    if (contacts.results.length !== 1) return queue(contacts.results.length ? "multiple" : "unknown");
    const { id: contactId, customer_id: customerId, owner_user_id: ownerUserId } = contacts.results[0];
    const owner = await tx.prepare(`SELECT cm.user_id FROM company_members cm JOIN users u ON u.id=cm.user_id
      WHERE cm.company_id=? AND cm.user_id=? AND cm.status='active' AND u.status='active' FOR SHARE OF cm,u`)
      .bind(companyId, ownerUserId).first();
    if (!owner) return queue("inactive");

    // Only fixed text is ever copied to CRM versions, mutation receipts and
    // activity history. Receiving a message does not prove the sender's identity.
    const activity = await mutateCrm(tx, companyId, {
      id: actorId, displayName: config.display_name, canCorrect: permissions.includes("records.correct"), canReadOrders: false,
    }, {
      companyId, entity: "activity", action: "create", requestId: "inbox-" + randomUUID(), kind: "email",
      customerId, contactId, ownerUserId, occurredDate, subject: "收到客户来信，详情见客户来信",
      content: "入站来信，未核实发件人身份", reason: "自动登记客户来信",
    });
    const saved = await tx.prepare(`INSERT INTO customer_inbox_messages
      (company_id,customer_id,contact_id,activity_id,mailbox_hash,uid_validity,uid,message_id_hash,
       from_email,subject,body_text,received_at,attachments,truncated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?::timestamptz,?,?) RETURNING id`)
      .bind(companyId, customerId, contactId, activity.record.id, mailbox, uidValidity, uid, messageHash,
        from, subject, body, when.toISOString(), message.attachments, truncated ? 1 : 0).first<{ id: number }>();
    if (!saved) throw new Error("customer_inbox_insert_failed");
    return { status: "stored", id: Number(saved.id) };
  });
}

// All reads (including badges and mark-read) use the current contact, never
// the historical activity owner. Company membership is checked again on access.
function visible(scope: Scope, unfilteredCount = false) {
  const admin = scope.admin === true;
  // Composite, non-null foreign keys guarantee one contact and customer per
  // message. Only unsearched admin counts need neither record nor its status.
  const contacts = admin && unfilteredCount ? "" : `
    JOIN crm_contacts ct ON ct.company_id=m.company_id AND ct.id=m.contact_id AND ct.customer_id=m.customer_id
    JOIN customers c ON c.company_id=m.company_id AND c.id=m.customer_id`;
  const sql = `FROM customer_inbox_messages m${contacts}
    JOIN company_members cm ON cm.company_id=m.company_id AND cm.user_id=? AND cm.status='active'
    JOIN users u ON u.id=cm.user_id AND u.status='active'
    JOIN companies co ON co.id=m.company_id AND co.status='active'
    WHERE m.company_id=? AND ${admin ? "cm.role IN ('owner','admin')" :
      "ct.owner_user_id=cm.user_id AND ct.status='active' AND c.status<>'archived'"}`;
  return { sql, args: [scope.userId, scope.companyId] };
}

export async function countIncomingUnread(db: PostgresDatabase, scope: Scope): Promise<number> {
  const { sql, args } = visible(scope, true);
  const count = await db.prepare("SELECT count(*) AS n " + sql + " AND m.read_at IS NULL")
    .bind(...args).first<{ n: number | string }>();
  return Number(count?.n ?? 0);
}

export async function listIncoming(db: PostgresDatabase, scope: Scope, params: { q: string; page: number; unread: boolean }) {
  const { sql, args } = visible(scope);
  const q = params.q.trim();
  const page = Number.isSafeInteger(params.page) && params.page > 0 ? params.page : 1;
  const readFilter = params.unread ? " AND m.read_at IS NULL" : "";
  const filter = sql + readFilter + (q
    ? ` AND (strpos(lower(c.name),lower(?))>0 OR strpos(lower(c.code),lower(?))>0
      OR strpos(lower(ct.name),lower(?))>0 OR strpos(lower(m.subject),lower(?))>0)` : "");
  const bindings = q ? [...args, q, q, q, q] : args;
  const countFilter = q ? filter : visible(scope, true).sql + readFilter;
  const [count, rows, unreadCount] = await Promise.all([
    db.prepare("SELECT count(*) AS n " + countFilter).bind(...bindings).first<{ n: number | string }>(),
    db.prepare(`SELECT m.id,m.customer_id,c.name AS customer,c.code,ct.name AS contact,m.from_email,
      m.subject,m.body_text,m.received_at,m.attachments,m.truncated,m.read_at IS NOT NULL AS is_read,m.summary
      ${filter} ORDER BY m.received_at DESC,m.id DESC LIMIT ? OFFSET ?`)
      .bind(...bindings, pageSize, (page - 1) * pageSize).all<InboxRow>(),
    countIncomingUnread(db, scope),
  ]);
  const items = rows.results.map(row => ({
    id: Number(row.id), customerId: Number(row.customer_id), customer: row.customer, code: row.code,
    contact: row.contact, from: row.from_email, subject: row.subject, text: row.body_text,
    receivedAt: new Date(row.received_at).toISOString(), attachments: Number(row.attachments),
    truncated: Number(row.truncated) === 1, read: row.is_read, summary: row.summary,
  }));
  return { items, total: Number(count?.n ?? 0), unreadCount };
}

export async function markIncomingRead(db: PostgresDatabase, scope: Scope, id: number) {
  const { sql, args } = visible(scope);
  return db.transaction(async tx => {
    const row = await tx.prepare(`SELECT m.read_at,u.display_name ${sql} AND m.id=?
        FOR UPDATE OF m FOR SHARE OF ct,c,cm,u,co`)
      .bind(...args, id).first<{ read_at: string | null; display_name: string }>();
    if (!row) throw new AuthError("客户来信不存在或无权查看", 404, "customer_inbox_not_found");
    if (row.read_at === null) {
      await tx.prepare("UPDATE customer_inbox_messages SET read_at=now(),read_by_user_id=? WHERE company_id=? AND id=?")
        .bind(scope.userId, scope.companyId, id).run();
      await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id)
        VALUES (?,?,?,'customer_inbox_read','customer_inbox_message',?)`)
        .bind(scope.companyId, scope.userId, row.display_name, String(id)).run();
    }
    return { ok: true };
  });
}
