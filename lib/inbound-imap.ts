import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from "imapflow";
import PostalMime, { addressParser } from "postal-mime";
import { validateEmailAddress, validateResolvedSmtpTarget } from "./email-service";

type Connection = { host: string; username: string; password: string };
type Cursor = { uidValidity: string; lastUid: number };
type Message = {
  from: string; subject: string; text: string; messageId: string;
  receivedAt: string; attachments: number; truncated: boolean;
};
type Batch = Cursor & { items: { uid: number; message: Message | null }[] };

const maxUid = 0xffff_ffff;
const maxMessages = 20;
const maxMessageBytes = 10 * 1024 * 1024;
const maxBodyBytes = 128 * 1024;
const maxHeaderBytes = 32 * 1024;
const maxText = 12_000;
const headerFields = ["From", "Sender", "Message-ID", "Subject", "Auto-Submitted", "Return-Path", "X-Autoreply", "X-Autorespond"];
const parseOptions = { maxHeadersSize: maxHeaderBytes, maxPartCount: 4, maxNestingDepth: 3, forceRfc822Attachments: true };

// Only an unnamed, inline text part can become a BODY.PEEK request. Never
// descend into forwarded mail, attachments, reports or opaque containers.
function bodyPlan(root: MessageStructureObject) {
  const choices: { part: MessageStructureObject; key: string }[] = [];
  let attachments = 0, count = 0;
  function visit(part: MessageStructureObject, key: string, depth: number) {
    if (++count > 128 || depth > 12) throw new Error("invalid MIME tree");
    const type = part.type.toLowerCase();
    if (type === "multipart/report" || type === "message/disposition-notification" || type === "message/delivery-status") {
      throw new Error("report");
    }
    if ((part.disposition && part.disposition.toLowerCase() !== "inline") || part.dispositionParameters?.filename ||
        part.parameters?.name || type.startsWith("message/")) {
      attachments++;
    } else if (type.startsWith("multipart/")) {
      part.childNodes?.forEach((child, i) => visit(child, key ? `${key}.${i+1}` : String(i+1), depth+1));
    } else if ((type === "text/plain" || type === "text/html") && !part.childNodes?.length && part.size) {
      if (part.part && key && part.part !== key) throw new Error("invalid part");
      choices.push({ part, key: key || "text" });
    } else if (part.disposition !== "inline" && !type.startsWith("text/")) attachments++;
  }
  visit(root, "", 0);
  const chosen = choices.find(c => c.part.type.toLowerCase() === "text/plain") ?? choices[0];
  if (!chosen || !Number.isSafeInteger(chosen.part.size) || Number(chosen.part.size) < 1) return null;
  return { ...chosen, attachments };
}

function clipped(text: string, limit: number) {
  // Avoid splitting a UTF-16 surrogate pair in a saved subject or body.
  return text.slice(0, limit).replace(/[\ud800-\udbff]$/, "");
}

async function planMessage(meta: FetchMessageObject, receivedAt: string) {
  if (!meta.bodyStructure || !meta.headers?.length || meta.headers.length > maxHeaderBytes) return null;
  const plan = bodyPlan(meta.bodyStructure);
  if (!plan) return null;
  const mail = await PostalMime.parse(meta.headers, parseOptions);
  const fields = (key: string) => mail.headers.filter(h => h.key === key).map(h => h.value.trim());
  const authors = fields("from");
  // PostalMime's convenience field reports only the first From address.
  if (authors.length !== 1 || fields("message-id").length > 1 || fields("subject").length > 1) return null;
  const addresses = addressParser(authors[0]);
  const from = addresses[0]?.address?.toLowerCase();
  if (addresses.length !== 1 || !from || validateEmailAddress(from) || /^(?:mailer-daemon|postmaster)@/i.test(from)) return null;
  const sender = fields("sender").flatMap(value => addressParser(value));
  if (sender.length && (sender.length !== 1 || sender[0].address?.toLowerCase() !== from)) return null;
  if (fields("auto-submitted").some(value => !/^no(?:\s*;|$)/i.test(value)) ||
      fields("return-path").includes("<>") || fields("x-autoreply").length || fields("x-autorespond").length) return null;
  const subject = (mail.subject ?? "").replaceAll("\0", "").replace(/[\r\n]+/g, " ").trim() || "（无主题）";
  if (/^(?:自动回复|自动答复|已读回执|送达回执|自动回执|auto(?:matic)?[ -]?repl(?:y|ies)|out of office|delivery status notification|undeliverable)(?:[：:\s(（]|$)/i.test(subject)) return null;
  const messageId = mail.messageId?.trim() ?? "";
  if (messageId.length > 500 || /[\r\n]/.test(messageId) || messageId.includes("\0")) return null;
  return { ...plan, from, subject, messageId, receivedAt };
}

async function decodeBody(plan: NonNullable<Awaited<ReturnType<typeof planMessage>>>, bytes: Buffer): Promise<Message | null> {
  const { part, from, subject, messageId, receivedAt, attachments } = plan;
  if (!bytes.length || bytes.length > maxBodyBytes || bytes.length < Math.min(Number(part.size), maxBodyBytes)) return null;
  const charset = part.parameters?.charset || "utf-8";
  const encoding = part.encoding?.toLowerCase() || "7bit";
  if (!/^[a-z0-9._-]{1,64}$/i.test(charset) || !["7bit","8bit","binary","base64","quoted-printable"].includes(encoding)) return null;
  // Ask PostalMime to generate its plain-text representation for an HTML-only
  // part by including a blank text sibling. No browser, URL fetch or HTML sink.
  const boundary = randomUUID();
  const header = [
    `Content-Type: multipart/mixed; boundary="${boundary}"`, "",
    `--${boundary}`, "Content-Type: text/plain", "", " ",
    `--${boundary}`, `Content-Type: ${part.type.toLowerCase()}; charset="${charset}"`,
    `Content-Transfer-Encoding: ${encoding}`, "", "",
  ].join("\r\n");
  const data = Buffer.concat([Buffer.from(header), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const parsed = await PostalMime.parse(data, parseOptions);
  const text = (parsed.text ?? "").replaceAll("\0", "").replace(/\r\n?/g, "\n").trim();
  if (!text) return null;
  return {
    from, messageId, receivedAt, attachments, subject: clipped(subject, 200), text: clipped(text, maxText),
    truncated: text.length > maxText || subject.length > 200 || Number(part.size) > bytes.length,
  };
}

async function collect(client: ImapFlow, cursor: Cursor | null, check: () => void): Promise<Batch> {
  await client.connect();
  check();
  const box = await client.mailboxOpen("INBOX", { readOnly: true });
  check();
  if (box.readOnly === false || !box.uidValidity || !Number.isSafeInteger(box.uidNext) ||
      box.uidNext <= 0 || box.uidNext > maxUid + 1) throw new Error("invalid mailbox");
  const uidValidity = String(box.uidValidity);
  const high = box.uidNext - 1;
  if (!cursor || cursor.uidValidity !== uidValidity) return { uidValidity, lastUid: high, items: [] };
  if (cursor.lastUid >= high) return { uidValidity, lastUid: cursor.lastUid, items: [] };

  // A UID range ending in '*' can select an OLD message in an empty interval.
  // Search a finite window to handle sparse UIDs and cap the SEARCH reply.
  const end = Math.min(high, cursor.lastUid + 8192);
  const found = await client.search({ uid: `${cursor.lastUid+1}:${end}` }, { uid: true });
  check();
  if (!Array.isArray(found) || found.some(n => !Number.isSafeInteger(n) || n <= cursor.lastUid || n > end)) throw new Error("invalid UIDs");
  const ids = [...new Set(found)].sort((a,b) => a-b);
  const page = ids.slice(0, maxMessages);
  const lastUid = ids.length > maxMessages ? page[page.length-1] : end;
  const items: Batch["items"] = [];
  if (!page.length) return { uidValidity, lastUid, items };
  const sizes = await client.fetchAll(page, { uid: true, size: true, internalDate: true }, { uid: true });
  check();
  const dates = new Map<number,string>();
  for (const { uid, size, internalDate } of sizes) {
    if (!page.includes(uid) || !size || size < 1 || size > maxMessageBytes || !internalDate) continue;
    const date = new Date(internalDate);
    if (Number.isFinite(date.getTime())) dates.set(uid, date.toISOString());
  }
  const details = dates.size ? await client.fetchAll([...dates.keys()], {
    uid: true, bodyStructure: true, headers: [...headerFields],
  }, { uid: true }) : [];
  for (const uid of page) {
    check();
    const item = { uid, message: null as Message | null };
    items.push(item);
    const meta = details.find(row => row.uid === uid);
    const date = dates.get(uid);
    if (!meta || !date) continue;
    const plan = await planMessage(meta, date).catch(() => null);
    if (!plan) continue;
    check();
    // Fetch one partial BODY.PEEK only. Transport failures reject the batch
    // so the caller never moves the cursor beyond mail that needs a retry.
    const row = await client.fetchOne(String(uid), {
      uid: true, bodyParts: [{ key: plan.key, start: 0, maxLength: maxBodyBytes }],
    }, { uid: true });
    check();
    if (!row) continue;
    if (row.uid !== uid) throw new Error("unexpected UID");
    const bytes = row.bodyParts?.get(plan.key);
    if (bytes) item.message = await decodeBody(plan, bytes).catch(() => null);
  }
  check();
  return { uidValidity, lastUid, items };
}

export async function readInbox(connection: Connection, cursor: Cursor | null): Promise<Batch> {
  if (!connection.username?.trim() || !connection.password || /[\r\n]/.test(connection.username) ||
      connection.username.includes("\0") || connection.password.includes("\0")) throw new Error("请检查收件账号和授权码");
  if (cursor && (!Number.isSafeInteger(cursor.lastUid) || cursor.lastUid < 0 || cursor.lastUid > maxUid)) throw new Error("收件进度无效");
  const target = await validateResolvedSmtpTarget(connection.host, 5_000);
  if (!target.ok) throw new Error("收件服务器地址无效、受限或无法解析");
  const servername = isIP(target.host) ? undefined : target.host;
  const client = new ImapFlow({
    host: target.address, port: 993, secure: true, servername,
    tls: { servername, minVersion: "TLSv1.2", rejectUnauthorized: true },
    auth: { user: connection.username.trim(), pass: connection.password },
    logger: false, logRaw: false, emitLogs: false, disableAutoIdle: true, disableCompression: true, disableBinary: true,
    connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 10_000,
    maxLineLength: 96 * 1024, maxLiteralSize: maxBodyBytes, maxResponseSize: 192 * 1024, maxResponseTokens: 8192,
  });
  return new Promise<Batch>((resolve, reject) => {
    let stopped = false;
    const timer = setTimeout(() => finish(null, "收件超时，请稍后重试"), 40_000);
    function finish(result: Batch | null, failure = "收件中断，请检查 IMAP 服务、网络和授权码") {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      client.close();
      if (result) resolve(result);
      else reject(new Error(failure));
    }
    client.on("error", () => finish(null));
    client.once("close", () => finish(null));
    collect(client, cursor, () => { if (stopped) throw new Error("closed"); })
      .then(result => finish(result), () => finish(null));
  });
}
