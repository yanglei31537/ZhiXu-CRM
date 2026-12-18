import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import ExcelJS from "exceljs";

import {
  BASIC_MASTER_COMMIT_CAPABILITIES,
  BasicMasterImportError,
  analyzeBasicMasterData,
  assertBasicMasterCommitGate,
  canonicalTaxNumber,
  commitBasicMasterData,
  dependencySortedModules,
  normalizeEntityName,
} from "../scripts/import-basic-master-data.mjs";

const VALID_TAX = "TEST00000000000901";
const SECOND_VALID_TAX = "TESTPUBLIC00000003";
const PII_MARKER = "320000199901011234";
const BANK_MARKER = "6222000012345678901";

test("normalizers keep tax and dependency identities deterministic", () => {
  assert.equal(canonicalTaxNumber(" testpublic00000004 "), "TESTPUBLIC00000004");
  assert.equal(normalizeEntityName(" 测试（中国）  有限公司 "), "测试(中国) 有限公司");
  assert.deepEqual(
    dependencySortedModules(["products", "employees", "product_brands", "company_departments"]),
    ["company_departments", "employees", "product_brands", "products"],
  );
});

test("dry-run inspects, normalizes and deduplicates without exposing sensitive values", async t => {
  const fixture = await createPackageFixture();
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const report = await analyzeBasicMasterData(fixture);
  assert.equal(report.mode, "dry-run");
  assert.deepEqual(report.safety, {
    databaseTouched: false,
    sourceFilesModified: false,
    cloudAiCalled: false,
    accountsOrRbacTouched: false,
    inventoryBalancesWritten: false,
    sensitiveValuesIncludedInReport: false,
  });
  assert.equal(report.commit.implemented, true);
  assert.ok(Object.values(BASIC_MASTER_COMMIT_CAPABILITIES).every(value => value === true));

  assert.equal(report.summary.modules.company_departments.uniqueRows, 2);
  assert.equal(report.summary.modules.employees.uniqueRows, 2);
  assert.equal(report.summary.modules.warehouses.uniqueRows, 1);
  assert.equal(report.summary.modules.suppliers.uniqueRows, 1);
  assert.equal(report.summary.modules.suppliers.blockedRows, 2);
  assert.equal(report.summary.modules.products.uniqueRows, 4);
  assert.equal(report.summary.modules.products.blockedRows, 1);
  assert.equal(report.summary.modules.products.duplicateRows, 1);
  assert.equal(report.summary.modules.product_brands.uniqueRows, 1);
  assert.equal(report.summary.modules.customers.uniqueRows, 3);
  assert.equal(report.summary.modules.customers.blockedRows, 0);
  assert.equal(report.summary.modules.customers.duplicateRows, 1);
  assert.equal(report.summary.modules.customer_groups.uniqueRows, 3);
  assert.equal(report.summary.modules.customer_org_units.uniqueRows, 0);

  assert.equal(report.summary.issueCodeCounts.legacy_xls_unsupported, 1);
  assert.equal(report.summary.issueCodeCounts.customer_tax_missing_needs_update, 1);
  assert.equal(report.summary.issueCodeCounts.customer_tax_invalid_needs_update, 1);
  assert.equal(report.summary.issueCodeCounts.employee_permission_requires_admin_review, 1);
  assert.equal(report.summary.issueCodeCounts.employee_department_conflict_requires_review, 1);
  assert.equal(report.summary.issueCodeCounts.supplier_duplicate_identity_conflict, 1);
  assert.equal(report.summary.issueCodeCounts.product_category_self_parent_removed, 1);
  assert.equal(report.summary.issueCodeCounts.product_tree_nodes_classified, 1);
  assert.equal(report.summary.issueCodeCounts.product_tree_category_overrides_blocked_explicit, 1);
  assert.equal(report.summary.issueCodeCounts.product_category_fallback_to_ancestor, 1);
  assert.equal(report.summary.issueCodeCounts.product_category_unresolved, 1);
  assert.equal(report.summary.issueCodeCounts.brand_workbook_is_product_mirror, 1);

  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, new RegExp(PII_MARKER));
  assert.doesNotMatch(serialized, new RegExp(BANK_MARKER));
  assert.doesNotMatch(serialized, /测试员工甲|测试客户甲|测试供应商甲/);
});

test("commit requires an exact company tax confirmation before any database path", async t => {
  const fixture = await createPackageFixture();
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const report = await analyzeBasicMasterData(fixture);

  assert.deepEqual(assertBasicMasterCommitGate({ commit: false }, report), {
    mode: "dry-run",
    databaseTouched: false,
  });
  assert.throws(
    () => assertBasicMasterCommitGate({ commit: true }, report),
    error => error instanceof BasicMasterImportError && error.code === "company_tax_confirmation_required",
  );
  assert.throws(
    () => assertBasicMasterCommitGate({ commit: true, confirmCompanyTax: VALID_TAX }, report),
    error => error instanceof BasicMasterImportError && error.code === "actor_username_confirmation_required",
  );
  assert.deepEqual(assertBasicMasterCommitGate({
    commit: true,
    confirmCompanyTax: VALID_TAX,
    actorUsername: "owner",
  }, report), {
    mode: "commit",
    databaseTouched: false,
    confirmCompanyTax: VALID_TAX,
    actorUsername: "owner",
  });
});

test("source contains no account/RBAC or inventory-balance mutation path", async () => {
  const source = await readFile(new URL("../scripts/import-basic-master-data.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?(?:users|company_members|inventory_balances)\b/i);
  assert.match(source, /encryptSecret/);
  assert.match(source, /customer_tax_missing_needs_update/);
  assert.match(source, /pg_advisory_xact_lock/);
  assert.match(source, /INSERT INTO migration_projects/);
  assert.match(source, /INSERT INTO migration_records/);
  assert.match(source, /INSERT INTO migration_results/);
  assert.match(source, /SAVEPOINT/);
});

test("mock commit writes ledgers and nullable customers without account or inventory mutations", async t => {
  const fixture = await createPackageFixture();
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const archiveRoot = await mkdtemp(path.join(os.tmpdir(), "zhixu-basic-master-archive-"));
  t.after(() => rm(archiveRoot, { recursive: true, force: true }));
  const database = new FakeCommitClient();
  const encryptedPlaintexts = [];
  const result = await commitBasicMasterData(fixture, {
    commit: true,
    confirmCompanyTax: VALID_TAX,
    actorUsername: "owner",
  }, {
    client: database,
    encryptSecret: async plaintext => {
      encryptedPlaintexts.push(plaintext);
      return plaintext ? `v1:test:${Buffer.from(plaintext).toString("base64url")}` : "";
    },
    decryptStoredBankAccount: async value => value,
    archiveSources: context => archiveFixtureSources(context, archiveRoot, { mutateOriginal: true }),
  });

  assert.equal(result.status, "committed");
  assert.ok(database.sql.some(sql => /INSERT INTO migration_projects/i.test(sql)));
  assert.ok(database.sql.some(sql => /INSERT INTO migration_records/i.test(sql)));
  assert.ok(database.sql.some(sql => /INSERT INTO migration_results/i.test(sql)));
  assert.ok(database.sql.some(sql => /INSERT INTO employee_permission_proposals/i.test(sql)));
  assert.ok(database.parameters.flat().some(value => typeof value === "string" && value.includes('"sourceLink":"employee_supplement"')));
  assert.ok(database.parameters.flat().some(value => typeof value === "string" && value.includes('"departmentConflictRequiresReview":true')));
  assert.ok(database.parameters.flat().some(value => typeof value === "string" && value.includes('"reason":"product_category_unresolved"')));
  assert.ok(database.parameters.flat().some(value => typeof value === "string" && value.includes('"categoryFallbackApplied":true')));
  assert.ok(database.sql.some(sql => /SAVEPOINT basic_master_products/i.test(sql)));
  assert.ok(database.sql.some(sql => /^COMMIT$/i.test(sql.trim())));
  assert.doesNotMatch(database.sql.join("\n"), /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?(?:users|company_members|inventory_balances)\b/i);
  assert.ok(encryptedPlaintexts.some(value => value.includes(PII_MARKER)));
  assert.ok(encryptedPlaintexts.some(value => value.includes(BANK_MARKER)));
  assert.doesNotMatch(JSON.stringify(database.parameters), new RegExp(PII_MARKER));
  assert.ok(database.customerInserts.some(values => values[4] === null && values[7] === "needs_update"));
  assert.ok(database.customerInserts.filter(values => values[4] === null && values[7] === "needs_update").length >= 2);
  assert.ok(database.taxProfileInserts.some(values => String(values[4]).includes(Buffer.from(BANK_MARKER).toString("base64url"))));
  assert.ok(database.productInserts.length >= 4);
  assert.ok(database.productInserts.every(values => values[1] !== null && values[1] !== undefined));
  assert.ok(database.productInserts.every(values => values[2] !== null && values[2] !== undefined));
  assert.equal(database.table("product_categories").get("B.X").name, "正确中类");
  assert.equal(
    database.table("products").get("B.X.001").category_id,
    database.table("product_categories").get("B.X").id,
  );
});

test("existing products with conflicting category or source brand bindings abort instead of silently reusing", async t => {
  for (const bindingConflict of ["category", "brand"]) {
    const fixture = await createPackageFixture();
    const archiveRoot = await mkdtemp(path.join(os.tmpdir(), `zhixu-product-${bindingConflict}-`));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    t.after(() => rm(archiveRoot, { recursive: true, force: true }));
    const database = new FakeCommitClient({ existingProductBindingConflict: bindingConflict });
    await assert.rejects(
      commitBasicMasterData(fixture, {
        commit: true,
        confirmCompanyTax: VALID_TAX,
        actorUsername: "owner",
      }, {
        client: database,
        encryptSecret: async plaintext => plaintext ? `enc:${plaintext}` : "",
        decryptStoredBankAccount: async value => value.replace(/^enc:/, ""),
        archiveSources: context => archiveFixtureSources(context, archiveRoot),
      }),
      error => error instanceof BasicMasterImportError
        && error.code === (bindingConflict === "category"
          ? "product_existing_category_conflict"
          : "product_existing_brand_conflict"),
    );
    assert.ok(database.sql.some(sql => /^ROLLBACK$/i.test(sql)));
  }
});

test("database rollback preserves content-addressed archives and sanitizes unknown errors", async t => {
  const fixture = await createPackageFixture();
  const archiveRoot = await mkdtemp(path.join(os.tmpdir(), "zhixu-basic-master-rollback-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  t.after(() => rm(archiveRoot, { recursive: true, force: true }));
  const database = new FakeCommitClient({ throwOnProducts: true });
  let archived;

  await assert.rejects(
    commitBasicMasterData(fixture, {
      commit: true,
      confirmCompanyTax: VALID_TAX,
      actorUsername: "owner",
    }, {
      client: database,
      encryptSecret: async plaintext => plaintext ? `enc:${plaintext}` : "",
      decryptStoredBankAccount: async value => value.replace(/^enc:/, ""),
      archiveSources: async context => {
        archived = await archiveFixtureSources(context, archiveRoot);
        return archived;
      },
    }),
    error => error instanceof BasicMasterImportError
      && error.code === "commit_failed"
      && !error.message.includes("RAW_DB_SECRET"),
  );
  assert.ok(database.sql.some(sql => /^ROLLBACK$/i.test(sql)));
  for (const object of archived.objects.values()) assert.ok((await readFile(object.target)).length > 0);
});

test("unknown COMMIT outcome is not rolled back or recorded as failed and keeps archives", async t => {
  const fixture = await createPackageFixture();
  const archiveRoot = await mkdtemp(path.join(os.tmpdir(), "zhixu-basic-master-unknown-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  t.after(() => rm(archiveRoot, { recursive: true, force: true }));
  const database = new FakeCommitClient({ throwOnCommit: true });
  let archived;

  await assert.rejects(
    commitBasicMasterData(fixture, {
      commit: true,
      confirmCompanyTax: VALID_TAX,
      actorUsername: "owner",
    }, {
      client: database,
      encryptSecret: async plaintext => plaintext ? `enc:${plaintext}` : "",
      decryptStoredBankAccount: async value => value.replace(/^enc:/, ""),
      archiveSources: async context => {
        archived = await archiveFixtureSources(context, archiveRoot);
        return archived;
      },
    }),
    error => error instanceof BasicMasterImportError
      && error.code === "commit_outcome_unknown"
      && Boolean(error.details?.projectId),
  );
  const commitIndex = database.sql.findIndex(sql => /^COMMIT$/i.test(sql));
  assert.ok(commitIndex >= 0);
  assert.equal(database.sql.slice(commitIndex + 1).some(sql => /^ROLLBACK$/i.test(sql)), false);
  assert.equal(database.sql.some(sql => /offline_basic_master_import_failed/i.test(sql)), false);
  for (const object of archived.objects.values()) assert.ok((await readFile(object.target)).length > 0);
});

test("idempotent file reuse requires matching provider/version ledger and a consistent live target", async t => {
  const fixture = await createPackageFixture();
  const archiveRoot = await mkdtemp(path.join(os.tmpdir(), "zhixu-basic-master-reuse-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  t.after(() => rm(archiveRoot, { recursive: true, force: true }));
  const database = new FakeCommitClient({ reuseModule: "warehouses" });
  const result = await commitBasicMasterData(fixture, {
    commit: true,
    confirmCompanyTax: VALID_TAX,
    actorUsername: "owner",
  }, {
    client: database,
    encryptSecret: async plaintext => plaintext ? `enc:${plaintext}` : "",
    decryptStoredBankAccount: async value => value.replace(/^enc:/, ""),
    archiveSources: context => archiveFixtureSources(context, archiveRoot),
  });

  assert.equal(result.moduleResults.warehouses.reusedFiles, 1);
  assert.equal(result.moduleResults.warehouses.sourceRecords, 0);
  assert.equal(database.sql.some(sql => /^INSERT INTO warehouses\b/i.test(sql)), false);
  const reuseSql = database.sql.find(sql => /^SELECT f\.id,f\.project_id FROM migration_files f/i.test(sql));
  assert.match(reuseSql, /source_provider='offline_basic_master'/i);
  assert.match(reuseSql, /mapping_schema_version/i);
  assert.match(reuseSql, /importerVersion/i);
  assert.ok(database.sql.some(sql => /^SELECT mr\.id,mr\.entity_type/i.test(sql)));
  assert.ok(database.sql.some(sql => /^SELECT id,upper\(btrim\(code\)\) AS external_key FROM warehouses/i.test(sql)));
});

async function createPackageFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "zhixu-basic-master-"));
  for (const directory of ["人事类", "仓储物流类", "商品类", "客户类"]) {
    await mkdir(path.join(root, directory), { recursive: true });
  }

  await writeWorkbook(path.join(root, "人事类", "用户档案导入.xlsx"), [{
    name: "用户档案导入",
    rows: [
      ["编码", "手机号", "姓名", "部门", "业务属性", "角色", "工作内容介绍说明", "身份证号", "户籍地址", "现住址"],
      ["E001", "13900000011", "测试员工甲", "业务部", "销售", "专员", "业务", PII_MARKER, "敏感地址甲", "敏感地址乙"],
      ["", "13900000014", "测试员工乙", "业务部", "销售", "专员", "业务", "", "", ""],
    ],
  }]);
  await writeWorkbook(path.join(root, "人事类", "人事资料部门档案导入.xlsx"), [{
    name: "Sheet3",
    rows: [
      ["名称", "本级编码", "上级部门编码", "上级部门名称", "联系电话", "传真", "职责", "负责人", "备注", "业务属性", "对应权限"],
      ["销售部", "E001", "", "", "13900000011", "", "专员", "测试员工甲", "", "销售", "可查看全部业务"],
    ],
  }]);
  await writeWorkbook(path.join(root, "仓储物流类", "105仓库档案.xlsx"), [{
    name: "仓库档案导入",
    rows: [
      ["仓库编码", "仓库名称", "仓库群", "仓库类型", "是否批次管理", "是否发货仓", "是否退货仓", "是否允许超可用量", "是否允许超量发货"],
      ["W01", "总仓", "默认", "发货仓", "是", "是", "否", "否", "否"],
    ],
  }]);
  await writeWorkbook(path.join(root, "商品类", "供应商档案李编辑.xlsx"), [{
    name: "导入表",
    rows: [
      ["供应商编码", "供应商名称", "税号", "开户银行", "开户账号"],
      ["S01", "测试供应商甲", VALID_TAX, "测试银行", BANK_MARKER],
      ["S02", "测试供应商甲", VALID_TAX, "测试银行", BANK_MARKER],
      ["S03", "冲突供应商", SECOND_VALID_TAX, "甲银行", "10001"],
      ["S04", "冲突供应商", SECOND_VALID_TAX, "乙银行", "10002"],
    ],
  }]);
  await writeWorkbook(path.join(root, "商品类", "商品分类导入.xlsx"), [{
    name: "Sheet1",
    rows: [
      ["编码", "商品分类名称（不能重复）", "上级分类（名称）", "备注"],
      ["A", "测试分类", "测试分类", ""],
      ["B", "测试大类B", "", ""],
      ["B.X", "错误中类", "测试大类B", ""],
      ["C", "测试大类C", "", ""],
      ["C.X", "冲突中类一", "测试大类C", ""],
      ["C.X", "冲突中类二", "测试大类C", ""],
    ],
  }]);
  await writeWorkbook(path.join(root, "商品类", "商品品牌李编辑2.xlsx"), [{
    name: "导入版",
    rows: [["编码", "名称"], ["A.001", "测试商品一"]],
  }]);
  await writeWorkbook(path.join(root, "商品类", "标准商品档案导入模板.xlsx"), [{
    name: "新系统商品档案导入模板",
    rows: [
      ["老系统商品编码", "老系统商品名称", "新系统商品编码", "新系统商品名称", "规格型号", "条形码", "商品品牌", "供应商", "税率"],
      ["A", "测试分类", "A", "测试分类", "", "", "测试品牌", "/", "13%"],
      ["A.001", "测试商品一", "A.001", "测试商品一", "M1", "B001", "测试品牌", "/", "13%"],
      ["A.002", "测试商品二", "A.002", "测试商品二", "M2", "B002", "测试品牌", "/", "13%"],
      ["A.002", "测试商品二", "A.002", "测试商品二", "M2", "B002", "测试品牌", "/", "13%"],
      ["B.X", "正确中类", "B.X", "正确中类", "", "", "测试品牌", "/", "13%"],
      ["B.X.001", "树分类商品", "B.X.001", "树分类商品", "M3", "B003", "测试品牌", "/", "13%"],
      ["C.X.001", "祖先回退商品", "C.X.001", "祖先回退商品", "M4", "B004", "测试品牌", "/", "13%"],
      ["Z.001", "无分类商品", "Z.001", "无分类商品", "M5", "B005", "测试品牌", "/", "13%"],
    ],
  }]);
  await writeWorkbook(path.join(root, "客户类", "客户档案导入模板.xlsx"), [{
    name: "Sheet1",
    rows: [
      ["老系统客户编码", "老系统客户名称", "新系统客户编码", "新系统客户名称", "税号", "开户账号"],
      ["C", "测试客户根", "C", "测试客户根", "", ""],
      ["C.001", "测试客户甲", "C.001", "测试客户甲", VALID_TAX, ""],
      ["C.002", "测试客户甲", "C.002", "测试客户甲", VALID_TAX, BANK_MARKER],
      ["C.003", "测试客户缺税号", "C.003", "测试客户缺税号", "", BANK_MARKER],
      ["C.004", "测试客户错税号", "C.004", "测试客户错税号", "INVALID", BANK_MARKER],
    ],
  }]);
  await writeFile(path.join(root, "客户类", "客户分类2.xls"), new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]));
  return root;
}

async function writeWorkbook(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const sheet of sheets) {
    const worksheet = workbook.addWorksheet(sheet.name);
    for (const row of sheet.rows) worksheet.addRow(row);
  }
  await workbook.xlsx.writeFile(filePath);
}

async function archiveFixtureSources(context, archiveRoot, options = {}) {
  const objects = new Map();
  for (const descriptor of context.files) {
    const source = context.fileInternals.get(descriptor.relativePath).absolutePath;
    const target = path.join(archiveRoot, `${descriptor.sha256}.${descriptor.format || "bin"}`);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    objects.set(descriptor.relativePath, { objectKey: `test/${path.basename(target)}`, target });
  }
  if (options.mutateOriginal) {
    const workbook = context.files.find(file => file.format === "xlsx");
    if (workbook) {
      await writeFile(context.fileInternals.get(workbook.relativePath).absolutePath, "not-an-xlsx-anymore", "utf8");
    }
  }
  return { objects, createdPaths: [...objects.values()].map(value => value.target) };
}

class FakeCommitClient {
  constructor(options = {}) {
    this.options = options;
    this.sql = [];
    this.parameters = [];
    this.customerInserts = [];
    this.taxProfileInserts = [];
    this.productInserts = [];
    this.productExternalCodes = new Map();
    this.sourceDocuments = new Map();
    this.tables = new Map();
    this.nextId = 100;
    this.nextRecordId = 10_000;
  }

  async query(source, values = []) {
    const sql = String(source).replace(/\s+/g, " ").trim();
    this.sql.push(sql);
    this.parameters.push(values);
    const rows = [];
    const response = result => ({ rows: result, rowCount: result.length });

    if (this.options.throwOnProducts && /^INSERT INTO products\b/i.test(sql)) {
      throw new Error("RAW_DB_SECRET: simulated product failure");
    }
    if (this.options.throwOnCommit && /^COMMIT$/i.test(sql)) {
      throw new Error("RAW_DB_SECRET: simulated commit transport failure");
    }

    if (/^SELECT id,name,tax_number FROM companies WHERE tax_number=/i.test(sql)
      || /^SELECT id,name,tax_number FROM companies WHERE id=/i.test(sql)) {
      return response([{ id: 1, name: "测试公司", tax_number: VALID_TAX }]);
    }
    if (/FROM company_members cm JOIN users u/i.test(sql)) {
      return response([{ id: 7, username: "owner", display_name: "测试所有者", role: "owner" }]);
    }
    if (/to_regclass\('public\.migration_projects'/i.test(sql)) {
      return response([{ migration_projects: "migration_projects", migration_records: "migration_records", employee_permission_proposals: "employee_permission_proposals" }]);
    }
    if (/information_schema\.columns/i.test(sql)) return response([{ is_nullable: "YES" }]);
    if (/^INSERT INTO source_documents/i.test(sql)) {
      this.sourceDocuments.set(values[0], { company_id: values[1], object_key: values[2], size: values[5] });
      return response([]);
    }
    if (/^SELECT company_id,object_key,size FROM source_documents/i.test(sql)) {
      const row = this.sourceDocuments.get(values[0]);
      return response(row ? [row] : []);
    }
    if (/^SELECT f\.id,f\.project_id FROM migration_files f/i.test(sql)) {
      return response(values[1] === this.options.reuseModule
        ? [{ id: "MF-PRIOR-WAREHOUSE", project_id: "MIG-PRIOR" }]
        : []);
    }
    if (/^SELECT mr\.id,mr\.entity_type/i.test(sql)) {
      return response([{
        id: 9001,
        entity_type: "warehouse",
        external_key: "W01",
        normalized_json: { code: "W01" },
        status: "committed",
        local_entity_type: "warehouse",
        local_entity_id: "999",
        action: "create",
      }]);
    }
    if (/^SELECT id,upper\(btrim\(code\)\) AS external_key FROM warehouses/i.test(sql)) {
      return response([{ id: 999, external_key: "W01" }]);
    }
    if (/^SELECT id,customer_group_id,code FROM customers WHERE company_id=.*name=/i.test(sql)) return response([]);
    if (/^INSERT INTO migration_records/i.test(sql)) {
      for (let offset = 0; offset < values.length; offset += 13) {
        rows.push({ id: this.nextRecordId++, source_sheet: values[offset + 3], source_row_number: values[offset + 4] });
      }
      return response(rows);
    }
    const codeSelect = sql.match(/^SELECT \* FROM (\w+) WHERE company_id=/i);
    if (codeSelect) {
      const table = this.table(codeSelect[1]);
      const row = table.get(String(values[1]).trim().toUpperCase());
      return response(row ? [row] : []);
    }
    if (/^SELECT \* FROM suppliers WHERE/i.test(sql)) return response([]);
    if (/^SELECT c\.id,c\.customer_group_id/i.test(sql)) return response([]);
    if (/^SELECT \* FROM customers WHERE/i.test(sql)) return response([]);
    if (/^SELECT id,code,name FROM (product_categories|product_brands) WHERE/i.test(sql)) {
      const tableName = sql.match(/^SELECT id,code,name FROM (\w+)/i)[1];
      return response([...this.table(tableName).values()]);
    }
    if (/^INSERT INTO products/i.test(sql)) {
      const table = this.table("products");
      for (let offset = 0; offset < values.length; offset += 13) {
        const code = String(values[offset + 4]);
        const bindingConflict = this.options.existingProductBindingConflict;
        if (bindingConflict && !table.size) {
          table.set(code.trim().toUpperCase(), {
            id: this.nextId++,
            code,
            name: values[offset + 5],
            category_id: bindingConflict === "category" ? null : values[offset + 1],
            brand_id: bindingConflict === "brand" ? null : values[offset + 2],
          });
          continue;
        }
        const row = {
          id: this.nextId++,
          code,
          name: values[offset + 5],
          category_id: values[offset + 1],
          brand_id: values[offset + 2],
        };
        this.productInserts.push(values.slice(offset, offset + 13));
        table.set(code.trim().toUpperCase(), row);
        rows.push(row);
      }
      return response(rows);
    }
    if (/^SELECT id,code,name,category_id,brand_id FROM products/i.test(sql)) {
      const table = this.table("products");
      return response(values[1].map(code => table.get(String(code).trim().toUpperCase())).filter(Boolean));
    }
    if (/^INSERT INTO product_external_codes/i.test(sql)) {
      for (let offset = 0; offset < values.length; offset += 4) {
        this.productExternalCodes.set(String(values[offset + 3]).trim().toUpperCase(), {
          product_id: Number(values[offset + 1]),
          external_code: values[offset + 3],
        });
      }
      return response([]);
    }
    if (/^SELECT product_id,external_code FROM product_external_codes/i.test(sql)) {
      return response(values[1].map(code => this.productExternalCodes.get(String(code).trim().toUpperCase())).filter(Boolean));
    }
    if (/^SELECT invoice_address,invoice_phone,bank_name,bank_account_encrypted FROM customer_tax_profiles/i.test(sql)) {
      return response([]);
    }
    if (/^INSERT INTO customer_tax_profiles/i.test(sql)) {
      this.taxProfileInserts.push(values);
      return response([]);
    }
    const insert = sql.match(/^INSERT INTO (company_departments|employees|product_categories|product_brands|suppliers|warehouses|customer_groups|customers)\b/i);
    if (insert && /RETURNING id/i.test(sql)) {
      const tableName = insert[1];
      const positions = {
        company_departments: [1, 2], employees: [2, 3], product_categories: [2, 3], product_brands: [1, 2],
        suppliers: [1, 2], warehouses: [1, 2], customer_groups: [1, 2], customers: [2, 3],
      }[tableName];
      const row = { id: this.nextId++, code: values[positions[0]], name: values[positions[1]] };
      if (tableName === "employees") row.employee_code = row.code;
      if (tableName === "product_categories") {
        row.parent_id = values[1];
        row.status = "active";
      }
      if (tableName === "product_brands") row.status = "active";
      if (tableName === "customers") {
        row.customer_group_id = values[1];
        row.tax_number = values[4];
        this.customerInserts.push(values);
      }
      if (tableName === "suppliers") row.tax_number = values[4];
      this.table(tableName).set(String(row.code).trim().toUpperCase(), row);
      return response([{ id: row.id }]);
    }
    return response([]);
  }

  table(name) {
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    return this.tables.get(name);
  }
}
