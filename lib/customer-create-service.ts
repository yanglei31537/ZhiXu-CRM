import { protectDefinedCustomValues } from "./enterprise-api-security";
import { createId } from "../db/runtime";
import type { PostgresDatabase } from "../db/postgres-compat";
import { encryptSecret } from "./secrets";
import { optionalPositiveInteger } from "./customer-organization";
import { CUSTOMER_TAX_NUMBER_PATTERN, customerStatusForTaxNumber, normalizeCustomerTaxNumber } from "./customer-tax-number";

/** Shared customer creation rules; callers own authorization and the transaction. */
export async function createCustomerRecord(db: PostgresDatabase, actor: { id: number; displayName: string }, payload: Record<string, unknown>) {
  const auth = { user: actor };
    const name = String(payload.name ?? "").trim();
    const taxNumber = normalizeCustomerTaxNumber(payload.taxNumber);
    const companyId = Number(payload.companyId);
    const requestedGroupId = optionalPositiveInteger(payload.customerGroupId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (requestedGroupId === false) return Response.json({ error: "客户归属公司编号无效" }, { status: 400 });
    if (!name) return Response.json({ error: "客户名称不能为空" }, { status: 400 });
    if (taxNumber && !CUSTOMER_TAX_NUMBER_PATTERN.test(taxNumber)) return Response.json({ error: "统一社会信用代码格式不正确" }, { status: 400 });
    const encryptedBankAccount = await encryptSecret(String(payload.bankAccount ?? ""));
    const customer = await db.transaction(async transaction => {
      // One short company-scoped lock makes sequential customer codes safe when
      // operators and AI review approvals create customers at the same time.
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-customer-code'),?)").bind(companyId).run();
      const duplicate = await transaction.prepare("SELECT id FROM customers WHERE company_id=? AND (name=? OR tax_number=?)").bind(companyId, name, taxNumber).first();
      if (duplicate) return null;
      const sequence = await transaction.prepare(`SELECT COALESCE(MAX(
        CASE WHEN code ~ '^KH-[0-9]+$' THEN substring(code FROM 4)::bigint END
      ),10000)+1 AS next_code FROM customers WHERE company_id=?`).bind(companyId).first<{ next_code: number }>();
      const code = `KH-${sequence?.next_code ?? 10001}`;
      let groupId: number;
      let groupName: string;
      let createdGroup = false;
      let isPrimary = false;
      if (requestedGroupId) {
        const group = await transaction.prepare("SELECT id,name,status FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
          .bind(requestedGroupId, companyId).first<{ id: number; name: string; status: string }>();
        if (!group || group.status === "archived") return { kind: "invalid_group" as const };
        const primary = await transaction.prepare("SELECT id FROM customers WHERE customer_group_id=? AND company_id=? AND is_primary=1 AND status!='archived' FOR UPDATE")
          .bind(requestedGroupId, companyId).first<{ id: number }>();
        if (payload.isPrimary === true && primary) return { kind: "primary_exists" as const };
        groupId = Number(group.id);
        groupName = String(group.name);
        isPrimary = payload.isPrimary === true || !primary;
      } else {
        const groupFields = await protectDefinedCustomValues(transaction, companyId, "customer_group", payload.groupCustomValues);
        const group = await transaction.prepare(`INSERT INTO customer_groups (company_id,code,name,status,custom_values)
          VALUES (?,?,?,'active',?::jsonb) RETURNING id,name`).bind(companyId, code, name, groupFields).first<{ id: number; name: string }>();
        if (!group) throw new Error("客户归属公司创建失败");
        groupId = Number(group.id);
        groupName = String(group.name);
        createdGroup = true;
        isPrimary = true;
      }
      const customFields = await protectDefinedCustomValues(transaction, companyId, "customer", payload.customValues);
      const customerStatus = customerStatusForTaxNumber("active", taxNumber);
      const result = await transaction.prepare(`INSERT INTO customers
        (company_id,customer_group_id,is_primary,code,name,tax_number,contact_name,contact_phone,status,custom_values)
        VALUES (?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id`).bind(
        companyId, groupId, isPrimary ? 1 : 0, code, name, taxNumber, String(payload.contactName ?? ""), String(payload.contactPhone ?? ""), customerStatus, customFields,
      ).first<{ id: number }>();
      if (!result) throw new Error("客户创建失败");
      const customerId = Number(result.id);
      const writes = [
        transaction.prepare("INSERT INTO customer_tax_profiles (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted) VALUES (?,?,?,?,?)").bind(customerId, String(payload.invoiceAddress ?? ""), String(payload.invoicePhone ?? ""), String(payload.bankName ?? ""), encryptedBankAccount),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, auth.user.id, auth.user.displayName, "create", "customer", String(customerId), JSON.stringify({ code, name, requestId: createId("REQ"), companyId, groupId, groupName, isPrimary })),
      ];
      if (createdGroup) writes.push(transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "create", "customer_group", String(groupId), JSON.stringify({ code, name: groupName, primaryCustomerId: customerId })));
      await transaction.batch(writes);
      return { kind: "created" as const, id: customerId, code, name, taxNumber: taxNumber ?? "", status: customerStatus, groupId, groupName, isPrimary };
    });
    if (!customer) return Response.json({ error: "当前公司已存在同名客户或相同税号" }, { status: 409 });
    if (customer.kind === "invalid_group") return Response.json({ error: "客户归属公司不存在、已归档或不属于当前公司" }, { status: 409 });
    if (customer.kind === "primary_exists") return Response.json({ error: "该客户归属公司已经存在主采购主体" }, { status: 409 });
    return Response.json({ customer }, { status: 201 });
}
