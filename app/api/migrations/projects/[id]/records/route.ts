import { ensureDatabase } from "../../../../../../db/runtime";
import { requireCompanyPermission } from "../../../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../../../lib/enterprise-api-security";
import { getMigrationWorkspace } from "../../../../../../lib/migration-workspace-service";
import { migrationWorkspaceError, migrationWorkspaceMutation } from "../../../../../../lib/migration-workspace-http";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司"), { id } = await context.params;
    const auth = await requireCompanyPermission(request, companyId, "migrations.read");
    return noStore(Response.json(await getMigrationWorkspace(await ensureDatabase(), companyId, id, params, auth.permissions.includes("migrations.analyze"))));
  } catch (error) { return migrationWorkspaceError(error); }
}
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) { return migrationWorkspaceMutation(request, context, "edit"); }
