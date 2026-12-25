import type { PostgresBindValue, PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { assertOnlyKeys, enumValue, jsonRecordForResponse, protectDefinedCustomValues, optionalPositiveInteger, optionalText, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { CRM_ENTITIES, CRM_KINDS, CRM_STAGES, LOSS_CATEGORIES, crmAmount, crmDate, validateCrmStageChange, type CrmEntity, type CrmStage } from "./crm-input";
import { purchaseRequestFingerprint } from "./purchasing-input";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
export type CrmActor = { id: number; displayName: string; canCorrect: boolean; canReadOrders?: boolean };
const TABLES = { contact: "crm_contacts", opportunity: "crm_opportunities", activity: "crm_activities" } as const;
const BASE_KEYS = ["companyId", "entity", "action", "id", "revision", "reason", "requestId"];
const FIELDS = {
  contact: ["customerId", "ownerUserId", "name", "jobTitle", "phone", "email", "notes"],
  opportunity: ["customerId", "contactId", "ownerUserId", "title", "prospectName", "source", "expectedAmount", "expectedCloseDate", "nextFollowUpDate", "notes"],
  activity: ["customerId", "contactId", "opportunityId", "ownerUserId", "kind", "subject", "content", "occurredDate", "dueDate"],
} as const;

const COMMON_JOIN = `LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id JOIN users u ON u.id=r.owner_user_id`;
function recordSelect(entity: CrmEntity) {
  const poolState = entity === "opportunity" ? `,r.expected_amount::text AS expected_amount,
    EXISTS(SELECT 1 FROM crm_pool_entries p WHERE p.company_id=r.company_id AND p.opportunity_id=r.id
      AND p.retired_at IS NULL AND p.owner_user_id IS NULL) AS unclaimed` : "";
  return `SELECT r.*${poolState},c.name AS customer_name,u.display_name AS owner_name${entity !== "contact" ? ",ct.name AS contact_name" : ""}${entity === "activity" ? ",o.title AS opportunity_title" : ""}
    FROM ${TABLES[entity]} r ${COMMON_JOIN}
    ${entity !== "contact" ? "LEFT JOIN crm_contacts ct ON ct.id=r.contact_id AND ct.company_id=r.company_id" : ""}
    ${entity === "activity" ? "LEFT JOIN crm_opportunities o ON o.id=r.opportunity_id AND o.company_id=r.company_id" : ""}`;
}

export async function getCrm(db: Db, companyId: number, actor: CrmActor, params: URLSearchParams) {
  const entity = enumValue(params.get("entity") || "opportunity", CRM_ENTITIES, "CRM资料类型");
  const options = await getOptions(db, companyId, params);
  if (params.get("optionsOnly") === "1") return { options };
  if (params.get("id")) return { ...await getCrmDetail(db, companyId, entity, positiveInteger(params.get("id"), "CRM资料"), actor.canReadOrders), options };
  const page = Math.min(positiveInteger(params.get("page") || 1, "页码"), 1_000_000);
  const pageSize = Math.min(positiveInteger(params.get("pageSize") || 20, "每页条数"), 100);
  const q = optionalText(params.get("q"), "搜索词", 120);
  const bindings: PostgresBindValue[] = [companyId];
  let where = "r.company_id=?";
  if (params.get("includeArchived") !== "1") where += " AND r.status='active'";
  if (params.get("mine") === "1") { where += " AND r.owner_user_id=?"; bindings.push(actor.id); }
  if (params.get("mine") === "1" && entity === "opportunity") {
    where += " AND NOT EXISTS (SELECT 1 FROM crm_pool_entries p WHERE p.company_id=r.company_id AND p.opportunity_id=r.id AND p.retired_at IS NULL AND p.owner_user_id IS NULL)";
  }
  if (params.get("customerId")) { where += " AND r.customer_id=?"; bindings.push(positiveInteger(params.get("customerId"), "客户")); }
  if (entity === "opportunity" && params.get("stage")) { where += " AND r.stage=?"; bindings.push(enumValue(params.get("stage"), CRM_STAGES, "商机阶段")); }
  if (entity === "activity" && params.get("tasksOnly") === "1") where += " AND r.kind='task'";
  if (entity === "activity" && params.get("taskStatus")) { where += " AND r.task_status=?"; bindings.push(enumValue(params.get("taskStatus"), ["open", "done", "cancelled"] as const, "任务状态")); }
  if (q) {
    const column = entity === "contact" ? "r.name" : entity === "opportunity" ? "r.title" : "r.subject";
    where += ` AND (${column} ILIKE ? ESCAPE '!' OR COALESCE(c.name,'') ILIKE ? ESCAPE '!')`;
    const pattern = `%${q.replace(/[!%_]/g, character => `!${character}`)}%`; bindings.push(pattern, pattern);
  }
  const [count, rows, pipeline, tasks] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS total FROM ${TABLES[entity]} r LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id WHERE ${where}`).bind(...bindings).first<Row>(),
    db.prepare(`${recordSelect(entity)} WHERE ${where} ORDER BY r.updated_at DESC,r.id DESC LIMIT ? OFFSET ?`).bind(...bindings, pageSize, (page - 1) * pageSize).all<Row>(),
    db.prepare(`SELECT stage,COUNT(*) AS count,SUM(expected_amount)::text AS amount FROM crm_opportunities WHERE company_id=? AND status='active' GROUP BY stage`).bind(companyId).all<Row>(),
    db.prepare(`SELECT COUNT(*) AS open_count,COUNT(*) FILTER (WHERE due_date<?::date) AS overdue_count FROM crm_activities
      WHERE company_id=? AND kind='task' AND task_status='open' AND status='active'`).bind(businessToday(), companyId).first<Row>(),
  ]);
  return { entity, rows: await Promise.all(rows.results.map(async row => ({ ...mapRecord(entity, row), customValues: await jsonRecordForResponse(row.custom_values_json) }))), total: Number(count?.total ?? 0), page, pageSize, options,
    summary: { pipeline: pipeline.results.map(row => ({ stage: String(row.stage), count: Number(row.count), expectedAmount: String(row.amount ?? "0") })),
      openTaskCount: Number(tasks?.open_count ?? 0), overdueTaskCount: Number(tasks?.overdue_count ?? 0), estimatedOnly: true } };
}

async function getOptions(db: Db, companyId: number, params: URLSearchParams) {
  const query = optionalText(params.get("customerQuery"), "客户搜索词", 120);
  const customerId = optionalPositiveInteger(params.get("contactCustomerId"), "联系人所属客户");
  const [customers, owners, contacts, opportunities] = await Promise.all([
    db.prepare(`SELECT id,code,name FROM customers WHERE company_id=? AND status!='archived' AND (?='' OR name ILIKE ? OR code ILIKE ?) ORDER BY name,id LIMIT 100`)
      .bind(companyId, query, `%${query}%`, `%${query}%`).all<Row>(),
    db.prepare(`SELECT u.id,u.display_name,u.username FROM company_members cm JOIN users u ON u.id=cm.user_id WHERE cm.company_id=? AND cm.status='active' AND u.status='active' ORDER BY u.display_name,u.id`).bind(companyId).all<Row>(),
    customerId ? db.prepare("SELECT id,customer_id,name FROM crm_contacts WHERE company_id=? AND customer_id=? AND status='active' ORDER BY name,id LIMIT 200").bind(companyId, customerId).all<Row>() : Promise.resolve({ results: [] }),
    db.prepare("SELECT id,title,customer_id,contact_id FROM crm_opportunities WHERE company_id=? AND status='active' ORDER BY updated_at DESC,id DESC LIMIT 100").bind(companyId).all<Row>(),
  ]);
  return { customers: customers.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name) })),
    owners: owners.results.map(row => ({ id: Number(row.id), name: String(row.display_name), username: String(row.username) })),
    contacts: contacts.results.map(row => ({ id: Number(row.id), customerId: Number(row.customer_id), name: String(row.name) })),
    opportunities: opportunities.results.map(row => ({ id: Number(row.id), title: String(row.title), customerId: nullableId(row.customer_id), contactId: nullableId(row.contact_id) })) };
}

async function crmFieldLabels(db: Db, companyId: number, entity: CrmEntity, values: unknown) {
  if (!values || !Object.keys(values).length) return {};
  const labels = await db.prepare(`SELECT field_key,label FROM custom_field_definitions
    WHERE company_id=? AND entity_type=? ORDER BY sort_order,id`).bind(companyId,entity).all<Row>();
  return Object.fromEntries(labels.results.map(f => [String(f.field_key),String(f.label)]));
}

// Versions and request receipts are append-only. Keep encrypted values there,
// including past fields no longer offered to new records.
async function openCrmDetail<T extends {record: {customValues?:unknown};versions: {snapshot:unknown}[]}>(detail:T) {
  const versions = await Promise.all(detail.versions.map(async version => {
    const { custom_values_json, ...snapshot } = version.snapshot as Row;
    return { ...version, snapshot: {...snapshot, customValues: await jsonRecordForResponse(custom_values_json)} };
  }));
  return { ...detail, record:{ ...detail.record, customValues:await jsonRecordForResponse(detail.record.customValues) }, versions };
}

export async function getCrmDetail(db: Db, companyId: number, entity: CrmEntity, id: number, canReadOrders = false, forReceipt = false) {
  const row = await db.prepare(`${recordSelect(entity)} WHERE r.company_id=? AND r.id=?`).bind(companyId, id).first<Row>();
  if (!row) throw new AuthError("CRM资料不存在或不属于当前公司", 404, "crm_not_found");
  const versions = await db.prepare(`SELECT v.revision,v.action,v.reason,v.snapshot_json,v.created_at,u.display_name AS actor FROM crm_record_versions v
    JOIN users u ON u.id=v.actor_user_id WHERE v.company_id=? AND v.entity_type=? AND v.entity_id=? ORDER BY v.revision DESC LIMIT 100`).bind(companyId, entity, id).all<Row>();
  const activities = entity === "activity" ? { results: [] as Row[] } : await db.prepare(`${recordSelect("activity")} WHERE r.company_id=? AND r.${entity === "contact" ? "contact_id" : "opportunity_id"}=? ORDER BY r.occurred_date DESC,r.id DESC LIMIT 100`).bind(companyId, id).all<Row>();
  const quotations = entity === "opportunity" && canReadOrders ? await db.prepare(`SELECT q.id,q.quote_number,q.status,q.converted_order_id,o.order_number,
    (SELECT COALESCE(SUM(l.amount_including_tax),0)::text FROM sales_quotation_lines l WHERE l.quotation_id=q.id AND l.company_id=q.company_id) AS amount
    FROM sales_quotations q LEFT JOIN orders o ON o.id=q.converted_order_id AND o.company_id=q.company_id WHERE q.company_id=? AND q.opportunity_id=? ORDER BY q.id DESC LIMIT 21`).bind(companyId, id).all<Row>() : null;
  const detail = { entity, record: { ...mapRecord(entity,row), customValues: row.custom_values_json,
    customLabels: await crmFieldLabels(db,companyId,entity,row.custom_values_json) }, ...(quotations ? { relatedQuotations: quotations.results.slice(0, 20).map(quote => ({ id: Number(quote.id), quoteNumber: String(quote.quote_number), status: String(quote.status),
    amountIncludingTax: String(quote.amount), convertedOrderId: nullableId(quote.converted_order_id), convertedOrderNumber: String(quote.order_number ?? "") })), relatedQuotationsHasMore: quotations.results.length > 20 } : {}), versions: versions.results.map(version => ({ revision: Number(version.revision), action: String(version.action),
    reason: String(version.reason), snapshot: typeof version.snapshot_json === "string" ? JSON.parse(version.snapshot_json) : version.snapshot_json, actor: String(version.actor), createdAt: String(version.created_at) })),
    activities: activities.results.map(activity => mapRecord("activity", activity)) };
  return forReceipt ? detail : openCrmDetail(detail);
}

export async function mutateCrm(db: Db, companyId: number, actor: CrmActor, body: Row) {
  const entity = enumValue(body.entity, CRM_ENTITIES, "CRM资料类型");
  const action = enumValue(body.action, ["create", "update", "progress", "complete", "archive", "restore", "cancel"] as const, "CRM操作");
  const administrative = ["update", "archive", "restore", "cancel"].includes(action);
  if (administrative && !actor.canCorrect) throw new AuthError("更正、归档或恢复资料需要管理员权限", 403, "crm_correction_forbidden");
  const allowed = action === "create" || action === "update" ? [...FIELDS[entity], "customValues"] : action === "progress" ? ["stage", "nextFollowUpDate", ...(body.stage === "lost" ? ["lossCategory"] : [])] : action === "complete" ? ["completionNote"] : [];
  assertOnlyKeys(body, [...BASE_KEYS, ...allowed]);
  if (action === "progress" && entity !== "opportunity") throw new AuthError("只有商机可以更新阶段", 400, "crm_action_invalid");
  if ((action === "complete" || action === "cancel") && entity !== "activity") throw new AuthError("只有跟进任务可以完成或取消", 400, "crm_action_invalid");
  if (typeof body.requestId !== "string" || body.requestId.length < 8 || body.requestId.length > 120 || body.requestId.trim() !== body.requestId) {
    throw new AuthError("缺少有效的保存请求编号，请刷新页面后重试", 400, "crm_request_id_required");
  }
  const requestId = body.requestId;
  const requestHash = purchaseRequestFingerprint({ ...body, companyId });
  const reason = action === "create" ? optionalText(body.reason, "创建说明", 500) || "新建CRM资料" : requiredText(body.reason, "操作原因", 500);
  return db.transaction(async transaction => {
    const company = await transaction.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    // Read the receipt before checking the current revision: a committed retry
    // deliberately contains the old revision and must not mutate the record again.
    const receipt = await transaction.prepare("SELECT request_hash,actor_user_id,response_json FROM crm_mutation_requests WHERE company_id=? AND request_id=?")
      .bind(companyId, requestId).first<Row>();
    if (receipt) {
      if (Number(receipt.actor_user_id) !== actor.id || receipt.request_hash !== requestHash) {
        throw new AuthError("此保存请求编号已用于其他内容或操作人，请确认上次保存结果后重试", 409, "crm_request_conflict");
      }
      const saved = (typeof receipt.response_json === "string" ? JSON.parse(receipt.response_json) : receipt.response_json) as Awaited<ReturnType<typeof getCrmDetail>>;
      return { ok: true, ...await openCrmDetail(projectMutationDetail(saved, actor.canReadOrders)), replayed: true };
    }
    const returning = `*${entity === "opportunity" ? ",expected_amount::text AS expected_amount" : ""}`;
    const existing = action === "create" ? null : await transaction.prepare(`SELECT ${returning} FROM ${TABLES[entity]} WHERE id=? AND company_id=? FOR UPDATE`)
      .bind(positiveInteger(body.id, "CRM资料编号"), companyId).first<Row>();
    if (action !== "create" && !existing) throw new AuthError("CRM资料不存在或不属于当前公司", 404, "crm_not_found");
    if (existing && Number(existing.revision) !== positiveInteger(body.revision, "资料版本")) throw new AuthError("资料已被其他人修改，请刷新后重试", 409, "crm_revision_conflict");
    if (existing?.status === "archived" && action !== "restore") throw new AuthError("已归档资料须先由管理员恢复", 409, "crm_archived");
    if (action === "restore" && existing?.status !== "archived") throw new AuthError("资料尚未归档", 409, "crm_not_archived");
    if (existing && !actor.canCorrect && Number(existing.owner_user_id) !== actor.id) throw new AuthError("只有负责人或管理员可以推进此资料", 403, "crm_owner_required");
    if (entity === "opportunity" && existing && (action === "progress" ||
        (action === "update" && body.ownerUserId != null && Number(body.ownerUserId) !== Number(existing.owner_user_id)))) {
      const pooled = await transaction.prepare(`SELECT owner_user_id FROM crm_pool_entries
        WHERE company_id=? AND opportunity_id=? AND retired_at IS NULL`).bind(companyId, Number(existing.id)).first<Row>();
      if (pooled && (action === "update" || !pooled.owner_user_id)) {
        throw new AuthError("请在线索池领取或指派此商机，再由负责人跟进", 409, "crm_pool_assignment_required");
      }
    }
    let next: Record<string, PostgresBindValue>;
    if (action === "create" || action === "update") {
      next = await validateFields(transaction, companyId, actor, entity, body, existing);
      const preserved = await jsonRecordForResponse(existing?.custom_values_json);
      next.custom_values_json = await protectDefinedCustomValues(transaction,companyId,entity,body.customValues,preserved);
    }
    else if (action === "progress") {
      const stage = enumValue(body.stage, CRM_STAGES, "商机阶段");
      try { validateCrmStageChange(String(existing!.stage) as CrmStage, stage, actor.canCorrect); }
      catch (error) { throw new AuthError((error as Error).message, 409, "crm_stage_transition_invalid"); }
      // Reclassifying a loss keeps the original wording. The new explanation
      // belongs to this revision and remains visible in the immutable history.
      const reclassifying = stage === "lost" && existing!.stage === "lost";
      const lossCategory = body.lossCategory !== undefined
        ? enumValue(body.lossCategory, LOSS_CATEGORIES, "失单分类")
        : reclassifying ? existing!.loss_category as string | null : null;
      next = { stage, stage_reason: reclassifying ? String(existing!.stage_reason) : reason, loss_category: lossCategory,
        next_follow_up_date: dateInput(body.nextFollowUpDate, "下次跟进日期"),
        closed_at: stage === "won" || stage === "lost" ? (existing!.stage === stage ? String(existing!.closed_at) : new Date().toISOString()) : null };
      if (stage === "won" || stage === "lost") next.next_follow_up_date = null;
    } else if (action === "complete" || action === "cancel") {
      if (existing!.kind !== "task" || existing!.task_status !== "open") throw new AuthError("只有未完成任务可以执行此操作", 409, "crm_task_not_open");
      next = { task_status: action === "complete" ? "done" : "cancelled", completed_at: action === "complete" ? new Date().toISOString() : null,
        completion_note: action === "complete" ? requiredText(body.completionNote, "完成记录", 3000) : reason };
    } else next = { status: action === "archive" ? "archived" : "active" };
    if (action === "restore") {
      await requireOwner(transaction, companyId, Number(existing!.owner_user_id));
      if (existing!.customer_id) await requireCustomer(transaction, companyId, Number(existing!.customer_id));
    }
    const keys = Object.keys(next);
    const saved = action === "create"
      ? await transaction.prepare(`INSERT INTO ${TABLES[entity]} (company_id,${keys.join(",")},created_by_user_id) VALUES (?,${keys.map(() => "?").join(",")},?) RETURNING ${returning}`)
        .bind(companyId, ...keys.map(key => next[key]), actor.id).first<Row>()
      : await transaction.prepare(`UPDATE ${TABLES[entity]} SET ${keys.map(key => `${key}=?`).join(",")},revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND revision=? RETURNING ${returning}`).bind(...keys.map(key => next[key]), Number(existing!.id), companyId, Number(existing!.revision)).first<Row>();
    if (!saved) throw new AuthError("资料版本冲突，请刷新后重试", 409, "crm_revision_conflict");
    await preserveChange(transaction, companyId, actor, entity, action, reason, existing, saved, keys);
    // Linking a previously unregistered prospect must carry its historical followups
    // into the same customer dossier, with a new immutable version for each record.
    if (entity === "opportunity" && action === "update" && !existing!.customer_id && saved.customer_id) {
      const linked = await transaction.prepare("SELECT * FROM crm_activities WHERE company_id=? AND opportunity_id=? FOR UPDATE").bind(companyId, Number(saved.id)).all<Row>();
      for (const activity of linked.results) {
        if (activity.customer_id && Number(activity.customer_id) !== Number(saved.customer_id)) throw new AuthError("已有跟进的客户归属不一致，请先核对资料", 409, "crm_customer_mismatch");
        if (Number(activity.customer_id) === Number(saved.customer_id)) continue;
        const linkedRecord = await transaction.prepare(`UPDATE crm_activities SET customer_id=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revision=? RETURNING *`)
          .bind(Number(saved.customer_id), Number(activity.id), companyId, Number(activity.revision)).first<Row>();
        if (!linkedRecord) throw new AuthError("跟进资料已变化，请刷新后重试", 409, "crm_revision_conflict");
        await preserveChange(transaction, companyId, actor, "activity", "link_customer", `商机关联正式客户：${reason}`, activity, linkedRecord, ["customer_id"]);
      }
    }
    // Include the response in the same commit as the business record and audit.
    // A failed detail read or receipt insert must not leave a successful write
    // looking like a failed creation to the browser.
    const detail = await getCrmDetail(transaction, companyId, entity, Number(saved.id), actor.canReadOrders, true);
    await transaction.prepare(`INSERT INTO crm_mutation_requests(company_id,request_id,request_hash,actor_user_id,entity_type,entity_id,revision,action,response_json)
      VALUES (?,?,?,?,?,?,?,?,?::jsonb)`).bind(companyId, requestId, requestHash, actor.id, entity, Number(saved.id), Number(saved.revision), action, JSON.stringify(detail)).run();
    return { ok: true, ...await openCrmDetail(projectMutationDetail(detail, actor.canReadOrders)), replayed: false };
  });
}

function projectMutationDetail(detail: Awaited<ReturnType<typeof getCrmDetail>>, canReadOrders = false) {
  if (canReadOrders) return detail;
  // Authorization is checked on every request, including replay. Do not replay
  // quotation amounts from a receipt after this actor loses order-read access.
  const { relatedQuotations: _quotes, relatedQuotationsHasMore: _hasMore, ...crmDetail } = detail;
  void _quotes; void _hasMore;
  return crmDetail;
}

async function validateFields(db: Db, companyId: number, actor: CrmActor, entity: CrmEntity, body: Row, before: Row | null) {
  const read = (key: string, column: string, fallback: unknown = "") => Object.hasOwn(body, key) ? body[key] : before?.[column] ?? fallback;
  const ownerUserId = positiveInteger(read("ownerUserId", "owner_user_id", actor.id), "负责人");
  if (ownerUserId !== actor.id && !actor.canCorrect) throw new AuthError("分配他人负责需要管理员权限", 403, "crm_assignment_forbidden");
  await requireOwner(db, companyId, ownerUserId);
  let customerId = optionalPositiveInteger(read("customerId", "customer_id", null), "客户");
  const contactId = entity === "contact" ? null : optionalPositiveInteger(read("contactId", "contact_id", null), "联系人");
  const opportunityId = entity === "activity" ? optionalPositiveInteger(read("opportunityId", "opportunity_id", null), "关联商机") : null;
  if (opportunityId) {
    const opportunity = await db.prepare(`SELECT id,customer_id FROM crm_opportunities o WHERE id=? AND company_id=? AND status='active'
      AND NOT EXISTS (SELECT 1 FROM crm_pool_entries p WHERE p.company_id=o.company_id AND p.opportunity_id=o.id
        AND p.retired_at IS NULL AND p.owner_user_id IS NULL) FOR SHARE`).bind(opportunityId, companyId).first<Row>();
    if (!opportunity) throw new AuthError("关联商机不存在、已归档或不属于当前公司", 409, "crm_opportunity_invalid");
    const opportunityCustomer = nullableId(opportunity.customer_id);
    if (customerId && customerId !== opportunityCustomer) throw new AuthError("活动客户与商机客户不一致", 409, "crm_customer_mismatch");
    customerId = opportunityCustomer;
  }
  if (customerId) await requireCustomer(db, companyId, customerId);
  if (contactId) {
    const contact = await db.prepare("SELECT id,customer_id FROM crm_contacts WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(contactId, companyId).first<Row>();
    if (!contact || !customerId || Number(contact.customer_id) !== customerId) throw new AuthError("联系人必须属于所选客户且处于启用状态", 409, "crm_contact_invalid");
  }
  const common = { owner_user_id: ownerUserId, customer_id: customerId };
  if (entity === "contact") {
    if (!customerId) throw new AuthError("请选择联系人所属客户", 400, "crm_customer_required");
    const email = optionalText(read("email", "email"), "邮箱", 254).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthError("邮箱格式不正确", 400, "crm_email_invalid");
    return { ...common, name: requiredText(read("name", "name"), "联系人姓名", 100), job_title: optionalText(read("jobTitle", "job_title"), "职位", 100),
      phone: optionalText(read("phone", "phone"), "联系电话", 50), email, notes: optionalText(read("notes", "notes"), "备注", 3000) };
  }
  if (entity === "opportunity") {
    const prospectName = optionalText(read("prospectName", "prospect_name"), "潜在客户名称", 200);
    if (!customerId && !prospectName) throw new AuthError("请选择已有客户或填写潜在客户名称", 400, "crm_prospect_required");
    let amount: string; try { amount = crmAmount(read("expectedAmount", "expected_amount", "0")); } catch (error) { throw new AuthError((error as Error).message, 400, "crm_amount_invalid"); }
    // Customer/contact identity cannot diverge from existing linked activities.
    if (before && customerId !== nullableId(before.customer_id)) {
      const quotation = await db.prepare("SELECT id FROM sales_quotations WHERE company_id=? AND opportunity_id=? LIMIT 1").bind(companyId, Number(before.id)).first();
      if (quotation) throw new AuthError("商机已关联报价，不能改变客户归属；报价和已转订单会继续保留关联", 409, "crm_quoted_customer_immutable");
    }
    if (before && (customerId !== nullableId(before.customer_id) || contactId !== nullableId(before.contact_id))) {
      const activity = await db.prepare("SELECT id FROM crm_activities WHERE company_id=? AND opportunity_id=? LIMIT 1").bind(companyId, Number(before.id)).first();
      const linkingProspect = before.customer_id == null && customerId != null;
      if (activity && !linkingProspect) throw new AuthError("商机已有跟进记录，不能直接改变客户或主联系人；请在原归属下继续跟进或新建商机", 409, "crm_linked_identity_immutable");
    }
    return { ...common, contact_id: contactId, title: requiredText(read("title", "title"), "商机标题", 200), prospect_name: prospectName,
      source: optionalText(read("source", "source"), "线索来源", 100), expected_amount: amount,
      expected_close_date: dateInput(read("expectedCloseDate", "expected_close_date", null), "预计成交日期"),
      next_follow_up_date: before && ["won", "lost"].includes(String(before.stage)) ? null : dateInput(read("nextFollowUpDate", "next_follow_up_date", null), "下次跟进日期"),
      notes: optionalText(read("notes", "notes"), "需求说明", 5000) };
  }
  if (!customerId && !opportunityId) throw new AuthError("请选择活动所属客户或商机", 400, "crm_activity_link_required");
  const kind = enumValue(read("kind", "kind", "note"), CRM_KINDS, "活动类型");
  if (before && String(before.kind) !== kind) throw new AuthError("跟进记录类型不可改变，请新建正确类型的记录并归档旧记录", 409, "crm_kind_immutable");
  const occurredDate = dateInput(read("occurredDate", "occurred_date", businessToday()), "业务日期", true);
  if (kind !== "task" && occurredDate! > businessToday()) throw new AuthError("已发生的跟进记录不能填写未来日期，请改建待办任务", 400, "crm_future_activity");
  const result: Record<string, PostgresBindValue> = { ...common, contact_id: contactId, opportunity_id: opportunityId, kind,
    subject: requiredText(read("subject", "subject"), "跟进主题", 200), content: optionalText(read("content", "content"), "跟进内容", 5000),
    occurred_date: occurredDate, due_date: kind === "task" ? dateInput(read("dueDate", "due_date", null), "任务截止日期", true) : null };
  if (!before) { result.task_status = kind === "task" ? "open" : "done"; result.completed_at = kind === "task" ? null : new Date().toISOString(); }
  return result;
}

async function requireOwner(db: Db, companyId: number, userId: number) {
  const member = await db.prepare(`SELECT cm.user_id FROM company_members cm JOIN users u ON u.id=cm.user_id
    WHERE cm.company_id=? AND cm.user_id=? AND cm.status='active' AND u.status='active' FOR SHARE OF cm,u`).bind(companyId, userId).first();
  if (!member) throw new AuthError("负责人必须是当前公司的有效成员", 409, "crm_owner_invalid");
}
async function preserveChange(db: Db, companyId: number, actor: CrmActor, entity: CrmEntity, action: string, reason: string, before: Row | null, saved: Row, fields: string[]) {
  const customLabels = await crmFieldLabels(db,companyId,entity,saved.custom_values_json);
  await db.prepare(`INSERT INTO crm_record_versions (company_id,entity_type,entity_id,revision,action,reason,snapshot_json,actor_user_id)
    VALUES (?,?,?,?,?,?,?::jsonb,?)`).bind(companyId, entity, Number(saved.id), Number(saved.revision), action, reason, JSON.stringify({...saved,customLabels}), actor.id).run();
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`)
    .bind(companyId, actor.id, actor.displayName, action, `crm_${entity}`, String(saved.id), safeAuditJson({ reason, previousRevision: Number(before?.revision ?? 0),
      nextRevision: Number(saved.revision), changedFields: fields, previousStage: before?.stage, stage: saved.stage, previousOwnerUserId: before?.owner_user_id,
      lossCategory: saved.loss_category, ownerUserId: saved.owner_user_id, previousCustomerId: before?.customer_id, customerId: saved.customer_id, revenuePosted: false })).run();
}
// Called in the same transaction as a pool assignment. A claim grants no right to
// rewrite CRM fields. Only the current assignee of an active entry may be copied.
export async function syncPoolOpportunityOwner(db: Db, companyId: number, actor: CrmActor, entryId: number) {
  const before = await db.prepare(`SELECT o.*,o.expected_amount::text AS expected_amount,p.owner_user_id AS assignee
    FROM crm_pool_entries p JOIN crm_opportunities o ON o.company_id=p.company_id AND o.id=p.opportunity_id
    WHERE p.company_id=? AND p.id=? AND p.retired_at IS NULL AND p.owner_user_id IS NOT NULL
      AND o.status='active' AND o.closed_at IS NULL FOR UPDATE OF o,p`).bind(companyId, entryId).first<Row>();
  if (!before || (!actor.canCorrect && before.assignee !== actor.id)) {
    throw new AuthError("商机归属已变化，请刷新后再试", 409, "crm_pool_assignment_conflict");
  }
  if (before.owner_user_id === before.assignee) return;
  const saved = await db.prepare(`UPDATE crm_opportunities SET owner_user_id=?,revision=revision+1,updated_at=now()
    WHERE company_id=? AND id=? AND revision=? RETURNING *,expected_amount::text AS expected_amount`)
    .bind(Number(before.assignee), companyId, Number(before.id), Number(before.revision)).first<Row>();
  if (!saved) throw new AuthError("商机已更新，请刷新后再试", 409, "crm_revision_conflict");
  await preserveChange(db, companyId, actor, "opportunity", "update", "线索池变更负责人", before, saved, ["owner_user_id"]);
}

async function requireCustomer(db: Db, companyId: number, customerId: number) {
  const customer = await db.prepare("SELECT id FROM customers WHERE id=? AND company_id=? AND status!='archived' FOR SHARE").bind(customerId, companyId).first();
  if (!customer) throw new AuthError("客户不存在、已归档或不属于当前公司", 409, "crm_customer_invalid");
}
function nullableId(value: unknown) { return value == null || value === "" ? null : Number(value); }
function dateInput(value: unknown, label: string, required = false) { try { return crmDate(value, label, required); } catch (error) { throw new AuthError((error as Error).message, 400, "crm_date_invalid"); } }
function mapRecord(entity: CrmEntity, row: Row) {
  const common = { id: Number(row.id), revision: Number(row.revision), customerId: nullableId(row.customer_id), customerName: String(row.customer_name ?? ""),
    ownerUserId: Number(row.owner_user_id), ownerName: String(row.owner_name ?? ""), status: String(row.status), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
  if (entity === "contact") return { ...common, name: String(row.name), jobTitle: String(row.job_title), phone: String(row.phone), email: String(row.email), notes: String(row.notes) };
  const linked = { ...common, contactId: nullableId(row.contact_id), contactName: String(row.contact_name ?? "") };
  if (entity === "opportunity") return { ...linked, unclaimed: row.unclaimed === true, ownerName: row.unclaimed ? "公海待领取" : linked.ownerName,
    title: String(row.title), prospectName: String(row.prospect_name), source: String(row.source), expectedAmount: String(row.expected_amount),
    expectedCloseDate: row.expected_close_date == null ? null : String(row.expected_close_date), nextFollowUpDate: row.next_follow_up_date == null ? null : String(row.next_follow_up_date),
    stage: String(row.stage), stageReason: String(row.stage_reason), lossCategory: row.loss_category == null ? null : String(row.loss_category),
    notes: String(row.notes), closedAt: row.closed_at == null ? null : String(row.closed_at) };
  return { ...linked, opportunityId: nullableId(row.opportunity_id), opportunityTitle: String(row.opportunity_title ?? ""), kind: String(row.kind), subject: String(row.subject), content: String(row.content),
    occurredDate: String(row.occurred_date), dueDate: row.due_date == null ? null : String(row.due_date), taskStatus: String(row.task_status), completionNote: String(row.completion_note),
    completedAt: row.completed_at == null ? null : String(row.completed_at) };
}
