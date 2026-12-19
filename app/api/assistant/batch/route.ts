import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, AuthError } from "../../../../lib/auth";
import { aiScopeFor, auditAi, auditFailure } from "../../../../lib/ai-audit";
import { aiUuid, sendAiMessage } from "../../../../lib/ai-assistant-service";
import { parseDataImportFile, DataImportParserError } from "../../../../lib/data-import-parser";
import { confirmAiBatch } from "../../../../lib/ai-batch";
import { writableModuleCatalog } from "../../../../lib/ai-module-tools";
import { assertOnlyKeys, enumValue, noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const id = positiveInteger(new URL(request.url).searchParams.get("companyId"),"公司");
    const actor = await requireCompanyPermission(request,id,"company.read");
    const modules = await writableModuleCatalog(await ensureDatabase(),id,actor.permissions);
    return noStore(Response.json({modules}));
  } catch(error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  let attempted: {companyId:number;userId:number} | undefined;
  let reading = false;
  try {
    requireMutationOrigin(request);
    const url = new URL(request.url);
    if (url.searchParams.get("action")==="sheet") {
      const id = positiveInteger(url.searchParams.get("companyId"), "公司");
      const user = await requireCompanyPermission(request,id,"company.read");
      reading = true; attempted={companyId:id,userId:user.user.id};
      const format = enumValue(url.searchParams.get("format"),["xlsx","csv"] as const,"文件格式");
      const limit = 2*1024*1024;
      const reader = request.body?.getReader();
      if(!reader) throw new AuthError("请选择文件",400,"ai_file");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const {done,value} = await reader.read();
          if(done) break;
          size+=value.length;
          if(size>limit){ await reader.cancel(); throw new AuthError("文件不能超过 2 MiB",413,"ai_file"); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const book = await parseDataImportFile({name:"导入表."+format,type:"",buffer:Buffer.concat(chunks)});
      if(book.sheets.length!==1 || book.warnings.some(w=>!w.startsWith("CSV 使用"))) throw new AuthError("请提供一张无警告的表格。",422,"ai_file");
      const {headers,rows} = book.sheets[0];
      if (rows.length>200) throw new AuthError("每份表格最多 200 行。",422,"ai_file");
      const lines = [headers,...rows.map(r=>headers.map(h=>String(r.values[h]??"")))];
      if(lines.some(line=>line.some(cell=>/[\r\n\t]/.test(cell)))) throw new AuthError("请移除单元格里的换行和制表符后重试。",422,"ai_file");
      const text = lines.map(row=>row.join("\t")).join("\n");
      if (Buffer.byteLength(text)>500*1024) throw new AuthError("表格文字量过大，请拆分后重试。",422,"ai_file");
      await auditAi(attempted,"ai_batch_read","completed",{rowCount:rows.length});
      return noStore(Response.json({text}));
    }
    const body = plainObject(await readBoundedJsonRequest(request, 540*1024));
    const action = enumValue(body.action,["preview","post","cancel"] as const,"办理方式");
    const companyId = positiveInteger(body.companyId,"公司");
    const scope = await aiScopeFor(request,companyId);
    const db = await ensureDatabase();
    if (action === "preview") {
      attempted=scope;
      assertOnlyKeys(body,["companyId","conversationId","requestId","action","rows"]);
      if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length>200)
        throw new AuthError("请一次粘贴 1 至 200 行。",422,"ai_batch_size");
      const input = {conversationId:aiUuid(body.conversationId,"会话"),requestId:aiUuid(body.requestId,"请求"),
        text:"批量办理 · "+body.rows.length+" 项",module:"batch",capability:null,sheet:body.rows};
      return noStore(Response.json(await sendAiMessage(db,scope,input)));
    }
    assertOnlyKeys(body,["companyId","taskId","revision","action"]);
    const result = await confirmAiBatch(db,scope,aiUuid(body.taskId,"任务"),positiveInteger(body.revision,"清单版本"),action);
    return noStore(Response.json(result));
  } catch(error) {
    await auditAi(attempted,reading?"ai_batch_read":"ai_batch_preview",auditFailure(error));
    if(error instanceof DataImportParserError) return noStore(Response.json({error:error.message},{status:422}));
    return noStore(jsonError(error,"本批未完成，请刷新会话核对回执。"));
  }
}
