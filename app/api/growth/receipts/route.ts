import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { changeReceipt, readReceipts, receiptId } from "../../../../lib/quotation-receipt-service";

function failure(error: unknown) {
  if (error instanceof AuthError) {
    return noStore(Response.json({ error: error.message, code: error.code }, { status: error.status }));
  }
  if ((error as { code?: string })?.code === "23505") {
    return noStore(Response.json({ error: "该操作已处理，请刷新查看回执。" }, { status: 409 }));
  }
  return noStore(jsonError(error));
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) {
      if (params.getAll(key).length !== 1 || !["companyId", "id", "page", "q", "event", "before", "from", "to", "statusRevision"].includes(key)) {
        throw new AuthError("回签查询参数无效", 400, "receipt_invalid");
      }
    }
    const companyId = receiptId(params.get("companyId"));
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "quotations.read");
    return noStore(Response.json(await readReceipts(await ensureDatabase(), companyId, params)));
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 8 * 1024));
    const companyId = receiptId(body.companyId);
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "quotations.read");
    const auth = await requireCompanyPermission(request, companyId, "orders.write");
    if (body.action === "issue") await requireCompanyPermission(request, companyId, "reports.export");
    return noStore(Response.json(await changeReceipt(await ensureDatabase(), auth, body)));
  } catch (error) { return failure(error); }
}
