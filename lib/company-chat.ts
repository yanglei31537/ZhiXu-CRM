import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, isCompanyRole, type AuthContext } from "./auth";
import { batchSecretReader, encryptSecret } from "./secrets";
import { prepareChatFile, insertChatFile, fileInfoForMessages } from "./chat-file-store";
import type { ChatCommand, ChatQuery } from "./company-chat-input";

type MessageRow = {
  id: number; sender_id: number; recipient_id: number; client_id: string;
  body_encrypted: string; created_at: string; read_at: string | null; reply_to_id: number | null;
};
type Reply = { id: number; senderId: number; text: string };
type ContactRow = {
  user_id: number; display_name: string; username: string; active: boolean;
  unread: number; body_encrypted: string | null; created_at: string | null;
};

export function checkChatAccount(request: Request, auth: AuthContext) {
  if (auth.user.mustChangePassword) throw new AuthError("首次登录必须先修改密码", 403, "password_change_required");
  // A tab can outlive a sign-out and a different employee's subsequent sign-in.
  if (request.headers.get("X-Zhixu-Account") !== String(auth.user.id)) {
    throw new AuthError("当前账号已变化，请刷新页面后再使用私聊", 409, "account_changed");
  }
}

export async function requireChatMember(tx: PostgresDatabase, auth: AuthContext, companyId: number) {
  const actor = await tx.prepare(`SELECT m.role FROM company_members m
    JOIN companies c ON c.id=m.company_id JOIN users u ON u.id=m.user_id
    JOIN sessions s ON s.user_id=u.id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active'
      AND u.status='active' AND u.must_change_password=0
      AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    FOR SHARE OF m,c,u,s`)
    .bind(companyId, auth.user.id, auth.session.tokenHash).first<{ role: string }>();
  if (!actor || !isCompanyRole(actor.role)) {
    throw new AuthError("当前登录或公司成员资格已失效", 403, "company_access_denied");
  }
}

async function requirePeer(tx: PostgresDatabase, companyId: number, me: number, peerId: number, sending: boolean) {
  if (me === peerId) throw new AuthError("请选择另一位公司成员", 400, "chat_self");
  const peer = await tx.prepare(`SELECT m.role,(m.status='active' AND u.status='active') AS active
    FROM company_members m JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.user_id=? FOR SHARE OF m,u`)
    .bind(companyId, peerId).first<{ role: string; active: boolean }>();
  if (!peer || !isCompanyRole(peer.role)) throw new AuthError("找不到该公司成员", 404, "chat_peer_missing");
  if (sending && !peer.active) throw new AuthError("对方已停用，历史消息仍可查看", 409, "chat_peer_inactive");
}

async function contacts(tx: PostgresDatabase, companyId: number, me: number) {
  // Use two indexed lookups per member, not a scan of every historical message.
  const { results } = await tx.prepare(`SELECT m.user_id,u.display_name,u.username,
      (m.status='active' AND u.status='active') AS active,
      COALESCE(n.unread,0) AS unread,recent.body_encrypted,recent.created_at
    FROM company_members m JOIN users u ON u.id=m.user_id
    LEFT JOIN (
      SELECT sender_id,count(*) AS unread FROM company_chat_messages
      WHERE company_id=? AND recipient_id=? AND read_at IS NULL GROUP BY sender_id
    ) n ON n.sender_id=m.user_id
    LEFT JOIN LATERAL (
      (SELECT id,body_encrypted,created_at FROM company_chat_messages
        WHERE company_id=m.company_id AND sender_id=? AND recipient_id=m.user_id ORDER BY id DESC LIMIT 1)
      UNION ALL
      (SELECT id,body_encrypted,created_at FROM company_chat_messages
        WHERE company_id=m.company_id AND sender_id=m.user_id AND recipient_id=? ORDER BY id DESC LIMIT 1)
      ORDER BY id DESC LIMIT 1
    ) recent ON true
    WHERE m.company_id=? AND m.user_id<>? AND ((m.status='active' AND u.status='active') OR recent.id IS NOT NULL)
    ORDER BY recent.created_at DESC NULLS LAST,recent.id DESC,u.display_name,m.user_id`)
    .bind(companyId, me, me, me, companyId, me).all<ContactRow>();
  const decrypt = results.some(row => row.body_encrypted) ? await batchSecretReader() : null;
  const list = await Promise.all(results.map(async row => {
    const text = row.body_encrypted && decrypt ? await decrypt(row.body_encrypted) : "";
    return { id: row.user_id, name: row.display_name, username: row.username, active: row.active,
      unread: Number(row.unread), preview: Array.from(text.replace(/\s+/g, " ")).slice(0, 80).join(""),
      at: row.created_at ? new Date(row.created_at).toISOString() : null };
  }));
  return { me, unread: list.reduce((total, row) => total + row.unread, 0), contacts: list };
}

async function loadReplies(tx: PostgresDatabase, companyId: number, me: number, peerId: number, ids: number[]) {
  const replies = new Map<number, Reply>();
  if (!ids.length) return replies;
  // Scope the lookup itself to both participants. An ID alone confers no access.
  const { results } = await tx.prepare(`SELECT id,sender_id,body_encrypted FROM company_chat_messages
    WHERE company_id=? AND id IN (${ids.map(() => "?").join(",")})
      AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))`)
    .bind(companyId, ...ids, me, peerId, peerId, me).all<Pick<MessageRow, "id" | "sender_id" | "body_encrypted">>();
  if (!results.length) return replies;
  const decrypt = await batchSecretReader();
  for (const row of results) {
    const original = await decrypt(row.body_encrypted);
    const text = Array.from(original.replace(/\s+/g, " ")).slice(0, 120).join("");
    replies.set(row.id, { id: row.id, senderId: row.sender_id, text });
  }
  return replies;
}

async function present(tx: PostgresDatabase, companyId: number, me: number, peerId: number, rows: MessageRow[],
  checkedReplies?: Map<number, Reply>) {
  if (!rows.length) return [];
  const replies = checkedReplies ?? await loadReplies(tx, companyId, me, peerId,
    [...new Set(rows.flatMap(row => row.reply_to_id == null ? [] : [row.reply_to_id]))]);
  const files = await fileInfoForMessages(tx, companyId, rows.map(row => row.id));
  const decrypt = await batchSecretReader();
  return Promise.all(rows.map(async row => {
    const file = files.get(row.id);
    const reply = row.reply_to_id == null ? undefined : replies.get(row.reply_to_id);
    return { id: row.id, senderId: row.sender_id, clientId: row.client_id,
      text: await decrypt(row.body_encrypted), at: new Date(row.created_at).toISOString(),
      readAt: row.sender_id === me && row.read_at ? new Date(row.read_at).toISOString() : null,
      ...(reply ? { reply } : {}),
      ...(file ? { file } : {}) };
  }));
}

const columns = "id,sender_id,recipient_id,client_id,body_encrypted,created_at,read_at,reply_to_id";
const pageSize = 50;

async function history(tx: PostgresDatabase, me: number, query: Extract<ChatQuery, { kind: "history" }>) {
  const { companyId, peerId, before, after } = query;
  const forward = after !== undefined;
  const direction = forward ? "ASC" : "DESC";
  const cursor = after ?? before;
  const bound = cursor === undefined ? "" : forward ? "AND id>?" : "AND id<?";
  const args = cursor === undefined ? [] : [cursor];
  const side = `(SELECT ${columns} FROM company_chat_messages
    WHERE company_id=? AND sender_id=? AND recipient_id=? ${bound}
    ORDER BY id ${direction} LIMIT ${pageSize + 1})`;
  const { results } = await tx.prepare(`${side} UNION ALL ${side} ORDER BY id ${direction} LIMIT ${pageSize + 1}`)
    .bind(companyId, me, peerId, ...args, companyId, peerId, me, ...args).all<MessageRow>();
  const page = results.slice(0, pageSize);
  // Reading an existing message creates no new ID. Return the last outgoing
  // receipt independently of the cursor, even when an after= poll is empty.
  const receipt = await tx.prepare(`SELECT id FROM company_chat_messages
    WHERE company_id=? AND sender_id=? AND recipient_id=? AND read_at IS NOT NULL
    ORDER BY id DESC LIMIT 1`).bind(companyId, me, peerId).first<{ id: number }>();
  return { messages: await present(tx, companyId, me, peerId, forward ? page : page.reverse()),
    hasMore: results.length > pageSize, peerReadThrough: receipt?.id ?? 0 };
}

async function markRead(tx: PostgresDatabase, me: number, command: Extract<ChatCommand, { kind: "read" }>) {
  const { companyId, peerId, readThrough } = command;
  const boundary = await tx.prepare(`SELECT id FROM company_chat_messages WHERE company_id=? AND id=?
    AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))`)
    .bind(companyId, readThrough, me, peerId, peerId, me).first();
  if (!boundary) throw new AuthError("已读位置不属于当前对话", 400, "chat_read_position");
  await tx.prepare(`UPDATE company_chat_messages SET read_at=clock_timestamp()
    WHERE company_id=? AND recipient_id=? AND sender_id=? AND read_at IS NULL AND id<=?`)
    .bind(companyId, me, peerId, readThrough).run();
  return { ok: true };
}

async function send(tx: PostgresDatabase, me: number, command: Extract<ChatCommand, { kind: "send" }>) {
  const { companyId, peerId, clientId, attachment, replyToId } = command;
  const replies = replyToId === undefined ? undefined : await loadReplies(tx, companyId, me, peerId, [replyToId]);
  if (replyToId !== undefined && !replies?.has(replyToId)) {
    throw new AuthError("在当前对话中找不到引用的消息", 400, "chat_reply_missing");
  }
  const file = attachment ? await prepareChatFile(attachment) : undefined;
  const text = command.text || (file ? "[文件] " + file.name : "");
  if (!text) throw new AuthError("请填写消息或选择附件", 400, "empty_chat_message");
  const encrypted = await encryptSecret(text);
  // Serial IDs can commit out of order. Lock both directions of this pair before
  // allocating an ID so after= and readThrough never skip a late commit.
  const pair = [companyId, Math.min(me, peerId), Math.max(me, peerId)].join(":");
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-company-chat'),hashtext(?))").bind(pair).run();
  const saved = await tx.prepare(`INSERT INTO company_chat_messages(company_id,sender_id,recipient_id,client_id,body_encrypted,reply_to_id)
    VALUES (?,?,?,?,?,?) ON CONFLICT (company_id,sender_id,client_id) DO NOTHING RETURNING ${columns}`)
    .bind(companyId, me, peerId, clientId, encrypted, replyToId ?? null).first<MessageRow>();
  if (saved && file) await insertChatFile(tx, companyId, saved.id, file);
  const row = saved ?? await tx.prepare(`SELECT ${columns} FROM company_chat_messages
    WHERE company_id=? AND sender_id=? AND client_id=? AND recipient_id=?`)
    .bind(companyId, me, clientId, peerId).first<MessageRow>();
  const conflict = () => new AuthError("该提交编号已用于另一条消息，请核对对话记录", 409, "chat_client_conflict");
  if (!row || (row.reply_to_id ?? null) !== (replyToId ?? null)) throw conflict();
  const [message] = await present(tx, companyId, me, peerId, [row], replies);
  if (message.text !== text || message.file?.hash !== file?.hash || message.file?.name !== file?.name) {
    throw conflict();
  }
  return { message };
}

export async function companyChat(db: PostgresDatabase, auth: AuthContext, input: ChatQuery | ChatCommand) {
  const me = auth.user.id, { companyId } = input;
  return db.transaction(async tx => {
    await requireChatMember(tx, auth, companyId);
    if (input.kind === "summary") {
      const row = await tx.prepare(`SELECT count(*) AS unread FROM company_chat_messages
        WHERE company_id=? AND recipient_id=? AND read_at IS NULL`).bind(companyId, me).first<{ unread: number }>();
      return { unread: Number(row?.unread ?? 0) };
    }
    if (input.kind === "contacts") return contacts(tx, companyId, me);
    await requirePeer(tx, companyId, me, input.peerId, input.kind === "send");
    if (input.kind === "history") return history(tx, me, input);
    if (input.kind === "read") return markRead(tx, me, input);
    return send(tx, me, input);
  });
}
