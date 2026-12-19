import { updateCustomerFields } from "../../../../lib/customer-custom-values";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { correctionReason, isCustomerOrgUnitType, loadOrgUnitPath, optionalPositiveInteger, positiveInteger } from "../../../../lib/customer-organization";

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id);
    if (!id) return Response.json({ error: "部门编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const reason = correctionReason(payload.reason);
    const revision = positiveInteger(payload.revision);
    const parentId = optionalPositiveInteger(payload.parentId);
    const name = String(payload.name ?? "").trim();
    const code = String(payload.code ?? "").trim();
    const unitType = String(payload.unitType ?? "department");
    const sortOrder = Number(payload.sortOrder ?? 0);
    if (!reason || !revision || parentId === false || !name || name.length > 160 || !code || code.length > 64
      || !isCustomerOrgUnitType(unitType) || !Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > 1_000_000) {
      return Response.json({ error: "请填写修改原因，并检查部门名称、编号、类型、上级部门及版本" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM customer_org_units WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "部门不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const customerId = Number(existing.customer_id);
    const groupId = Number(existing.customer_group_id);
    if (Object.hasOwn(payload, "customerId") && positiveInteger(payload.customerId) !== customerId) {
      return Response.json({ error: "部门不能跨采购主体移动；请在目标主体下新建部门并保留原部门历史" }, { status: 400 });
    }
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const before = unitSnapshot(existing);
    const after = { ...before, parentId, code, name, unitType, sortOrder };
    const changedFields = Object.keys(after).filter(field => before[field as keyof typeof before] !== after[field as keyof typeof after]);
    const outcome = await db.transaction(async transaction => {
      const locked = await transaction.prepare("SELECT * FROM customer_org_units WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!locked || Number(locked.revision) !== revision) return "conflict" as const;
      if (parentId) {
        const parent = await transaction.prepare(`SELECT id,status FROM customer_org_units
          WHERE id=? AND company_id=? AND customer_group_id=? AND customer_id=? FOR UPDATE`)
          .bind(parentId, companyId, groupId, customerId).first<{ id: number; status: string }>();
        if (!parent || parent.status === "archived") return "invalid_parent" as const;
        const cycle = await transaction.prepare(`WITH RECURSIVE descendants AS (
            SELECT id,parent_id,1 AS depth FROM customer_org_units WHERE id=? AND company_id=? AND customer_id=?
            UNION ALL SELECT child.id,child.parent_id,descendants.depth+1 FROM customer_org_units child
            JOIN descendants ON child.parent_id=descendants.id
            WHERE child.company_id=? AND child.customer_id=? AND descendants.depth<8
          ) SELECT id FROM descendants WHERE id=? LIMIT 1`)
          .bind(id, companyId, customerId, companyId, customerId, parentId).first();
        if (cycle) return "cycle" as const;
      }
      const parentDepth = parentId
        ? await transaction.prepare(`WITH RECURSIVE ancestors AS (
            SELECT id,parent_id,1 AS depth FROM customer_org_units WHERE id=? AND company_id=? AND customer_id=?
            UNION ALL SELECT p.id,p.parent_id,ancestors.depth+1 FROM customer_org_units p
            JOIN ancestors ON ancestors.parent_id=p.id WHERE p.company_id=? AND p.customer_id=? AND ancestors.depth<8
          ) SELECT COALESCE(MAX(depth),0) AS depth FROM ancestors`).bind(parentId, companyId, customerId, companyId, customerId).first<{ depth: number }>()
        : { depth: 0 };
      const subtreeDepth = await transaction.prepare(`WITH RECURSIVE descendants AS (
          SELECT id,parent_id,1 AS depth FROM customer_org_units WHERE id=? AND company_id=? AND customer_id=?
          UNION ALL SELECT child.id,child.parent_id,descendants.depth+1 FROM customer_org_units child
          JOIN descendants ON child.parent_id=descendants.id WHERE child.company_id=? AND child.customer_id=? AND descendants.depth<8
        ) SELECT COALESCE(MAX(depth),1) AS depth FROM descendants`).bind(id, companyId, customerId, companyId, customerId).first<{ depth: number }>();
      if (Number(parentDepth?.depth ?? 0) + Number(subtreeDepth?.depth ?? 1) > 8) return "too_deep" as const;
      const duplicate = await transaction.prepare("SELECT id FROM customer_org_units WHERE company_id=? AND customer_id=? AND code=? AND id<>?")
        .bind(companyId, customerId, code, id).first();
      if (duplicate) return "duplicate" as const;
      const customValues = await updateCustomerFields(transaction, companyId, "customer_org_unit", locked.custom_values, payload.customValues, changedFields);
      const updated = await transaction.prepare(`UPDATE customer_org_units SET parent_id=?,code=?,name=?,unit_type=?,sort_order=?,custom_values=?::jsonb,
        revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revision=? RETURNING revision`)
        .bind(parentId, code, name, unitType, sortOrder, customValues, id, companyId, revision).first<{ revision: number }>();
      if (!updated) return "conflict" as const;
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "correct", "customer_org_unit", String(id), JSON.stringify({ reason, changedFields, before, after, previousRevision: revision, nextRevision: Number(updated.revision), groupId, customerId })).run();
      return { kind: "updated" as const, revision: Number(updated.revision) };
    });
    if (outcome === "conflict") return Response.json({ error: "部门已被其他工作人员修改，请刷新后重试" }, { status: 409 });
    if (outcome === "invalid_parent") return Response.json({ error: "上级部门不存在、已归档或不属于同一采购主体" }, { status: 409 });
    if (outcome === "cycle") return Response.json({ error: "不能将部门移动到自身或下级部门" }, { status: 409 });
    if (outcome === "too_deep") return Response.json({ error: "部门层级最多支持 8 层" }, { status: 409 });
    if (outcome === "duplicate") return Response.json({ error: "该采购主体下已存在相同部门编号" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision, fullPath: await loadOrgUnitPath(db, companyId, id) });
  } catch (error) { return jsonError(error); }
}

export async function DELETE(request: Request, context: RouteContext) {
  return changeStatus(request, context, "archive");
}

export async function PATCH(request: Request, context: RouteContext) {
  return changeStatus(request, context, "restore");
}

async function changeStatus(request: Request, context: RouteContext, action: "archive" | "restore") {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id);
    if (!id) return Response.json({ error: "部门编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => ({})) as Record<string, unknown>;
    if (action === "restore" && payload.action !== "restore") return Response.json({ error: "不支持的部门状态操作" }, { status: 400 });
    const reason = correctionReason(payload.reason);
    const revision = positiveInteger(payload.revision);
    if (!reason || !revision) return Response.json({ error: "请填写 4-500 字的操作原因并提供有效版本" }, { status: 400 });
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM customer_org_units WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "部门不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const targetStatus = action === "archive" ? "archived" : "active";
    if (String(existing.status) === targetStatus) return Response.json({ error: action === "archive" ? "部门已经归档" : "部门已经恢复" }, { status: 409 });
    const outcome = await db.transaction(async transaction => {
      const locked = await transaction.prepare("SELECT * FROM customer_org_units WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!locked || Number(locked.revision) !== revision) return "conflict" as const;
      if (action === "archive") {
        const child = await transaction.prepare("SELECT id FROM customer_org_units WHERE company_id=? AND parent_id=? AND status='active' LIMIT 1")
          .bind(companyId, id).first();
        if (child) return "active_child" as const;
      } else {
        const scope = await transaction.prepare(`SELECT g.status AS group_status,c.status AS customer_status,
            COALESCE(p.status,'active') AS parent_status
          FROM customer_groups g JOIN customers c ON c.id=? AND c.customer_group_id=g.id AND c.company_id=g.company_id
          LEFT JOIN customer_org_units p ON p.id=? AND p.customer_id=c.id AND p.customer_group_id=g.id AND p.company_id=g.company_id
          WHERE g.id=? AND g.company_id=?`).bind(
            Number(locked.customer_id), locked.parent_id == null ? null : Number(locked.parent_id), Number(locked.customer_group_id), companyId,
          ).first<Record<string, unknown>>();
        if (!scope || String(scope.group_status) === "archived" || String(scope.customer_status) === "archived" || String(scope.parent_status) === "archived") return "inactive_scope" as const;
      }
      const updated = await transaction.prepare(`UPDATE customer_org_units SET status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(targetStatus, id, companyId, revision).first<{ revision: number }>();
      if (!updated) return "conflict" as const;
      const before = unitSnapshot(locked);
      const after = { ...before, status: targetStatus };
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, action, "customer_org_unit", String(id), JSON.stringify({ reason, changedFields: ["status"], before, after, previousRevision: revision, nextRevision: Number(updated.revision), groupId: Number(locked.customer_group_id), customerId: Number(locked.customer_id) })).run();
      return { kind: "updated" as const, revision: Number(updated.revision) };
    });
    if (outcome === "conflict") return Response.json({ error: "部门已被其他工作人员修改，请刷新后重试" }, { status: 409 });
    if (outcome === "active_child") return Response.json({ error: "请先归档该部门的下级部门" }, { status: 409 });
    if (outcome === "inactive_scope") return Response.json({ error: "所属客户公司、采购主体或上级部门当前不可用" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision });
  } catch (error) { return jsonError(error); }
}

function unitSnapshot(row: Record<string, unknown>) {
  return {
    parentId: row.parent_id == null ? null : Number(row.parent_id), code: String(row.code), name: String(row.name),
    unitType: String(row.unit_type), status: String(row.status), sortOrder: Number(row.sort_order),
  };
}
