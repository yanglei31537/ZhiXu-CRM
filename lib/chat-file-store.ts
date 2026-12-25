import { createHash } from "node:crypto";
import * as Y from "yjs";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { batchSecretReader, decryptSecret, encryptSecret } from "./secrets";
import { decodeUpload } from "./upload-bytes";

type Info = { name: string; hash: string; size: number; editable: boolean };
type Meta = Info & { bom: boolean; eol: string };
const textLimit = 256 * 1024;
const notEditable = () => new AuthError("这个文件可下载查看，不支持在线编辑。", 409, "chat_download_only");
const invalidUpdate = () => new AuthError("文档变更未保存，请核对本地内容后重新打开。", 400, "chat_invalid_update");
const tooLarge = () => new AuthError("文档超过在线编辑容量，请下载并拆分文件。", 413, "chat_text_limit");

function asText(bytes: Buffer, name: string) {
  if (!/\.(txt|md|csv|tsv)$/i.test(name) || bytes.length > textLimit || bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
}

export async function prepareChatFile(input: {name: string; data: string}) {
  const name = input.name.trim();
  if (!name || name.length > 180 || /[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]|\.$/u.test(name) || /[\uD800-\uDFFF]/u.test(name))
    throw new AuthError("请使用有效的文件名，最多 180 个字符。", 400, "chat_filename");
  const content = decodeUpload(input.data, 10 * 1024 * 1024);
  const text = asText(content, name);
  const hash = createHash("sha256").update(content).digest("hex");
  const metadata: Meta = {name, hash, size:content.length, editable:text !== null,
    bom:content.subarray(0,3).equals(Buffer.from([239,187,191])), eol:text?.match(/\r\n|\n|\r/)?.[0] ?? "\n"};
  let state = null;
  if (text !== null) {
    const doc = new Y.Doc();
    try {
      doc.getText("content").insert(0, text.replace(/\r\n?/g, "\n"));
      state = await encryptSecret(Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"));
    } finally { doc.destroy(); }
  }
  return {name, hash, metadata:await encryptSecret(JSON.stringify(metadata)), original:await encryptSecret(input.data), state};
}

export async function insertChatFile(tx: PostgresDatabase, companyId: number, messageId: number, file: Awaited<ReturnType<typeof prepareChatFile>>) {
  const row = await tx.prepare('INSERT INTO company_chat_files(company_id,message_id,editor_id,metadata_encrypted,original_encrypted,state_encrypted) '+
    'SELECT company_id,id,sender_id,?,?,? FROM company_chat_messages WHERE company_id=? AND id=? RETURNING message_id')
    .bind(file.metadata,file.original,file.state,companyId,messageId).first();
  if (!row) throw new Error("文件关联失败");
}

export async function fileInfoForMessages(tx: PostgresDatabase, companyId: number, ids: number[]) {
  const map = new Map<number, Info>();
  if (!ids.length) return map;
  // Only called with IDs already scoped to both participants by the message lookup.
  const rows = await tx.prepare('SELECT message_id,metadata_encrypted FROM company_chat_files WHERE company_id=? AND message_id IN ('+
    ids.map(()=>"?").join(",")+')').bind(companyId,...ids).all<{message_id:number;metadata_encrypted:string}>();
  if (rows.results.length) {
    const decrypt = await batchSecretReader();
    for (const row of rows.results) {
      const {name,hash,size,editable} = JSON.parse(await decrypt(row.metadata_encrypted)) as Meta;
      map.set(row.message_id, {name,hash,size,editable});
    }
  }
  return map;
}

type FileRow = {metadata_encrypted:string; original_encrypted:string|null; state_encrypted:string|null;
  revision:number; updated_at:string; author:string};
type Access = {companyId:number; messageId:number; userId:number; name:string;
  download:boolean; original:boolean; since:number; update?:Buffer};

function downloadFile(name:string, bytes:Buffer) {
  return new Response(new Uint8Array(bytes), {headers:{
    "Content-Type":"application/octet-stream", "X-Content-Type-Options":"nosniff",
    "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16)),
    "Content-Security-Policy":"default-src 'none'; sandbox"
  }});
}

// The row lock serializes persisted merges, not the users' editing sessions.
// The original stays immutable, including on send retries after someone has edited the shared file.
export async function accessChatFile(tx:PostgresDatabase, args:Access) {
  const {companyId,messageId,userId,update,download,original,since} = args;
  const fields = download ? 'f.original_encrypted' : 'NULL AS original_encrypted';
  const row = await tx.prepare('SELECT f.revision,f.updated_at,u.display_name AS author,f.metadata_encrypted,'+fields+
    ',CASE WHEN f.revision=? THEN NULL ELSE f.state_encrypted END AS state_encrypted '+
    'FROM company_chat_files f JOIN company_chat_messages m ON f.company_id=m.company_id AND f.message_id=m.id '+
    'JOIN users u ON f.editor_id=u.id WHERE f.company_id=? AND f.message_id=? AND (m.sender_id=? OR m.recipient_id=?)'+
    (update ? ' FOR UPDATE OF f' : '')).bind(since,companyId,messageId,userId,userId).first<FileRow>();
  if (!row) throw new AuthError("在此对话中找不到文件。",404,"chat_file_missing");
  if (!download && !update && row.revision === since) return new Response(null,{status:204});
  const meta = JSON.parse(await decryptSecret(row.metadata_encrypted)) as Meta;
  if (download && (original || row.revision===1 || !meta.editable))
    return downloadFile(meta.name, Buffer.from(await decryptSecret(row.original_encrypted!),"base64"));
  if (!row.state_encrypted || !meta.editable) throw notEditable();
  let state = await decryptSecret(row.state_encrypted);
  let version = row.revision, by = row.author, at = new Date(row.updated_at).toISOString();
  if (download || update) {
    const doc = new Y.Doc();
    try {
      const text = doc.getText("content");
      Y.applyUpdate(doc, Buffer.from(state,"base64"));
      if (download) {
        const body = (meta.bom ? "\uFEFF" : "") + text.toString().replace(/\n/g,meta.eol);
        return downloadFile(meta.name, Buffer.from(body,"utf8"));
      }
      try { Y.applyUpdate(doc,update!); } catch { throw invalidUpdate(); }
      if (doc.share.size !== 1 || doc.store.pendingStructs || doc.store.pendingDs ||
          text.toDelta().some((p:{insert:unknown;attributes?:unknown})=>typeof p.insert!=="string" || p.attributes))
        throw invalidUpdate();
      if (Buffer.byteLength(text.toString()) > textLimit) throw tooLarge();
      const merged = Buffer.from(Y.encodeStateAsUpdate(doc));
      if (merged.length > 2*1024*1024) throw tooLarge();
      const next = merged.toString("base64");
      if (next !== state) {
        const saved = await tx.prepare('UPDATE company_chat_files SET state_encrypted=?, revision=revision+1, editor_id=?, updated_at=clock_timestamp() '+
          'WHERE company_id=? AND message_id=? RETURNING revision,updated_at')
          .bind(await encryptSecret(next),userId,companyId,messageId).first<{revision:number;updated_at:string}>();
        if (!saved) throw new Error("文档保存失败");
        state=next; version=saved.revision; at=new Date(saved.updated_at).toISOString(); by=args.name;
      }
    } finally { doc.destroy(); }
  }
  return Response.json({state,version,by,at});
}
