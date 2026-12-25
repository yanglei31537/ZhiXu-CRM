import { ensureDatabase } from "../../../../../db/runtime";
import { AuthError, requireMutationOrigin } from "../../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../../lib/enterprise-api-security";
import { externalReceipt } from "../../../../../lib/quotation-receipt-service";

// This endpoint only accepts a one-quotation capability in a POST body. Never
// echo the request, log its errors, or accept account / company / quotation IDs.
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    if (!request.headers.has("origin") || new URL(request.url).search) {
      throw new AuthError("请求无效", 400, "receipt_invalid");
    }
    const body = plainObject(await readBoundedJsonRequest(request, 8 * 1024));
    return noStore(Response.json(await externalReceipt(await ensureDatabase(), body)));
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    const message = status === 410 ? "链接已失效或已回复，请联系报价方核实。"
      : status >= 500 ? "暂时无法处理，请稍后重试。"
      : "请求无效，请检查链接、回复人和修改说明。";
    return noStore(Response.json({ error: message }, { status }));
  }
}
