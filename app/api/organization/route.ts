import { ensureDatabase, jsonError, maskPhone } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import {
  assertOnlyKeys, enumValue, jsonRecordForResponse, noStore, optionalPositiveInteger, optionalText,
  plainObject, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson,
} from "../../../lib/enterprise-api-security";

const ENTITIES = ["department", "employee"] as const;
const EMPLOYMENT_STATUS = ["active", "probation", "leave", "terminated"] as const;
const PERMISSION_REVIEW_FILTERS = ["all", "pending", "confirmed"] as const;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "\u516c\u53f8");
    const includeArchived = params.get("includeArchived") === "1";
    const requestedPage = pageNumber(params.get("page"));
    const pageSize = boundedPageSize(params.get("pageSize"));
    const departmentSelection = params.get("departmentId");
    const unassignedDepartment = departmentSelection === "unassigned";
    const departmentId = unassignedDepartment ? null : optionalPositiveInteger(departmentSelection, "\u90e8\u95e8");
    const includeDescendants = params.get("includeDescendants") !== "0";
    const q = optionalText(params.get("q"), "\u641c\u7d22\u5173\u952e\u8bcd", 120);
    const employmentStatus = params.get("employmentStatus")
      ? enumValue(params.get("employmentStatus"), EMPLOYMENT_STATUS, "\u5728\u804c\u72b6\u6001") : null;
    const permissionReview = enumValue(params.get("permissionReview") || "all", PERMISSION_REVIEW_FILTERS, "\u6743\u9650\u590d\u6838\u72b6\u6001");
    const auth = await requireOrganizationRead(request, companyId);
    const canReadDepartments = auth.permissions.includes("departments.read");
    const canReadEmployees = auth.permissions.includes("employees.read");
    const db = await ensureDatabase();
    const managerProjection = canReadEmployees
      ? `(SELECT m.name FROM employees e JOIN employees m ON m.id=e.manager_id AND m.company_id=e.company_id
          WHERE e.company_id=d.company_id AND e.department_id=d.id AND e.employment_status IN ('active','probation')
          GROUP BY m.id,m.name ORDER BY COUNT(*) DESC,m.id LIMIT 1) AS manager_name`
      : `'' AS manager_name`;
    const departmentResult = canReadDepartments
      ? await db.prepare(`SELECT d.id,d.company_id,d.parent_id,d.code,d.name,d.status,d.sort_order,d.revision,d.custom_values,
          p.name AS parent_name,${managerProjection}
        FROM company_departments d LEFT JOIN company_departments p ON p.id=d.parent_id AND p.company_id=d.company_id
        WHERE d.company_id=?${includeArchived ? "" : " AND d.status!='archived'"} ORDER BY d.sort_order,d.code,d.id`)
        .bind(companyId).all<Record<string, unknown>>()
      : { results: [] as Record<string, unknown>[] };
    const departments = await Promise.all(departmentResult.results.map(async row => ({
      id: Number(row.id), companyId: Number(row.company_id), parentId: row.parent_id == null ? null : Number(row.parent_id),
      code: String(row.code), name: String(row.name), parentName: String(row.parent_name ?? ""), managerName: String(row.manager_name ?? ""),
      status: String(row.status), sortOrder: Number(row.sort_order), revision: Number(row.revision),
      customValues: await jsonRecordForResponse(row.custom_values),
    })));

    let employees: Array<Record<string, unknown>> = [];
    let employeeFields: Array<Record<string, unknown>> = [];
    let permissionReviewCount = 0;
    let pagination = employeePagination(requestedPage, pageSize, 0);
    if (canReadEmployees) {
      if (departmentId) {
        const selectedDepartment = await db.prepare(`SELECT id FROM company_departments WHERE id=? AND company_id=?${includeArchived ? "" : " AND status!='archived'"}`)
          .bind(departmentId, companyId).first();
        if (!selectedDepartment) throw new AuthError("\u90e8\u95e8\u4e0d\u5b58\u5728\u3001\u5df2\u5f52\u6863\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8", 404, "department_not_found");
      }
      const filters = ["e.company_id=?"];
      const bindings: Array<string | number> = [companyId];
      if (unassignedDepartment) {
        filters.push("e.department_id IS NULL");
      } else if (departmentId) {
        if (includeDescendants) {
          filters.push(`e.department_id IN (
            WITH RECURSIVE department_tree(id) AS (
              SELECT id FROM company_departments WHERE company_id=? AND id=?${includeArchived ? "" : " AND status!='archived'"}
              UNION
              SELECT child.id FROM company_departments child JOIN department_tree parent ON child.parent_id=parent.id
              WHERE child.company_id=?${includeArchived ? "" : " AND child.status!='archived'"}
            ) SELECT id FROM department_tree
          )`);
          bindings.push(companyId, departmentId, companyId);
        } else {
          filters.push("e.department_id=?");
          bindings.push(departmentId);
        }
      }
      if (employmentStatus) { filters.push("e.employment_status=?"); bindings.push(employmentStatus); }
      if (permissionReview === "pending") filters.push(`EXISTS (SELECT 1 FROM employee_permission_proposals pp
        WHERE pp.company_id=e.company_id AND pp.employee_id=e.id AND pp.status='pending')`);
      if (permissionReview === "confirmed") filters.push(`NOT EXISTS (SELECT 1 FROM employee_permission_proposals pp
        WHERE pp.company_id=e.company_id AND pp.employee_id=e.id AND pp.status='pending')`);
      if (q) {
        filters.push(`(e.employee_code ILIKE ? ESCAPE '!' OR e.name ILIKE ? ESCAPE '!' OR COALESCE(e.job_title,'') ILIKE ? ESCAPE '!'
          OR COALESCE(e.email,'') ILIKE ? ESCAPE '!' OR COALESCE(e.phone,'') ILIKE ? ESCAPE '!' OR COALESCE(d.name,'') ILIKE ? ESCAPE '!')`);
        bindings.push(...Array<string>(6).fill(likePattern(q)));
      }
      const where = filters.join(" AND ");
      const [countRow, reviewRow, fieldResult] = await Promise.all([
        db.prepare(`SELECT COUNT(*) AS total FROM employees e
          LEFT JOIN company_departments d ON d.id=e.department_id AND d.company_id=e.company_id WHERE ${where}`)
          .bind(...bindings).first<Record<string, unknown>>(),
        db.prepare(`SELECT COUNT(*) AS total FROM employees e WHERE e.company_id=? AND EXISTS
          (SELECT 1 FROM employee_permission_proposals pp WHERE pp.company_id=e.company_id AND pp.employee_id=e.id AND pp.status='pending')`)
          .bind(companyId).first<Record<string, unknown>>(),
        db.prepare(`SELECT id,field_key,label,data_type,required,searchable,options_json,validation_json,sort_order,revision
          FROM custom_field_definitions WHERE company_id=? AND entity_type='employee' AND status='active'
          ORDER BY sort_order,id`).bind(companyId).all<Record<string, unknown>>(),
      ]);
      const total = Number(countRow?.total ?? 0);
      pagination = employeePagination(requestedPage, pageSize, total);
      permissionReviewCount = Number(reviewRow?.total ?? 0);
      employeeFields = fieldResult.results.map(row => ({
        id: Number(row.id), fieldKey: String(row.field_key), label: String(row.label), dataType: String(row.data_type),
        required: Number(row.required) === 1, searchable: Number(row.searchable) === 1,
        options: storedArray(row.options_json), validation: storedObject(row.validation_json),
        sortOrder: Number(row.sort_order), revision: Number(row.revision),
      }));
      const offset = (pagination.page - 1) * pageSize;
      const employeeResult = await db.prepare(`SELECT e.id,e.company_id,e.employee_code,e.name,e.department_id,e.manager_id,e.job_title,e.email,e.phone,
          e.employment_status,e.hire_date,e.leave_date,e.revision,e.custom_values,d.name AS department_name,m.name AS manager_name,u.username,
          CASE WHEN EXISTS (SELECT 1 FROM employee_permission_proposals pp
            WHERE pp.company_id=e.company_id AND pp.employee_id=e.id AND pp.status='pending') THEN 'pending' ELSE 'confirmed' END AS permission_review_status
        FROM employees e LEFT JOIN company_departments d ON d.id=e.department_id AND d.company_id=e.company_id
        LEFT JOIN employees m ON m.id=e.manager_id AND m.company_id=e.company_id
        LEFT JOIN users u ON u.id=e.user_id
        WHERE ${where} ORDER BY CASE e.employment_status WHEN 'active' THEN 0 WHEN 'probation' THEN 1 ELSE 2 END,e.employee_code,e.id
        LIMIT ? OFFSET ?`).bind(...bindings, pageSize, offset).all<Record<string, unknown>>();
      employees = await Promise.all(employeeResult.results.map(async row => ({
        id: Number(row.id), companyId: Number(row.company_id), employeeCode: String(row.employee_code), name: String(row.name),
        departmentId: row.department_id == null ? null : Number(row.department_id), departmentName: String(row.department_name ?? ""),
        managerId: row.manager_id == null ? null : Number(row.manager_id), managerName: String(row.manager_name ?? ""),
        jobTitle: String(row.job_title ?? ""), email: maskEmail(String(row.email ?? "")), phone: maskPhone(String(row.phone ?? "")),
        linkedUsername: String(row.username ?? ""), permissionReviewStatus: String(row.permission_review_status),
        status: String(row.employment_status), employmentStatus: String(row.employment_status), hireDate: String(row.hire_date ?? ""),
        leaveDate: String(row.leave_date ?? ""), revision: Number(row.revision), customValues: await jsonRecordForResponse(row.custom_values),
      })));
    }
    return noStore(Response.json({
      departments, employees, employeeFields, permissionReviewCount, pagination,
      filters: { departmentId: unassignedDepartment ? "unassigned" : departmentId, includeDescendants, q, employmentStatus, permissionReview },
    }));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const entity = enumValue(payload.entity, ENTITIES, "\u7ec4\u7ec7\u8d44\u6599\u7c7b\u578b");
    const permission = entity === "department" ? "departments.write" as const : "employees.write" as const;
    const auth = await requireCompanyPermission(request, companyId, permission);
    const db = await ensureDatabase();
    const result = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      if (entity === "department") {
        assertOnlyKeys(payload, ["companyId", "entity", "parentId", "code", "name", "status", "sortOrder", "customValues"]);
        const parentId = optionalPositiveInteger(payload.parentId, "\u4e0a\u7ea7\u90e8\u95e8");
        if (parentId) await requireDepartment(transaction, companyId, parentId);
        const code = normalizedCode(payload.code, "\u90e8\u95e8\u7f16\u7801");
        const name = requiredText(payload.name, "\u90e8\u95e8\u540d\u79f0", 150);
        const status = payload.status == null || payload.status === "" ? "active" : enumValue(payload.status, ["active", "archived"] as const, "\u72b6\u6001");
        const sortOrder = integerInRange(payload.sortOrder, 0, 1_000_000, 0, "\u6392\u5e8f");
        const customValues = await protectDefinedCustomValues(transaction, companyId, "company_department", payload.customValues);
        const row = await transaction.prepare(`INSERT INTO company_departments
          (company_id,parent_id,code,name,status,sort_order,custom_values) VALUES (?,?,?,?,?,?,?::jsonb) RETURNING id,revision`)
          .bind(companyId, parentId, code, name, status, sortOrder, customValues).first<{ id: number; revision: number }>();
        if (!row) throw new Error("\u90e8\u95e8\u521b\u5efa\u5931\u8d25");
        await audit(transaction, companyId, auth.user.id, auth.user.displayName, "company_department", row.id, { code, name, parentId, customValues: payload.customValues });
        return {
          entity, id: Number(row.id), revision: Number(row.revision),
          department: {
            id: Number(row.id), companyId, parentId, code, name, status, sortOrder, revision: Number(row.revision),
            customValues: await jsonRecordForResponse(customValues),
          },
        };
      }

      // Deliberately no userId, username, role or account field is accepted here.
      // This endpoint creates an HR record and an optional pending proposal only.
      assertOnlyKeys(payload, ["companyId", "entity", "employeeCode", "name", "departmentId", "managerId", "jobTitle", "email", "phone", "employmentStatus", "hireDate", "leaveDate", "permissionProposal", "sourceSystem", "proposedRole", "proposedPermissions", "customValues"]);
      const departmentId = optionalPositiveInteger(payload.departmentId, "\u6240\u5c5e\u90e8\u95e8");
      const managerId = optionalPositiveInteger(payload.managerId, "\u76f4\u5c5e\u4e0a\u7ea7");
      if (departmentId) await requireDepartment(transaction, companyId, departmentId);
      if (managerId) await requireEmployee(transaction, companyId, managerId);
      const employeeCode = normalizedCode(payload.employeeCode, "\u5458\u5de5\u7f16\u7801");
      const name = requiredText(payload.name, "\u5458\u5de5\u59d3\u540d", 100);
      const jobTitle = optionalText(payload.jobTitle, "\u5c97\u4f4d", 100);
      const email = optionalText(payload.email, "\u90ae\u7bb1", 254).toLocaleLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthError("\u90ae\u7bb1\u683c\u5f0f\u4e0d\u6b63\u786e", 400, "invalid_email");
      const phone = optionalText(payload.phone, "\u8054\u7cfb\u7535\u8bdd", 50);
      const employmentStatus = payload.employmentStatus == null || payload.employmentStatus === ""
        ? "active" : enumValue(payload.employmentStatus, EMPLOYMENT_STATUS, "\u5728\u804c\u72b6\u6001");
      const hireDate = optionalDate(payload.hireDate, "\u5165\u804c\u65e5\u671f");
      const leaveDate = optionalDate(payload.leaveDate, "\u79bb\u804c\u65e5\u671f");
      if (hireDate && leaveDate && leaveDate < hireDate) throw new AuthError("\u79bb\u804c\u65e5\u671f\u4e0d\u80fd\u65e9\u4e8e\u5165\u804c\u65e5\u671f", 400, "invalid_employment_dates");
      const customValues = await protectDefinedCustomValues(transaction, companyId, "employee", payload.customValues);
      const employee = await transaction.prepare(`INSERT INTO employees
        (company_id,user_id,department_id,manager_id,employee_code,name,job_title,email,phone,employment_status,hire_date,leave_date,custom_values)
        VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(
        companyId, departmentId, managerId, employeeCode, name, jobTitle || null, email || null, phone || null,
        employmentStatus, hireDate, leaveDate, customValues,
      ).first<{ id: number; revision: number }>();
      if (!employee) throw new Error("\u5458\u5de5\u6863\u6848\u521b\u5efa\u5931\u8d25");

      const permissionProposal = optionalText(payload.permissionProposal, "\u539f\u7cfb\u7edf\u6743\u9650\u8bf4\u660e", 2000);
      let permissionProposalId: number | null = null;
      if (permissionProposal) {
        const sourceSystem = optionalText(payload.sourceSystem, "\u6765\u6e90\u7cfb\u7edf", 100) || "manual";
        const proposedRole = payload.proposedRole == null || payload.proposedRole === "" ? null
          : enumValue(payload.proposedRole, ["finance", "warehouse", "operator", "auditor", "viewer"] as const, "\u5efa\u8bae\u89d2\u8272");
        const proposedPermissions = parsePermissionHints(payload.proposedPermissions);
        const proposal = await transaction.prepare(`INSERT INTO employee_permission_proposals
          (company_id,employee_id,source_system,source_role_name,proposed_role,proposed_permissions_json,status)
          VALUES (?,?,?,?,?,?::jsonb,'pending') RETURNING id`).bind(
          companyId, employee.id, sourceSystem, permissionProposal, proposedRole, JSON.stringify(proposedPermissions),
        ).first<{ id: number }>();
        permissionProposalId = proposal ? Number(proposal.id) : null;
      }
      await audit(transaction, companyId, auth.user.id, auth.user.displayName, "employee", employee.id, {
        employeeCode, name, departmentId, managerId, permissionProposalId, permissionProposalStoredAsPending: Boolean(permissionProposal), customValues: payload.customValues,
      });
      return {
        entity, id: Number(employee.id), revision: Number(employee.revision), permissionProposalId,
        permissionStatus: permissionProposal ? "pending" : "none", accountChanged: false,
        employee: {
          id: Number(employee.id), companyId, employeeCode, name, departmentId, managerId, jobTitle,
          email: maskEmail(email), phone: maskPhone(phone), employmentStatus, status: employmentStatus,
          hireDate: hireDate ?? "", leaveDate: leaveDate ?? "", revision: Number(employee.revision),
          permissionReviewStatus: permissionProposal ? "pending" : "confirmed", linkedUsername: "",
          customValues: await jsonRecordForResponse(customValues),
        },
      };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "\u90e8\u95e8\u6216\u5458\u5de5\u7f16\u7801\u5df2\u5b58\u5728" }, { status: 409 });
    return jsonError(error);
  }
}

type Db = Awaited<ReturnType<typeof ensureDatabase>>;

export async function PATCH(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "entity", "id", "revision", "code", "name", "parentId", "status", "reason", "customValues"]);
    if (payload.entity !== "department") throw new AuthError("此接口仅修改部门资料", 400, "invalid_entity");
    const companyId = positiveInteger(payload.companyId, "公司");
    const id = positiveInteger(payload.id, "部门");
    const revision = positiveInteger(payload.revision, "部门资料版本");
    const reason = requiredText(payload.reason, "修改原因", 500);
    const auth = await requireCompanyPermission(request, companyId, "departments.write");
    const db = await ensureDatabase();
    const result = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      const before = await transaction.prepare("SELECT * FROM company_departments WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Record<string, unknown>>();
      if (!before) throw new AuthError("部门不存在或不属于当前公司", 404, "department_not_found");
      if (Number(before.revision) !== revision) throw new AuthError("部门资料已被其他人修改，请刷新后重试", 409, "revision_conflict");
      const code = Object.hasOwn(payload, "code") ? normalizedCode(payload.code, "部门编码") : String(before.code);
      const name = Object.hasOwn(payload, "name") ? requiredText(payload.name, "部门名称", 150) : String(before.name);
      const parentId = Object.hasOwn(payload, "parentId") ? optionalPositiveInteger(payload.parentId, "上级部门") : before.parent_id == null ? null : Number(before.parent_id);
      const status = Object.hasOwn(payload, "status") ? enumValue(payload.status, ["active", "archived"] as const, "部门状态") : String(before.status);
      if (parentId) {
        if (parentId === id) throw new AuthError("部门不能属于自身", 400, "department_cycle");
        if (parentId !== Number(before.parent_id) || (status === "active" && before.status === "archived")) await requireDepartment(transaction, companyId, parentId);
        const cycle = await transaction.prepare(`WITH RECURSIVE descendants(id) AS (
          SELECT id FROM company_departments WHERE company_id=? AND id=? UNION
          SELECT d.id FROM company_departments d JOIN descendants p ON d.parent_id=p.id WHERE d.company_id=?
        ) SELECT id FROM descendants WHERE id=?`).bind(companyId, id, companyId, parentId).first();
        if (cycle) throw new AuthError("上级部门不能是当前部门的下级", 400, "department_cycle");
      }
      if (status === "archived") {
        const child = await transaction.prepare("SELECT id FROM company_departments WHERE company_id=? AND parent_id=? AND status='active' LIMIT 1").bind(companyId, id).first();
        if (child) throw new AuthError("请先停用或移走下级部门", 409, "department_has_children");
        const employee = await transaction.prepare("SELECT id FROM employees WHERE company_id=? AND department_id=? AND employment_status!='terminated' LIMIT 1").bind(companyId, id).first();
        if (employee) throw new AuthError("部门仍有在职或离职交接员工，请先调整员工部门或完成离职", 409, "department_has_employees");
      }
      // Omitted custom fields leave the original ciphertext untouched, including archived values.
      const changes = Object.hasOwn(payload, "customValues")
        ? [await protectDefinedCustomValues(transaction, companyId, "company_department", payload.customValues, await jsonRecordForResponse(before.custom_values))]
        : [];
      const updated = await transaction.prepare(`UPDATE company_departments SET code=?,name=?,parent_id=?,status=?,${changes.length ? "custom_values=?::jsonb," : ""}revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(code, name, parentId, status, ...changes, id, companyId, revision).first<{ revision: number }>();
      if (!updated) throw new AuthError("部门版本冲突，请刷新后重试", 409, "revision_conflict");
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,'company_department',?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, status === "archived" ? "archive" : before.status === "archived" ? "restore" : "update", String(id), safeAuditJson({
          reason, before: { code: before.code, name: before.name, parentId: before.parent_id, status: before.status }, after: { code, name, parentId, status },
          previousRevision: revision, nextRevision: Number(updated.revision), customValuesPreserved: !changes.length,
          customFieldKeys: changes.length ? Object.keys(plainObject(payload.customValues)) : [],
        })).run();
      return { ok: true, id, revision: Number(updated.revision) };
    });
    return noStore(Response.json(result));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "部门编码已存在" }, { status: 409 });
    return jsonError(error);
  }
}

async function lockCompany(db: Db, companyId: number) {
  const row = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
  if (!row) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
}
async function requireDepartment(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT id FROM company_departments WHERE id=? AND company_id=? AND status='active' FOR UPDATE").bind(id, companyId).first();
  if (!row) throw new AuthError("\u90e8\u95e8\u4e0d\u5b58\u5728\u3001\u5df2\u5f52\u6863\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8", 409, "department_invalid");
}
async function requireEmployee(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT id FROM employees WHERE id=? AND company_id=? AND employment_status IN ('active','probation') FOR UPDATE").bind(id, companyId).first();
  if (!row) throw new AuthError("\u76f4\u5c5e\u4e0a\u7ea7\u4e0d\u5b58\u5728\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8", 409, "manager_invalid");
}
async function audit(db: Db, companyId: number, userId: number, actor: string, entityType: string, entityId: number, detail: unknown) {
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,'create',?,?,?)`).bind(companyId, userId, actor, entityType, String(entityId), safeAuditJson(detail)).run();
}
function normalizedCode(value: unknown, label: string) {
  const code = requiredText(value, label, 100).toLocaleUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\/-]*$/.test(code)) throw new AuthError(`${label}\u53ea\u80fd\u4f7f\u7528\u5b57\u6bcd\u3001\u6570\u5b57\u53ca . _ / -`, 400, "invalid_code");
  return code;
}
function integerInRange(value: unknown, min: number, max: number, fallback: number, label: string) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}
function optionalDate(value: unknown, label: string) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_date");
  return value;
}
function parsePermissionHints(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 30) throw new AuthError("\u6743\u9650\u5efa\u8bae\u6570\u7ec4\u65e0\u6548", 400, "invalid_permission_proposal");
  return [...new Set(value.map(item => requiredText(item, "\u6743\u9650\u5efa\u8bae", 120)))];
}
function maskEmail(value: string) {
  const at = value.indexOf("@");
  if (at <= 1) return value ? "***" : "";
  return `${value.slice(0, 1)}***${value.slice(at)}`;
}

function pageNumber(value: unknown) {
  if (value == null || value === "") return 1;
  return positiveInteger(value, "\u9875\u7801");
}

function boundedPageSize(value: unknown) {
  if (value == null || value === "") return DEFAULT_PAGE_SIZE;
  return Math.min(positiveInteger(value, "\u6bcf\u9875\u6761\u6570"), MAX_PAGE_SIZE);
}

function employeePagination(requestedPage: number, pageSize: number, total: number) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  return { page, requestedPage, pageSize, total, totalPages, hasPrevious: page > 1, hasNext: page < totalPages };
}

function storedObject(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
  return {};
}

function storedArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  return [];
}

function likePattern(value: string) {
  return `%${value.replace(/[!%_]/g, match => `!${match}`)}%`;
}

async function requireOrganizationRead(request: Request, companyId: number) {
  try {
    return await requireCompanyPermission(request, companyId, "departments.read");
  } catch (error) {
    if (!(error instanceof AuthError) || error.code !== "permission_denied") throw error;
    return requireCompanyPermission(request, companyId, "employees.read");
  }
}
