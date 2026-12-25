import { updateCustomerFields } from "../../../../lib/customer-custom-values";
import { jsonRecordForResponse } from "../../../../lib/enterprise-api-security";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import type { PostgresDatabase } from "../../../../db/postgres-compat";
import { bankAccountForResponse, decryptStoredBankAccount, encryptSecret } from "../../../../lib/secrets";
import { CUSTOMER_TAX_NUMBER_PATTERN, customerStatusForTaxNumber, normalizeCustomerTaxNumber } from "../../../../lib/customer-tax-number";

type RouteContext = { params: Promise<{ id: string }> };

// Call only after locking the customer row. A merge cannot race a correction,
// regular restore, or archival of the master while this lock is held.
async function checkMerge(tx: PostgresDatabase, company: number, id: number, archive = false) {
  const link = await tx.prepare(`SELECT m.source_id,d.name FROM customer_merges m
    JOIN customers d ON d.company_id=m.company_id AND d.id=m.master_id
    WHERE m.company_id=? AND m.undone_at IS NULL AND (m.source_id=? OR m.master_id=?) LIMIT 1`)
    .bind(company, id, id).first<{ source_id: number; name: string }>();
  if (!link) return;
  if (link.source_id === id) throw new AuthError(`该档案已归入“${link.name}”，如需恢复请先撤销客户归并。`, 409, "merge_source_locked");
  if (archive) throw new AuthError("该客户仍有关联来源档案，请先撤销客户归并。", 409, "merge_master_locked");
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "客户编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const customer = await db.prepare(`SELECT c.*,g.code AS group_code,g.name AS group_name,g.status AS group_status,g.revision AS group_revision,
      p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted,p.version,p.approved_at,
      d.id AS merged_into_id,d.name AS merged_into_name,
      COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS total_amount
      FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
      LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id LEFT JOIN orders o ON o.customer_id=c.id AND o.company_id=c.company_id AND o.status!='cancelled'
      LEFT JOIN customer_merges m ON m.source_id=c.id AND m.company_id=c.company_id AND m.undone_at IS NULL
      LEFT JOIN customers d ON d.id=m.master_id AND d.company_id=m.company_id
      WHERE c.id=? GROUP BY c.id,g.id,d.id`).bind(id).first<Record<string, unknown>>();
    if (!customer) return Response.json({ error: "客户不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, Number(customer.company_id), "customers.read");
    const bankAccount = await bankAccountForResponse(String(customer.bank_account_encrypted ?? ""), canRevealCustomerBankAccount(auth.permissions));
    const beforeAuditId = optionalPositiveInteger(new URL(request.url).searchParams.get("beforeAuditId"));
    if (beforeAuditId === false) return Response.json({ error: "修改历史游标无效" }, { status: 400 });
    const auditResult = auth.permissions.includes("audit.read")
      ? beforeAuditId
        ? await db.prepare("SELECT id,actor_user_id,actor,action,detail_json,created_at FROM audit_logs WHERE company_id=? AND entity_type='customer' AND entity_id=? AND id<? ORDER BY id DESC LIMIT 51")
          .bind(Number(customer.company_id), String(id), beforeAuditId).all<Record<string, unknown>>()
        : await db.prepare("SELECT id,actor_user_id,actor,action,detail_json,created_at FROM audit_logs WHERE company_id=? AND entity_type='customer' AND entity_id=? ORDER BY id DESC LIMIT 51")
          .bind(Number(customer.company_id), String(id)).all<Record<string, unknown>>()
      : { results: [] as Record<string, unknown>[] };
    const auditHasMore = auditResult.results.length > 50;
    const auditRows = auditResult.results.slice(0, 50);
    const audit = await Promise.all(auditRows.map(safeCustomerAudit));
    const canReadOrders = auth.permissions.includes("orders.read");
    return Response.json({ customer: { mergedIntoId:customer.merged_into_id ?? null, mergedIntoName:customer.merged_into_name ?? null, customValues: await jsonRecordForResponse(customer.custom_values), id:Number(customer.id), groupId:Number(customer.customer_group_id), groupCode:String(customer.group_code), groupName:String(customer.group_name), groupStatus:String(customer.group_status), groupRevision:Number(customer.group_revision), isPrimary:Number(customer.is_primary) === 1, code:String(customer.code), name:String(customer.name), taxNumber:String(customer.tax_number ?? ""), contactName:String(customer.contact_name ?? ""), contactPhone:String(customer.contact_phone ?? ""), status:String(customer.status), invoiceAddress:String(customer.invoice_address ?? ""), invoicePhone:String(customer.invoice_phone ?? ""), bankName:String(customer.bank_name ?? ""), bankAccount, version:Number(customer.version ?? 1), approvedAt:String(customer.approved_at ?? ""), canReadOrders, orderCount:canReadOrders ? Number(customer.order_count) : null, totalAmount:canReadOrders ? Number(customer.total_amount) : null }, audit, auditHasMore, auditNextCursor: auditHasMore && auditRows.length ? Number(auditRows[auditRows.length - 1].id) : null }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "客户编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    if (Object.hasOwn(payload, "status")) {
      return Response.json({ error: "客户状态不能通过资料编辑修改；归档或恢复请使用专用状态操作" }, { status: 400 });
    }
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的修改原因" }, { status: 400 });
    if (typeof payload.bankAccount === "string" && /[•*]{4,}/.test(payload.bankAccount)) {
      return Response.json({ error: "银行账号不能使用掩码值；不修改时请勿提交该字段" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM customers WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "客户不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const expectedVersion = Number(payload.version);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return Response.json({ error: "客户资料版本无效，请重新打开后再修改" }, { status: 400 });
    }
    const nextName = payload.name === undefined ? String(existing.name) : String(payload.name).trim();
    const nextTaxNumber = payload.taxNumber === undefined
      ? normalizeCustomerTaxNumber(existing.tax_number)
      : normalizeCustomerTaxNumber(payload.taxNumber);
    if (!nextName) return Response.json({ error: "客户名称不能为空" }, { status: 400 });
    if (nextTaxNumber && !CUSTOMER_TAX_NUMBER_PATTERN.test(nextTaxNumber)) return Response.json({ error: "统一社会信用代码格式不正确" }, { status: 400 });
    const duplicate = await db.prepare("SELECT id FROM customers WHERE company_id=? AND id<>? AND (name=? OR tax_number=?)").bind(companyId, id, nextName, nextTaxNumber).first();
    if (duplicate) return Response.json({ error: "当前公司已存在同名客户或相同税号" }, { status: 409 });
    const taxProfile = await db.prepare("SELECT id,invoice_address,invoice_phone,bank_name,bank_account_encrypted,version FROM customer_tax_profiles WHERE customer_id=?").bind(id).first<Record<string, unknown>>();
    if (taxProfile && Number(taxProfile.version) !== expectedVersion) {
      return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再编辑" }, { status: 409 });
    }
    const previousEncryptedBankAccount = String(taxProfile?.bank_account_encrypted ?? "");
    const previousBankAccount = await decryptStoredBankAccount(previousEncryptedBankAccount);
    const requestedBankAccount = Object.hasOwn(payload, "bankAccount") ? String(payload.bankAccount ?? "").trim() : previousBankAccount;
    const encryptedBankAccount = requestedBankAccount === previousBankAccount
      ? previousEncryptedBankAccount
      : await encryptSecret(String(payload.bankAccount ?? ""));
    const invoiceAddress = profileValue(payload, "invoiceAddress", taxProfile?.invoice_address);
    const invoicePhone = profileValue(payload, "invoicePhone", taxProfile?.invoice_phone);
    const bankName = profileValue(payload, "bankName", taxProfile?.bank_name);
    const nextContactName = profileValue(payload, "contactName", existing.contact_name);
    const nextContactPhone = profileValue(payload, "contactPhone", existing.contact_phone);
    const before = customerSnapshot(existing, taxProfile);
    const resolvedStatus = customerStatusForTaxNumber(existing.status, nextTaxNumber);
    const after = {
      ...before,
      name: nextName,
      taxNumber: nextTaxNumber ?? "",
      contactName: nextContactName,
      contactPhone: nextContactPhone,
      status: resolvedStatus,
      invoiceAddress,
      invoicePhone,
      bankName,
    };
    const changedFields = changedSnapshotFields(before, after);
    if (requestedBankAccount !== previousBankAccount) changedFields.push("bankAccount");
    const outcome = await db.transaction(async transaction => {
      const lockedCustomer = await transaction.prepare("SELECT status,is_primary,customer_group_id,name,custom_values FROM customers WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ status: string; is_primary: number; customer_group_id: number; name: string; custom_values: unknown }>();
      if (!lockedCustomer) return { kind: "missing" as const };
      await checkMerge(transaction, companyId, id);
      const customValues = await updateCustomerFields(transaction, companyId, "customer", lockedCustomer.custom_values, payload.customValues, changedFields);
      const correctingArchived = lockedCustomer.status === "archived";
      const resolvedNeedsUpdate = lockedCustomer.status === "needs_update" && resolvedStatus === "active";
      let nextVersion = 1;
      if (taxProfile) {
        const updatedProfile = await transaction.prepare(`UPDATE customer_tax_profiles
          SET invoice_address=?,invoice_phone=?,bank_name=?,bank_account_encrypted=?,version=version+1,approved_at=CURRENT_TIMESTAMP
          WHERE customer_id=? AND version=? RETURNING version`)
          .bind(invoiceAddress, invoicePhone, bankName, encryptedBankAccount, id, expectedVersion)
          .first<{ version: number }>();
        if (!updatedProfile) return { kind: "conflict" as const };
        nextVersion = Number(updatedProfile.version);
      } else {
        if (expectedVersion !== 1) return { kind: "conflict" as const };
        await transaction.prepare("INSERT INTO customer_tax_profiles (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted,version,approved_at) VALUES (?,?,?,?,?,2,CURRENT_TIMESTAMP)")
          .bind(id, invoiceAddress, invoicePhone, bankName, encryptedBankAccount).run();
        nextVersion = 2;
      }
      const writes = [
        transaction.prepare("UPDATE customers SET name=?,tax_number=?,contact_name=?,contact_phone=?,status=?,custom_values=?::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
          .bind(nextName, nextTaxNumber, nextContactName, nextContactPhone, resolvedStatus, customValues, id, companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, "correct", "customer", String(id), JSON.stringify({ reason, changedFields, before, after, protectedSnapshots: { beforeBankAccountEncrypted: previousEncryptedBankAccount, afterBankAccountEncrypted: encryptedBankAccount }, previousVersion: expectedVersion, nextVersion, correctingArchived, resolvedNeedsUpdate })),
      ];
      if (Number(lockedCustomer.is_primary) === 1 && nextName !== String(lockedCustomer.name)) {
        const group = await transaction.prepare("SELECT name,revision FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
          .bind(Number(lockedCustomer.customer_group_id), companyId).first<{ name: string; revision: number }>();
        if (group && group.name === String(lockedCustomer.name)) {
          writes.push(
            transaction.prepare("UPDATE customer_groups SET name=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
              .bind(nextName, Number(lockedCustomer.customer_group_id), companyId),
            transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
              .bind(companyId, auth.user.id, auth.user.displayName, "correct", "customer_group", String(lockedCustomer.customer_group_id), JSON.stringify({ reason, changedFields: ["name"], before: { name: group.name }, after: { name: nextName }, previousRevision: Number(group.revision), nextRevision: Number(group.revision) + 1, source: "primary_customer_sync", primaryCustomerId: id })),
          );
        }
      }
      await transaction.batch(writes);
      return { kind: "updated" as const, version: nextVersion };
    });
    if (outcome.kind === "missing") return Response.json({ error: "客户不存在" }, { status: 404 });
    if (outcome.kind === "conflict") return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再编辑" }, { status: 409 });
    return Response.json({ ok: true, version: outcome.version });
  } catch (error) {
    if (isTaxProfileVersionRace(error)) return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再编辑" }, { status: 409 });
    if (isUniqueViolation(error)) return Response.json({ error: "当前公司已存在相同客户编号或税号" }, { status: 409 });
    return jsonError(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "客户编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => ({})) as Record<string, unknown>;
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的归档原因" }, { status: 400 });
    const db = await ensureDatabase();
    const existing = await db.prepare(`SELECT c.*,p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted,p.version
      FROM customers c LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id WHERE c.id=?`).bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "客户不存在" }, { status: 404 });
    const expectedVersion = Number(payload.version);
    if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(existing.version ?? 1)) {
      return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再归档" }, { status: 409 });
    }
    const auth = await requireCompanyPermission(request, Number(existing.company_id), "records.correct");
    const companyId = Number(existing.company_id);
    const outcome = await db.transaction(async transaction => {
      const customer = await transaction.prepare("SELECT id,status FROM customers WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ id: number; status: string }>();
      if (!customer || customer.status === "archived") return { kind: "missing" as const };
      await checkMerge(transaction, companyId, id, true);
      const activeOrders = await transaction.prepare(`SELECT COUNT(*) AS count FROM orders WHERE company_id=? AND customer_id=?
        AND (status NOT IN ('completed','cancelled') OR (status='completed' AND invoice_status!='issued'))`)
        .bind(companyId, id).first<{ count: number }>();
      if ((activeOrders?.count ?? 0) > 0) return { kind: "active_orders" as const };
      const profile = await transaction.prepare(`INSERT INTO customer_tax_profiles (customer_id,version)
        VALUES (?,2) ON CONFLICT (customer_id) DO UPDATE SET version=customer_tax_profiles.version+1
        WHERE customer_tax_profiles.version=? RETURNING version`).bind(id, expectedVersion).first<{ version: number }>();
      if (!profile) return { kind: "conflict" as const };
      const before = customerSnapshot(existing, existing);
      const after = { ...before, status: "archived" };
      await transaction.batch([
        transaction.prepare("UPDATE customers SET status='archived',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status!='archived'").bind(id, companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, auth.user.displayName, "archive", "customer", String(id), JSON.stringify({ reason, changedFields: ["status"], before, after, protectedSnapshots: { beforeBankAccountEncrypted: String(existing.bank_account_encrypted ?? ""), afterBankAccountEncrypted: String(existing.bank_account_encrypted ?? "") }, previousVersion: expectedVersion, nextVersion: Number(profile.version) })),
      ]);
      return { kind: "archived" as const, version: Number(profile.version) };
    });
    if (outcome.kind === "missing") return Response.json({ error: "客户不存在" }, { status: 404 });
    if (outcome.kind === "active_orders") return Response.json({ error: "该客户存在未完成订单，不能归档" }, { status: 409 });
    if (outcome.kind === "conflict") return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再归档" }, { status: 409 });
    return Response.json({ ok: true });
  } catch (error) { return jsonError(error); }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "客户编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    if (payload.action !== "restore") return Response.json({ error: "不支持的客户状态操作" }, { status: 400 });
    const reason = correctionReason(payload.reason);
    if (!reason) return Response.json({ error: "请填写 4-500 字的恢复原因" }, { status: 400 });
    const db = await ensureDatabase();
    const existing = await db.prepare(`SELECT c.*,p.invoice_address,p.invoice_phone,p.bank_name,p.bank_account_encrypted,p.version
      FROM customers c LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id WHERE c.id=?`).bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "客户不存在" }, { status: 404 });
    const companyId = Number(existing.company_id);
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    if (String(existing.status) !== "archived") return Response.json({ error: "该客户当前不是归档状态" }, { status: 409 });
    const expectedVersion = Number(payload.version);
    if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(existing.version ?? 1)) {
      return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再操作" }, { status: 409 });
    }
    const before = customerSnapshot(existing, existing);
    const restoreStatus = customerStatusForTaxNumber("active", normalizeCustomerTaxNumber(existing.tax_number));
    const after = { ...before, status: restoreStatus };
    const outcome = await db.transaction(async transaction => {
      const scope = await transaction.prepare(`SELECT g.status AS group_status,
          EXISTS(SELECT 1 FROM customers p WHERE p.customer_group_id=c.customer_group_id AND p.company_id=c.company_id
            AND p.id<>c.id AND p.is_primary=1 AND p.status!='archived') AS has_active_primary
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.id=? AND c.company_id=? FOR UPDATE OF c,g`).bind(id, companyId).first<{ group_status: string; has_active_primary: boolean }>();
      if (!scope || scope.group_status === "archived") return { kind: "inactive_group" as const };
      await checkMerge(transaction, companyId, id);
      const profile = await transaction.prepare("UPDATE customer_tax_profiles SET version=version+1 WHERE customer_id=? AND version=? RETURNING version")
        .bind(id, expectedVersion).first<{ version: number }>();
      if (!profile) return { kind: "conflict" as const };
      const nextIsPrimary = scope.has_active_primary ? 0 : 1;
      const restored = await transaction.prepare("UPDATE customers SET status=?,is_primary=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='archived' RETURNING id")
        .bind(restoreStatus, nextIsPrimary, id, companyId).first<{ id: number }>();
      if (!restored) throw new Error("客户恢复状态发生并发冲突");
      const changedFields = Number(existing.is_primary) === nextIsPrimary ? ["status"] : ["status", "isPrimary"];
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "restore", "customer", String(id), JSON.stringify({ reason, changedFields, before, after: { ...after, isPrimary: nextIsPrimary === 1 }, protectedSnapshots: { beforeBankAccountEncrypted: String(existing.bank_account_encrypted ?? ""), afterBankAccountEncrypted: String(existing.bank_account_encrypted ?? "") }, previousVersion: expectedVersion, nextVersion: Number(profile.version) })).run();
      return { kind: "restored" as const, version: Number(profile.version) };
    });
    if (outcome.kind === "conflict") return Response.json({ error: "客户资料已被其他工作人员修改，请重新打开后再操作" }, { status: 409 });
    if (outcome.kind === "inactive_group") return Response.json({ error: "客户归属公司已归档，请先恢复归属公司" }, { status: 409 });
    return Response.json({ ok: true, version: outcome.version });
  } catch (error) { return jsonError(error); }
}

function profileValue(payload: Record<string, unknown>, key: string, existing: unknown) { return Object.hasOwn(payload, key) ? String(payload[key] ?? "").trim() : String(existing ?? ""); }
function canRevealCustomerBankAccount(permissions: readonly string[]) { return permissions.includes("customers.write") || permissions.includes("invoices.request"); }
function isUniqueViolation(error: unknown) { return (error as { code?: unknown })?.code === "23505"; }
function isTaxProfileVersionRace(error: unknown) {
  const constraint = String((error as { constraint?: unknown })?.constraint ?? "");
  return isUniqueViolation(error) && /customer_tax_profiles.*customer/i.test(constraint);
}

function correctionReason(value: unknown) {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason.length >= 4 && reason.length <= 500 ? reason : "";
}

function customerSnapshot(customer: Record<string, unknown>, profile: Record<string, unknown> | null | undefined) {
  return {
    code: String(customer.code ?? ""),
    name: String(customer.name ?? ""),
    taxNumber: String(customer.tax_number ?? ""),
    contactName: String(customer.contact_name ?? ""),
    contactPhone: String(customer.contact_phone ?? ""),
    status: String(customer.status ?? ""),
    invoiceAddress: String(profile?.invoice_address ?? ""),
    invoicePhone: String(profile?.invoice_phone ?? ""),
    bankName: String(profile?.bank_name ?? ""),
  };
}

function optionalPositiveInteger(value: string | null): number | false | null {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}

function changedSnapshotFields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return Object.keys(after).filter(field => before[field] !== after[field]);
}

async function safeCustomerAudit(row: Record<string, unknown>) {
  const detail = parseAuditDetail(row.detail_json);
  const protectedSnapshots = detail.protectedSnapshots && typeof detail.protectedSnapshots === "object"
    ? detail.protectedSnapshots as Record<string, unknown>
    : {};
  const before = detail.before && typeof detail.before === "object" ? { ...(detail.before as Record<string, unknown>) } : null;
  const after = detail.after && typeof detail.after === "object" ? { ...(detail.after as Record<string, unknown>) } : null;
  if (before) before.bankAccount = await bankAccountForResponse(String(protectedSnapshots.beforeBankAccountEncrypted ?? ""), false);
  if (after) after.bankAccount = await bankAccountForResponse(String(protectedSnapshots.afterBankAccountEncrypted ?? ""), false);
  return {
    id: Number(row.id),
    actorUserId: row.actor_user_id == null ? null : Number(row.actor_user_id),
    actor: String(row.actor ?? "系统"),
    action: String(row.action ?? ""),
    createdAt: String(row.created_at ?? ""),
    detail: {
      reason: String(detail.reason ?? ""),
      changedFields: Array.isArray(detail.changedFields) ? detail.changedFields.map(String) : [],
      before,
      after,
      previousVersion: Number(detail.previousVersion ?? 0) || null,
      nextVersion: Number(detail.nextVersion ?? 0) || null,
    },
  };
}

function parseAuditDetail(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
