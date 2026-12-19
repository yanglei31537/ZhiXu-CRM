import { parseFieldRule } from "../../../../lib/sales-field-rules";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import {
  assertReportableField, assertOnlyKeys, plainObject, positiveInteger, requiredText, safeAuditJson,
} from "../../../../lib/enterprise-api-security";

type RouteContext = { params: Promise<{ id: string }> };
type Db = Awaited<ReturnType<typeof ensureDatabase>>;

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id, "\u81ea\u5b9a\u4e49\u5b57\u6bb5");
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "revision", "label", "sortOrder", "calculation"]);
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const expectedRevision = positiveInteger(payload.revision, "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u7248\u672c");
    if (!Object.hasOwn(payload, "label") && !Object.hasOwn(payload, "sortOrder") && !Object.hasOwn(payload, "calculation")) {
      throw new AuthError("\u8bf7\u63d0\u4ea4\u65b0\u6807\u9898\u6216\u6392\u5e8f", 400, "custom_field_update_empty");
    }
    const auth = await requireCompanyPermission(request, companyId, "custom_fields.manage");
    const db = await ensureDatabase();
    const outcome = await db.transaction(async transaction => {
      const existing = await lockDefinition(transaction, id, companyId);
      if (!existing) return { kind: "missing" as const };
      if (String(existing.status) !== "active") return { kind: "archived" as const };
      if (Number(existing.revision) !== expectedRevision) return { kind: "conflict" as const };
      const label = Object.hasOwn(payload, "label") ? requiredText(payload.label, "\u663e\u793a\u540d\u79f0", 100) : String(existing.label);
      const sortOrder = Object.hasOwn(payload, "sortOrder") ? integerInRange(payload.sortOrder, 0, 1_000_000, "\u6392\u5e8f") : Number(existing.sort_order);
      const validation = storedObject(existing.validation_json);
      const beforeRule = validation.calculation ?? {kind:"record"};
      if (Object.hasOwn(payload,"calculation")) {
        const rule = parseFieldRule(String(existing.entity_type),String(existing.data_type),storedArray(existing.options_json),payload.calculation);
        if (rule.kind === "record") delete validation.calculation;
        else validation.calculation = rule;
      }
      if (validation.calculation) assertReportableField(String(existing.field_key),label);
      const afterRule = validation.calculation ?? {kind:"record"};
      const changedFields = [
        ...(JSON.stringify(beforeRule) !== JSON.stringify(afterRule) ? ["calculation"] : []),
        ...(label !== String(existing.label) ? ["label"] : []),
        ...(sortOrder !== Number(existing.sort_order) ? ["sortOrder"] : []),
      ];
      if (!changedFields.length) return { kind: "unchanged" as const };
      const updated = await transaction.prepare(`UPDATE custom_field_definitions
        SET label=?,sort_order=?,validation_json=?::jsonb,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? AND status='active'
        RETURNING id,company_id,entity_type,field_key,label,data_type,required,searchable,ai_aliases_json,
          options_json,validation_json,status,sort_order,revision,created_at,updated_at`)
        .bind(label, sortOrder, JSON.stringify(validation), id, companyId, expectedRevision).first<Record<string, unknown>>();
      if (!updated) return { kind: "conflict" as const };
      await writeAudit(transaction, companyId, auth.user.id, auth.user.displayName, "update", id, {
        changedFields, before: { calculation:beforeRule, label: String(existing.label), sortOrder: Number(existing.sort_order) },
        after: { calculation:afterRule, label, sortOrder }, previousRevision: expectedRevision, nextRevision: Number(updated.revision),
      });
      return { kind: "updated" as const, field: presentDefinition(updated) };
    });
    if (outcome.kind === "missing") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u4e0d\u5b58\u5728" }, { status: 404 });
    if (outcome.kind === "archived") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u5df2\u5f52\u6863\uff0c\u8bf7\u5148\u6062\u590d" }, { status: 409 });
    if (outcome.kind === "conflict") return revisionConflict();
    if (outcome.kind === "unchanged") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u6ca1\u6709\u53d1\u751f\u53d8\u5316" }, { status: 400 });
    return Response.json({ ok: true, field: outcome.field });
  } catch (error) { if (error instanceof RangeError) return Response.json({error:error.message},{status:400}); return jsonError(error); }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id, "\u81ea\u5b9a\u4e49\u5b57\u6bb5");
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "revision", "reason"]);
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const expectedRevision = positiveInteger(payload.revision, "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u7248\u672c");
    const reason = operationReason(payload.reason, "\u5f52\u6863\u539f\u56e0");
    const auth = await requireCompanyPermission(request, companyId, "custom_fields.manage");
    const db = await ensureDatabase();
    const outcome = await db.transaction(async transaction => {
      const existing = await lockDefinition(transaction, id, companyId);
      if (!existing) return { kind: "missing" as const };
      if (Number(existing.revision) !== expectedRevision) return { kind: "conflict" as const };
      if (String(existing.status) === "archived") return { kind: "already_archived" as const };
      const updated = await transaction.prepare(`UPDATE custom_field_definitions
        SET status='archived',revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? AND status='active' RETURNING id,status,revision`)
        .bind(id, companyId, expectedRevision).first<Record<string, unknown>>();
      if (!updated) return { kind: "conflict" as const };
      await writeAudit(transaction, companyId, auth.user.id, auth.user.displayName, "archive", id, {
        reason, entityType: String(existing.entity_type), fieldKey: String(existing.field_key), label: String(existing.label),
        historicalValuesPreserved: true, previousRevision: expectedRevision, nextRevision: Number(updated.revision),
      });
      return { kind: "archived" as const, revision: Number(updated.revision) };
    });
    if (outcome.kind === "missing") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u4e0d\u5b58\u5728" }, { status: 404 });
    if (outcome.kind === "conflict") return revisionConflict();
    if (outcome.kind === "already_archived") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u5df2\u5f52\u6863" }, { status: 409 });
    return Response.json({ ok: true, field: { id, status: "archived", revision: outcome.revision }, historicalValuesPreserved: true });
  } catch (error) { return jsonError(error); }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id, "\u81ea\u5b9a\u4e49\u5b57\u6bb5");
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "revision", "action", "reason"]);
    if (payload.action !== "restore") throw new AuthError("\u4e0d\u652f\u6301\u7684\u81ea\u5b9a\u4e49\u5b57\u6bb5\u64cd\u4f5c", 400, "custom_field_action_invalid");
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const expectedRevision = positiveInteger(payload.revision, "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u7248\u672c");
    const reason = operationReason(payload.reason, "\u6062\u590d\u539f\u56e0");
    const auth = await requireCompanyPermission(request, companyId, "custom_fields.manage");
    const db = await ensureDatabase();
    const outcome = await db.transaction(async transaction => {
      const existing = await lockDefinition(transaction, id, companyId);
      if (!existing) return { kind: "missing" as const };
      if (Number(existing.revision) !== expectedRevision) return { kind: "conflict" as const };
      if (String(existing.status) !== "archived") return { kind: "already_active" as const };
      const updated = await transaction.prepare(`UPDATE custom_field_definitions
        SET status='active',revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? AND status='archived'
        RETURNING id,company_id,entity_type,field_key,label,data_type,required,searchable,ai_aliases_json,
          options_json,validation_json,status,sort_order,revision,created_at,updated_at`)
        .bind(id, companyId, expectedRevision).first<Record<string, unknown>>();
      if (!updated) return { kind: "conflict" as const };
      await writeAudit(transaction, companyId, auth.user.id, auth.user.displayName, "restore", id, {
        reason, entityType: String(existing.entity_type), fieldKey: String(existing.field_key), label: String(existing.label),
        historicalValuesRestored: true, previousRevision: expectedRevision, nextRevision: Number(updated.revision),
      });
      return { kind: "restored" as const, field: presentDefinition(updated) };
    });
    if (outcome.kind === "missing") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u4e0d\u5b58\u5728" }, { status: 404 });
    if (outcome.kind === "conflict") return revisionConflict();
    if (outcome.kind === "already_active") return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u5f53\u524d\u672a\u5f52\u6863" }, { status: 409 });
    return Response.json({ ok: true, field: outcome.field, historicalValuesRestored: true });
  } catch (error) { return jsonError(error); }
}

async function lockDefinition(db: Db, id: number, companyId: number) {
  return db.prepare(`SELECT id,company_id,entity_type,field_key,label,data_type,required,searchable,ai_aliases_json,
    options_json,validation_json,status,sort_order,revision,created_at,updated_at
    FROM custom_field_definitions WHERE id=? AND company_id=? FOR UPDATE`).bind(id, companyId).first<Record<string, unknown>>();
}

async function writeAudit(db: Db, companyId: number, userId: number, actor: string, action: string, id: number, detail: unknown) {
  await db.prepare(`INSERT INTO audit_logs
    (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?, 'custom_field_definition',?,?)`)
    .bind(companyId, userId, actor, action, String(id), safeAuditJson(detail)).run();
}

function presentDefinition(row: Record<string, unknown>) {
  return {
    id: Number(row.id), companyId: Number(row.company_id), entityType: String(row.entity_type), fieldKey: String(row.field_key),
    label: String(row.label), dataType: String(row.data_type), required: Number(row.required) === 1,
    searchable: Number(row.searchable) === 1, aiAliases: storedArray(row.ai_aliases_json).filter(value => typeof value === "string"),
    options: storedArray(row.options_json), validation: storedObject(row.validation_json), status: String(row.status),
    sortOrder: Number(row.sort_order), revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function integerInRange(value: unknown, min: number, max: number, label: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}

function operationReason(value: unknown, label: string) {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 4 || reason.length > 500) throw new AuthError(`${label}\u5fc5\u987b\u4e3a 4-500 \u4e2a\u5b57\u7b26`, 400, "operation_reason_invalid");
  return reason;
}

function revisionConflict() {
  return Response.json({ error: "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u5df2\u88ab\u5176\u4ed6\u5de5\u4f5c\u4eba\u5458\u4fee\u6539\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5" }, { status: 409 });
}

function storedObject(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
  return {};
}

function storedArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  return [];
}
