import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../../lib/auth";
import { noStore } from "../../../../../lib/enterprise-api-security";
import { generatePurchaseReceiptOutput, parsePurchaseReceiptOutput, PURCHASE_RECEIPT_OUTPUT_CSP } from "../../../../../lib/purchase-receipts-output";

export async function GET(request: Request) {
  try {
    const input = parsePurchaseReceiptOutput(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.query.companyId, "suppliers.read");
    if (!auth.permissions.includes("inventory.read") || !auth.permissions.includes("reports.export")) {
      throw new AuthError("没有生成采购收货文件的权限", 403, "permission_denied");
    }
    const result = await generatePurchaseReceiptOutput(await ensureDatabase(), input, auth.user, auth.permissions);
    const preview = input.format === "html";
    return noStore(new Response(result.body, { headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(result.filename.toWellFormed())}`,
      "Content-Security-Policy": PURCHASE_RECEIPT_OUTPUT_CSP + (preview ? "; sandbox allow-modals" : ""),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "X-Receipt-Id": String(input.query.id ?? ""), "X-Receipt-Output-Scope": input.scope,
      "X-Receipt-Line-Count": String(result.receiptLineCount), "X-Return-Line-Count": String(result.returnLineCount),
      "X-Output-Company-Id": String(input.query.companyId), "X-Output-Byte-Count": String(result.byteCount),
      "X-Export-Row-Count": String(result.rowCount), "X-Export-Document-Count": String(result.documentCount),
      "X-Snapshot-SHA256": result.snapshotHash,
    } }));
  } catch (error) { return noStore(jsonError(error)); }
}
