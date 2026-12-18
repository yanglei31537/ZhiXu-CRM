import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../../lib/auth";
import { noStore } from "../../../../../lib/enterprise-api-security";
import { generateOpeningOutput, OPENING_OUTPUT_CSP, parseOpeningOutput } from "../../../../../lib/inventory-opening-output";

export async function GET(request: Request) {
  try {
    const input = parseOpeningOutput(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.companyId, "inventory.read");
    if (!auth.permissions.includes("reports.export")) throw new AuthError("没有生成库存期初文件的权限", 403, "permission_denied");
    const result = await generateOpeningOutput(await ensureDatabase(), input, auth.user);
    const preview = input.format === "html";
    return noStore(new Response(result.body, { headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(result.filename.toWellFormed())}`,
      "Content-Security-Policy": OPENING_OUTPUT_CSP + (preview ? "; sandbox allow-modals" : ""),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "X-Opening-Output-Scope": input.id ? "detail" : "list",
      "X-Opening-Id": String(input.id ?? ""), "X-Opening-Revision": String(input.revision ?? ""),
      "X-Output-Company-Id": String(input.companyId), "X-Output-Byte-Count": String(Buffer.byteLength(result.body, "utf8")),
      "X-Export-Row-Count": String(result.rowCount), "X-Export-Document-Count": String(result.documentCount),
      "X-Snapshot-SHA256": result.snapshotHash,
    } }));
  } catch (error) { return noStore(jsonError(error)); }
}
