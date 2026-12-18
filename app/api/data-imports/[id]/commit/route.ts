import { createHash } from "node:crypto";
import { createId, ensureDatabase, jsonError } from "../../../../../db/runtime";
import type { PostgresDatabase } from "../../../../../db/postgres-compat";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { MIN_HISTORICAL_ORDER_DATE, normalizeHistoricalOrderDate } from "../../../../../lib/business-date";
import {
  publicNormalizedRow,
  type DataImportTargetType,
  type NormalizedCustomerImportRow,
  type NormalizedImportRow,
  type NormalizedOrderImportRow,
} from "../../../../../lib/data-import-mapping";
import {
  canonicalName,
  canonicalPath,
  canonicalTax,
  loadOrganizationContext,
  resolveImportOrganizations,
  type ImportRowResolution,
} from "../../../../../lib/data-import-organization";
import { decryptSecret, encryptSecret } from "../../../../../lib/secrets";
import { buildSplitCustomerOrderNumber } from "../../../../../lib/order-number";

type CommitOverride = {
  id: number;
  include: boolean;
  normalized: Record<string, unknown>;
  customerGroupId: number | null;
  customerId: number | null;
  orgUnitId: number | null;
};

type StoredImportRow = {
  id: number;
  source_sheet: string;
  source_row_number: number;
  row_key: string;
  raw_encrypted: string;
  confidence: number;
  status: string;
  warnings_json: string;
};

type PreparedRow = {
  stored: StoredImportRow;
  override: CommitOverride;
  normalized: NormalizedCustomerImportRow | NormalizedOrderImportRow;
  row: NormalizedImportRow;
};

type CustomerCommitTarget = {
  id: number;
  groupId: number;
  name: string;
  existedBeforeBatch: boolean;
  createdFromRowId?: number;
};

type PreparedOrderLine = {
  item: PreparedRow;
  resolution: ImportRowResolution;
  orgUnitId: number | null;
  normalized: NormalizedOrderImportRow;
};

class ImportCommitError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const { id: batchId } = await context.params;
    const payload = await request.json() as Record<string, unknown>;
    const companyId = Number(payload.companyId);
    const revision = Number(payload.revision);
    if (!batchId || batchId.length > 100) return Response.json({ error: "导入批次编号无效" }, { status: 400 });
    if (!Number.isSafeInteger(companyId) || companyId <= 0 || !Number.isSafeInteger(revision) || revision <= 0) {
      return Response.json({ error: "公司或导入批次版本无效" }, { status: 400 });
    }
    const overrides = parseOverrides(payload.rows);
    if (!overrides || !overrides.some(row => row.include)) return Response.json({ error: "至少选择一行数据后才能入库" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "records.correct");
    const db = await ensureDatabase();
    const batchPreview = await db.prepare(`SELECT target_type FROM data_import_batches WHERE id=? AND company_id=?`).bind(batchId, companyId).first<{ target_type: DataImportTargetType }>();
    if (!batchPreview) return Response.json({ error: "导入批次不存在或不属于当前公司" }, { status: 404 });
    const targetType = String(batchPreview.target_type) as DataImportTargetType;
    await requireCompanyPermission(request, companyId, targetType === "customers" ? "customers.write" : "orders.write");
    if (targetType === "orders") await requireCompanyPermission(request, companyId, "customers.write");

    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const summary = await db.transaction(async transaction => {
      const batch = await transaction.prepare(`SELECT id,target_type,source_document_id,status,revision
        FROM data_import_batches WHERE id=? AND company_id=? FOR UPDATE`).bind(batchId, companyId).first<{
          id: string; target_type: DataImportTargetType; source_document_id: string; status: string; revision: number;
        }>();
      if (!batch) throw new ImportCommitError("导入批次不存在或不属于当前公司", 404);
      if (batch.status === "committed") throw new ImportCommitError("该批次已经入库，不能重复提交");
      if (batch.status !== "ready") throw new ImportCommitError("该批次当前不在可提交状态，请重新分析文件");
      if (Number(batch.revision) !== revision) throw new ImportCommitError("导入预览已变化，请重新打开批次后再提交");
      if (batch.target_type !== targetType) throw new ImportCommitError("导入目标类型已变化，请重新分析");

      const storedResult = await transaction.prepare(`SELECT id,source_sheet,source_row_number,row_key,raw_encrypted,confidence,status,warnings_json
        FROM data_import_rows WHERE company_id=? AND batch_id=? ORDER BY id FOR UPDATE`).bind(companyId, batchId).all<StoredImportRow>();
      const storedById = new Map(storedResult.results.map(row => [Number(row.id), { ...row, id: Number(row.id), source_row_number: Number(row.source_row_number), confidence: Number(row.confidence) }]));
      if (overrides.some(row => !storedById.has(row.id))) throw new ImportCommitError("提交内容包含不属于该批次的数据行");
      const overrideById = new Map(overrides.map(row => [row.id, row]));
      const selected = storedResult.results.filter(row => overrideById.get(Number(row.id))?.include);
      if (!selected.length) throw new ImportCommitError("至少选择一行数据后才能入库", 400);

      const prepared: PreparedRow[] = [];
      for (const stored of selected) {
        const override = overrideById.get(Number(stored.id)) as CommitOverride;
        const protectedPayload = await decodeProtectedRow(stored.raw_encrypted);
        const normalized = mergeAndValidateNormalized(targetType, protectedPayload.normalized, override.normalized, `第 ${stored.source_row_number} 行`);
        prepared.push({
          stored,
          override,
          normalized,
          row: {
            sheetName: String(stored.source_sheet), rowNumber: Number(stored.source_row_number), rowKey: String(stored.row_key), raw: {}, normalized,
            confidence: Number(stored.confidence), warnings: parseStoredWarnings(stored.warnings_json), blocked: false,
            skipped: targetType === "orders" && (normalized as NormalizedOrderImportRow).rowType !== "detail",
          },
        });
      }

      await transaction.prepare(`UPDATE data_import_batches SET status='committing',revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND status='ready' AND revision=?`).bind(batchId, companyId, revision).run();
      const result = targetType === "customers"
        ? await commitCustomers(transaction, companyId, batchId, prepared, auth.user.id, auth.user.displayName)
        : await commitOrders(transaction, companyId, batchId, batch.source_document_id, prepared, auth.user.id, auth.user.displayName);

      const selectedIds = new Set(selected.map(row => Number(row.id)));
      const skippedIds = storedResult.results.filter(row => !selectedIds.has(Number(row.id))).map(row => Number(row.id));
      if (skippedIds.length) {
        await transaction.prepare(`UPDATE data_import_rows SET status='skipped',updated_at=CURRENT_TIMESTAMP
          WHERE company_id=? AND batch_id=? AND id = ANY(?::int[])`).bind(companyId, batchId, `{${skippedIds.join(",")}}`).run();
      }
      result.skippedRows += skippedIds.length;
      await transaction.prepare(`UPDATE data_import_batches SET status='committed',summary_json=?,revision=revision+1,
        committed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='committing'`).bind(
        JSON.stringify(result), batchId, companyId,
      ).run();
      await transaction.prepare("UPDATE source_documents SET status='imported' WHERE id=? AND company_id=?").bind(batch.source_document_id, companyId).run();
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, "commit_data_import", "data_import_batch", batchId,
        JSON.stringify({ targetType, ...result, selectedRows: selected.length, excludedRows: skippedIds.length, sourceDocumentId: batch.source_document_id }),
      ).run();
      return result;
    });
    return Response.json({ batchId, status: "committed", summary });
  } catch (error) {
    if (error instanceof ImportCommitError) return Response.json({ error: error.message }, { status: error.status });
    if ((error as { code?: string })?.code === "23505") return Response.json({ error: "提交时发现重复税号、客户订单号或来源行，未写入任何业务数据" }, { status: 409 });
    return jsonError(error);
  }
}

async function commitCustomers(
  transaction: PostgresDatabase,
  companyId: number,
  batchId: string,
  prepared: PreparedRow[],
  actorUserId: number,
  actorName: string,
) {
  await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-customer-code'),?)").bind(companyId).run();
  aggregateCustomerProfileRows(prepared);
  const context = await loadOrganizationContext(transaction, companyId);
  const resolutions = resolveImportOrganizations("customers", prepared.map(item => item.row), context);
  applyExplicitAssignments(prepared, resolutions, context);
  const selectedResolutions = resolutions.filter(resolution => resolution.status !== "skipped");
  if (selectedResolutions.some(resolution => resolution.status === "blocked")) {
    throw new ImportCommitError(firstBlockedMessage(selectedResolutions));
  }

  let createdCustomers = 0;
  let createdDepartments = 0;
  let nextCode = await nextCustomerCode(transaction, companyId);
  const customerCache = new Map<string, CustomerCommitTarget>();
  const reusedExistingCustomers = new Set<number>();
  const auditedExistingCustomers = new Set<number>();
  let profileRowsNotApplied = 0;
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index];
    const resolution = resolutions[index];
    if (resolution.status === "skipped") continue;
    const normalized = item.normalized as NormalizedCustomerImportRow;
    const identityKey = canonicalTax(normalized.taxNumber);
    let customer = customerCache.get(identityKey);
    if (!customer && resolution.customerId && resolution.customerGroupId) {
      const locked = await lockActiveCustomerScope(
        transaction, companyId, resolution.customerId, resolution.customerGroupId, `第 ${item.stored.source_row_number} 行`,
      );
      customer = { id: locked.id, groupId: locked.groupId, name: locked.name, existedBeforeBatch: true };
    }
    if (!customer) {
      const existing = await transaction.prepare(`SELECT c.id,c.customer_group_id,c.name,c.status,g.status AS group_status
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.company_id=? AND c.tax_number=? FOR UPDATE OF c,g`)
        .bind(companyId, normalized.taxNumber).first<{
          id: number; customer_group_id: number; name: string; status: string; group_status: string;
        }>();
      if (existing) {
        assertActiveCustomerStatuses(existing.status, existing.group_status, `第 ${item.stored.source_row_number} 行`);
        customer = {
          id: Number(existing.id), groupId: Number(existing.customer_group_id), name: String(existing.name), existedBeforeBatch: true,
        };
      }
    }
    if (!customer) {
      let groupId = resolution.customerGroupId;
      let createdGroup = false;
      if (item.override.customerGroupId) {
        const requestedGroup = await lockCustomerGroup(transaction, companyId, item.override.customerGroupId, `第 ${item.stored.source_row_number} 行`);
        if (canonicalName(requestedGroup.name) !== canonicalName(normalized.groupName || normalized.customerName)) {
          throw new ImportCommitError(`第 ${item.stored.source_row_number} 行选择的客户集团与来源集团名称不一致`);
        }
        groupId = requestedGroup.id;
      }
      if (groupId) {
        await lockCustomerGroup(transaction, companyId, groupId, `第 ${item.stored.source_row_number} 行`);
      } else {
        const sameName = await transaction.prepare("SELECT id FROM customer_groups WHERE company_id=? AND lower(btrim(name))=lower(btrim(?)) AND status!='archived' ORDER BY id LIMIT 1 FOR UPDATE")
          .bind(companyId, normalized.groupName || normalized.customerName).first<{ id: number }>();
        if (sameName) groupId = Number(sameName.id);
      }
      const code = `KH-${nextCode++}`;
      if (!groupId) {
        const group = await transaction.prepare(`INSERT INTO customer_groups (company_id,code,name,status)
          VALUES (?,?,?,'active') RETURNING id`).bind(companyId, code, normalized.groupName || normalized.customerName).first<{ id: number }>();
        if (!group) throw new Error("客户集团创建失败");
        groupId = Number(group.id);
        createdGroup = true;
      }
      const primary = await transaction.prepare("SELECT id FROM customers WHERE company_id=? AND customer_group_id=? AND is_primary=1 AND status!='archived' FOR UPDATE")
        .bind(companyId, groupId).first();
      const inserted = await transaction.prepare(`INSERT INTO customers
        (company_id,customer_group_id,is_primary,code,name,tax_number,contact_name,contact_phone,status)
        VALUES (?,?,?,?,?,?,?,?,'active') RETURNING id`).bind(
        companyId, groupId, primary ? 0 : 1, code, normalized.customerName, normalized.taxNumber, normalized.contactName, normalized.contactPhone,
      ).first<{ id: number }>();
      if (!inserted) throw new Error("采购主体创建失败");
      const customerId = Number(inserted.id);
      await transaction.prepare(`INSERT INTO customer_tax_profiles
        (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted) VALUES (?,?,?,?,?)`).bind(
        customerId, normalized.invoiceAddress, normalized.invoicePhone, normalized.bankName, await encryptSecret(normalized.bankAccount),
      ).run();
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, actorUserId, actorName, "import_create", "customer", String(customerId),
        JSON.stringify({ batchId, code, groupId, createdGroup, sourceSheet: item.stored.source_sheet, sourceRow: item.stored.source_row_number }),
      ).run();
      customer = {
        id: customerId, groupId, name: normalized.customerName, existedBeforeBatch: false, createdFromRowId: item.stored.id,
      };
      createdCustomers += 1;
    }
    customerCache.set(identityKey, customer);
    const persistedWarnings = [...resolution.warnings];
    let rowAction = "create_or_reuse";
    if (customer.existedBeforeBatch) {
      reusedExistingCustomers.add(customer.id);
      profileRowsNotApplied += 1;
      rowAction = "reuse_existing_profile_preserved";
      persistedWarnings.push("已匹配现有采购主体：历史导入不会覆盖现有联系人、开票或银行资料，本行仅补充订单归属/部门关系");
      if (!auditedExistingCustomers.has(customer.id)) {
        auditedExistingCustomers.add(customer.id);
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
          companyId, actorUserId, actorName, "import_reuse", "customer", String(customer.id),
          JSON.stringify({
            batchId,
            profilePolicy: "preserve_existing",
            suppliedProfileFields: suppliedCustomerProfileFields(normalized),
            warning: "来源客户资料未覆盖现有档案",
          }),
        ).run();
      }
    } else {
      rowAction = customer.createdFromRowId === item.stored.id ? "create_customer" : "reuse_batch_customer";
    }
    let orgUnitId: number | null = null;
    const path = normalized.departmentPath || resolution.proposed.departmentPath;
    if (path) {
      const ensured = await ensureOrgUnitPath(transaction, companyId, customer.groupId, customer.id, path, actorUserId, actorName, batchId);
      orgUnitId = ensured.id;
      createdDepartments += ensured.created;
    }
    await transaction.prepare(`UPDATE data_import_rows SET status='committed',imported_customer_id=?,customer_group_id=?,customer_id=?,org_unit_id=?,
      normalized_json=?,proposed_json=?,warnings_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND batch_id=?`).bind(
      customer.id, customer.groupId, customer.id, orgUnitId, JSON.stringify(publicNormalizedRow(normalized)),
      JSON.stringify({
        action: rowAction, customerGroupId: customer.groupId, customerId: customer.id, orgUnitId, departmentPath: path,
        profilePolicy: customer.existedBeforeBatch ? "preserve_existing" : "aggregated_batch_profile",
      }),
      JSON.stringify([...new Set(persistedWarnings)]),
      item.stored.id, companyId, batchId,
    ).run();
  }
  return {
    createdCustomers,
    reusedCustomers: reusedExistingCustomers.size,
    profileRowsNotApplied,
    createdDepartments,
    createdOrders: 0,
    skippedRows: 0,
  };
}

async function commitOrders(
  transaction: PostgresDatabase,
  companyId: number,
  batchId: string,
  sourceDocumentId: string,
  prepared: PreparedRow[],
  actorUserId: number,
  actorName: string,
) {
  const context = await loadOrganizationContext(transaction, companyId);
  const resolutions = resolveImportOrganizations("orders", prepared.map(item => item.row), context);
  applyExplicitAssignments(prepared, resolutions, context);
  for (let index = 0; index < resolutions.length; index += 1) {
    if (resolutions[index].status !== "blocked" || resolutions[index].customerId) continue;
    const normalized = prepared[index].normalized as NormalizedOrderImportRow;
    if (normalized.rowType === "detail") {
      await assertNoArchivedCustomerIdentity(transaction, companyId, normalized, `第 ${prepared[index].stored.source_row_number} 行`);
    }
  }
  if (resolutions.some(resolution => resolution.status === "blocked")) throw new ImportCommitError(firstBlockedMessage(resolutions));
  let createdDepartments = 0;
  const lines: PreparedOrderLine[] = [];
  const lockedCustomers = new Set<string>();
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index];
    const resolution = resolutions[index];
    const normalized = item.normalized as NormalizedOrderImportRow;
    if (normalized.rowType !== "detail") continue;
    if (!resolution.customerId || !resolution.customerGroupId) {
      await assertNoArchivedCustomerIdentity(transaction, companyId, normalized, `第 ${item.stored.source_row_number} 行`);
      throw new ImportCommitError(`第 ${item.stored.source_row_number} 行没有有效采购主体归属`);
    }
    const customerLockKey = `${resolution.customerId}:${resolution.customerGroupId}`;
    if (!lockedCustomers.has(customerLockKey)) {
      await lockActiveCustomerScope(
        transaction, companyId, resolution.customerId, resolution.customerGroupId, `第 ${item.stored.source_row_number} 行`,
      );
      lockedCustomers.add(customerLockKey);
    }
    let orgUnitId = resolution.orgUnitId;
    if (normalized.departmentPath && !orgUnitId) {
      const ensured = await ensureOrgUnitPath(transaction, companyId, resolution.customerGroupId, resolution.customerId, normalized.departmentPath, actorUserId, actorName, batchId);
      orgUnitId = ensured.id;
      createdDepartments += ensured.created;
    }
    lines.push({ item, resolution, orgUnitId, normalized });
  }
  if (!lines.length) throw new ImportCommitError("所选数据中没有可入账的订单明细行", 400);

  const groups = groupOrderLines(lines);
  const generatedKeys = new Set<string>();
  for (const group of groups) {
    if (group[0].normalized.customerOrderNumber) continue;
    const generatedKey = buildMissingOrderNumberKey(group[0]);
    if (generatedKeys.has(generatedKey)) {
      throw new ImportCommitError(
        `工作表“${group[0].item.stored.source_sheet}”存在多组无法区分的空订单号数据；请为相同主体、部门、日期和税率的每张订单补充不同订单号后重试`,
      );
    }
    generatedKeys.add(generatedKey);
  }
  let createdOrders = 0;
  let skippedRows = prepared.filter(item => (item.normalized as NormalizedOrderImportRow).rowType !== "detail").length;
  for (const group of groups) {
    const first = group[0];
    const customerId = first.resolution.customerId as number;
    const customerGroupId = first.resolution.customerGroupId as number;
    const sourceCustomerOrderNumber = first.normalized.customerOrderNumber;
    const customerOrderNumber = sourceCustomerOrderNumber || buildMissingOrderNumberKey(first);
    const legacySplitNumber = sourceCustomerOrderNumber
      ? buildSplitCustomerOrderNumber(sourceCustomerOrderNumber, first.orgUnitId, first.normalized.taxRate, first.normalized.orderDate)
      : customerOrderNumber;
    const duplicate = await transaction.prepare(`SELECT id,order_number FROM orders
      WHERE company_id=? AND customer_id=? AND customer_order_number IN (?,?)
        AND org_unit_id IS NOT DISTINCT FROM ? AND order_date=? AND tax_rate=?
      ORDER BY id LIMIT 1 FOR UPDATE`).bind(
      companyId, customerId, customerOrderNumber, legacySplitNumber, first.orgUnitId,
      first.normalized.orderDate, first.normalized.taxRate,
    ).first<{ id: number; order_number: string }>();
    if (duplicate) {
      for (const line of group) await markSkipped(transaction, companyId, batchId, line.item.stored.id, `相同业务订单已存在：${duplicate.order_number}`);
      skippedRows += group.length;
      continue;
    }
    const amountIncludingTax = round(group.reduce((sum, line) => sum + Number(line.normalized.amountIncludingTax), 0), 2);
    const amountExcludingTax = round(group.reduce((sum, line) => sum + round(Number(line.normalized.amountIncludingTax) / (1 + line.normalized.taxRate), 2), 0), 2);
    const taxAmount = round(amountIncludingTax - amountExcludingTax, 2);
    const orderNumber = createId("SO");
    const inserted = await transaction.prepare(`INSERT INTO orders
      (company_id,order_number,customer_group_id,customer_id,org_unit_id,source_document_id,customer_order_number,order_date,
       amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status,migration_mode)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'archive_only') RETURNING id`).bind(
      companyId, orderNumber, customerGroupId, customerId, first.orgUnitId, sourceDocumentId, customerOrderNumber || null,
      first.normalized.orderDate, amountExcludingTax, taxAmount, amountIncludingTax, first.normalized.taxRate,
      first.normalized.orderStatus, first.normalized.invoiceStatus, first.normalized.paymentStatus,
    ).first<{ id: number }>();
    if (!inserted) throw new Error("历史订单创建失败");
    const orderId = Number(inserted.id);
    for (const [index, line] of group.entries()) {
      const itemAmount = Number(line.normalized.amountIncludingTax);
      const excluding = round(itemAmount / (1 + line.normalized.taxRate), 2);
      await transaction.prepare(`INSERT INTO order_items
        (company_id,order_id,line_number,product_code,product_name,specification,quantity,unit,unit_price,
         amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,source_document_id,source_row_number)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
        companyId, orderId, index + 1, line.normalized.productCode || null, line.normalized.productName,
        line.normalized.specification || null, line.normalized.quantity as number, line.normalized.unit || null,
        line.normalized.unitPriceIncludingTax as number, excluding, round(itemAmount - excluding, 2), itemAmount,
        line.normalized.taxRate, sourceDocumentId, line.item.stored.id,
      ).run();
      const lineWarnings = [...line.resolution.warnings];
      if (!sourceCustomerOrderNumber) {
        lineWarnings.push("来源未提供订单号，系统已按主体/部门/日期/税率生成保守去重键；如同日存在多张同类订单，请先补充订单号");
      }
      await transaction.prepare(`UPDATE data_import_rows SET status='committed',imported_order_id=?,customer_group_id=?,customer_id=?,org_unit_id=?,
        normalized_json=?,proposed_json=?,warnings_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND batch_id=?`).bind(
        orderId, customerGroupId, customerId, line.orgUnitId, JSON.stringify(line.normalized),
        JSON.stringify({
          action: "create_order", migrationMode: "archive_only", customerGroupId, customerId, orgUnitId: line.orgUnitId, orderId, orderNumber,
          sourceCustomerOrderNumber: sourceCustomerOrderNumber || null,
          dedupeCustomerOrderNumber: customerOrderNumber,
        }),
        JSON.stringify([...new Set(lineWarnings)]),
        line.item.stored.id, companyId, batchId,
      ).run();
    }
    await transaction.prepare(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
      companyId, actorUserId, actorName, "import_create", "order", String(orderId),
      JSON.stringify({
        batchId, migrationMode: "archive_only", orderNumber, customerId, customerGroupId, orgUnitId: first.orgUnitId, lineCount: group.length,
        amountIncludingTax, sourceDocumentId, sourceCustomerOrderNumber: sourceCustomerOrderNumber || null,
        dedupeCustomerOrderNumber: customerOrderNumber,
      }),
    ).run();
    createdOrders += 1;
  }
  for (const item of prepared.filter(row => (row.normalized as NormalizedOrderImportRow).rowType !== "detail")) {
    await markSkipped(transaction, companyId, batchId, item.stored.id, "小计/总计行不重复入账");
  }
  return { createdCustomers: 0, createdDepartments, createdOrders, skippedRows };
}

const CUSTOMER_PROFILE_FIELDS = [
  "groupName",
  "customerName",
  "contactName",
  "contactPhone",
  "invoiceAddress",
  "invoicePhone",
  "bankName",
  "bankAccount",
] as const satisfies ReadonlyArray<keyof NormalizedCustomerImportRow>;

const CUSTOMER_PROFILE_FIELD_LABELS: Record<(typeof CUSTOMER_PROFILE_FIELDS)[number], string> = {
  groupName: "客户集团",
  customerName: "采购主体名称",
  contactName: "联系人",
  contactPhone: "联系电话",
  invoiceAddress: "开票地址",
  invoicePhone: "开票电话",
  bankName: "开户银行",
  bankAccount: "银行账号",
};

function aggregateCustomerProfileRows(prepared: PreparedRow[]) {
  const byTax = new Map<string, PreparedRow[]>();
  for (const item of prepared) {
    const normalized = item.normalized as NormalizedCustomerImportRow;
    const key = canonicalTax(normalized.taxNumber);
    const values = byTax.get(key) ?? [];
    values.push(item);
    byTax.set(key, values);
  }
  for (const rows of byTax.values()) {
    if (rows.length < 2) continue;
    for (const field of CUSTOMER_PROFILE_FIELDS) {
      const distinct = new Map<string, { value: string; rows: number[] }>();
      for (const item of rows) {
        const value = String((item.normalized as NormalizedCustomerImportRow)[field] ?? "").trim();
        if (!value) continue;
        const comparison = field === "groupName" || field === "customerName" ? canonicalName(value) : value;
        const found = distinct.get(comparison);
        if (found) found.rows.push(item.stored.source_row_number);
        else distinct.set(comparison, { value, rows: [item.stored.source_row_number] });
      }
      if (distinct.size > 1) {
        const sourceRows = [...distinct.values()].flatMap(value => value.rows).sort((a, b) => a - b);
        throw new ImportCommitError(
          `同一税号的第 ${sourceRows.join("、")} 行“${CUSTOMER_PROFILE_FIELD_LABELS[field]}”存在冲突；请统一资料后再提交`,
        );
      }
      const selected = distinct.values().next().value as { value: string; rows: number[] } | undefined;
      if (!selected) continue;
      for (const item of rows) {
        const normalized = item.normalized as NormalizedCustomerImportRow;
        if (!normalized[field]) {
          normalized[field] = selected.value;
          item.row.warnings.push(`已按同税号其他行补齐${CUSTOMER_PROFILE_FIELD_LABELS[field]}`);
        }
      }
    }
  }
}

function suppliedCustomerProfileFields(normalized: NormalizedCustomerImportRow) {
  return CUSTOMER_PROFILE_FIELDS.filter(field => Boolean(normalized[field])).map(field => CUSTOMER_PROFILE_FIELD_LABELS[field]);
}

function groupOrderLines(lines: PreparedOrderLine[]) {
  const groups: PreparedOrderLine[][] = [];
  const numbered = new Map<string, PreparedOrderLine[]>();
  let currentEmpty: PreparedOrderLine[] | null = null;
  let previousEmpty: PreparedOrderLine | null = null;
  for (const line of lines) {
    const sourceNumber = line.normalized.customerOrderNumber;
    if (sourceNumber) {
      currentEmpty = null;
      previousEmpty = null;
      const key = `${orderGroupingBasis(line)}|${sourceNumber}`;
      let group = numbered.get(key);
      if (!group) {
        group = [];
        numbered.set(key, group);
        groups.push(group);
      }
      group.push(line);
      continue;
    }
    const isConsecutive = Boolean(
      currentEmpty
      && previousEmpty
      && previousEmpty.item.stored.source_sheet === line.item.stored.source_sheet
      && line.item.stored.source_row_number === previousEmpty.item.stored.source_row_number + 1
      && orderGroupingBasis(previousEmpty) === orderGroupingBasis(line),
    );
    if (!isConsecutive) {
      currentEmpty = [];
      groups.push(currentEmpty);
    }
    currentEmpty?.push(line);
    previousEmpty = line;
  }
  for (const group of groups) validateOrderGroupConsistency(group);
  return groups;
}

function orderGroupingBasis(line: PreparedOrderLine) {
  return [
    line.resolution.customerId,
    line.orgUnitId ?? 0,
    line.normalized.orderDate,
    line.normalized.taxRate.toFixed(6),
  ].join("|");
}

function validateOrderGroupConsistency(group: PreparedOrderLine[]) {
  const first = group[0];
  for (const line of group.slice(1)) {
    if (
      line.normalized.orderStatus !== first.normalized.orderStatus
      || line.normalized.invoiceStatus !== first.normalized.invoiceStatus
      || line.normalized.paymentStatus !== first.normalized.paymentStatus
    ) {
      throw new ImportCommitError(
        `订单明细第 ${first.item.stored.source_row_number}、${line.item.stored.source_row_number} 行的订单/开票/回款状态冲突，请统一后再提交`,
      );
    }
  }
}

function buildMissingOrderNumberKey(line: PreparedOrderLine) {
  const digest = createHash("sha256").update(`v1|${orderGroupingBasis(line)}`, "utf8").digest("hex").slice(0, 32).toUpperCase();
  return `AUTO-${digest}`;
}

async function lockActiveCustomerScope(
  transaction: PostgresDatabase,
  companyId: number,
  customerId: number,
  customerGroupId: number,
  label: string,
) {
  const customer = await transaction.prepare(`SELECT c.id,c.customer_group_id,c.name,c.status,g.status AS group_status
    FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.id=? AND c.customer_group_id=? AND c.company_id=? FOR UPDATE OF c,g`).bind(
    customerId, customerGroupId, companyId,
  ).first<{ id: number; customer_group_id: number; name: string; status: string; group_status: string }>();
  if (!customer) throw new ImportCommitError(`${label}选择的采购主体或客户集团无效`);
  assertActiveCustomerStatuses(customer.status, customer.group_status, label);
  return { id: Number(customer.id), groupId: Number(customer.customer_group_id), name: String(customer.name) };
}

function assertActiveCustomerStatuses(customerStatus: string, groupStatus: string, label: string) {
  if (customerStatus === "archived") throw new ImportCommitError(`${label}匹配的采购主体已归档，不能导入；请先恢复档案或重新选择`);
  if (groupStatus === "archived") throw new ImportCommitError(`${label}匹配的客户集团已归档，不能导入；请先恢复集团或重新选择`);
  if (customerStatus !== "active" || groupStatus !== "active") throw new ImportCommitError(`${label}匹配的采购主体或客户集团当前不可用`);
}

async function lockCustomerGroup(transaction: PostgresDatabase, companyId: number, groupId: number, label: string) {
  const group = await transaction.prepare("SELECT id,name,status FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
    .bind(groupId, companyId).first<{ id: number; name: string; status: string }>();
  if (!group) throw new ImportCommitError(`${label}选择的客户集团无效`);
  if (group.status === "archived") throw new ImportCommitError(`${label}选择的客户集团已归档，不能导入；请先恢复集团或重新选择`);
  if (group.status !== "active") throw new ImportCommitError(`${label}选择的客户集团当前不可用`);
  return { id: Number(group.id), name: String(group.name) };
}

async function assertNoArchivedCustomerIdentity(
  transaction: PostgresDatabase,
  companyId: number,
  normalized: NormalizedOrderImportRow,
  label: string,
) {
  const tax = canonicalTax(normalized.taxNumber);
  const query = /^[0-9A-Z]{15,20}$/.test(tax)
    ? { sql: "c.tax_number=?", value: tax }
    : { sql: "lower(btrim(c.name))=lower(btrim(?))", value: normalized.customerName };
  if (!query.value) return;
  const customer = await transaction.prepare(`SELECT c.status,g.status AS group_status
    FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.company_id=? AND ${query.sql} ORDER BY c.id LIMIT 1 FOR UPDATE OF c,g`).bind(
    companyId, query.value,
  ).first<{ status: string; group_status: string }>();
  if (customer && (customer.status === "archived" || customer.group_status === "archived")) {
    assertActiveCustomerStatuses(customer.status, customer.group_status, label);
  }
}

function applyExplicitAssignments(prepared: PreparedRow[], resolutions: ImportRowResolution[], context: Awaited<ReturnType<typeof loadOrganizationContext>>) {
  for (let index = 0; index < prepared.length; index += 1) {
    const requested = prepared[index].override;
    const resolution = resolutions[index];
    const normalized = prepared[index].normalized;
    if (requested.customerId) {
      const customer = context.customers.find(item => item.id === requested.customerId);
      if (!customer) throw new ImportCommitError(`第 ${prepared[index].stored.source_row_number} 行选择的采购主体无效`);
      const sourceTax = canonicalTax(normalized.taxNumber);
      const sameIdentity = sourceTax
        ? sourceTax === canonicalTax(customer.tax_number)
        : canonicalName(normalized.customerName) === canonicalName(customer.name);
      if (!sameIdentity) throw new ImportCommitError(`第 ${prepared[index].stored.source_row_number} 行选择的采购主体与来源名称/税号不一致`);
      resolution.customerId = customer.id;
      resolution.customerGroupId = customer.customer_group_id;
      resolution.status = "ready";
      resolution.proposed.customerId = customer.id;
      resolution.proposed.customerGroupId = customer.customer_group_id;
    }
    if (requested.orgUnitId) {
      const unit = context.units.find(item => item.id === requested.orgUnitId && item.customer_id === resolution.customerId && item.customer_group_id === resolution.customerGroupId);
      if (!unit || canonicalPath(normalized.departmentPath) !== canonicalPath(unit.path)) {
        throw new ImportCommitError(`第 ${prepared[index].stored.source_row_number} 行选择的部门与采购主体或来源部门路径不一致`);
      }
      resolution.orgUnitId = unit.id;
      resolution.proposed.orgUnitId = unit.id;
      resolution.proposed.departmentPath = unit.path;
    }
  }
}

async function ensureOrgUnitPath(
  transaction: PostgresDatabase,
  companyId: number,
  customerGroupId: number,
  customerId: number,
  sourcePath: string,
  actorUserId: number,
  actorName: string,
  batchId: string,
) {
  const segments = sourcePath.split("/").map(segment => segment.trim()).filter(Boolean);
  if (!segments.length) return { id: null, created: 0 };
  if (segments.length > 8 || segments.some(segment => segment.length > 120)) throw new ImportCommitError(`部门路径“${sourcePath.slice(0, 120)}”超过 8 层或名称过长`);
  await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-org-unit-code'),?)").bind(companyId * 1_000_000 + customerId).run();
  let parentId: number | null = null;
  let created = 0;
  let currentId: number | null = null;
  for (const [index, segment] of segments.entries()) {
    const children: { results: Array<{ id: number; name: string }> } = await transaction.prepare(`SELECT id,name FROM customer_org_units
      WHERE company_id=? AND customer_group_id=? AND customer_id=? AND parent_id IS NOT DISTINCT FROM ? AND status!='archived' FOR UPDATE`).bind(
      companyId, customerGroupId, customerId, parentId,
    ).all<{ id: number; name: string }>();
    const existing: { id: number; name: string } | undefined = children.results.find((child: { id: number; name: string }) => canonicalName(String(child.name)) === canonicalName(segment));
    if (existing) currentId = Number(existing.id);
    else {
      const sequence = await transaction.prepare(`SELECT COALESCE(MAX(CASE WHEN code ~ '^BM-[0-9]+$' THEN substring(code FROM 4)::bigint END),0)+1 AS next_code
        FROM customer_org_units WHERE company_id=? AND customer_id=?`).bind(companyId, customerId).first<{ next_code: number }>();
      const code = `BM-${String(Number(sequence?.next_code ?? 1)).padStart(4, "0")}`;
      const inserted: { id: number } | null = await transaction.prepare(`INSERT INTO customer_org_units
        (company_id,customer_group_id,customer_id,parent_id,code,name,unit_type,status,sort_order)
        VALUES (?,?,?,?,?,?,?,'active',?) RETURNING id`).bind(
        companyId, customerGroupId, customerId, parentId, code, segment, index === 0 && segments.length > 1 ? "division" : "department", index,
      ).first<{ id: number }>();
      if (!inserted) throw new Error("采购部门创建失败");
      currentId = Number(inserted.id);
      created += 1;
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, actorUserId, actorName, "import_create", "customer_org_unit", String(currentId),
        JSON.stringify({ batchId, customerGroupId, customerId, parentId, code, name: segment, sourcePath }),
      ).run();
    }
    parentId = currentId;
  }
  return { id: currentId, created };
}

async function markSkipped(transaction: PostgresDatabase, companyId: number, batchId: string, rowId: number, warning: string) {
  await transaction.prepare(`UPDATE data_import_rows SET status='skipped',warnings_json=?,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND company_id=? AND batch_id=?`).bind(JSON.stringify([warning]), rowId, companyId, batchId).run();
}

function parseOverrides(value: unknown): CommitOverride[] | null {
  if (!Array.isArray(value) || value.length > 5_000) return null;
  const output: CommitOverride[] = [];
  const ids = new Set<number>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const id = Number(record.id);
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) return null;
    ids.add(id);
    output.push({
      id,
      include: record.include === true,
      normalized: record.normalized && typeof record.normalized === "object" && !Array.isArray(record.normalized) ? record.normalized as Record<string, unknown> : {},
      customerGroupId: optionalId(record.customerGroupId),
      customerId: optionalId(record.customerId),
      orgUnitId: optionalId(record.orgUnitId),
    });
  }
  return output;
}

async function decodeProtectedRow(value: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(await decryptSecret(String(value))); }
  catch { throw new ImportCommitError("导入暂存数据无法解密，请检查系统数据密钥", 500); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ImportCommitError("导入暂存数据结构无效", 500);
  const normalized = (parsed as Record<string, unknown>).normalized;
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) throw new ImportCommitError("导入标准化数据缺失", 500);
  return { normalized: normalized as Record<string, unknown> };
}

function mergeAndValidateNormalized(targetType: DataImportTargetType, original: Record<string, unknown>, override: Record<string, unknown>, label: string) {
  const allowed = targetType === "customers"
    ? ["groupName", "customerName", "taxNumber", "contactName", "contactPhone", "invoiceAddress", "invoicePhone", "bankName", "bankAccount", "departmentPath"]
    : ["groupName", "customerName", "taxNumber", "departmentPath", "customerOrderNumber", "orderDate", "productCode", "productName", "specification", "quantity", "unit", "unitPriceIncludingTax", "amountIncludingTax", "taxRate", "orderStatus", "invoiceStatus", "paymentStatus", "rowType"];
  const merged = { ...original };
  for (const field of allowed) if (Object.hasOwn(override, field)) merged[field] = override[field];
  if (targetType === "customers") return validateCustomer(merged, label);
  return validateOrder(merged, label);
}

function validateCustomer(value: Record<string, unknown>, label: string): NormalizedCustomerImportRow {
  const result: NormalizedCustomerImportRow = {
    groupName: limited(value.groupName, 300), customerName: limited(value.customerName, 300), taxNumber: canonicalTax(limited(value.taxNumber, 32)),
    contactName: limited(value.contactName, 100), contactPhone: limited(value.contactPhone, 80), invoiceAddress: limited(value.invoiceAddress, 500),
    invoicePhone: limited(value.invoicePhone, 80), bankName: limited(value.bankName, 300), bankAccount: limited(value.bankAccount, 100).replaceAll(/\s+/g, ""),
    departmentPath: normalizePath(limited(value.departmentPath, 500)),
  };
  if (!result.customerName) throw new ImportCommitError(`${label}缺少采购主体名称`);
  if (!/^[0-9A-Z]{15,20}$/.test(result.taxNumber)) throw new ImportCommitError(`${label}统一社会信用代码格式无效`);
  validatePath(result.departmentPath, label);
  return result;
}

function validateOrder(value: Record<string, unknown>, label: string): NormalizedOrderImportRow {
  const rowType = ["detail", "subtotal", "grand_total"].includes(String(value.rowType)) ? String(value.rowType) as NormalizedOrderImportRow["rowType"] : "detail";
  const taxRate = finiteNumber(value.taxRate, 6);
  const parsedOrderDate = normalizeHistoricalOrderDate(value.orderDate);
  const result: NormalizedOrderImportRow = {
    groupName: limited(value.groupName, 300), customerName: limited(value.customerName, 300), taxNumber: canonicalTax(limited(value.taxNumber, 32)),
    departmentPath: normalizePath(limited(value.departmentPath, 500)), customerOrderNumber: limited(value.customerOrderNumber, 120), orderDate: parsedOrderDate.value,
    productCode: limited(value.productCode, 100), productName: limited(value.productName, 300), specification: limited(value.specification, 300),
    quantity: finiteNumber(value.quantity, 4), unit: limited(value.unit, 32), unitPriceIncludingTax: finiteNumber(value.unitPriceIncludingTax, 4),
    amountIncludingTax: finiteNumber(value.amountIncludingTax, 2), taxRate: taxRate ?? Number.NaN,
    orderStatus: ["stored", "pending_review", "cancelled"].includes(String(value.orderStatus)) ? value.orderStatus as NormalizedOrderImportRow["orderStatus"] : "stored",
    invoiceStatus: ["pending", "issued", "cancelled"].includes(String(value.invoiceStatus)) ? value.invoiceStatus as NormalizedOrderImportRow["invoiceStatus"] : "pending",
    paymentStatus: ["unpaid", "partial", "paid"].includes(String(value.paymentStatus)) ? value.paymentStatus as NormalizedOrderImportRow["paymentStatus"] : "unpaid",
    rowType,
  };
  validatePath(result.departmentPath, label);
  if (rowType !== "detail") return result;
  if (!result.customerName && !/^[0-9A-Z]{15,20}$/.test(result.taxNumber)) throw new ImportCommitError(`${label}缺少采购主体名称或有效税号`);
  if (!result.customerOrderNumber) throw new ImportCommitError(`${label}缺少客户订单号；为避免历史订单重复入账，请先补充订单号`);
  if (parsedOrderDate.issue === "missing") throw new ImportCommitError(`${label}订单日期缺失`);
  if (parsedOrderDate.issue === "invalid") throw new ImportCommitError(`${label}订单日期格式无效`);
  if (parsedOrderDate.issue === "before_minimum") throw new ImportCommitError(`${label}订单日期不能早于 ${MIN_HISTORICAL_ORDER_DATE}`);
  if (parsedOrderDate.issue === "future") throw new ImportCommitError(`${label}历史订单日期不能晚于北京时间今天`);
  if (!result.productName) throw new ImportCommitError(`${label}商品名称不能为空`);
  if (result.quantity == null || result.quantity <= 0) throw new ImportCommitError(`${label}数量必须大于 0`);
  if (result.unitPriceIncludingTax == null || result.unitPriceIncludingTax < 0) throw new ImportCommitError(`${label}含税单价无效`);
  if (result.amountIncludingTax == null || result.amountIncludingTax <= 0) throw new ImportCommitError(`${label}含税金额必须大于 0`);
  if (taxRate == null || result.taxRate < 0 || result.taxRate > 1) throw new ImportCommitError(`${label}税率不能为空，且必须是 0 到 1 之间的有效数字`);
  if (Math.abs(round(result.quantity * result.unitPriceIncludingTax, 2) - result.amountIncludingTax) > 0.01) throw new ImportCommitError(`${label}数量×含税单价与含税金额不一致`);
  return result;
}

async function nextCustomerCode(transaction: PostgresDatabase, companyId: number) {
  const row = await transaction.prepare(`SELECT COALESCE(MAX(CASE WHEN code ~ '^KH-[0-9]+$' THEN substring(code FROM 4)::bigint END),10000)+1 AS next_code
    FROM customers WHERE company_id=?`).bind(companyId).first<{ next_code: number }>();
  return Number(row?.next_code ?? 10001);
}

function firstBlockedMessage(resolutions: ImportRowResolution[]) {
  const blocked = resolutions.find(item => item.status === "blocked");
  return blocked?.warnings[0] ? `第 ${blocked.row.rowNumber} 行：${blocked.warnings.join("；")}` : "所选数据仍有未解决的客户或部门归属";
}

function parseStoredWarnings(value: string) {
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === "string").slice(0, 100) as string[] : [];
  } catch {
    return [];
  }
}

function optionalId(value: unknown) { const number = Number(value); return Number.isSafeInteger(number) && number > 0 ? number : null; }
function limited(value: unknown, max: number) { return value == null ? "" : String(value).trim().slice(0, max); }
function finiteNumber(value: unknown, scale: number) {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= 1_000_000_000_000 ? round(number, scale) : null;
}
function normalizePath(value: string) { return value.split(/\s*(?:\/|\\|>|＞|→|\||、)\s*/).map(item => item.trim()).filter(Boolean).join(" / "); }
function validatePath(value: string, label: string) { const segments = value.split("/").map(item => item.trim()).filter(Boolean); if (segments.length > 8 || segments.some(item => item.length > 120)) throw new ImportCommitError(`${label}部门路径超过 8 层或名称过长`); }
function round(value: number, scale: number) { const multiplier = 10 ** scale; return Math.round((value + Number.EPSILON) * multiplier) / multiplier; }
