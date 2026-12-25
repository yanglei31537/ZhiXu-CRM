import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { ENTITY_FIELDS, MigrationV2Error, jsonObject } from "./migration-v2";
import { prepare, type Row } from "./migration-workspace-model";
import { validateMigrationProjectId } from "./migration-workspace-service";
import { assertOnlyKeys, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson } from "./enterprise-api-security";
import { decryptSecret, encryptSecret } from "./secrets";
import { purchaseRequestFingerprint } from "./purchasing-input";
import {
  buildHistoricalOrderGroups, historicalIssue, historicalSum, historicalText,
  type HistoricalCommitResult, type HistoricalDomainGroup, type HistoricalMigrationIssue,
  type HistoricalMigrationListing, type HistoricalOutput, type HistoricalPreviewLine, type HistoricalSourceRecord,
} from "./historical-order-migration-input";

type Db = PostgresDatabase;
type Actor = { id: number; displayName: string };
type Policy = { currency: string; priceBasis: string };
type Loaded = { project: Row; records: Array<HistoricalSourceRecord & { row: Row }>; groups: HistoricalDomainGroup[]; issues: HistoricalMigrationIssue[]; protectedCustom: Map<string, string>; partitionLines: Map<string, HistoricalPreviewLine[]> };
const fault = (message: string, code = "historical_migration_invalid", status = 400, detail: Row = {}) => new MigrationV2Error(message, status, code, detail);
const capabilities = { mode: "archive_only", maxCommitGroups: 20, maxProjectRecords: 5000, stockReplayed: false, cashReplayed: false, invoiceReplayed: false } as const;
const partKey = (key: string, partition: string) => JSON.stringify([key, partition]);
const normCode = (v: unknown) => historicalText(v).toUpperCase();
const array = (values: string[]) => `{${values.map(v => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;

async function readProject(db: Db, companyId: number, projectId: string, lock = false) {
  validateMigrationProjectId(projectId);
  const project = await db.prepare(`SELECT * FROM migration_projects WHERE id=? AND company_id=?${lock ? " FOR UPDATE" : ""}`).bind(projectId, companyId).first<Row>();
  if (!project) throw fault("迁移项目不存在或不属于当前公司", "historical_project_not_found", 404);
  return project;
}
async function resolveReferences(db: Db, companyId: number, provider: string, groups: HistoricalDomainGroup[], locked: boolean) {
  const allLines = groups.flatMap(x => x.lines), customerCodes = [...new Set(allLines.map(l => normCode(l.customerCode)).filter(Boolean))].sort();
  const links = customerCodes.length ? (await db.prepare(`SELECT entity_type,external_key,local_entity_id FROM migration_entity_links WHERE company_id=? AND lower(btrim(source_provider))=? AND entity_type IN('customer','customer_org_unit') ORDER BY id`)
    .bind(companyId, provider).all<Row>()).results : [];
  const customerLinks = new Map(links.filter(l => l.entity_type === "customer").map(l => [normCode(l.external_key), Number(l.local_entity_id)]));
  const linkedIds = [...new Set(customerCodes.map(code => customerLinks.get(code)).filter((id): id is number => id !== undefined))];
  const customers = customerCodes.length ? (await db.prepare(`SELECT c.id,c.code,c.name,c.customer_group_id,c.status,g.status AS group_status FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
   WHERE c.company_id=? AND (upper(btrim(c.code))=ANY(?::text[]) OR c.id=ANY(?::int[])) ORDER BY c.id${locked ? " FOR SHARE OF c,g" : ""}`)
    .bind(companyId, array(customerCodes), `{${linkedIds.join(",")}}`).all<Row>()).results : [];
  const customerMatches = new Map(customerCodes.map(code => [code, customers.filter(c => customerLinks.has(code) ? Number(c.id) === customerLinks.get(code) : normCode(c.code) === code)]));
  const departmentCodes = [...new Set(allLines.map(l => normCode(l.departmentCode)).filter(Boolean))].sort();
  const departmentLinks = new Map(links.filter(l => l.entity_type === "customer_org_unit").map(l => [normCode(l.external_key), Number(l.local_entity_id)]));
  const departmentIds = [...new Set(allLines.map(l => departmentLinks.get(`${normCode(l.customerCode)}/${normCode(l.departmentCode)}`)).filter((id): id is number => id !== undefined))];
  const customerIds = customers.map(c => Number(c.id));
  const departments = departmentCodes.length ? (await db.prepare(`SELECT id,code,name,customer_id,customer_group_id,status FROM customer_org_units WHERE company_id=?
   AND (id=ANY(?::int[]) OR (customer_id=ANY(?::int[]) AND upper(btrim(code))=ANY(?::text[]))) ORDER BY id${locked ? " FOR SHARE" : ""}`)
    .bind(companyId, `{${departmentIds.join(",")}}`, `{${customerIds.join(",")}}`, array(departmentCodes)).all<Row>()).results : [];
  return { customerMatches, departments, departmentLinks };
}

async function load(db: Db, companyId: number, projectId: string, policy: Policy, locked = false): Promise<Loaded> {
  const project = await readProject(db, companyId, projectId, locked), provider = historicalText(project.source_provider).toLowerCase();
  const count = await db.prepare("SELECT count(*)::integer AS count FROM migration_records WHERE company_id=? AND project_id=?").bind(companyId, projectId).first<{ count: number }>();
  if (Number(count?.count) > 5000) throw fault("项目超过5000行核对范围，请按完整原单拆分项目；不会截取部分明细", "historical_project_too_large", 413);
  const rawRows = (await db.prepare(`SELECT r.*,f.source_document_id,f.mapping_json,d.original_name,
   EXISTS(SELECT 1 FROM migration_results x WHERE x.company_id=r.company_id AND x.record_id=r.id) AS has_result
   FROM migration_records r JOIN migration_files f ON f.id=r.file_id AND f.company_id=r.company_id AND f.project_id=r.project_id
   JOIN source_documents d ON d.id=f.source_document_id AND d.company_id=f.company_id
   WHERE r.company_id=? AND r.project_id=? AND r.entity_type IN('order','order_item') ORDER BY r.id${locked ? " FOR UPDATE OF r" : ""}`)
    .bind(companyId, projectId).all<Row>()).results;
  const records = await Promise.all(rawRows.map(async row => {
    const p = await prepare(row), raw = jsonObject(JSON.parse(await decryptSecret(String(row.raw_encrypted)))), rawSource = jsonObject(raw.source), fileSource = jsonObject(jsonObject(row.mapping_json).source);
    const dateSystem = rawSource.excelDateSystem ?? fileSource.excelDateSystem;
    const record: HistoricalSourceRecord & { row: Row } = { id: Number(row.id), revision: Number(row.revision), entityType: String(row.entity_type) as "order" | "order_item", fileId: String(row.file_id), sourceDocumentId: String(row.source_document_id), sourceSheet: String(row.source_sheet), sourceRowNumber: Number(row.source_row_number), ...(dateSystem === "1900" || dateSystem === "1904" ? { excelDateSystem: dateSystem } : {}), normalized: p.normalized, customValues: p.customValues, decision: p.decision, mappingNeedsReview: "mappingNeedsReview" in p && Boolean(p.mappingNeedsReview), sourceHash: purchaseRequestFingerprint({ id: row.id, revision: row.revision, externalKey: row.external_key, normalized: row.normalized_json, custom: row.custom_values_json, proposed: row.proposed_json, raw: row.raw_encrypted, dateSystem: dateSystem ?? null }), hasResult: Boolean(row.has_result), row };
    record.fileName = String(row.original_name);
    return record;
  }));
  const groups = buildHistoricalOrderGroups(records, policy), issues: HistoricalMigrationIssue[] = [], protectedCustom = new Map<string, string>(), partitionLines = new Map<string, HistoricalPreviewLine[]>();
  if (!provider || provider.length > 150 || /[\u0000-\u001f]/.test(provider)) issues.push(historicalIssue("sourceProvider", "项目须明确填写稳定的来源服务商及账套；不能使用空值或项目编号替代", "historical_provider_required"));
  if (["analyzing", "committing", "cancelled", "failed"].includes(String(project.status))) issues.push(historicalIssue("project", "项目状态不允许归档，请先完成解析并核对来源", "historical_project_not_ready"));
  const files = (await db.prepare("SELECT id,status FROM migration_files WHERE company_id=? AND project_id=? AND module='orders' ORDER BY id").bind(companyId, projectId).all<Row>()).results;
  if (files.some(f => !["ready", "committed"].includes(String(f.status)))) issues.push(historicalIssue("files", "订单文件尚未全部解析完成，不能声明原单明细完整", "historical_files_incomplete"));
  const refs = await resolveReferences(db, companyId, provider, groups, locked);
  const definitions = (await db.prepare("SELECT id,entity_type,field_key,data_type,required,options_json,validation_json,status,updated_at FROM custom_field_definitions WHERE company_id=? AND entity_type IN('order','order_item') ORDER BY id").bind(companyId).all<Row>()).results;
  for (const entry of groups) {
    const g = entry.group;
    const found = await db.prepare("SELECT id,project_id,group_fingerprint,source_snapshot_encrypted FROM migration_order_groups WHERE company_id=? AND lower(btrim(source_provider))=? AND btrim(external_order_key)=?").bind(companyId, provider, g.externalOrderKey).first<Row>();
    if (found) {
      const outputs = (await db.prepare("SELECT source_snapshot_encrypted FROM migration_order_outputs WHERE group_id=? AND company_id=? ORDER BY id").bind(Number(found.id), companyId).all<Row>()).results;
      const orders = await Promise.all(outputs.map(async r => JSON.parse(await decryptSecret(String(r.source_snapshot_encrypted))).output as HistoricalOutput));
      g.committed = { sourceGroupId: Number(found.id), orders };
      if (found.project_id === projectId) {
        const original = (await db.prepare("SELECT record_id FROM migration_order_sources WHERE group_id=? AND company_id=? ORDER BY record_id").bind(Number(found.id), companyId).all<Row>()).results.map(r => Number(r.record_id));
        if (original.length === g.recordIds.length && original.every((id, i) => id === g.recordIds[i])) {
          const snapshot = JSON.parse(await decryptSecret(String(found.source_snapshot_encrypted)));
          g.partitions = snapshot.partitions;
          g.state = "committed"; g.groupFingerprint = String(found.group_fingerprint); continue;
        }
      }
      g.issues.push(historicalIssue("externalOrderKey", "该来源原单已归档；重复上传或内容变化不能自动覆盖，请查看已有原单组", "historical_source_already_archived"));
    }
    if (entry.records.some(r => r.hasResult)) g.issues.push(historicalIssue("records", "原单组中已有被提交或明确跳过的来源记录，不能按剩余子集再次归档", "historical_source_already_processed"));
    for (const r of entry.records) for (const key of Object.keys(r.normalized)) if (!(ENTITY_FIELDS[r.entityType] as readonly string[]).includes(key)) g.issues.push(historicalIssue(key, "不支持此标准字段；扩展数据须映射为已定义自定义字段，不会静默丢弃", "historical_unknown_field", r.id));
    const partitions = new Map<string, { customer: Row; department: Row | null; lines: HistoricalPreviewLine[] }>();
    for (const line of entry.lines) {
      const matches = refs.customerMatches.get(normCode(line.customerCode)) ?? [], customer = matches.length === 1 ? matches[0] : null;
      if (!customer || customer.status !== "active" || customer.group_status !== "active") { g.issues.push(historicalIssue("customerCode", "客户编码无法精确匹配唯一的同公司已启用主体/集团；请先完成主资料核对", "historical_customer_unresolved", line.recordId)); continue; }
      let department: Row | null = null;
      if (line.departmentCode) {
        const linked = refs.departmentLinks.get(`${normCode(line.customerCode)}/${normCode(line.departmentCode)}`);
        const candidates = refs.departments.filter(d => Number(d.customer_id) === Number(customer.id) && Number(d.customer_group_id) === Number(customer.customer_group_id) && (linked !== undefined ? Number(d.id) === linked : normCode(d.code) === normCode(line.departmentCode)));
        department = candidates.length === 1 ? candidates[0] : null;
        if (!department || department.status !== "active") { g.issues.push(historicalIssue("departmentCode", "部门编码不属于该客户主体、存在歧义或已归档；不会跨客户合并同名部门", "historical_department_unresolved", line.recordId)); continue; }
      }
      const key = `${customer.id}/${department?.id ?? 0}/${line.taxRate}`;
      const bucket = partitions.get(key) ?? { customer, department, lines: [] }; bucket.lines.push(line); partitions.set(key, bucket);
    }
    try { protectedCustom.set(`header:${g.externalOrderKey}`, await protectDefinedCustomValues(db, companyId, "order", entry.header?.customValues ?? {})); }
    catch (e) { g.issues.push(historicalIssue("customValues", e instanceof Error ? e.message : "订单自定义字段无效", "historical_custom_invalid", entry.header?.id)); }
    for (const line of entry.lines) {
      const r = entry.records.find(r => r.id === line.recordId)!;
      try { protectedCustom.set(`line:${r.id}`, await protectDefinedCustomValues(db, companyId, "order_item", r.customValues)); }
      catch (e) { g.issues.push(historicalIssue("customValues", e instanceof Error ? e.message : "明细自定义字段无效", "historical_custom_invalid", r.id)); }
    }
    for (const [key, p] of [...partitions.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const first = p.lines[0];
      if (p.lines.some(l => l.customerOrderNumber !== first.customerOrderNumber || l.status !== first.status || l.invoiceStatus !== first.invoiceStatus || l.paymentStatus !== first.paymentStatus)) g.issues.push(historicalIssue("status", "同一归档子单的客户订单号/订单/开票/回款状态冲突，不能随意取第一行", "historical_partition_conflict"));
      if (first.customerOrderNumber) {
        const duplicate = await db.prepare("SELECT id,order_number FROM orders WHERE company_id=? AND customer_id=? AND customer_order_number=? AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=?::numeric LIMIT 1")
          .bind(companyId, Number(p.customer.id), first.customerOrderNumber, p.department ? Number(p.department.id) : null, g.businessDate || "1900-01-01", first.taxRate).first<Row>();
        if (duplicate) g.issues.push(historicalIssue("customerOrderNumber", `本公司已有相同业务归属的客户订单号（${String(duplicate.order_number)}），请核对旧导入，不能自动跳过差异`, "historical_business_duplicate"));
      }
      g.partitions.push({ partitionKey: key, customerId: Number(p.customer.id), customerGroupId: Number(p.customer.customer_group_id), customerName: String(p.customer.name), orgUnitId: p.department ? Number(p.department.id) : null, orgUnitName: String(p.department?.name ?? ""), taxRate: first.taxRate, lineCount: p.lines.length, ...historicalSum(p.lines) });
      partitionLines.set(partKey(g.externalOrderKey, key), p.lines);
    }
    g.issues.push(...issues);
    g.state = g.issues.length ? "blocked" : "ready";
    g.groupFingerprint = purchaseRequestFingerprint({ workflow: "historical_order_archive_v1", companyId, projectId, provider, policy, records: entry.records.map(r => ({ id: r.id, revision: r.revision, sourceHash: r.sourceHash, normalized: r.normalized, customValues: r.customValues, decision: r.decision })), date: g.businessDate, partitions: g.partitions, definitions });
  }
  return { project, records, groups, issues, protectedCustom, partitionLines };
}

// The repeat importer already owns a transaction and stages at most 20 complete
// source orders. Reuse the same locked preview without restarting the snapshot.
export async function previewHistoricalMigrationBatch(tx: Db, companyId: number, projectId: string) {
  const loaded = await load(tx, companyId, projectId, { currency: "CNY", priceBasis: "tax_inclusive" }, true);
  if (!loaded.groups.length || loaded.groups.length > capabilities.maxCommitGroups) throw fault("归档批次必须包含 1 至 20 张完整原单");
  return loaded.groups.map(entry => entry.group);
}

export async function getHistoricalOrderMigration(db: Db, companyId: number, projectId: string, params: URLSearchParams): Promise<HistoricalMigrationListing> {
  const allowed = new Set(["companyId", "page", "pageSize", "state", "externalOrderKey", "currency", "priceBasis"]);
  for (const k of params.keys()) if (!allowed.has(k) || params.getAll(k).length !== 1) throw fault("历史订单筛选参数无效或重复");
  const parsePage = (key: string, fallback: number, max: number) => { const s = params.get(key); if (s === null) return fallback; if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s)) || Number(s) > max) throw fault(`${key}超出支持范围`); return Number(s); };
  const page = parsePage("page", 1, 100000), pageSize = parsePage("pageSize", 20, 100), state = params.get("state") || "all", exact = (params.get("externalOrderKey") ?? "").trim();
  if (!["all", "ready", "blocked", "committed"].includes(state) || exact.length > 200 || /[\u0000-\u001f]/.test(exact)) throw fault("历史订单状态或来源键筛选无效");
  const policy = { currency: params.get("currency") ?? "", priceBasis: params.get("priceBasis") ?? "" };
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    const loaded = await load(tx, companyId, projectId, policy), counts = { ready: 0, blocked: 0, committed: 0 };
    for (const g of loaded.groups) counts[g.group.state]++;
    const filtered = loaded.groups.filter(g => (state === "all" || g.group.state === state) && (!exact || g.group.externalOrderKey === exact)), total = filtered.length;
    return { projectRevision: Number(loaded.project.revision), sourceProvider: String(loaded.project.source_provider), groups: filtered.slice((page - 1) * pageSize, page * pageSize).map(({ group }) => ({ ...group, lines: exact ? group.lines : [], includesLines: Boolean(exact) })), pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) }, counts, issues: loaded.issues, capabilities };
  });
}

export async function commitHistoricalOrderMigration(db: Db, companyId: number, projectId: string, actor: Actor, payload: Row): Promise<HistoricalCommitResult> {
  assertOnlyKeys(payload, ["companyId", "projectRevision", "requestId", "mode", "reason", "currency", "priceBasis", "groups"]);
  validateMigrationProjectId(projectId);
  const projectRevision = positiveInteger(payload.projectRevision, "项目版本"), requestId = requiredText(payload.requestId, "请求编号", 100), reason = requiredText(payload.reason, "核对依据", 500);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId) || reason.length < 4) throw fault("请求编号格式无效或核对依据不足4字");
  if (payload.mode !== "archive_only" || payload.currency !== "CNY" || payload.priceBasis !== "tax_inclusive") throw fault("本流程仅允许明确确认人民币、含税单价的历史归档，不承接库存或往来", "historical_policy_invalid");
  if (!Array.isArray(payload.groups) || !payload.groups.length || payload.groups.length > 20) throw fault("单次请选择1至20个完整来源原单", "historical_group_selection_invalid");
  const selection = payload.groups.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw fault("原单选择无效");
    const row = value as Row; assertOnlyKeys(row, ["externalOrderKey", "groupFingerprint", "confirmComplete", "splitPolicy"]);
    const key = requiredText(row.externalOrderKey, "来源订单键", 200), fingerprint = requiredText(row.groupFingerprint, "预览指纹", 64);
    if (/[\u0000-\u001f]/.test(key) || !/^[0-9a-f]{64}$/.test(fingerprint) || row.confirmComplete !== true || row.splitPolicy !== "customer_department_tax") throw fault("须确认完整原单及按主体/部门/税率的拆分结果", "historical_confirmation_required");
    return { externalOrderKey: key, groupFingerprint: fingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" };
  }).sort((a,b) => a.externalOrderKey.localeCompare(b.externalOrderKey));
  if (new Set(selection.map(x => x.externalOrderKey)).size !== selection.length) throw fault("不能重复选择同一来源原单");
  const hash = purchaseRequestFingerprint({ workflow: "historical_order_archive_v1", companyId, projectId, projectRevision, mode: payload.mode, reason, currency: payload.currency, priceBasis: payload.priceBasis, groups: selection });
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-migration-workspace-v1'),?)").bind(companyId).run();
    if (!await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first()) throw fault("公司不存在或已停用", "historical_company_inactive", 409);
    const replay = await tx.prepare("SELECT request_hash,created_by_user_id,response_json FROM migration_workspace_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (replay) { if (replay.request_hash !== hash || Number(replay.created_by_user_id) !== actor.id) throw fault("请求编号已用于不同内容或其他操作人", "idempotency_conflict", 409); return { ...jsonObject(replay.response_json), replayed: true } as HistoricalCommitResult; }
    const loaded = await load(tx, companyId, projectId, { currency: "CNY", priceBasis: "tax_inclusive" }, true);
    if (Number(loaded.project.revision) !== projectRevision) throw fault("项目内容已变化，请刷新预览再提交", "historical_project_revision_conflict", 409);
    if (["committed", "committing", "analyzing", "cancelled", "failed"].includes(String(loaded.project.status))) throw fault("项目当前不可提交历史订单", "historical_project_not_ready", 409);
    const chosen = selection.map(s => ({ selected: s, entry: loaded.groups.find(g => g.group.externalOrderKey === s.externalOrderKey) }));
    if (chosen.some(x => !x.entry)) throw fault("所选来源订单不存在或不属于项目", "historical_group_selection_invalid", 409);
    const errors = chosen.flatMap(x => x.entry!.group.issues);
    if (chosen.some(x => x.entry!.group.state !== "ready") || errors.length) throw fault("原单组仍有未解决问题，未写入任何业务数据", "historical_group_blocked", 409, { issues: errors });
    if (chosen.some(x => x.entry!.group.groupFingerprint !== x.selected.groupFingerprint)) throw fault("来源记录、关联档案或字段规则已变化，请重新核对完整预览", "historical_preview_changed", 409);
    const businessKeys = new Set<string>();
    for (const { entry } of chosen) for (const p of entry!.group.partitions) {
      const first = loaded.partitionLines.get(partKey(entry!.group.externalOrderKey, p.partitionKey))![0];
      if (!first.customerOrderNumber) continue;
      const key = JSON.stringify([p.customerId, p.orgUnitId, entry!.group.businessDate, p.taxRate, first.customerOrderNumber]);
      if (businessKeys.has(key)) throw fault("所选不同来源原单出现相同客户业务订单身份，请核对是否重复来源", "historical_business_duplicate", 409);
      businessKeys.add(key);
    }
    const results: HistoricalCommitResult["results"] = [];
    for (const { entry: selectedEntry } of chosen) {
      const entry = selectedEntry!, g = entry.group;
      const header = await tx.prepare(`INSERT INTO migration_order_groups(company_id,project_id,source_provider,external_order_key,group_fingerprint,source_order_number,business_date,currency,price_basis,line_count,header_count,output_count,amount_excluding_tax,tax_amount,amount_including_tax,source_snapshot_encrypted,reason,created_by_user_id)
       VALUES (?,?,?,?,?,?,?,'CNY','tax_inclusive',?,?,?,?::numeric,?::numeric,?::numeric,?,?,?) RETURNING id`)
        .bind(companyId, projectId, historicalText(loaded.project.source_provider).toLowerCase(), g.externalOrderKey, g.groupFingerprint, g.sourceOrderNumber, g.businessDate, g.lineCount, g.headerCount, g.partitions.length, g.amountExcludingTax, g.taxAmount, g.amountIncludingTax, await encryptSecret(JSON.stringify({ schemaVersion: 1, policy: { mode: "archive_only", currency: "CNY", priceBasis: "tax_inclusive", splitPolicy: "customer_department_tax", confirmComplete: true }, sourceRecords: g.sourceRecords, sourceHeader: entry.header?.normalized ?? null, sourceLineCountVerified: Boolean(entry.header?.normalized.sourceLineCount), totals: { amountExcludingTax: g.amountExcludingTax, taxAmount: g.taxAmount, amountIncludingTax: g.amountIncludingTax }, partitions: g.partitions })), reason, actor.id).first<{ id: number }>();
      if (!header) throw new Error("历史原单组创建失败");
      const sourceGroupId = Number(header.id), outputs: HistoricalOutput[] = [];
      for (const partition of g.partitions) {
        const lines = loaded.partitionLines.get(partKey(g.externalOrderKey, partition.partitionKey))!, first = lines[0], orderNumber = `HIS-${randomUUID().replaceAll("-", "").slice(0, 20).toUpperCase()}`;
        const order = await tx.prepare(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,org_unit_id,source_document_id,customer_order_number,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status,migration_mode,custom_values)
         VALUES (?,?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric,?::numeric,?,?,?,'archive_only',?::jsonb) RETURNING id`)
          .bind(companyId, orderNumber, partition.customerGroupId, partition.customerId, partition.orgUnitId, entry.header?.sourceDocumentId ?? entry.records.find(r => r.id === first.recordId)!.sourceDocumentId, first.customerOrderNumber || null, g.businessDate, partition.amountExcludingTax, partition.taxAmount, partition.amountIncludingTax, partition.taxRate, first.status, first.invoiceStatus, first.paymentStatus, loaded.protectedCustom.get(`header:${g.externalOrderKey}`)!).first<{ id: number }>();
        if (!order) throw new Error("历史归档子单创建失败");
        const output: HistoricalOutput = { id: Number(order.id), orderNumber, customerId: partition.customerId, orgUnitId: partition.orgUnitId, taxRate: partition.taxRate, amountIncludingTax: partition.amountIncludingTax };
        await tx.prepare("INSERT INTO migration_order_outputs(company_id,group_id,order_id,partition_key,source_snapshot_encrypted) VALUES (?,?,?,?,?)").bind(companyId, sourceGroupId, output.id, partition.partitionKey, await encryptSecret(JSON.stringify({ output, partition, businessDate: g.businessDate, status: first.status, invoiceStatus: first.invoiceStatus, paymentStatus: first.paymentStatus }))).run();
        outputs.push(output);
        for (const [i, line] of lines.entries()) {
          const item = await tx.prepare(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,specification,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,custom_values)
           VALUES (?,?,?,?,?,?,?::numeric,?,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::jsonb) RETURNING id`)
            .bind(companyId, output.id, i + 1, line.productCode || null, line.productName, line.specification || null, line.quantity, line.unit, line.unitPrice, line.amountExcludingTax, line.taxAmount, line.amountIncludingTax, line.taxRate, loaded.protectedCustom.get(`line:${line.recordId}`)!).first<{ id: number }>();
          if (!item) throw new Error("历史商品明细创建失败");
          const r = loaded.records.find(r => r.id === line.recordId)!;
          await persistSource(tx, companyId, projectId, sourceGroupId, r, actor, reason, line.externalLineKey, output.id, Number(item.id));
        }
      }
      if (entry.header) await persistSource(tx, companyId, projectId, sourceGroupId, loaded.records.find(r => r.id === entry.header!.id)!, actor, reason);
      results.push({ sourceGroupId, externalOrderKey: g.externalOrderKey, orders: outputs, recordIds: g.recordIds });
    }
    await tx.prepare(`UPDATE migration_files f SET status='committed',updated_at=now() WHERE f.company_id=? AND f.project_id=? AND EXISTS(SELECT 1 FROM migration_records r WHERE r.file_id=f.id AND r.company_id=f.company_id)
      AND NOT EXISTS(SELECT 1 FROM migration_records r WHERE r.file_id=f.id AND r.company_id=f.company_id AND NOT EXISTS(SELECT 1 FROM migration_results mr WHERE mr.record_id=r.id AND mr.company_id=r.company_id))`).bind(companyId, projectId).run();
    const outstanding = await tx.prepare("SELECT count(*)::integer AS count FROM migration_files WHERE company_id=? AND project_id=? AND status NOT IN('committed','cancelled')").bind(companyId, projectId).first<{ count: number }>();
    const revised = await tx.prepare(`UPDATE migration_projects SET revision=revision+1,status=CASE WHEN ?=0 THEN 'committed' ELSE status END,committed_at=CASE WHEN ?=0 THEN now() ELSE committed_at END,updated_at=now() WHERE company_id=? AND id=? RETURNING revision`)
      .bind(Number(outstanding?.count), Number(outstanding?.count), companyId, projectId).first<{ revision: number }>();
    const response: HistoricalCommitResult = { projectRevision: Number(revised!.revision), results, replayed: false };
    await tx.prepare("INSERT INTO audit_logs(company_id,actor,actor_user_id,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'historical_order_archive','migration_project',?,?)").bind(companyId, actor.displayName, actor.id, projectId, safeAuditJson({ requestId, reason, results, stockReplayed: false, cashReplayed: false, invoiceReplayed: false })).run();
    await tx.prepare("INSERT INTO migration_workspace_requests(company_id,project_id,request_id,request_hash,response_json,created_by_user_id) VALUES (?,?,?,?,?::jsonb,?)").bind(companyId, projectId, requestId, hash, JSON.stringify(response), actor.id).run();
    return response;
  });
}

async function persistSource(db: Db, companyId: number, projectId: string, groupId: number, source: HistoricalSourceRecord & { row: Row }, actor: Actor, reason: string, lineKey: string | null = null, orderId: number | null = null, itemId: number | null = null) {
  await db.prepare(`INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,external_line_key,order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(companyId, groupId, projectId, source.id, source.revision, source.sourceHash, source.entityType, lineKey, orderId, itemId, source.sourceDocumentId, source.fileId, source.sourceSheet, source.sourceRowNumber, await encryptSecret(JSON.stringify({ normalized: source.normalized, customValues: source.customValues, rawEncrypted: source.row.raw_encrypted, excelDateSystem: source.excelDateSystem ?? null, recordRevision: source.revision, sourceHash: source.sourceHash }))).run();
  await db.prepare("INSERT INTO migration_record_versions(company_id,project_id,record_id,revision,snapshot_encrypted,reason,created_by_user_id) VALUES (?,?,?,?,?,?,?) ON CONFLICT(company_id,record_id,revision) DO NOTHING").bind(companyId, projectId, source.id, source.revision, await encryptSecret(JSON.stringify(source.row)), reason, actor.id).run();
  await db.prepare("INSERT INTO migration_results(company_id,project_id,record_id,local_entity_type,local_entity_id,action) VALUES (?,?,?,?,?,'create')").bind(companyId, projectId, source.id, itemId ? "order_item" : "historical_order_group", String(itemId ?? groupId)).run();
  await db.prepare("UPDATE migration_issues SET status='resolved',resolved_by_user_id=?,resolved_at=now(),updated_at=now(),resolution_json=?::jsonb WHERE company_id=? AND project_id=? AND record_id=? AND status='open'").bind(actor.id, JSON.stringify({ method: "historical_order_archive", sourceGroupId: groupId }), companyId, projectId, source.id).run();
  await db.prepare("UPDATE migration_records SET status='committed',revision=revision+1,updated_at=now() WHERE id=? AND company_id=? AND project_id=? AND revision=?").bind(source.id, companyId, projectId, source.revision).run();
}
