import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

class AuthError extends Error { constructor(message, status = 400, code = "invalid") { super(message); this.status = status; this.code = code; } }
const positive = value => { const n = Number(value); if (!Number.isSafeInteger(n) || n <= 0) throw new AuthError("invalid id"); return n; };
const text = (value, label, max) => { if (value == null) return ""; if (typeof value !== "string" || value.length > max) throw new AuthError(`invalid ${label}`); return value.trim(); };
const security = {
  assertOnlyKeys: (body, keys) => { if (Object.keys(body).some(key => !keys.includes(key))) throw new AuthError("unknown field"); },
  enumValue: (value, values) => { if (!values.includes(value)) throw new AuthError("invalid enum"); return value; },
  positiveInteger: positive, optionalPositiveInteger: value => value == null || value === "" ? null : positive(value),
  optionalText: text, requiredText: (value, label, max) => { const result = text(value, label, max); if (!result) throw new AuthError(`missing ${label}`); return result; },
  plainObject: value => value, noStore: value => value, safeAuditJson: value => JSON.stringify(value),
  jsonRecord: value => value ?? {}, jsonRecordForResponse: async value => typeof value === "string" ? JSON.parse(value) : value ?? {},
  protectDefinedCustomValues: async () => { throw new Error("ordinary edits must preserve stored custom fields"); },
};

async function harness(path, existing, decide = () => undefined, extraSecurity = {}) {
  const calls = []; const permissions = [];
  const db = {
    transaction: async work => work(db),
    prepare: sql => ({ bind: (...bindings) => {
      const call = { sql, bindings }; calls.push(call);
      return {
        first: async () => {
          const answer = decide(sql, bindings); if (answer !== undefined) return answer;
          if (/FROM companies/.test(sql)) return { id: 7 };
          if (/SELECT \*/.test(sql)) return existing;
          if (/^UPDATE/.test(sql)) return { revision: Number(existing?.revision ?? 1) + 1 };
          return null;
        },
        all: async () => ({ results: [] }), run: async () => ({ success: true }),
      };
    } }),
  };
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const productSource = path === products ? await readFile(new URL("../lib/product-mutations.ts", import.meta.url), "utf8") : null;
  const productCodeSource = productSource ? await readFile(new URL("../lib/product-code.ts", import.meta.url), "utf8") : null;
  function loadModule(code) {
    const compiled = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const exports = {};
    vm.runInNewContext(compiled, { exports, Response, Request, URL, Buffer, console, require: name => {
      if (name === "../../../lib/product-mutations" && productSource) return loadModule(productSource);
      if (name === "./product-code" && productCodeSource) return loadModule(productCodeSource);
      if (name.endsWith("db/runtime")) return { ensureDatabase: async () => db, jsonError: error => Response.json({ error: error.message }, { status: error.status ?? 500 }), maskPhone: value => value ? "masked" : "" };
      if (name.endsWith("lib/auth") || name === "./auth") return { AuthError, requireMutationOrigin: () => {}, requireCompanyPermission: async (_request, companyId, permission) => { assert.equal(companyId, 7); permissions.push(permission); return { user: { id: 9, displayName: "tester" } }; } };
      if (name.endsWith("lib/secrets") || name === "./secrets") return { encryptSecret: async value => `encrypted:${value}`, bankAccountForResponse: async () => "masked" };
      if (name.endsWith("enterprise-api-security")) return { ...security, ...extraSecurity };
      throw new Error(`unexpected import ${name}`);
    } });
    return exports;
  }
  const exports = loadModule(source);
  const patch = body => exports.PATCH(new Request("http://localhost/api", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId: 7, revision: 3, ...body }) }), { params: Promise.resolve({ id: "12" }) });
  return { patch, calls, permissions };
}

const products = "app/api/products/route.ts";
const organization = "app/api/organization/route.ts";
const employees = "app/api/organization/employees/[id]/route.ts";
const base = { id: 12, company_id: 7, code: "P001", name: "旧名称", revision: 3, status: "active", custom_values: { encrypted: "preserved" } };

test("product edit is revision scoped, audited, and does not rewrite custom values or external codes", async () => {
  const h = await harness(products, base);
  const response = await h.patch({ entity: "product", id: 12, name: "新名称", reason: "修正名称" });
  assert.equal(response.status, 200);
  const update = h.calls.find(call => /^UPDATE products/.test(call.sql));
  assert.match(update.sql, /WHERE id=\? AND company_id=\? AND revision=\?/);
  assert.deepEqual(update.bindings.slice(-3), [12, 7, 3]);
  assert.doesNotMatch(update.sql, /custom_values|product_external_codes/);
  assert.ok(h.calls.some(call => /INSERT INTO audit_logs/.test(call.sql)));
  assert.deepEqual(h.permissions, ["products.write"]);
});

test("stale and foreign-tenant master records never update", async () => {
  for (const existing of [{ ...base, revision: 4 }, null]) {
    const h = await harness(products, existing);
    const response = await h.patch({ entity: "product", id: 12, name: "改名", reason: "修正名称" });
    assert.equal(response.status, existing ? 409 : 404);
    assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
  }
});

test("product cannot point at a supplier outside its company", async () => {
  const h = await harness(products, base);
  const response = await h.patch({ entity: "product", id: 12, primarySupplierId: 999, reason: "修改供应商" });
  assert.equal(response.status, 409);
  const reference = h.calls.find(call => /FROM suppliers/.test(call.sql));
  assert.deepEqual(reference.bindings, [999, 7]);
  assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
});

test("used product units cannot silently change the meaning of stock and source quantities", async () => {
  const h = await harness(products, { ...base, unit: "个" }, sql => /SELECT 1 AS used/.test(sql) ? { used: 1 } : undefined);
  assert.equal((await h.patch({ entity: "product", id: 12, unit: "箱", reason: "试图直接变更单位" })).status, 409);
  assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
  const unused = await harness(products, { ...base, unit: "个" });
  assert.equal((await unused.patch({ entity: "product", id: 12, unit: "件", reason: "尚无业务时修正" })).status, 200);
});

test("BOM and opening snapshot units remain locked, including archived BOM versions and zero-quantity opening rows", async () => {
  for (const table of ["production_boms", "production_bom_lines", "inventory_opening_lines"]) {
    const h = await harness(products, { ...base, unit: "个" }, sql => new RegExp(`FROM ${table} WHERE product_id=\\? AND company_id=\\?`).test(sql) ? { used: 1 } : undefined);
    const response = await h.patch({ entity: "product", id: 12, unit: "箱", reason: "验证生产单位防护" });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /生产 BOM 引用（含归档版本）/);
    assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
    const query = h.calls.find(call => /SELECT 1 AS used/.test(call.sql));
    assert.doesNotMatch(query.sql, /status\s*=/);
    assert.deepEqual(query.bindings, [12, 7, 12, 7, 12, 7, 12, 7, 12, 7, 12, 7, 12, 7]);
  }
});

test("unchanged BOM-linked units can be resubmitted with a product name correction", async () => {
  const h = await harness(products, { ...base, unit: "个" }, sql => /SELECT 1 AS used/.test(sql) ? { used: 1 } : undefined);
  assert.equal((await h.patch({ entity: "product", id: 12, unit: "个", name: "修正后的名称", reason: "只修改名称" })).status, 200);
  assert.ok(!h.calls.some(call => /SELECT 1 AS used/.test(call.sql)));
  assert.ok(h.calls.some(call => /^UPDATE products/.test(call.sql)));
});

test("supplier edit preserves bank account unless explicitly replaced and rejects masked phone", async () => {
  const h = await harness(products, { ...base, bank_account_encrypted: "existing-envelope" });
  assert.equal((await h.patch({ entity: "supplier", id: 12, shortName: "新简称", reason: "调整简称" })).status, 200);
  assert.doesNotMatch(h.calls.find(call => /^UPDATE/.test(call.sql)).sql, /bank_account_encrypted/);
  assert.deepEqual(h.permissions, ["suppliers.write"]);
  assert.equal((await h.patch({ entity: "supplier", id: 12, phone: "138****1234", reason: "修改电话" })).status, 400);
});

test("category hierarchy rejects descendants and archive requires children to be handled", async () => {
  const cycle = await harness(products, base, sql => (/FROM product_categories WHERE id=/.test(sql) && !/SELECT \*/.test(sql)) || /WITH RECURSIVE/.test(sql) ? { id: 20 } : undefined);
  assert.equal((await cycle.patch({ entity: "category", id: 12, parentId: 20, reason: "调整层级" })).status, 400);
  const child = await harness(products, base, sql => /parent_id=\? AND status='active'/.test(sql) ? { id: 20 } : undefined);
  assert.equal((await child.patch({ entity: "category", id: 12, status: "archived", reason: "归档分类" })).status, 409);
});

test("department archive rejects active children or employees", async () => {
  for (const pattern of [/parent_id=\? AND status='active'/, /employment_status!='terminated'/]) {
    const h = await harness(organization, base, sql => pattern.test(sql) ? { id: 20 } : undefined);
    assert.equal((await h.patch({ entity: "department", id: 12, status: "archived", reason: "停用部门" })).status, 409);
    assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
  }
});

test("department hierarchy rejects self and descendant parent", async () => {
  for (const parentId of [12, 20]) {
    const h = await harness(organization, base, sql => /FROM company_departments WHERE id=/.test(sql) && !/SELECT \*/.test(sql) || /WITH RECURSIVE/.test(sql) ? { id: 20 } : undefined);
    assert.equal((await h.patch({ entity: "department", id: 12, parentId, reason: "调整部门" })).status, 400);
  }
});

test("department rename preserves custom fields, checks revision and records history", async () => {
  const h = await harness(organization, base);
  assert.equal((await h.patch({ entity: "department", id: 12, name: "销售二部", reason: "部门更名" })).status, 200);
  const update = h.calls.find(call => /^UPDATE/.test(call.sql));
  assert.doesNotMatch(update.sql, /custom_values/);
  assert.deepEqual(update.bindings.slice(-3), [12, 7, 3]);
  assert.ok(h.calls.some(call => /INSERT INTO audit_logs/.test(call.sql)));
});

test("department custom field edits preserve archived values and only write protected content", async () => {
  const h = await harness(organization, base, undefined, {
    protectDefinedCustomValues: async (_tx, company, entity, submitted, preserved) => {
      assert.equal(company, 7);
      assert.equal(entity, "company_department");
      assert.equal(submitted.flag, false);
      assert.equal(preserved.encrypted, "preserved");
      return "TEST_CIPHERTEXT";
    },
  });
  assert.equal((await h.patch({ entity: "department", id: 12, reason: "部门字段维护", customValues: { flag: false } })).status, 200);
  const update = h.calls.find(x => /^UPDATE/.test(x.sql));
  assert.match(update.sql, /custom_values=\?::jsonb/);
  assert.ok(update.bindings.includes("TEST_CIPHERTEXT"));
});
test("master data tables configure fields in their own column settings", async () => {
  const source = await readFile(new URL("../app/components/EnterpriseModulePages.tsx", import.meta.url), "utf8");
  for (const entity of ["product", "product_category", "product_brand", "warehouse", "supplier", "company_department"]) {
    assert.ok(source.includes(`customEntityType="${entity}"`), entity);
  }
  assert.match(source, /<FieldSetupButton[^>]+entityType="employee"/);
});

test("employee basic edit cannot change account, role or membership", async () => {
  const record = { ...base, employee_code: "E001", employment_status: "active", department_id: null, manager_id: null, custom_values: { grade: "A" } };
  const h = await harness(employees, record);
  assert.equal((await h.patch({ name: "新姓名", jobTitle: "采购员", reason: "资料修正" })).status, 200);
  assert.ok(h.calls.find(call => /FROM companies/.test(call.sql)));
  assert.ok(!h.calls.some(call => /(?:UPDATE|INSERT INTO) (?:users|company_members)/.test(call.sql)));
  assert.deepEqual(h.permissions, ["employees.write"]);
  const update = h.calls.find(call => /^UPDATE employees/.test(call.sql));
  assert.ok(update.bindings.includes(JSON.stringify({ grade: "A" })));
  for (const forbidden of ["role", "userId", "username", "password"]) assert.equal((await h.patch({ [forbidden]: "owner", name: "bad" })).status, 400);
});

test("employee department reassignment validates tenant and active department", async () => {
  const h = await harness(employees, { ...base, employee_code: "E001", employment_status: "active" });
  assert.equal((await h.patch({ departmentId: 999 })).status, 409);
  assert.ok(!h.calls.some(call => /^UPDATE/.test(call.sql)));
});

test("all master and organization forms show inline errors and inventory uses business date", async () => {
  const ui = await readFile(new URL("../app/components/EnterpriseModulePages.tsx", import.meta.url), "utf8");
  for (const form of ["showForm && <Dialog title={titleByTab", "showForm && <Dialog key={showForm}", "showProjectForm && <Dialog", "showUploadForm && detail && <Dialog"]) {
    const start = ui.indexOf(form);
    assert.ok(start >= 0, form);
    assert.match(ui.slice(start,ui.indexOf("</Dialog>",start)), /feedback\?\.tone === "error" && <FeedbackBanner/);
  }
  const inline = await readFile(new URL("../app/components/InlineFieldSettings.tsx",import.meta.url),"utf8");
  assert.match(inline,/role="alert"/);
  assert.match(ui, /defaultValue=\{businessToday\(\)\}/);
  assert.match(ui, /显示已归档资料/);
  assert.match(ui, /显示已停用部门/);
  assert.match(ui, /onManageMembers\?: \(\) => void/);
  assert.match(ui, /员工档案与登录账号独立/);
  assert.match(ui, /仅展示原系统权限待核对记录/);
  assert.match(ui, /管理员可在员工行点击“分配账号”/);
  assert.match(ui, /<OrganizationEditDialog/);
  assert.match(ui, /<MasterEditDialog/);
});
