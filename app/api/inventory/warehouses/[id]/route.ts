import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../../lib/auth";
import { assertOnlyKeys, jsonRecordForResponse, noStore, optionalText, plainObject, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson } from "../../../../../lib/enterprise-api-security";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id, "仓库");
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "revision", "code", "name", "address", "customValues", "reason"]);
    const companyId = positiveInteger(payload.companyId, "公司");
    const revision = positiveInteger(payload.revision, "版本");
    const reason = requiredText(payload.reason, "修改原因", 500);
    const auth = await requireCompanyPermission(request, companyId, "inventory.write");
    const result = await (await ensureDatabase()).transaction(async tx => {
      const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
      if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
      const before = await tx.prepare("SELECT id,code,name,address,custom_values,revision FROM warehouses WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, id).first<Record<string, unknown>>();
      if (!before) throw new AuthError("仓库不存在或不属于当前公司", 404, "warehouse_not_found");
      if (Number(before.revision) !== revision) throw new AuthError("仓库已被其他人修改，请刷新后重试", 409, "revision_conflict");
      const code = Object.hasOwn(payload, "code") ? requiredText(payload.code, "仓库编码", 100).toUpperCase() : String(before.code);
      const name = Object.hasOwn(payload, "name") ? requiredText(payload.name, "仓库名称", 150) : String(before.name);
      const address = Object.hasOwn(payload, "address") ? optionalText(payload.address, "地址", 500) : String(before.address ?? "");
      // Validate only when editing values. Basic-data corrections cannot erase old fields.
      const customValues = Object.hasOwn(payload, "customValues")
        ? await protectDefinedCustomValues(tx, companyId, "warehouse", payload.customValues, await jsonRecordForResponse(before.custom_values))
        : typeof before.custom_values === "string" ? before.custom_values : JSON.stringify(before.custom_values ?? {});
      const previousValues = Object.hasOwn(payload, "customValues") ? await jsonRecordForResponse(before.custom_values) : {};
      const nextValues = Object.hasOwn(payload, "customValues") ? await jsonRecordForResponse(customValues) : {};
      const changedKeys = Object.keys(nextValues).filter(key => JSON.stringify(previousValues[key]) !== JSON.stringify(nextValues[key]));
      const saved = await tx.prepare(`UPDATE warehouses SET code=?,name=?,address=?,custom_values=?::jsonb,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(code, name, address, customValues, id, companyId, revision).first<{ revision: number }>();
      if (!saved) throw new AuthError("仓库版本冲突，请刷新后重试", 409, "revision_conflict");
      await tx.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'update','warehouse',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, String(id), safeAuditJson({
          reason, before: { code: before.code, name: before.name, address: before.address }, after: { code, name, address },
          previousRevision: revision, nextRevision: Number(saved.revision), historicalCustomValuesPreserved: true,
          customFieldKeys: Object.hasOwn(payload, "customValues") ? Object.keys(payload.customValues as Record<string, unknown>) : [],
          customValueChanges: { before: Object.fromEntries(changedKeys.map(key => [key, previousValues[key] ?? null])), after: Object.fromEntries(changedKeys.map(key => [key, nextValues[key] ?? null])) },
        })).run();
      return { ok: true, id, revision: Number(saved.revision) };
    });
    return noStore(Response.json(result));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "仓库编码已存在" }, { status: 409 });
    return jsonError(error);
  }
}
