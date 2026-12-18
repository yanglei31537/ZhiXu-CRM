import { ensureDatabase, jsonError } from "../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "./auth";
import { noStore, plainObject, positiveInteger } from "./enterprise-api-security";
import { MigrationV2Error } from "./migration-v2";
import { commitMigrationWorkspace, editMigrationRecord, mapMigrationSheet, validateMigrationWorkspace } from "./migration-workspace-service";
const actions = { edit: editMigrationRecord, mapping: mapMigrationSheet, validate: validateMigrationWorkspace, commit: commitMigrationWorkspace };
export function migrationWorkspaceError(error: unknown) {
  if (error instanceof MigrationV2Error) return noStore(Response.json({ error: error.message, code: error.code, detail: error.detail }, { status: error.status }));
  return noStore(jsonError(error));
}
export async function migrationWorkspaceMutation(request: Request, context: { params: Promise<{ id: string }> }, action: keyof typeof actions) {
  try {
    requireMutationOrigin(request);
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > 1024 * 1024) throw new MigrationV2Error("单次操作不能超过1 MiB", 413);
    let parsed: unknown; try { parsed = JSON.parse(body); } catch { throw new MigrationV2Error("请求必须是有效JSON"); }
    const payload = plainObject(parsed), companyId = positiveInteger(payload.companyId, "公司");
    positiveInteger(payload.projectRevision, "项目版本");
    const auth = await requireCompanyPermission(request, companyId, action === "commit" ? "migrations.commit" : "migrations.analyze");
    const { id } = await context.params;
    return noStore(Response.json(await actions[action](await ensureDatabase(), companyId, id, auth.user, payload)));
  } catch (error) { return migrationWorkspaceError(error); }
}
