import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { InventoryOpeningError, OPENING_ACTIONS } from "../../../../lib/inventory-opening-input";
import { mutateWithFields } from "../../../../lib/business-fields";
import { getInventoryOpenings, mutateInventoryOpening } from "../../../../lib/inventory-opening-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    const auth = await requireCompanyPermission(request, companyId, "inventory.read");
    return noStore(Response.json(await getInventoryOpenings(await ensureDatabase(), companyId, params, { canReadMigration: auth.permissions.includes("migrations.read") })));
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const raw = await request.text(); if (Buffer.byteLength(raw, "utf8") > 1_048_576) return noStore(Response.json({ error: "单次期初请求不得超过 1 MiB", code: "opening_request_too_large" }, { status: 413 }));
    const payload = plainObject(JSON.parse(raw)), companyId = positiveInteger(payload.companyId, "公司"), action = enumValue(payload.action, OPENING_ACTIONS, "操作");
    const permission = action === "approve" || action === "reverse" ? "inventory.adjust" : "inventory.write";
    const auth = await requireCompanyPermission(request, companyId, permission);
    if (action === "approve" || action === "reverse") await requireCompanyPermission(request, companyId, "inventory.approve");
    if (action === "reverse") await requireCompanyPermission(request, companyId, "records.correct");
    if (action === "create_from_migration") { await requireCompanyPermission(request, companyId, "migrations.read"); await requireCompanyPermission(request, companyId, "migrations.commit"); }
    // Approval of migration-origin drafts is also a real migration commit.
    if (action === "approve") {
      const db = await ensureDatabase();
      const source = await db.prepare("SELECT source_project_id FROM inventory_openings WHERE company_id=? AND id=?").bind(companyId, positiveInteger(payload.id, "期初单")).first<{ source_project_id: string | null }>();
      if (source?.source_project_id) await requireCompanyPermission(request, companyId, "migrations.commit");
    }
    return noStore(Response.json(await mutateWithFields(await ensureDatabase(), companyId,
      action === "create" || action === "create_from_migration" ? "opening" : null, payload, "opening",
      (tx, base) => mutateInventoryOpening(tx, companyId, auth.user, base))));
  } catch (error) { return failure(error); }
}
function failure(error: unknown) {
  if (error instanceof InventoryOpeningError) return noStore(Response.json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors }, { status: error.status }));
  if (error instanceof SyntaxError) return noStore(Response.json({ error: "请求 JSON 格式无效", code: "invalid_request" }, { status: 400 }));
  if ((error as { code?: string })?.code === "23505") return noStore(Response.json({ error: "该仓库或原单已有期初承接记录，请刷新核对", code: "opening_duplicate" }, { status: 409 }));
  return jsonError(error);
}
