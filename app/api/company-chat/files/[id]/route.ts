import { ensureDatabase } from "../../../../../db/runtime";
import { AuthError, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../../lib/bounded-json-request";
import { checkChatAccount, requireChatMember } from "../../../../../lib/company-chat";
import { accessChatFile } from "../../../../../lib/chat-file-store";
import { assertOnlyKeys, noStore, plainObject, positiveInteger } from "../../../../../lib/enterprise-api-security";
import { ImageInputError, normalizeImage } from "../../../../../lib/safe-image";
import { decodeUpload } from "../../../../../lib/upload-bytes";

type Context = {params:Promise<{id:string}>};
async function file(request: Request, ctx: Context, write: boolean) {
  try {
    if (write) requireMutationOrigin(request);
    const auth = await requireUser(request);
    checkChatAccount(request,auth);
    const p = new URL(request.url).searchParams;
    const messageId=positiveInteger((await ctx.params).id,"消息"), companyId=positiveInteger(p.get("companyId"),"公司");
    const preview = !write && p.get("preview")==="1";
    const download = preview || (!write && p.get("download")==="1");
    const since = !download && !write && p.has("since") ? positiveInteger(p.get("since"),"版本") : 0;
    let update: Buffer | undefined;
    if (write) {
      const body=plainObject(await readBoundedJsonRequest(request,1024*1024));
      assertOnlyKeys(body,["update"]);
      update=decodeUpload(body.update,768*1024);
    }
    const db = await ensureDatabase();
    const response = await db.transaction(async tx=>{
      await requireChatMember(tx,auth,companyId);
      return accessChatFile(tx, {companyId,messageId,userId:auth.user.id,name:auth.user.displayName,
        download,original:preview || (download && p.get("original")==="1"),since,update});
    });
    if (!preview) return noStore(response);
    // Decode outside the transaction. Only return normalized pixels to the viewer.
    const bytes = new Uint8Array(await response.arrayBuffer());
    const mime = bytes[0] === 0xff ? "image/jpeg" : bytes[0] === 0x89 ? "image/png" : "image/webp";
    const image = await normalizeImage(bytes, mime, "paper");
    return noStore(new Response(new Uint8Array(image), { headers: {
      "Content-Type":"image/jpeg", "X-Content-Type-Options":"nosniff",
      "Cross-Origin-Resource-Policy":"same-origin", "Content-Security-Policy":"default-src 'none'; sandbox"
    }}));
  } catch (error) {
    if (error instanceof ImageInputError) return noStore(Response.json({error:error.message},{status:error.status}));
    if (error instanceof AuthError && error.status<500)
      return noStore(Response.json({error:error.message},{status:error.status}));
    return noStore(Response.json({error:"暂时无法读写共享文件，请稍后重试。"},{status:500}));
  }
}
export function GET(request: Request, ctx: Context) { return file(request,ctx,false); }
export function POST(request: Request, ctx: Context) { return file(request,ctx,true); }
