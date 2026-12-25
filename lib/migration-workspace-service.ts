import { createHash } from "node:crypto";
import { DUPLICATE, migrationIndex } from "./migration-data-engine";
import { orderMigrationRows } from "./migration-dependencies";
import type { PostgresDatabase, PostgresBindValue } from "../db/postgres-compat";
import { ENTITY_FIELDS, MODULE_ENTITIES, jsonObject, type EntityType, type MigrationModule } from "./migration-v2";
import { encryptSecret } from "./secrets";
import { assertOnlyKeys, jsonRecord, plainObject, positiveInteger, protectDefinedCustomValues, protectJsonRecord, protectLoadedCustomValues, requiredText, safeAuditJson } from "./enterprise-api-security";
import { commitPlainProducts, persistProductValidation, plainRepeatProducts } from "./growth-migration-products";
import { MIGRATION_COMMIT_ENTITIES, TABLES, add, defaultExternalKey, dependencyMatches, fault, key, mapValues, normalize, prepare, provider, rawValues, resolveMigrationFieldMapping, supported, text, type MasterType, type Prepared, type Row } from "./migration-workspace-model";
import { migrationConflicts, migrationResultIds } from "./migration-workspace-lookups";
import { reviewMigrationProductHierarchy } from "./product-hierarchy-review";
type Db = PostgresDatabase;
type Actor = { id: number; displayName: string };
export function validateMigrationProjectId(id: string) { if (!/^[A-Za-z0-9_-]{3,100}$/.test(id)) throw fault("迁移项目编号无效"); }
async function project(db: Db, companyId: number, id: string, revision?: unknown) {
  validateMigrationProjectId(id);
  const p = await db.prepare(`SELECT * FROM migration_projects WHERE company_id=? AND id=?${revision === undefined ? "" : " FOR UPDATE"}`).bind(companyId, id).first<Row>();
  if (!p) throw fault("迁移项目不存在或不属于当前公司", "migration_not_found", 404);
  if (revision !== undefined) {
    if (Number(p.revision) !== positiveInteger(revision, "项目版本")) throw fault("项目已更新，请刷新后重试", "migration_revision_conflict", 409);
    if (["analyzing", "committing", "committed", "cancelled"].includes(String(p.status))) throw fault("当前项目状态不可修改", "migration_state_conflict", 409);
  }
  return p;
}
async function lock(db: Db, companyId: number) {
  await db.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-migration-workspace-v1'),?)").bind(companyId).run();
  if (!await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first()) throw fault("公司不存在或已停用", "company_not_found", 404);
}
async function audit(db: Db, companyId: number, actor: Actor, id: string, action: string, detail: Row) {
  await db.prepare("INSERT INTO audit_logs(company_id,actor,actor_user_id,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, actor.displayName, actor.id, action, "migration_project", id, safeAuditJson(detail)).run();
}
async function bump(db: Db, companyId: number, id: string) {
  const p = await db.prepare("UPDATE migration_projects SET revision=revision+1,updated_at=now() WHERE company_id=? AND id=? RETURNING revision").bind(companyId, id).first<Row>(); return Number(p!.revision);
}
async function rows(db: Db, companyId: number, projectId: string) {
  const r = await db.prepare("SELECT r.*,f.module FROM migration_records r JOIN migration_files f ON f.id=r.file_id AND f.company_id=r.company_id WHERE r.company_id=? AND r.project_id=? ORDER BY r.id LIMIT 5001").bind(companyId, projectId).all<Row>();
  if (r.results.length > 5000) throw fault("当前工作区最多校验5000行，请拆分迁移项目", "migration_project_too_large", 413); return r.results;
}
async function findLocal(db: Db, companyId: number, entity: MasterType, code: string | number, byId = false, customerCode?: string): Promise<Row | null> {
  const column = byId ? "id" : entity === "employee" ? "employee_code" : "code";
  const scope = entity === "customer_org_unit" && !byId ? " AND customer_id IN (SELECT id FROM customers WHERE company_id=? AND upper(btrim(code))=?)" : "";
  return db.prepare(`SELECT * FROM ${TABLES[entity]} WHERE company_id=? AND ${byId ? `${column}=?` : `upper(btrim(${column}))=?`}${scope}`).bind(companyId, byId ? Number(code) : key(code), ...(scope ? [companyId, key(customerCode)] : [])).first<Row>();
}
async function linkTarget(db: Db, companyId: number, pr: Row, entity: MasterType, externalKey: string) {
  return db.prepare("SELECT local_entity_id,record_id FROM migration_entity_links WHERE company_id=? AND lower(btrim(source_provider))=? AND entity_type=? AND upper(btrim(external_key))=?").bind(companyId, provider(pr), entity, key(externalKey)).first<Row>();
}
async function validate(db: Db, companyId: number, pr: Row, selected: Prepared[], all: Prepared[], committing = false) {
  selected.forEach(normalize);
  reviewMigrationProductHierarchy(selected, all);
  const conflicts = await migrationConflicts(db, companyId, pr, selected);
  const dependencyIds = new Map<string, number | null>();
  // Classify against the entire project, but never submit unselected dependencies.
  const scope = committing ? selected : all;
  const active = scope.filter(p => p.row.status !== "committed" && p.decision !== "skip"), byId = new Map(scope.map(p => [p.id, p])), edges = new Map<number, number[]>();
  const index = await migrationIndex(active, selected.length);
  const productDefinitions = plainRepeatProducts(pr, selected, committing)
    ? (await db.prepare(`SELECT field_key,label,data_type,required,options_json,validation_json
        FROM custom_field_definitions WHERE company_id=? AND entity_type='product' AND status='active'
        ORDER BY sort_order,id FOR SHARE`).bind(companyId).all<Row>()).results
    : null;
  for (const p of selected) {
    if (p.decision === "skip" || !supported(p.entity)) continue;
    const n = p.normalized;
    const [duplicates, references] = index.byId.get(p.id)!;
    if (duplicates & DUPLICATE.source) add(p, "externalKey", "同一项目来源键重复，请修正或跳过重复行", "migration_duplicate_source_key");
    if (duplicates & DUPLICATE.code) add(p, "code", "同一项目存在重复目标编码", "migration_duplicate_code");
    try {
      if (productDefinitions) {
        const submitted = jsonRecord(p.customValues, "自定义字段");
        p.customProtected = await protectLoadedCustomValues(submitted, { ...submitted }, productDefinitions);
      } else p.customProtected = await protectDefinedCustomValues(db, companyId, p.entity, p.customValues);
    } catch (e) { add(p, "customValues", e instanceof Error ? e.message : "自定义字段无效", "migration_custom_invalid"); }
    const conflict = conflicts.get(p.id)!;
    if (conflict.link_target !== null && (p.decision !== "reuse" || Number(conflict.link_target) !== p.targetId)) add(p, "externalKey", "此来源键已绑定档案，只能显式复用原档案", "migration_source_already_linked");
    if (conflict.alias_target !== null && (p.decision !== "reuse" || Number(conflict.alias_target) !== p.targetId)) add(p, "externalKey", "来源商品编码已绑定另一商品，请核对并显式复用", "migration_external_code_conflict");
    if (p.decision === "reuse") {
      const target = p.targetId ? await findLocal(db, companyId, p.entity, p.targetId, true) : null;
      if (!target) add(p, "targetId", "复用目标不存在或不属于当前公司", "migration_target_invalid");
      else {
        if (text(target.name) !== text(n.name)) add(p, "name", "复用目标名称不同，请核对身份，不会覆盖既有档案", "migration_identity_conflict");
        if (p.entity === "product" && text(target.unit) !== text(n.unit)) add(p, "unit", "复用商品计量单位不同，不能直接迁移原数量", "migration_unit_conflict");
        if ((p.entity === "customer" || p.entity === "supplier") && key(target.tax_number) !== key(n.taxNumber)) add(p, "taxNumber", "复用目标税号不一致", "migration_identity_conflict");
        if (p.entity === "customer_org_unit") {
          const owner = await findLocal(db, companyId, "customer", text(n.customerCode));
          if (!owner || Number(owner.id) !== Number(target.customer_id)) add(p, "customerCode", "不能将客户部门复用到另一客户", "migration_identity_conflict");
        }
        p.issues.push({ field: "decision", code: "migration_reuse_no_update", message: "复用仅建立来源关联，不修改既有档案字段", severity: "warning" });
      }
    } else if (p.decision === "create" && conflict.code_exists) add(p, "code", "编码已存在，请显式复用此档案或修改编码", "migration_code_exists");
    else if (p.decision !== "create") add(p, "decision", "请选择create/reuse/skip");
    if (n.taxNumber && p.decision === "create" && (p.entity === "customer" || p.entity === "supplier")) {
      if (conflict.tax_exists) add(p, "taxNumber", "税号已被本公司档案使用", "migration_tax_exists");
      if (duplicates & DUPLICATE.tax) add(p, "taxNumber", "迁移记录中税号重复", "migration_tax_duplicate");
    }
    for (const [i, dep] of p.dependencies.entries()) {
      const ref = references[i];
      if (ref < 0) { add(p, dep.field, "依赖编码匹配多条记录，请消除歧义", "migration_dependency_ambiguous"); continue; }
      if (ref > 0) { edges.set(p.id, [...(edges.get(p.id) ?? []), active[ref - 1].id]); continue; }
      // Many rows share a department, supplier or customer group. Keep the
      // staged-first resolution order and cache only IDs within this validation.
      const lookup = JSON.stringify([dep.entity, dep.scope, dep.key]);
      let targetId = dependencyIds.get(lookup);
      if (targetId === undefined) {
        const reference = await linkTarget(db, companyId, pr, dep.entity, dep.scope ? `${dep.scope}/${dep.key}` : dep.key);
        const target = reference ? await findLocal(db, companyId, dep.entity, Number(reference.local_entity_id), true) : await findLocal(db, companyId, dep.entity, dep.key, false, dep.scope);
        targetId = target ? Number(target.id) : null;
        dependencyIds.set(lookup, targetId);
      }
      if (targetId === null) add(p, dep.field, `关联资料${dep.key}不存在；须同批选中依赖资料或先导入`, "migration_dependency_missing"); else p.resolved[dep.field] = targetId;
    }
    if (p.decision === "reuse" && p.targetId) {
      const target = await findLocal(db, companyId, p.entity, p.targetId, true);
      const columns: Record<string, string> = { parentCode: "parent_id", departmentCode: "department_id", categoryCode: "category_id", brandCode: "brand_id", supplierCode: "primary_supplier_id", groupCode: "customer_group_id", customerCode: "customer_id" };
      for (const [i, dep] of p.dependencies.entries()) {
        const staged = active[Math.abs(references[i]) - 1];
        const targetId = staged ? (staged.decision === "reuse" ? staged.targetId : null) : p.resolved[dep.field];
        if (target && columns[dep.field] && (!targetId || Number(target[columns[dep.field]]) !== targetId)) add(p, dep.field, "复用目标的归属关系不同，不能把不同部门或客户合并", "migration_reuse_relationship_conflict");
      }
    }
  }
  return { ordered: orderMigrationRows(selected, byId, edges), edges, engine: index.engine };
}
async function recordHistory(db: Db, companyId: number, projectId: string, p: Prepared, actor: Actor, reason: string) {
  await db.prepare("INSERT INTO migration_record_versions(company_id,project_id,record_id,revision,snapshot_encrypted,reason,created_by_user_id) VALUES (?,?,?,?,?,?,?) ON CONFLICT (company_id,record_id,revision) DO NOTHING")
    .bind(companyId, projectId, p.id, Number(p.row.revision), await encryptSecret(JSON.stringify(p.row)), reason, actor.id).run();
}
async function persistValidation(db: Db, companyId: number, projectId: string, p: Prepared, actor: Actor, reason: string) {
  await recordHistory(db, companyId, projectId, p, actor, reason);
  await db.prepare("UPDATE migration_issues SET status='resolved',resolved_by_user_id=?,resolved_at=now(),updated_at=now(),resolution_json=?::jsonb WHERE company_id=? AND project_id=? AND record_id=? AND status='open'")
    .bind(actor.id, JSON.stringify({ method: "workspace_revalidation", recordRevision: Number(p.row.revision) + 1 }), companyId, projectId, p.id).run();
  for (const i of p.issues) await db.prepare("INSERT INTO migration_issues(company_id,project_id,record_id,severity,code,field,message) VALUES (?,?,?,?,?,?,?)").bind(companyId, projectId, p.id, i.severity, i.code, i.field, i.message).run();
  const proposal = { ...jsonObject(p.row.proposed_json), workspace: { initialized: true, decision: p.decision, targetId: p.targetId, validated: true } };
  const status = p.decision === "skip" ? "skipped" : p.issues.some(i => i.severity === "blocking") ? "blocked" : "ready";
  await db.prepare("UPDATE migration_records SET external_key=?,normalized_json=?::jsonb,custom_values_json=?::jsonb,proposed_json=?::jsonb,status=?,revision=revision+1,updated_at=now() WHERE company_id=? AND project_id=? AND id=?")
    .bind(p.externalKey || null, await protectJsonRecord(p.normalized), await protectJsonRecord(p.customValues), JSON.stringify(proposal), status, companyId, projectId, p.id).run();
  return status;
}
function ids(value: unknown, max = 500) {
  if (!Array.isArray(value) || !value.length || value.length > max) throw fault(`请选择1至${max}条记录`, "migration_selection_invalid");
  const result = value.map(v => positiveInteger(v, "记录编号")); if (new Set(result).size !== result.length) throw fault("记录编号不能重复"); return result;
}
async function hasResult(db: Db, companyId: number, id: number) { return Boolean(await db.prepare("SELECT id FROM migration_results WHERE company_id=? AND record_id=?").bind(companyId, id).first()); }
export async function validateMigrationWorkspace(db: Db, companyId: number, projectId: string, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "projectRevision", "recordIds"]);
  return db.transaction(async tx => {
    await lock(tx, companyId); const pr = await project(tx, companyId, projectId, payload.projectRevision), all = await Promise.all((await rows(tx, companyId, projectId)).map(prepare));
    const selection = payload.recordIds === undefined ? null : new Set(ids(payload.recordIds, 5000));
    const candidates = all.filter(p => p.row.status !== "committed" && (!selection || selection.has(p.id)));
    const completed = await migrationResultIds(tx, companyId, candidates);
    const selected = candidates.filter(p => !completed.has(p.id));
    if (selection && selected.length !== selection.size) throw fault("所选记录不存在、已提交或不属于项目", "migration_selection_invalid", 409);
    const { engine } = await validate(tx, companyId, pr, selected, all);
    const counts = { validated: selected.length, ready: 0, blocked: 0, skipped: 0 };
    if (plainRepeatProducts(pr, selected, false) && selected.every(p => p.customProtected === "{}")) {
      await persistProductValidation(tx, companyId, projectId, selected, actor.id);
      counts.ready = selected.length;
    } else for (const p of selected) counts[await persistValidation(tx, companyId, projectId, p, actor, "重新校验迁移记录")] += 1;
    const projectRevision = await bump(tx, companyId, projectId); await audit(tx, companyId, actor, projectId, "migration_validate", { ...counts, engine }); return { projectRevision, ...counts, engine };
  });
}
export async function editMigrationRecord(db: Db, companyId: number, projectId: string, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "projectRevision", "recordId", "revision", "externalKey", "normalized", "customValues", "decision", "targetId", "reason"]);
  const recordId = positiveInteger(payload.recordId, "记录"), reason = requiredText(payload.reason, "修改原因", 500); if (reason.length < 2) throw fault("修改原因至少2字");
  const revision = await db.transaction(async tx => {
    await lock(tx, companyId); const pr = await project(tx, companyId, projectId, payload.projectRevision), all = await Promise.all((await rows(tx, companyId, projectId)).map(prepare)), p = all.find(r => r.id === recordId);
    if (!p || p.row.status === "committed" || await hasResult(tx, companyId, recordId)) throw fault("记录不存在或已经入库，不可修改", "migration_record_not_editable", 409);
    if (Number(p.row.revision) !== positiveInteger(payload.revision, "记录版本")) throw fault("记录已更新，请刷新", "migration_revision_conflict", 409);
    p.normalized = jsonRecord(payload.normalized, "标准字段"); p.customValues = jsonRecord(payload.customValues, "自定义字段"); p.externalKey = requiredText(payload.externalKey, "来源键", 200); p.decision = text(payload.decision);
    p.targetId = payload.targetId == null ? null : positiveInteger(payload.targetId, "复用目标"); if (!["create", "reuse", "skip"].includes(p.decision)) throw fault("迁移决策无效");
    await validate(tx, companyId, pr, [p], all); await persistValidation(tx, companyId, projectId, p, actor, reason); const next = await bump(tx, companyId, projectId);
    await audit(tx, companyId, actor, projectId, "migration_record_edit", { recordId, revision: Number(p.row.revision) + 1, reason, decision: p.decision }); return next;
  });
  const listing = await getMigrationWorkspace(db, companyId, projectId, new URLSearchParams({ recordId: String(recordId) }), true); return { projectRevision: revision, record: listing.records[0] };
}
export async function mapMigrationSheet(db: Db, companyId: number, projectId: string, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "projectRevision", "fileId", "sourceSheet", "entityType", "fields", "reason"]);
  const fileId = requiredText(payload.fileId, "文件编号", 100), sourceSheet = text(payload.sourceSheet), entity = text(payload.entityType) as EntityType, mapping = plainObject(payload.fields), reason = requiredText(payload.reason, "映射调整原因", 500);
  if (reason.length < 2 || sourceSheet.length > 200 || !Object.hasOwn(ENTITY_FIELDS, entity)) throw fault("工作表或映射类型无效");
  return db.transaction(async tx => {
    await lock(tx, companyId); const pr = await project(tx, companyId, projectId, payload.projectRevision), file = await tx.prepare("SELECT * FROM migration_files WHERE company_id=? AND project_id=? AND id=? FOR UPDATE").bind(companyId, projectId, fileId).first<Row>();
    if (!file || !MODULE_ENTITIES[String(file.module) as MigrationModule]?.includes(entity)) throw fault("目标类型不属于此文件业务模块");
    const all = await Promise.all((await rows(tx, companyId, projectId)).map(prepare)), selected = all.filter(p => p.row.file_id === fileId && p.row.source_sheet === sourceSheet);
    if (!selected.length) throw fault("工作表没有可映射记录，请先完成文件解析", "migration_sheet_missing", 409);
    if (selected.some(p => p.row.status === "committed") || (await migrationResultIds(tx, companyId, selected)).size) throw fault("工作表已有入库结果，不能重新映射", "migration_sheet_committed", 409);
    const definitions = await tx.prepare("SELECT field_key FROM custom_field_definitions WHERE company_id=? AND entity_type=? AND status='active'").bind(companyId, entity).all<Row>();
    const allowed = new Set<string>([...ENTITY_FIELDS[entity], ...definitions.results.map(d => `customValues.${d.field_key}`)]), seen = new Set<string>(), headers = new Set(Object.keys(await rawValues(selected[0].row)));
    for (const [header, target] of Object.entries(mapping)) {
      if (!headers.has(header)) throw fault(`原表不存在列：${header}`); if (target === null || target === "") continue;
      if (typeof target !== "string" || !allowed.has(target) || seen.has(target)) throw fault(`目标字段无效或重复：${String(target)}`); seen.add(target);
    }
    for (const p of selected) {
      const mapped = mapValues(await rawValues(p.row), mapping); p.entity = entity; p.normalized = mapped.normalized; p.customValues = mapped.customValues; p.externalKey = defaultExternalKey(entity, p.normalized); p.decision = "create"; p.targetId = null;
      await recordHistory(tx, companyId, projectId, p, actor, reason); p.row.proposed_json = { ...jsonObject(p.row.proposed_json), fieldMapping: mapping, fieldMappingDirection: "source_to_target" };
      p.mappingNeedsReview = false; p.issues = p.issues.filter(i => i.code !== "migration_mapping_direction_review");
      await tx.prepare("UPDATE migration_records SET entity_type=? WHERE company_id=? AND id=?").bind(entity, companyId, p.id).run();
    }
    await validate(tx, companyId, pr, selected, all); for (const p of selected) await persistValidation(tx, companyId, projectId, p, actor, reason);
    const projectRevision = await bump(tx, companyId, projectId); await audit(tx, companyId, actor, projectId, "migration_mapping_edit", { fileId, sourceSheet, entityType: entity, fields: mapping, affectedRecords: selected.length, reason }); return { projectRevision, affectedRecords: selected.length };
  });
}

async function createMaster(db: Db, companyId: number, p: Prepared, pr: Row) {
  if (!supported(p.entity)) throw fault("此实体不可提交");
  const n = p.normalized, v: Record<string, PostgresBindValue> = { company_id: companyId, name: text(n.name), custom_values: p.customProtected ?? "{}" };
  if (p.entity === "employee") Object.assign(v, { employee_code: n.employeeCode, department_id: p.resolved.departmentCode ?? null, job_title: text(n.jobTitle), phone: text(n.phone), email: text(n.email), employment_status: n.status }); else Object.assign(v, { code: n.code, status: n.status });
  if (p.entity === "company_department" || p.entity === "product_category") v.parent_id = p.resolved.parentCode ?? null;
  if (p.entity === "supplier") Object.assign(v, { short_name: text(n.shortName), tax_number: text(n.taxNumber) || null, contact_name: text(n.contactName), contact_phone: text(n.contactPhone), address: text(n.address), bank_name: text(n.bankName), bank_account_encrypted: n.bankAccount ? await encryptSecret(text(n.bankAccount)) : "", purchasing_department: text(n.purchasingDepartment), purchaser_name: text(n.purchaserName), settlement_method: text(n.settlementMethod) });
  if (p.entity === "product") Object.assign(v, { category_id: p.resolved.categoryCode ?? null, brand_id: p.resolved.brandCode ?? null, primary_supplier_id: p.resolved.supplierCode ?? null, specification: text(n.specification), unit: text(n.unit), barcode: text(n.barcode), tax_rate: text(n.taxRate) || null });
  if (p.entity === "warehouse") {
    const manager = p.resolved.managerEmployeeCode ? await findLocal(db, companyId, "employee", p.resolved.managerEmployeeCode, true) : null;
    Object.assign(v, { warehouse_group: text(n.warehouseGroup), warehouse_type: n.warehouseType, batch_managed: n.batchManaged, address: text(n.address), shipping_warehouse: n.shippingWarehouse, returns_warehouse: n.returnsWarehouse, allow_negative_stock: n.allowNegativeStock, manager_name: text(manager?.name) });
  }
  if (p.entity === "customer") Object.assign(v, { customer_group_id: p.resolved.groupCode, tax_number: text(n.taxNumber) || null, contact_phone: text(n.phone) });
  if (p.entity === "customer_org_unit") {
    const customer = await findLocal(db, companyId, "customer", p.resolved.customerCode, true);
    if (!customer) throw fault("客户依赖已失效", "migration_dependency_missing", 409);
    const parent = p.resolved.parentCode ? await findLocal(db, companyId, "customer_org_unit", p.resolved.parentCode, true) : null;
    if (parent && Number(parent.customer_id) !== Number(customer.id)) throw fault("上级部门属于其他客户", "migration_dependency_scope", 409);
    Object.assign(v, { customer_id: Number(customer.id), customer_group_id: Number(customer.customer_group_id), parent_id: p.resolved.parentCode ?? null, unit_type: n.unitType });
  }
  const columns = Object.keys(v), inserted = await db.prepare(`INSERT INTO ${TABLES[p.entity]} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) RETURNING id`).bind(...Object.values(v)).first<Row>();
  const id = Number(inserted!.id);
  if (p.entity === "customer") await db.prepare("INSERT INTO customer_tax_profiles(customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted) VALUES (?,?,?,?,?)").bind(id, text(n.invoiceAddress), text(n.phone), text(n.bankName), n.bankAccount ? await encryptSecret(text(n.bankAccount)) : "").run();
  if (p.entity === "employee" && text(n.originalPermissionText)) await db.prepare("INSERT INTO employee_permission_proposals(company_id,employee_id,source_system,source_role_name) VALUES (?,?,?,?)").bind(companyId, id, provider(pr), text(n.originalPermissionText)).run();
  return id;
}

export async function commitMigrationWorkspace(db: Db, companyId: number, projectId: string, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "projectRevision", "requestId", "recordIds"]);
  const selection = ids(payload.recordIds), requestId = requiredText(payload.requestId, "请求编号", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw fault("请求编号须为8至100位字母、数字、下划线或短横线");
  const hash = createHash("sha256").update(JSON.stringify({ companyId, projectId, projectRevision: positiveInteger(payload.projectRevision, "项目版本"), recordIds: [...selection].sort((a, b) => a - b) })).digest("hex");
  return db.transaction(async tx => {
    await lock(tx, companyId);
    const replay = await tx.prepare("SELECT * FROM migration_workspace_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (replay) { if (replay.request_hash !== hash || Number(replay.created_by_user_id) !== actor.id) throw fault("同一请求编号不能提交不同内容或由其他操作人复用", "idempotency_conflict", 409); return { ...jsonObject(replay.response_json), replayed: true }; }
    const selectedIds = new Set(selection);
    const pr = await project(tx, companyId, projectId, payload.projectRevision), all = await Promise.all((await rows(tx, companyId, projectId)).map(prepare)), selected = all.filter(p => selectedIds.has(p.id));
    if (selected.length !== selection.length || selected.some(p => !["ready", "skipped"].includes(String(p.row.status)))) throw fault("只可提交本项目已校验通过或明确跳过的记录", "migration_records_not_ready", 409);
    if ((await migrationResultIds(tx, companyId, selected)).size) throw fault("记录已有入库结果，请刷新；网络重试应复用原请求编号", "migration_record_committed", 409);
    // The atomic batch may depend only on committed masters or on other selected rows.
    const { ordered, edges } = await validate(tx, companyId, pr, selected, all, true), blocked = selected.filter(p => p.issues.some(i => i.severity === "blocking"));
    if (blocked.length) throw fault("入库前重新校验失败，未写入任何业务数据；请重新校验查看问题", "migration_commit_validation_failed", 409, { issues: blocked.flatMap(p => p.issues.map(i => ({ recordId: p.id, ...i }))) });
    const local = new Map<number, number>(); const results: Array<{ recordId: number; action: string; localEntityType: string; localEntityId: string | null }> = [];
    const submitted = new Map(ordered.map(p => [p.id, p]));
    if (plainRepeatProducts(pr, ordered, true) && ordered.every(p => p.customProtected === "{}")) {
      results.push(...await commitPlainProducts(tx, companyId, projectId, pr, ordered, actor.id));
    } else for (const p of ordered) {
      if (p.decision !== "skip") for (const dep of p.dependencies) {
        const parent = edges.get(p.id)?.map(id => submitted.get(id)!).find(o => dependencyMatches(o, dep));
        if (parent) { const target = local.get(parent.id); if (!target) throw fault("依赖资料未成功入库", "migration_dependency_missing", 409); p.resolved[dep.field] = target; }
      }
      const localId = p.decision === "skip" ? null : p.decision === "reuse" ? p.targetId! : await createMaster(tx, companyId, p, pr);
      if (localId) {
        local.set(p.id, localId);
        await tx.prepare("INSERT INTO migration_entity_links(company_id,source_provider,entity_type,external_key,local_entity_id,record_id) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING").bind(companyId, provider(pr), p.entity, p.externalKey, localId, p.id).run();
        if (p.entity === "product") {
          const code = await tx.prepare("SELECT product_id FROM product_external_codes WHERE company_id=? AND lower(btrim(source_system))=? AND upper(btrim(external_code))=?").bind(companyId, provider(pr), key(p.externalKey)).first<Row>();
          if (code && Number(code.product_id) !== localId) throw fault("来源商品编码已绑定另一商品", "migration_external_code_conflict", 409);
          if (!code) await tx.prepare("INSERT INTO product_external_codes(company_id,product_id,source_system,external_code) VALUES (?,?,?,?)").bind(companyId, localId, provider(pr), p.externalKey).run();
        }
      }
      const result = { recordId: p.id, action: p.decision === "skip" ? "skip" : p.decision, localEntityType: p.entity === "inventory_opening" ? "inventory_movement" : p.entity, localEntityId: localId === null ? null : String(localId) };
      await tx.prepare("INSERT INTO migration_results(company_id,project_id,record_id,local_entity_type,local_entity_id,action) VALUES (?,?,?,?,?,?)").bind(companyId, projectId, p.id, result.localEntityType, result.localEntityId, result.action).run();
      await recordHistory(tx, companyId, projectId, p, actor, "正式提交迁移记录");
      await tx.prepare("UPDATE migration_records SET status=?,revision=revision+1,updated_at=now() WHERE company_id=? AND id=?").bind(localId === null ? "skipped" : "committed", companyId, p.id).run(); results.push(result);
    }
    await tx.prepare(`UPDATE migration_files f SET status='committed',updated_at=now() WHERE f.company_id=? AND f.project_id=? AND EXISTS (SELECT 1 FROM migration_records r WHERE r.file_id=f.id AND r.company_id=f.company_id)
      AND NOT EXISTS (SELECT 1 FROM migration_records r WHERE r.file_id=f.id AND r.company_id=f.company_id AND NOT EXISTS (SELECT 1 FROM migration_results mr WHERE mr.company_id=r.company_id AND mr.record_id=r.id))`).bind(companyId, projectId).run();
    const pending = await tx.prepare("SELECT COUNT(*) AS count FROM migration_files WHERE company_id=? AND project_id=? AND status NOT IN ('committed','cancelled')").bind(companyId, projectId).first<Row>();
    if (Number(pending?.count) === 0) await tx.prepare("UPDATE migration_projects SET status='committed',committed_at=now(),updated_at=now() WHERE company_id=? AND id=?").bind(companyId, projectId).run();
    const projectRevision = await bump(tx, companyId, projectId), response = { projectRevision, committed: results.filter(r => r.action !== "skip").length, skipped: results.filter(r => r.action === "skip").length, results, replayed: false };
    await tx.prepare("INSERT INTO migration_workspace_requests(company_id,project_id,request_id,request_hash,response_json,created_by_user_id) VALUES (?,?,?,?,?::jsonb,?)").bind(companyId, projectId, requestId, hash, JSON.stringify(response), actor.id).run();
    await audit(tx, companyId, actor, projectId, "migration_commit", { requestId, ...response }); return response;
  });
}

export async function getMigrationWorkspace(db: Db, companyId: number, projectId: string, params: URLSearchParams, canEdit: boolean) {
  const pr = await project(db, companyId, projectId), page = params.has("page") ? positiveInteger(params.get("page"), "页码") : 1, pageSize = params.has("pageSize") ? positiveInteger(params.get("pageSize"), "每页数量") : 20;
  if (pageSize > 100) throw fault("每页最多100条");
  const status = params.get("status") || "all", entity = params.get("entityType") || "all";
  if (!["all", "pending", "ready", "blocked", "committed", "skipped"].includes(status) || (entity !== "all" && !Object.hasOwn(ENTITY_FIELDS, entity))) throw fault("记录筛选参数无效");
  const where = ["r.company_id=?", "r.project_id=?"], binds: PostgresBindValue[] = [companyId, projectId];
  for (const [param, column] of [["fileId", "file_id"], ["sourceSheet", "source_sheet"], ["recordId", "id"]]) if (params.has(param)) { where.push(`r.${column}=?`); binds.push(param === "recordId" ? positiveInteger(params.get(param), "记录编号") : String(params.get(param))); }
  if (status !== "all") { where.push("r.status=?"); binds.push(status); } if (entity !== "all") { where.push("r.entity_type=?"); binds.push(entity); }
  const q = text(params.get("q")); if (q.length > 120) throw fault("搜索最多120字");
  if (q) { where.push("(r.external_key ILIKE ? ESCAPE '!' OR r.source_sheet ILIKE ? ESCAPE '!')"); const pattern = `%${q.replace(/[!%_]/g, s => `!${s}`)}%`; binds.push(pattern, pattern); }
  const count = await db.prepare(`SELECT COUNT(*) AS total FROM migration_records r WHERE ${where.join(" AND ")}`).bind(...binds).first<Row>(), total = Number(count?.total ?? 0);
  const selected = await db.prepare(`SELECT r.* FROM migration_records r WHERE ${where.join(" AND ")} ORDER BY r.id LIMIT ? OFFSET ?`).bind(...binds, pageSize, (page - 1) * pageSize).all<Row>();
  const records = await Promise.all(selected.results.map(async row => {
    const p = await prepare(row), issues = await db.prepare("SELECT field,code,message,severity FROM migration_issues WHERE company_id=? AND record_id=? AND status='open' ORDER BY id").bind(companyId, p.id).all<Row>();
    const result = await db.prepare("SELECT action,local_entity_type,local_entity_id FROM migration_results WHERE company_id=? AND record_id=? ORDER BY id LIMIT 1").bind(companyId, p.id).first<Row>();
    const existing = canEdit && supported(p.entity) ? await findLocal(db, companyId, p.entity, text(p.normalized[p.entity === "employee" ? "employeeCode" : "code"]), false, text(p.normalized.customerCode)) : null;
    const currentIssues = [...issues.results, ...p.issues.filter(item => !issues.results.some(stored => stored.code === item.code && stored.field === item.field))];
    return { id: p.id, fileId: String(row.file_id), sourceSheet: String(row.source_sheet), sourceRowNumber: Number(row.source_row_number), entityType: p.entity, externalKey: p.externalKey, rawValues: canEdit ? await rawValues(row) : {}, normalized: canEdit ? p.normalized : {}, customValues: canEdit ? p.customValues : {}, revision: Number(row.revision), status: p.mappingNeedsReview && row.status !== "committed" ? "blocked" : String(row.status), decision: p.decision, targetId: p.targetId, issues: currentIssues,
      result: result ? { action: String(result.action), localEntityType: String(result.local_entity_type), localEntityId: result.local_entity_id == null ? null : String(result.local_entity_id) } : null,
      suggestedTarget: existing ? { id: Number(existing.id), code: text(existing.code ?? existing.employee_code), name: text(existing.name) } : null };
  }));
  const aggregate = await db.prepare("SELECT status,COUNT(*) AS count FROM migration_records WHERE company_id=? AND project_id=? GROUP BY status").bind(companyId, projectId).all<Row>();
  const counts: Record<string, number> = { pending: 0, ready: 0, blocked: 0, committed: 0, skipped: 0 }; for (const c of aggregate.results) counts[String(c.status)] = Number(c.count);
  const definitions = await db.prepare("SELECT entity_type,field_key,label,data_type,required,options_json FROM custom_field_definitions WHERE company_id=? AND status='active' ORDER BY sort_order,id").bind(companyId).all<Row>();
  const sheets = await db.prepare("SELECT DISTINCT ON (file_id,source_sheet) * FROM migration_records WHERE company_id=? AND project_id=? ORDER BY file_id,source_sheet,id").bind(companyId, projectId).all<Row>();
  return { projectRevision: Number(pr.revision), records, pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) }, counts,
    fields: Object.entries(ENTITY_FIELDS).map(([entityType, fields]) => ({ entityType, fields, customFields: definitions.results.filter(d => d.entity_type === entityType).map(d => ({ fieldKey: String(d.field_key), label: String(d.label), dataType: String(d.data_type), required: Number(d.required) === 1, options: Array.isArray(d.options_json) ? d.options_json : [] })) })),
    sheets: canEdit ? await Promise.all(sheets.results.map(async row => { const raw = await rawValues(row); return { fileId: String(row.file_id), sourceSheet: String(row.source_sheet), entityType: String(row.entity_type), headers: Object.keys(raw), ...resolveMigrationFieldMapping(row, raw) }; })) : [],
    capabilities: { editable: canEdit && !["committed", "committing", "analyzing", "cancelled"].includes(String(pr.status)), commitEntityTypes: MIGRATION_COMMIT_ENTITIES, maxCommitRecords: 500 } };
}
