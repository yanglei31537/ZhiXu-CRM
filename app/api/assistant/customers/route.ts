import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { assistantImports, auditAi, auditFailure } from "../../../../lib/ai-audit";
import { ASSISTANT_CUSTOMER_FILE_LIMIT, prepareAssistantCustomers } from "../../../../lib/ai-customer-import";
import { CustomerImportFormatError } from "../../../../lib/customer-import";
import { DataImportParserError } from "../../../../lib/data-import-parser";
import { enumValue, noStore, positiveInteger } from "../../../../lib/enterprise-api-security";
import { POST as importCustomers } from "../../customers/import/route";

export const runtime = "nodejs";

async function readFileBytes(request: Request) {
  const tooBig = () => new AuthError("客户表格不能超过 2 MiB", 413, "request_too_large");
  if (Number(request.headers.get("content-length")) > ASSISTANT_CUSTOMER_FILE_LIMIT) throw tooBig();
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError("请选择客户表格", 400, "file_missing");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ASSISTANT_CUSTOMER_FILE_LIMIT) { await reader.cancel(); throw tooBig(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function POST(request: Request) {
  let actor: { companyId: number; userId: number } | undefined;
  let event: "ai_import_preview" | "ai_import_commit" = "ai_import_preview";
  try {
    requireMutationOrigin(request);
    const url = new URL(request.url);
    const companyId = positiveInteger(url.searchParams.get("companyId"), "公司");
    const action = enumValue(url.searchParams.get("action"), ["preview", "commit"] as const, "导入步骤");
    event = action === "commit" ? "ai_import_commit" : "ai_import_preview";
    const member = await requireCompanyPermission(request, companyId, "company.read");
    actor = { companyId, userId: member.user.id };
    const format = enumValue(url.searchParams.get("format"), ["csv", "xlsx"] as const, "文件格式");
    const auth = await requireCompanyPermission(request, companyId, "customers.write");
    if (auth.user.id !== actor.userId || !auth.permissions.includes("customers.read") || !auth.permissions.includes("company.read")) {
      throw new AuthError("请先取得公司和客户查看权限", 403, "permission_denied");
    }
    const confirmation = action === "commit" ? request.headers.get("x-import-review") || "" : undefined;
    if (confirmation === "") throw new AuthError("请先核对导入预览", 400, "missing_review");
    const bytes = await readFileBytes(request);
    const { preview, csv } = await prepareAssistantCustomers(await ensureDatabase(),
      { companyId, userId: auth.user.id, sessionHash: auth.session.tokenHash },
      { format, bytes, mapping: request.headers.get("x-import-mapping")?.split(",") }, confirmation);
    if (action === "preview" || !csv) {
      const { rowCount, errorCount } = preview;
      await auditAi(actor, event, action === "commit" ? "failed" : errorCount ? "needs_input" : "completed", { rowCount, errorCount });
      if (action === "preview") return noStore(Response.json(preview));
      return noStore(Response.json({ ...preview, error: "发现冲突，未写入任何客户，请重新核对" }, { status: 409 }));
    }

    // Call the existing handler in-process. It repeats authorization and rechecks conflicts under
    // the company lock, then encrypts bank details, allocates codes and records the audit trail.
    const headers = new Headers(request.headers);
    for (const name of ["content-length", "content-encoding", "transfer-encoding", "x-import-mapping", "x-import-review"]) headers.delete(name);
    headers.set("Content-Type", "text/csv; charset=utf-8");
    const internal = new Request(new URL("/api/customers/import?companyId=" + companyId, url), { method: "POST", headers, body: csv });
    assistantImports.add(internal);
    const response = await importCustomers(internal);
    if (!response.ok && assistantImports.has(internal)) {
      await auditAi(actor, event, [401,403].includes(response.status) ? "denied" : "failed");
    }
    actor = undefined;
    if (!response.ok) return noStore(response);
    const result = (await response.json()).import;
    return noStore(Response.json({
      importedCount: result.importedCount, importId: result.id, needsUpdate: preview.needsUpdate,
      firstCode: result.customers[0]?.code, lastCode: result.customers.at(-1)?.code,
    }, { status: 201 }));
  } catch (error) {
    await auditAi(actor, event, auditFailure(error));
    if (error instanceof CustomerImportFormatError || error instanceof DataImportParserError) {
      return noStore(Response.json({ error: error.message, code: error.code }, { status: 422 }));
    }
    return noStore(jsonError(error, "客户导入未完成，请到客户档案核对结果"));
  }
}
