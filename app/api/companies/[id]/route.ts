import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { canRevealCompanyBankAccount, mapCompany } from "../../../../lib/company-response";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { encryptSecret } from "../../../../lib/secrets";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "公司编号无效" }, { status: 400 });
    const auth = await requireCompanyPermission(request, id, "company.read");
    const db = await ensureDatabase();
    const company = await db.prepare("SELECT * FROM companies WHERE id=? AND status='active'").bind(id).first<Record<string, unknown>>();
    if (!company) return Response.json({ error: "公司不存在" }, { status: 404 });
    return Response.json({ company: await mapCompany(company, canRevealCompanyBankAccount(auth.permissions), !auth.permissions.includes("warehouse.read") || auth.permissions.includes("finance.read")) });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "公司编号无效" }, { status: 400 });
    const auth = await requireCompanyPermission(request, id, "company.manage");
    const payload = await request.json() as Record<string, unknown>;
    if (typeof payload.bankAccount === "string" && /[•*]{4,}/.test(payload.bankAccount)) {
      return Response.json({ error: "银行账号不能使用掩码值；留空可保持原账号不变" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const existing = await db.prepare("SELECT * FROM companies WHERE id=? AND status='active'").bind(id).first<Record<string, unknown>>();
    if (!existing) return Response.json({ error: "公司不存在" }, { status: 404 });
    const expectedRevision = Number(payload.revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) return Response.json({ error: "公司资料版本无效，请刷新后重试" }, { status: 400 });
    const name = field(payload, "name", existing.name);
    const shortName = field(payload, "shortName", existing.short_name);
    const taxNumber = field(payload, "taxNumber", existing.tax_number).toUpperCase();
    const invoiceAddress = field(payload, "invoiceAddress", existing.invoice_address);
    const bankName = field(payload, "bankName", existing.bank_name);
    const bankAddress = field(payload, "bankAddress", existing.bank_address);
    const bankRoutingNumber = field(payload, "bankRoutingNumber", existing.bank_routing_number);
    const phone = field(payload, "phone", existing.phone);
    if (!name || name.length > 200) return Response.json({ error: "公司全称不能为空且不能超过 200 个字符" }, { status: 400 });
    if (shortName.length > 100) return Response.json({ error: "公司简称不能超过 100 个字符" }, { status: 400 });
    if (!/^[0-9A-Z]{15,20}$/.test(taxNumber)) return Response.json({ error: "公司税号格式不正确" }, { status: 400 });
    if ([invoiceAddress, bankName, bankAddress].some(value => value.length > 500) || bankRoutingNumber.length > 64 || phone.length > 64) {
      return Response.json({ error: "公司开票资料字段长度超出限制" }, { status: 400 });
    }
    const submittedBankAccount = typeof payload.bankAccount === "string" ? payload.bankAccount.trim() : "";
    const encryptedBankAccount = payload.clearBankAccount === true
      ? ""
      : submittedBankAccount
        ? await encryptSecret(submittedBankAccount)
        : String(existing.bank_account_encrypted ?? "");
    const outcome = await db.transaction(async transaction => {
      const updated = await transaction.prepare(`UPDATE companies SET name=?,short_name=?,tax_number=?,invoice_address=?,bank_name=?,bank_address=?,bank_account_encrypted=?,bank_routing_number=?,phone=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='active' AND revision=? RETURNING revision`).bind(
        name, shortName, taxNumber, invoiceAddress, bankName, bankAddress, encryptedBankAccount, bankRoutingNumber, phone, id, expectedRevision
      ).first<{ revision: number }>();
      if (!updated) return null;
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?, 'company',?,?)")
        .bind(id, auth.user.id, auth.user.displayName, "update", String(id), JSON.stringify({ fields: Object.keys(payload).filter(key => !["bankAccount", "clearBankAccount"].includes(key)), bankAccountChanged: Boolean(submittedBankAccount) || payload.clearBankAccount === true, previousRevision: expectedRevision, nextRevision: Number(updated.revision) }))
        .run();
      return Number(updated.revision);
    });
    if (!outcome) return Response.json({ error: "公司资料已被其他管理员修改，请刷新后重试" }, { status: 409 });
    return Response.json({ ok: true, revision: outcome });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "该公司税号已经存在" }, { status: 409 });
    return jsonError(error);
  }
}

function field(payload: Record<string, unknown>, key: string, existing: unknown) {
  return Object.hasOwn(payload, key) ? String(payload[key] ?? "").trim() : String(existing ?? "").trim();
}
