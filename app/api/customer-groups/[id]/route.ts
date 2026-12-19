import { updateCustomerFields } from "../../../../lib/customer-custom-values";
import { jsonRecordForResponse } from "../../../../lib/enterprise-api-security";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { bankAccountForResponse } from "../../../../lib/secrets";
import { buildOrgUnitPaths, correctionReason, positiveInteger } from "../../../../lib/customer-organization";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = positiveInteger((await context.params).id);
    if (!id) return Response.json({ error: "客户归属公司编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const group = await db.prepare(`SELECT g.*,
        COUNT(DISTINCT o.id) FILTER (WHERE o.status!='cancelled') AS order_count,
        COALESCE(SUM(o.amount_including_tax) FILTER (WHERE o.status!='cancelled'),0) AS total_amount
      FROM customer_groups g LEFT JOIN orders o ON o.customer_group_id=g.id AND o.company_id=g.company_id
      WHERE g.id=? GROUP BY g.id`).bind(id).first<Record<string, unknown>>();
    if (!group) return Response.json({ error: "客户归属公司不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, Number(group.company_id), "customers.read");
    const [entityResult, unitResult] = await Promise.all([
      db.prepare(`SELECT c.*,p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted,p.version,p.approved_at
        FROM customers c LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id
        WHERE c.company_id=? AND c.customer_group_id=? ORDER BY c.is_primary DESC,c.id`)
        .bind(Number(group.company_id), id).all<Record<string, unknown>>(),
      db.prepare(`SELECT u.*,c.name AS customer_name FROM customer_org_units u
        JOIN customers c ON c.id=u.customer_id AND c.customer_group_id=u.customer_group_id AND c.company_id=u.company_id
        WHERE u.company_id=? AND u.customer_group_id=? ORDER BY u.customer_id,u.sort_order,u.id`)
        .bind(Number(group.company_id), id).all<Record<string, unknown>>(),
    ]);
    const revealBankAccount = auth.permissions.includes("customers.write") || auth.permissions.includes("invoices.request");
    const entities = await Promise.all(entityResult.results.map(async row => ({
      customValues: await jsonRecordForResponse(row.custom_values),
      id: Number(row.id), groupId: Number(row.customer_group_id), code: String(row.code), name: String(row.name),
      taxNumber: String(row.tax_number ?? ""), contactName: String(row.contact_name ?? ""), contactPhone: String(row.contact_phone ?? ""),
      status: String(row.status), isPrimary: Number(row.is_primary) === 1,
      invoiceAddress: String(row.invoice_address ?? ""), invoicePhone: String(row.invoice_phone ?? ""),
      bankName: String(row.bank_name ?? ""),
      bankAccount: await bankAccountForResponse(String(row.bank_account_encrypted ?? ""), revealBankAccount),
      version: Number(row.version ?? 1), approvedAt: String(row.approved_at ?? ""),
    })));
    const paths = buildOrgUnitPaths(unitResult.results.map(row => ({
      id: Number(row.id), parent_id: row.parent_id == null ? null : Number(row.parent_id), name: String(row.name),
      customer_id: Number(row.customer_id), customer_name: String(row.customer_name),
    })), true);
    const units = await Promise.all(unitResult.results.map(async row => ({
      customValues: await jsonRecordForResponse(row.custom_values),
      id: Number(row.id), groupId: Number(row.customer_group_id), customerId: Number(row.customer_id),
      parentId: row.parent_id == null ? null : Number(row.parent_id), code: String(row.code), name: String(row.name),
      unitType: String(row.unit_type), status: String(row.status), revision: Number(row.revision),
      sortOrder: Number(row.sort_order), fullPath: paths.get(Number(row.id)) ?? String(row.name),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    })));
    return Response.json({
      group: {
        customValues: await jsonRecordForResponse(group.custom_values),
        id, companyId: Number(group.company_id), code: String(group.code), name: String(group.name), status: String(group.status),
        revision: Number(group.revision), primaryCustomerId: Number(entities.find(entity => entity.isPrimary && entity.status !== "archived")?.id ?? 0) || null,
        entityCount: entities.length, unitCount: units.length, orderCount: Number(group.order_count ?? 0),
        totalAmount: Number(group.total_amount ?? 0), entities, units,
        createdAt: String(group.created_at), updatedAt: String(group.updated_at),
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id);
    if (!id) return Response.json({ error: "客户归属公司编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的修改原因" }, { status: 400 });
    const name = String(payload.name ?? "").trim();
    const code = String(payload.code ?? "").trim();
    const revision = positiveInteger(payload.revision);
    if (!name || name.length > 200 || !code || code.length > 64 || !revision) {
      return Response.json({ error: "客户归属公司名称、编号或版本无效" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM customer_groups WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "客户归属公司不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const before = { code: String(existing.code), name: String(existing.name), status: String(existing.status) };
    const after = { ...before, code, name };
    const changedFields = Object.keys(after).filter(field => before[field as keyof typeof before] !== after[field as keyof typeof after]);
    const outcome = await db.transaction(async transaction => {
      const locked = await transaction.prepare("SELECT revision,custom_values FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ revision: number; custom_values: unknown }>();
      if (!locked || Number(locked.revision) !== revision) return "conflict" as const;
      const duplicate = await transaction.prepare("SELECT id FROM customer_groups WHERE company_id=? AND code=? AND id<>?")
        .bind(companyId, code, id).first();
      if (duplicate) return "duplicate" as const;
      const customValues = await updateCustomerFields(transaction, companyId, "customer_group", locked.custom_values, payload.customValues, changedFields);
      const updated = await transaction.prepare(`UPDATE customer_groups SET code=?,name=?,custom_values=?::jsonb,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(code, name, customValues, id, companyId, revision).first<{ revision: number }>();
      if (!updated) return "conflict" as const;
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "correct", "customer_group", String(id), JSON.stringify({ reason, changedFields, before, after, previousRevision: revision, nextRevision: Number(updated.revision) })).run();
      return { kind: "updated" as const, revision: Number(updated.revision) };
    });
    if (outcome === "conflict") return Response.json({ error: "客户归属公司已被其他工作人员修改，请刷新后重试" }, { status: 409 });
    if (outcome === "duplicate") return Response.json({ error: "当前公司已存在相同客户归属公司编号" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision });
  } catch (error) { return jsonError(error); }
}

export async function DELETE(request: Request, context: RouteContext) {
  return changeGroupStatus(request, context, "archive");
}

export async function PATCH(request: Request, context: RouteContext) {
  return changeGroupStatus(request, context, "restore");
}

async function changeGroupStatus(request: Request, context: RouteContext, action: "archive" | "restore") {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id);
    if (!id) return Response.json({ error: "客户归属公司编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => ({})) as Record<string, unknown>;
    if (action === "restore" && payload.action !== "restore") return Response.json({ error: "不支持的客户归属公司状态操作" }, { status: 400 });
    const reason = correctionReason(payload.reason);
    const revision = positiveInteger(payload.revision);
    if (!reason || !revision) return Response.json({ error: "请填写 4-500 字的操作原因并提供有效版本" }, { status: 400 });
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM customer_groups WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "客户归属公司不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const targetStatus = action === "archive" ? "archived" : "active";
    if (String(existing.status) === targetStatus) {
      return Response.json({ error: action === "archive" ? "客户归属公司已经归档" : "客户归属公司已经恢复" }, { status: 409 });
    }
    const outcome = await db.transaction(async transaction => {
      const locked = await transaction.prepare("SELECT * FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!locked || Number(locked.revision) !== revision) return "conflict" as const;
      if (action === "archive") {
        const activeEntity = await transaction.prepare(`SELECT id FROM customers
          WHERE company_id=? AND customer_group_id=? AND status!='archived' ORDER BY id LIMIT 1 FOR UPDATE`)
          .bind(companyId, id).first();
        if (activeEntity) return "active_entities" as const;
        const activeOrder = await transaction.prepare(`SELECT id FROM orders WHERE company_id=? AND customer_group_id=?
          AND (status NOT IN ('completed','cancelled') OR (status='completed' AND invoice_status!='issued')) LIMIT 1 FOR UPDATE`)
          .bind(companyId, id).first();
        if (activeOrder) return "active_orders" as const;
      }
      const updated = await transaction.prepare(`UPDATE customer_groups SET status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(targetStatus, id, companyId, revision).first<{ revision: number }>();
      if (!updated) return "conflict" as const;
      const before = { code: String(locked.code), name: String(locked.name), status: String(locked.status) };
      const after = { ...before, status: targetStatus };
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, action, "customer_group", String(id), JSON.stringify({ reason, changedFields: ["status"], before, after, previousRevision: revision, nextRevision: Number(updated.revision) })).run();
      return { kind: "updated" as const, revision: Number(updated.revision) };
    });
    if (outcome === "conflict") return Response.json({ error: "客户归属公司已被其他工作人员修改，请刷新后重试" }, { status: 409 });
    if (outcome === "active_entities") return Response.json({ error: "请先归档该客户公司下的全部采购主体" }, { status: 409 });
    if (outcome === "active_orders") return Response.json({ error: "该客户公司存在未完成或待开票订单，不能归档" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome.revision, status: targetStatus });
  } catch (error) { return jsonError(error); }
}
