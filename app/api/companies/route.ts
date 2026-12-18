import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, isCompanyRole, permissionsForMembership, requireMutationOrigin, requirePlatformAdmin, requireUser } from "../../../lib/auth";
import { canRevealCompanyBankAccount, mapCompany } from "../../../lib/company-response";
import { encryptSecret } from "../../../lib/secrets";

export async function GET(request: Request) {
  try {
    const auth = await requireUser(request);
    if (auth.user.mustChangePassword) {
      throw new AuthError("首次登录必须先修改密码", 403, "password_change_required");
    }
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT c.id,c.name,c.short_name,c.tax_number,c.invoice_address,c.bank_name,c.bank_address,
      c.bank_account_encrypted,c.bank_routing_number,c.phone,c.status,c.revision,cm.role,cm.access_policy
      FROM companies c JOIN company_members cm ON cm.company_id=c.id
      WHERE cm.user_id=? AND cm.status='active' AND c.status='active' ORDER BY c.id`).bind(auth.user.id).all<Record<string, unknown>>();
    const companies = await Promise.all(result.results.map(row => {
      const permissions = isCompanyRole(row.role) ? permissionsForMembership(row.role, row.access_policy) : [];
      return mapCompany(row, canRevealCompanyBankAccount(permissions), !permissions.includes("warehouse.read") || permissions.includes("finance.read"));
    }));
    return Response.json({ companies }, { headers: { "Cache-Control": "private, no-store, max-age=0" } });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const auth = await requirePlatformAdmin(request);
    let payload: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_payload");
      payload = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: "公司资料格式不正确" }, { status: 400 });
    }
    const stringFields = ["name", "shortName", "taxNumber", "invoiceAddress", "bankName", "bankAddress", "bankAccount", "bankRoutingNumber", "phone"];
    if (stringFields.some(key => Object.hasOwn(payload, key) && typeof payload[key] !== "string")) {
      return Response.json({ error: "公司资料字段类型不正确" }, { status: 400 });
    }
    const name = String(payload.name ?? "").trim();
    const shortName = String(payload.shortName ?? "").trim() || name.slice(0, 6);
    const taxNumber = String(payload.taxNumber ?? "").trim().toUpperCase();
    const invoiceAddress = String(payload.invoiceAddress ?? "").trim();
    const bankName = String(payload.bankName ?? "").trim();
    const bankAddress = String(payload.bankAddress ?? "").trim();
    const bankAccount = String(payload.bankAccount ?? "").trim();
    const bankRoutingNumber = String(payload.bankRoutingNumber ?? "").trim();
    const phone = String(payload.phone ?? "").trim();
    if (!name || name.length > 200) return Response.json({ error: "公司全称不能为空且不能超过 200 个字符" }, { status: 400 });
    if (shortName.length > 100) return Response.json({ error: "公司简称不能超过 100 个字符" }, { status: 400 });
    if (!/^[0-9A-Z]{15,20}$/.test(taxNumber)) return Response.json({ error: "公司税号格式不正确" }, { status: 400 });
    if ([invoiceAddress, bankName, bankAddress].some(value => value.length > 500) || bankAccount.length > 128 || bankRoutingNumber.length > 64 || phone.length > 64) {
      return Response.json({ error: "公司开票资料字段长度超出限制" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const encryptedBankAccount = await encryptSecret(bankAccount);
    const company = await db.transaction(async transaction => {
      const created = await transaction.prepare(`INSERT INTO companies (name,short_name,tax_number,invoice_address,bank_name,bank_address,bank_account_encrypted,bank_routing_number,phone)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`).bind(name, shortName, taxNumber, invoiceAddress, bankName, bankAddress, encryptedBankAccount, bankRoutingNumber, phone).first<{ id: number }>();
      if (!created) throw new Error("公司创建失败");
      await transaction.batch([
        transaction.prepare("INSERT INTO company_members (company_id,user_id,role,status) VALUES (?,?,'owner','active')").bind(created.id, auth.user.id),
        transaction.prepare("INSERT INTO system_settings (company_id) VALUES (?)").bind(created.id),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?, 'company',?,?)").bind(created.id, auth.user.id, auth.user.displayName, "create", String(created.id), JSON.stringify({ name, taxNumber })),
      ]);
      return created;
    });
    return Response.json({ company: { id: company.id, name, taxNumber } }, { status: 201 });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "该公司税号已经存在" }, { status: 409 });
    return jsonError(error);
  }
}
