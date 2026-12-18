import { ensureDatabase, jsonError, maskPhone } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../../lib/auth";
import {
  assertOnlyKeys, enumValue, jsonRecord, jsonRecordForResponse, optionalPositiveInteger, optionalText,
  plainObject, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson,
} from "../../../../../lib/enterprise-api-security";

type RouteContext = { params: Promise<{ id: string }> };
type Db = Awaited<ReturnType<typeof ensureDatabase>>;

const EMPLOYMENT_STATUS = ["active", "probation", "leave", "terminated"] as const;
const EDITABLE_KEYS = [
  "employeeCode", "name", "departmentId", "managerId", "jobTitle", "email", "phone",
  "employmentStatus", "hireDate", "leaveDate", "customValues", "customValuePatch",
] as const;

export async function PATCH(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = positiveInteger((await context.params).id, "\u5458\u5de5");
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "revision", "reason", ...EDITABLE_KEYS]);
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const expectedRevision = positiveInteger(payload.revision, "\u5458\u5de5\u8d44\u6599\u7248\u672c");
    const reason = optionalText(payload.reason, "修改原因", 500);
    const submittedKeys = EDITABLE_KEYS.filter(key => Object.hasOwn(payload, key));
    if (!submittedKeys.length) throw new AuthError("\u8bf7\u81f3\u5c11\u63d0\u4ea4\u4e00\u4e2a\u9700\u8981\u4fee\u6539\u7684\u5b57\u6bb5", 400, "employee_update_empty");
    if (Object.hasOwn(payload, "customValues") && Object.hasOwn(payload, "customValuePatch")) {
      throw new AuthError("\u81ea\u5b9a\u4e49\u5b57\u6bb5\u5168\u91cf\u503c\u548c\u5c40\u90e8\u4fee\u6539\u4e0d\u80fd\u540c\u65f6\u63d0\u4ea4", 400, "custom_field_update_ambiguous");
    }
    const auth = await requireCompanyPermission(request, companyId, "employees.write");
    const db = await ensureDatabase();
    const outcome = await db.transaction(async transaction => {
      // Serialize membership moves with department archive/create operations.
      const company = await transaction.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
      if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
      const existing = await transaction.prepare("SELECT * FROM employees WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!existing) return { kind: "missing" as const };
      if (Number(existing.revision) !== expectedRevision) return { kind: "conflict" as const };

      const currentCustomValues = await jsonRecordForResponse(existing.custom_values);
      const employeeCode = Object.hasOwn(payload, "employeeCode")
        ? normalizedCode(payload.employeeCode, "\u5458\u5de5\u7f16\u7801") : String(existing.employee_code);
      const name = Object.hasOwn(payload, "name")
        ? requiredText(payload.name, "\u5458\u5de5\u59d3\u540d", 100) : String(existing.name);
      const departmentId = Object.hasOwn(payload, "departmentId")
        ? optionalPositiveInteger(payload.departmentId, "\u6240\u5c5e\u90e8\u95e8") : nullableNumber(existing.department_id);
      const managerId = Object.hasOwn(payload, "managerId")
        ? optionalPositiveInteger(payload.managerId, "\u76f4\u5c5e\u4e0a\u7ea7") : nullableNumber(existing.manager_id);
      if (managerId === id) throw new AuthError("\u5458\u5de5\u4e0d\u80fd\u5c06\u81ea\u5df1\u8bbe\u4e3a\u76f4\u5c5e\u4e0a\u7ea7", 400, "employee_manager_self");
      if (departmentId && (departmentId !== nullableNumber(existing.department_id) || (payload.employmentStatus && payload.employmentStatus !== "terminated"))) await requireDepartment(transaction, companyId, departmentId);
      if (managerId && Object.hasOwn(payload, "managerId")) {
        await requireManager(transaction, companyId, managerId);
        const cycle = await transaction.prepare(`WITH RECURSIVE reports(id) AS (
          SELECT id FROM employees WHERE company_id=? AND id=? UNION
          SELECT e.id FROM employees e JOIN reports r ON e.manager_id=r.id WHERE e.company_id=?
        ) SELECT id FROM reports WHERE id=?`).bind(companyId, id, companyId, managerId).first();
        if (cycle) throw new AuthError("直属上级不能是该员工的下属", 400, "employee_manager_cycle");
      }
      const jobTitle = Object.hasOwn(payload, "jobTitle")
        ? optionalText(payload.jobTitle, "\u5c97\u4f4d", 100) : String(existing.job_title ?? "");
      const email = Object.hasOwn(payload, "email")
        ? optionalText(payload.email, "\u90ae\u7bb1", 254).toLocaleLowerCase() : String(existing.email ?? "");
      if (email && /[*\u2022]{3,}/.test(email)) throw new AuthError("\u90ae\u7bb1\u4e0d\u80fd\u63d0\u4ea4\u8131\u654f\u503c", 400, "masked_value_submitted");
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthError("\u90ae\u7bb1\u683c\u5f0f\u4e0d\u6b63\u786e", 400, "invalid_email");
      const phone = Object.hasOwn(payload, "phone")
        ? optionalText(payload.phone, "\u8054\u7cfb\u7535\u8bdd", 50) : String(existing.phone ?? "");
      if (phone && /[*\u2022]{3,}/.test(phone)) throw new AuthError("\u8054\u7cfb\u7535\u8bdd\u4e0d\u80fd\u63d0\u4ea4\u8131\u654f\u503c", 400, "masked_value_submitted");
      const employmentStatus = Object.hasOwn(payload, "employmentStatus")
        ? enumValue(payload.employmentStatus, EMPLOYMENT_STATUS, "\u5728\u804c\u72b6\u6001") : String(existing.employment_status) as typeof EMPLOYMENT_STATUS[number];
      const hireDate = Object.hasOwn(payload, "hireDate")
        ? optionalDate(payload.hireDate, "\u5165\u804c\u65e5\u671f") : nullableText(existing.hire_date);
      const leaveDate = Object.hasOwn(payload, "leaveDate")
        ? optionalDate(payload.leaveDate, "\u79bb\u804c\u65e5\u671f") : nullableText(existing.leave_date);
      if (hireDate && leaveDate && leaveDate < hireDate) throw new AuthError("\u79bb\u804c\u65e5\u671f\u4e0d\u80fd\u65e9\u4e8e\u5165\u804c\u65e5\u671f", 400, "invalid_employment_dates");

      let responseCustomValues = currentCustomValues;
      let storedCustomValues = storedJson(existing.custom_values);
      if (Object.hasOwn(payload, "customValues")) {
        const submitted = jsonRecord(payload.customValues, "\u81ea\u5b9a\u4e49\u5b57\u6bb5");
        responseCustomValues = { ...currentCustomValues, ...submitted };
        storedCustomValues = await protectDefinedCustomValues(transaction, companyId, "employee", submitted, currentCustomValues);
      } else if (Object.hasOwn(payload, "customValuePatch")) {
        const patch = jsonRecord(payload.customValuePatch, "\u81ea\u5b9a\u4e49\u5b57\u6bb5\u4fee\u6539");
        responseCustomValues = { ...currentCustomValues, ...patch };
        storedCustomValues = await protectDefinedCustomValues(transaction, companyId, "employee", patch, currentCustomValues);
      }

      const before = employeeAuditSnapshot(existing, currentCustomValues);
      const after = employeeAuditSnapshot({
        employee_code: employeeCode, name, department_id: departmentId, manager_id: managerId, job_title: jobTitle,
        email, phone, employment_status: employmentStatus, hire_date: hireDate, leave_date: leaveDate,
      }, responseCustomValues);
      const changedFields = [
        ["employeeCode", String(existing.employee_code), employeeCode], ["name", String(existing.name), name],
        ["departmentId", nullableNumber(existing.department_id), departmentId], ["managerId", nullableNumber(existing.manager_id), managerId],
        ["jobTitle", String(existing.job_title ?? ""), jobTitle], ["email", String(existing.email ?? ""), email],
        ["phone", String(existing.phone ?? ""), phone], ["employmentStatus", String(existing.employment_status), employmentStatus],
        ["hireDate", nullableText(existing.hire_date), hireDate], ["leaveDate", nullableText(existing.leave_date), leaveDate],
        ["customValues", currentCustomValues, responseCustomValues],
      ].filter(([, previous, next]) => JSON.stringify(previous) !== JSON.stringify(next)).map(([field]) => String(field));
      if (!changedFields.length) return { kind: "unchanged" as const };

      const updated = await transaction.prepare(`UPDATE employees SET
          employee_code=?,name=?,department_id=?,manager_id=?,job_title=?,email=?,phone=?,employment_status=?,hire_date=?,leave_date=?,
          custom_values=?::jsonb,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`)
        .bind(employeeCode, name, departmentId, managerId, jobTitle || null, email || null, phone || null, employmentStatus,
          hireDate, leaveDate, storedCustomValues, id, companyId, expectedRevision).first<{ revision: number }>();
      if (!updated) return { kind: "conflict" as const };
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'update','employee',?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, String(id), safeAuditJson({
          reason, changedFields, before, after, previousRevision: expectedRevision, nextRevision: Number(updated.revision),
        })).run();
      return {
        kind: "updated" as const,
        employee: {
          id, companyId, employeeCode, name, departmentId, managerId, jobTitle,
          email: maskEmail(email), phone: maskPhone(phone), status: employmentStatus, employmentStatus,
          hireDate: hireDate ?? "", leaveDate: leaveDate ?? "", revision: Number(updated.revision), customValues: responseCustomValues,
        },
      };
    });
    if (outcome.kind === "missing") return Response.json({ error: "\u5458\u5de5\u6863\u6848\u4e0d\u5b58\u5728" }, { status: 404 });
    if (outcome.kind === "conflict") return Response.json({ error: "\u5458\u5de5\u8d44\u6599\u5df2\u88ab\u5176\u4ed6\u5de5\u4f5c\u4eba\u5458\u4fee\u6539\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5" }, { status: 409 });
    if (outcome.kind === "unchanged") return Response.json({ error: "\u5458\u5de5\u8d44\u6599\u6ca1\u6709\u53d1\u751f\u53d8\u5316" }, { status: 400 });
    return Response.json({ ok: true, employee: outcome.employee });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "\u5f53\u524d\u516c\u53f8\u5df2\u5b58\u5728\u76f8\u540c\u5458\u5de5\u7f16\u7801" }, { status: 409 });
    return jsonError(error);
  }
}

async function requireDepartment(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT id FROM company_departments WHERE id=? AND company_id=? AND status='active' FOR SHARE")
    .bind(id, companyId).first();
  if (!row) throw new AuthError("\u90e8\u95e8\u4e0d\u5b58\u5728\u3001\u5df2\u5f52\u6863\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8", 409, "department_invalid");
}

async function requireManager(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT id FROM employees WHERE id=? AND company_id=? AND employment_status IN ('active','probation') FOR SHARE")
    .bind(id, companyId).first();
  if (!row) throw new AuthError("\u76f4\u5c5e\u4e0a\u7ea7\u4e0d\u5b58\u5728\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8", 409, "manager_invalid");
}

function employeeAuditSnapshot(row: Record<string, unknown>, customValues: Record<string, unknown>) {
  return {
    employeeCode: String(row.employee_code ?? ""), name: String(row.name ?? ""),
    departmentId: nullableNumber(row.department_id), managerId: nullableNumber(row.manager_id),
    jobTitle: String(row.job_title ?? ""), hasEmail: Boolean(row.email), hasPhone: Boolean(row.phone),
    employmentStatus: String(row.employment_status ?? ""), hireDate: String(row.hire_date ?? ""), leaveDate: String(row.leave_date ?? ""),
    customValues,
  };
}

function normalizedCode(value: unknown, label: string) {
  const code = requiredText(value, label, 100).toLocaleUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\/-]*$/.test(code)) throw new AuthError(`${label}\u53ea\u80fd\u4f7f\u7528\u5b57\u6bcd\u3001\u6570\u5b57\u53ca . _ / -`, 400, "invalid_code");
  return code;
}

function optionalDate(value: unknown, label: string) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_date");
  }
  return value;
}

function nullableNumber(value: unknown) { return value == null || value === "" ? null : Number(value); }
function nullableText(value: unknown) { return value == null || value === "" ? null : String(value).slice(0, 10); }
function storedJson(value: unknown) { return typeof value === "string" ? value : JSON.stringify(value ?? {}); }
function maskEmail(value: string) {
  const at = value.indexOf("@");
  if (at <= 1) return value ? "***" : "";
  return `${value.slice(0, 1)}***${value.slice(at)}`;
}
