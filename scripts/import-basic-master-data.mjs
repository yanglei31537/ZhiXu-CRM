#!/usr/bin/env node

/**
 * 智序基础资料离线迁移器（第一阶段）。
 *
 * 安全边界：
 * - 默认执行 dry-run；只有显式 --commit + 精确公司税号确认才连接数据库。
 * - 员工资料与登录账号严格分离；本文件没有 users/company_members/RBAC 写入。
 * - 缺失或无效税号的客户只进入 blocking 清单，绝不伪造税号。
 * - 银行账号和敏感原始行不会进入 dry-run 报告；未来提交路径必须调用
 *   lib/secrets.ts 的 encryptSecret 后才能写入迁移账本或业务表。
 * - 本资料包没有期初库存；本工具不会写 inventory_balances。
 */

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ExcelJS from "exceljs";
import pg from "pg";
import { productHierarchy } from "../lib/product-hierarchy.mjs";

export const BASIC_MASTER_IMPORTER_VERSION = 1;
export const BASIC_MASTER_REPORT_SCHEMA_VERSION = 1;
export const BASIC_MASTER_DEPENDENCY_ORDER = Object.freeze([
  "company_departments",
  "employees",
  "product_categories",
  "product_brands",
  "suppliers",
  "warehouses",
  "customer_groups",
  "customers",
  "customer_org_units",
  "products",
]);

export const BASIC_MASTER_COMMIT_CAPABILITIES = Object.freeze(Object.fromEntries(
  BASIC_MASTER_DEPENDENCY_ORDER.map(moduleName => [moduleName, true]),
));

const TAX_NUMBER_PATTERN = /^[0-9A-Z]{15,20}$/;
const ISSUE_PREVIEW_LIMIT = 500;
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const ACTOR_USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,100}$/;
const SENSITIVE_HEADER = /密码|口令|授权码|api[\s_-]*key|access[\s_-]*key|secret|token|身份证|公民身份号码|证件号|银行.*账号|开户账号|户籍地址|现住址/i;

const MODULE_TEMPLATE = Object.freeze({
  sourceRows: 0,
  candidateRows: 0,
  uniqueRows: 0,
  readyRows: 0,
  blockedRows: 0,
  skippedRows: 0,
  duplicateRows: 0,
  warningRows: 0,
});

export class BasicMasterImportError extends Error {
  constructor(message, code, details = undefined) {
    super(message);
    this.name = "BasicMasterImportError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Produce a deterministic, PII-safe dry-run report for a provider package.
 * The returned object intentionally contains counts and source coordinates,
 * never raw source values.
 */
export async function analyzeBasicMasterData(sourceRoot, options = {}) {
  return (await prepareBasicMasterData(sourceRoot, options)).report;
}

async function prepareBasicMasterData(sourceRoot, options = {}) {
  const resolvedRoot = path.resolve(String(sourceRoot ?? "").trim());
  if (!String(sourceRoot ?? "").trim()) {
    throw new BasicMasterImportError("请提供基础资料包目录", "source_root_required");
  }
  await assertDirectory(resolvedRoot);

  const context = createContext(resolvedRoot, options);
  const paths = await listSourceFiles(resolvedRoot);
  if (!paths.length) throw new BasicMasterImportError("基础资料包中没有文件", "source_package_empty");

  for (const absolutePath of paths) {
    await analyzeSourceFile(context, absolutePath);
  }
  finalizeAnalysis(context);
  return { context, report: buildReport(context) };
}

/**
 * Validate the command-line commit boundary. The first delivery deliberately
 * refuses all writes until the per-module transaction/rollback implementation
 * has been reviewed. This function must remain ahead of every future DB call.
 */
export function assertBasicMasterCommitGate(options, report) {
  if (!options?.commit) return { mode: "dry-run", databaseTouched: false };
  const confirmedTax = canonicalTaxNumber(options.confirmCompanyTax);
  if (!confirmedTax || !TAX_NUMBER_PATTERN.test(confirmedTax)) {
    throw new BasicMasterImportError(
      "正式提交必须显式提供 --confirm-company-tax=15到20位公司税号",
      "company_tax_confirmation_required",
    );
  }
  const actorUsername = text(options.actorUsername);
  if (!actorUsername || !ACTOR_USERNAME_PATTERN.test(actorUsername)) {
    throw new BasicMasterImportError(
      "正式提交必须显式提供 --actor-username=<当前管理员用户名>",
      "actor_username_confirmation_required",
    );
  }
  if (report?.safety?.databaseTouched !== false) {
    throw new BasicMasterImportError("dry-run 安全状态无效，拒绝进入提交阶段", "unsafe_dry_run_state");
  }
  return { mode: "commit", databaseTouched: false, confirmCompanyTax: confirmedTax, actorUsername };
}

export async function commitBasicMasterData(sourceRoot, options = {}, dependencies = {}) {
  const confirmedTax = canonicalTaxNumber(options.confirmCompanyTax);
  const actorUsername = text(options.actorUsername);
  if (!options.commit || !confirmedTax || !TAX_NUMBER_PATTERN.test(confirmedTax)) {
    throw new BasicMasterImportError(
      "正式提交必须同时提供 --commit 和 --confirm-company-tax=15到20位公司税号",
      "company_tax_confirmation_required",
    );
  }
  if (!actorUsername || !ACTOR_USERNAME_PATTERN.test(actorUsername)) {
    throw new BasicMasterImportError(
      "正式提交必须提供 --actor-username=<当前管理员用户名>",
      "actor_username_confirmation_required",
    );
  }
  const prepared = await prepareBasicMasterData(sourceRoot, options);
  assertBasicMasterCommitGate(options, prepared.report);
  if (prepared.context.excludedSourceFiles.length) {
    throw new BasicMasterImportError("存在超过安全上限且未纳入清单的来源文件，正式提交已拒绝", "source_manifest_incomplete");
  }
  return executeCommit(prepared.context, prepared.report, { ...dependencies, confirmedTax, actorUsername });
}

/**
 * Reserved helper for the reviewed commit implementation. Keeping encryption
 * here makes it impossible for a later writer to justify plaintext ledger rows.
 */
export async function encryptSensitiveRecordForLedger(record) {
  const { encryptSecret } = await import("../lib/secrets.ts");
  return encryptSecret(JSON.stringify(record));
}

export function canonicalTaxNumber(value) {
  return text(value).replace(/\s+/g, "").toUpperCase();
}

export function normalizeEntityName(value) {
  return text(value)
    .normalize("NFKC")
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("zh-CN");
}

export function dependencySortedModules(modules) {
  const wanted = new Set(modules);
  return BASIC_MASTER_DEPENDENCY_ORDER.filter(module => wanted.has(module));
}

function createContext(sourceRoot, options) {
  const modules = Object.fromEntries(BASIC_MASTER_DEPENDENCY_ORDER.map(key => [key, { ...MODULE_TEMPLATE }]));
  return {
    sourceRoot,
    sourceLabel: path.basename(sourceRoot),
    options,
    files: [],
    issueCounts: new Map(),
    issueSeverityCounts: { info: 0, warning: 0, error: 0, blocking: 0 },
    issues: [],
    modules,
    manifestParts: [],
    excludedSourceFiles: [],
    fileInternals: new Map(),
    employees: [],
    employeeDiscarded: [],
    employeeSupplementRows: [],
    employeeSupplementByCode: new Map(),
    employeeSupplementByName: new Map(),
    departmentNames: new Set(),
    departmentSources: new Map(),
    warehouses: new Map(),
    warehouseDiscarded: [],
    warehouseConflictedCodes: new Set(),
    suppliers: new Map(),
    supplierDiscarded: [],
    suppliersByCode: new Map(),
    supplierConflictedIdentities: new Set(),
    supplierConflictedCodes: new Set(),
    explicitCategories: new Map(),
    categoryDiscarded: [],
    conflictedCategoryCodes: new Set(),
    productRows: new Map(),
    productDiscarded: [],
    productConflictedCodes: new Set(),
    productCodes: new Set(),
    productFullRowHashes: new Set(),
    productBrands: new Map(),
    customerRows: [],
    finalDepartments: [],
    finalEmployees: [],
    finalCategories: [],
    finalBrands: [],
    finalSuppliers: [],
    finalProducts: [],
    finalWarehouses: [],
    finalCustomerCandidates: [],
  };
}

async function analyzeSourceFile(context, absolutePath) {
  const relativePath = path.relative(context.sourceRoot, absolutePath).replaceAll("\\", "/");
  const metadata = await stat(absolutePath);
  if (!metadata.isFile()) return;
  if (metadata.size > MAX_SOURCE_FILE_BYTES) {
    context.excludedSourceFiles.push({ relativePath, reason: "source_file_too_large" });
    addIssue(context, "blocking", "source_file_too_large", "文件超过离线迁移器 2GB 安全上限", { file: relativePath });
    return;
  }
  const extension = path.extname(absolutePath).toLocaleLowerCase();
  const fileHash = await sha256File(absolutePath);
  const descriptor = {
    relativePath,
    fileName: path.basename(absolutePath),
    size: metadata.size,
    sha256: fileHash,
    format: extension.replace(/^\./, "") || "unknown",
    status: "inspected",
    detectedModules: [],
    sheets: [],
  };
  context.files.push(descriptor);
  context.fileInternals.set(relativePath, { absolutePath, rule: null });
  context.manifestParts.push(`${relativePath}\0${metadata.size}\0${fileHash}`);

  if (extension === ".xls") {
    descriptor.status = "blocked";
    addIssue(context, "blocking", "legacy_xls_unsupported",
      "旧版 XLS 当前不能安全解析；请另存为无宏 XLSX 后重新预检，工具不会自动转换或安装依赖。",
      { file: relativePath });
    return;
  }
  if (extension !== ".xlsx") {
    descriptor.status = "skipped";
    addIssue(context, "warning", "unsupported_file_format", "文件格式不在本迁移器支持范围内，已跳过。", { file: relativePath });
    return;
  }

  const rule = detectFileRule(relativePath);
  context.fileInternals.get(relativePath).rule = rule;
  descriptor.detectedModules = [...rule.modules];
  if (rule.kind === "unsupported") {
    descriptor.status = "skipped";
    addIssue(context, "warning", rule.code, rule.message, { file: relativePath, module: rule.modules[0] });
    return;
  }

  const workbook = new ExcelJS.Workbook();
  workbook.calcProperties.fullCalcOnLoad = false;
  try {
    await workbook.xlsx.readFile(absolutePath, { ignoreNodes: ["dataValidations"] });
  } catch {
    descriptor.status = "blocked";
    addIssue(context, "blocking", "xlsx_parse_failed", "XLSX 无法解析；源文件未被修改。", { file: relativePath });
    return;
  }

  for (const worksheet of workbook.worksheets) {
    const sheetDescriptor = {
      name: worksheet.name,
      physicalRowCount: worksheet.rowCount,
      meaningfulDataRows: 0,
      status: "inspected",
    };
    descriptor.sheets.push(sheetDescriptor);
    await applyWorkbookRule(context, descriptor, sheetDescriptor, worksheet, rule);
  }
}

function detectFileRule(relativePath) {
  const name = path.basename(relativePath).normalize("NFKC");
  if (/用户档案导入\.xlsx$/i.test(name)) return { kind: "employees", modules: ["company_departments", "employees"] };
  if (/人事资料部门档案导入\.xlsx$/i.test(name)) return { kind: "employee_supplement", modules: ["company_departments", "employees"] };
  if (/105仓库档案\.xlsx$/i.test(name)) return { kind: "warehouses", modules: ["warehouses"] };
  if (/供应商档案.*\.xlsx$/i.test(name)) return { kind: "suppliers", modules: ["suppliers"] };
  if (/商品分类导入\.xlsx$/i.test(name)) return { kind: "product_categories", modules: ["product_categories"] };
  if (/商品品牌.*\.xlsx$/i.test(name)) return {
    kind: "brand_mirror", modules: ["product_brands"], code: "brand_workbook_is_product_mirror",
    message: "该工作簿实际是商品编码/名称镜像，不作为品牌主档；品牌将从商品主档的“商品品牌”列提取。",
  };
  if (/标准商品档案导入模板\.xlsx$/i.test(name)) return { kind: "products", modules: ["product_categories", "product_brands", "products"] };
  if (/客户档案导入模板\.xlsx$/i.test(name)) return { kind: "customers", modules: ["customer_groups", "customers", "customer_org_units"] };
  if (/仓储车辆导入模板.*\.xlsx$/i.test(name)) return {
    kind: "unsupported", modules: ["warehouses"], code: "vehicle_entity_not_available",
    message: "系统当前没有车辆业务实体，本文件只登记为待后续模块处理，不会写入仓库或库存表。",
  };
  if (/销售区域.*\.xlsx$/i.test(name)) return {
    kind: "unsupported", modules: ["customers"], code: "sales_region_entity_not_available",
    message: "系统当前没有销售区域主档实体；文件不会被误当作客户或部门导入。",
  };
  if (/费用科目.*\.xlsx$/i.test(name)) return {
    kind: "unsupported", modules: [], code: "expense_account_entity_not_available",
    message: "系统当前没有费用科目业务实体，本文件只登记为待后续财务模块处理。",
  };
  return {
    kind: "unsupported", modules: [], code: "unrecognized_workbook",
    message: "未识别此工作簿的确定性映射规则，已安全跳过。",
  };
}

async function applyWorkbookRule(context, file, sheet, worksheet, rule) {
  if (rule.kind === "brand_mirror") {
    const rows = countMeaningfulDataRows(worksheet);
    sheet.meaningfulDataRows = rows;
    sheet.status = "skipped_by_rule";
    context.modules.product_brands.sourceRows += rows;
    context.modules.product_brands.skippedRows += rows;
    addIssue(context, "warning", rule.code, rule.message, { file: file.relativePath, sheet: worksheet.name, module: "product_brands" });
    return;
  }

  const header = prepareHeader(worksheet.getRow(1));
  for (const duplicate of header.duplicates) {
    addIssue(context, "warning", "duplicate_source_header", "工作表包含重复表头；确定性规则将按列位置读取。", {
      file: file.relativePath, sheet: worksheet.name, field: duplicate,
    });
  }

  if (rule.kind === "suppliers" && worksheet.name !== "导入表") {
    sheet.meaningfulDataRows = countMeaningfulDataRows(worksheet);
    sheet.status = "skipped_history_relation";
    addIssue(context, "info", "supplier_history_sheet_deferred",
      "供应商历史制单人关系不会覆盖当前采购员，本阶段只登记文件范围。",
      { file: file.relativePath, sheet: worksheet.name, module: "suppliers" });
    return;
  }
  if (rule.kind === "customers" && worksheet.name !== "Sheet1") {
    sheet.meaningfulDataRows = countMeaningfulDataRows(worksheet);
    sheet.status = "skipped_history_relation";
    addIssue(context, "info", "customer_history_sheet_deferred",
      "客户管理费和历史业务员关系不会覆盖当前客户主档，本阶段只登记文件范围。",
      { file: file.relativePath, sheet: worksheet.name, module: "customers" });
    return;
  }

  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    if (!rowHasMeaningfulCell(row)) continue;
    sheet.meaningfulDataRows += 1;
    const source = { file: file.relativePath, sheet: worksheet.name, row: rowNumber };
    if (rule.kind === "employees") inspectEmployeeRow(context, header, row, source);
    else if (rule.kind === "employee_supplement") inspectEmployeeSupplementRow(context, header, row, source);
    else if (rule.kind === "warehouses") inspectWarehouseRow(context, header, row, source);
    else if (rule.kind === "suppliers") inspectSupplierRow(context, header, row, source);
    else if (rule.kind === "product_categories") inspectExplicitCategoryRow(context, header, row, source);
    else if (rule.kind === "products") inspectProductRow(context, header, row, source);
    else if (rule.kind === "customers") inspectCustomerRow(context, header, row, source);
  }
}

function inspectEmployeeRow(context, header, row, source) {
  const stats = context.modules.employees;
  stats.sourceRows += 1;
  const originalCode = getCell(header, row, "编码", "员工编码");
  const name = getCell(header, row, "姓名", "名称");
  const department = getCell(header, row, "部门", "所属部门");
  const jobTitle = getCell(header, row, "角色", "岗位", "职务");
  const businessAttribute = getCell(header, row, "业务属性（仓库、采购、销售、物流、司机、品牌业务员、跟车、收款人、客户业务员）", "业务属性");
  const phone = getCell(header, row, "手机号", "联系电话", "电话");
  if (!name) {
    stats.blockedRows += 1;
    context.employeeDiscarded.push({ code: originalCode || "", source, migrationStatus: "blocked", reason: "employee_name_missing" });
    addIssue(context, "blocking", "employee_name_missing", "员工姓名为空，无法形成员工业务档案。", { ...source, module: "employees", field: "姓名" });
    return;
  }
  const code = originalCode || `MIG-EMP-${shortHash(`${normalizeEntityName(name)}\0${source.file}\0${source.sheet}\0${source.row}`)}`;
  if (!originalCode) {
    stats.warningRows += 1;
    addIssue(context, "warning", "employee_code_generated_for_review", "员工编码缺失；dry-run 生成了确定性迁移临时代码，正式提交前需确认。", {
      ...source, module: "employees", field: "编码",
    });
  }
  if (department) {
    context.departmentNames.add(department);
    if (!context.departmentSources.has(department)) context.departmentSources.set(department, source);
  }
  context.employees.push({ code: code.toUpperCase(), originalCode, name, department, jobTitle, businessAttribute, phone, source });
}

function inspectEmployeeSupplementRow(context, header, row, source) {
  const code = getCell(header, row, "本级编码", "编码").toUpperCase();
  const name = getCell(header, row, "负责人", "姓名");
  const department = getCell(header, row, "名称", "部门", "上级部门名称");
  const jobTitle = getCell(header, row, "职责", "角色", "岗位");
  const permissionText = getCell(header, row, "对应权限", "权限");
  if (department) {
    context.departmentNames.add(department);
    if (!context.departmentSources.has(department)) context.departmentSources.set(department, source);
  }
  const supplement = { code, name, department, jobTitle, permissionText, hasPermissionText: Boolean(permissionText), source };
  context.employeeSupplementRows.push(supplement);
  if (code) context.employeeSupplementByCode.set(code, supplement);
  if (name) context.employeeSupplementByName.set(normalizeEntityName(name), supplement);
  if (permissionText && !/^(无|没有|否)$/i.test(permissionText)) {
    addIssue(context, "warning", "employee_permission_requires_admin_review",
      "原系统权限文字只登记为人工复核事项；不会创建账号、分配角色或修改 RBAC。",
      { ...source, module: "employees", field: "对应权限" });
  }
}

function inspectWarehouseRow(context, header, row, source) {
  const stats = context.modules.warehouses;
  stats.sourceRows += 1;
  const code = getCell(header, row, "仓库编码", "编码").toUpperCase();
  const name = getCell(header, row, "仓库名称", "名称");
  if (!code || !name) {
    stats.blockedRows += 1;
    context.warehouseDiscarded.push({ code, name, source, migrationStatus: "blocked", reason: "warehouse_identity_missing" });
    addIssue(context, "blocking", "warehouse_identity_missing", "仓库编码或名称为空，无法导入。", { ...source, module: "warehouses" });
    return;
  }
  const candidate = {
    code, name,
    warehouseGroup: getCell(header, row, "仓库群"),
    warehouseType: normalizeWarehouseType(getCell(header, row, "仓库类型（可先空着）（发货仓联营仓门店仓零售仓残次仓备货仓）", "仓库类型")),
    batchManaged: yesNo(getCell(header, row, "是否批次管理")),
    shippingWarehouse: yesNo(getCell(header, row, "是否发货仓")),
    returnsWarehouse: yesNo(getCell(header, row, "是否退货仓")),
    allowNegativeStock: yesNo(getCell(header, row, "是否允许超可用量")),
    allowOverShipment: yesNo(getCell(header, row, "是否允许超量发货")),
    managerName: getCell(header, row, "负责人"),
    address: getCell(header, row, "地址"),
    shippingPriority: nonNegativeInteger(getCellValue(header, row, "发货优先级")),
    returnsPriority: nonNegativeInteger(getCellValue(header, row, "退货优先级")),
    note: getCell(header, row, "备注"),
    source,
  };
  if (context.warehouseConflictedCodes.has(code)) {
    stats.blockedRows += 1;
    context.warehouseDiscarded.push({ ...candidate, migrationStatus: "blocked", reason: "warehouse_code_conflict" });
    return;
  }
  const key = code;
  if (context.warehouses.has(key)) {
    stats.duplicateRows += 1;
    const first = context.warehouses.get(key);
    if (businessRowsExactlyEqual(first, candidate, warehouseComparisonFields())) {
      stats.skippedRows += 1;
      context.warehouseDiscarded.push({ ...candidate, migrationStatus: "skipped", reason: "warehouse_exact_duplicate", mergeTargetCode: first.code });
      addIssue(context, "info", "warehouse_exact_duplicate", "仓库编码及业务字段完全相同；仅保留一条并保留来源记录。", {
        ...source, module: "warehouses", field: "仓库编码",
      });
    } else {
      context.warehouses.delete(key);
      context.warehouseConflictedCodes.add(code);
      reclassifySkippedAsBlocked(
        context.warehouseDiscarded,
        item => item.code === code,
        stats,
        "warehouse_code_conflict",
      );
      stats.blockedRows += 2;
      context.warehouseDiscarded.push(
        { ...first, migrationStatus: "blocked", reason: "warehouse_code_conflict" },
        { ...candidate, migrationStatus: "blocked", reason: "warehouse_code_conflict" },
      );
      addIssue(context, "blocking", "warehouse_code_conflict", "同一仓库编码对应不同资料；整组阻断，未选择任意一条覆盖。", {
        ...source, module: "warehouses", field: "仓库编码",
      });
    }
    return;
  }
  context.warehouses.set(key, candidate);
}

function inspectSupplierRow(context, header, row, source) {
  const stats = context.modules.suppliers;
  stats.sourceRows += 1;
  const code = getCell(header, row, "供应商编码", "编码").toUpperCase();
  const name = getCell(header, row, "供应商名称", "名称");
  const rawTax = canonicalTaxNumber(getCell(header, row, "税号", "统一社会信用代码"));
  const taxNumber = TAX_NUMBER_PATTERN.test(rawTax) ? rawTax : "";
  if (!code || !name) {
    stats.blockedRows += 1;
    context.supplierDiscarded.push({ code, name, source, migrationStatus: "blocked", reason: "supplier_identity_missing" });
    addIssue(context, "blocking", "supplier_identity_missing", "供应商编码或名称为空，无法导入。", { ...source, module: "suppliers" });
    return;
  }
  if (rawTax && !taxNumber) {
    stats.warningRows += 1;
    addIssue(context, "warning", "supplier_tax_invalid", "供应商税号格式无效；不会作为实体合并依据。", { ...source, module: "suppliers", field: "税号" });
  }
  const normalizedName = normalizeEntityName(name);
  const identity = taxNumber ? `tax:${taxNumber}` : `name:${normalizedName}`;
  const candidate = {
    code,
    name,
    rawTax,
    shortName: getCell(header, row, "简称"),
    taxNumber,
    contactName: getCell(header, row, "联系人"),
    contactPhone: getCell(header, row, "电话", "联系电话"),
    address: getCell(header, row, "详细地址", "地址"),
    bankName: getCell(header, row, "开户银行", "开户行"),
    bankAccount: getCell(header, row, "开户账号", "银行账号"),
    purchasingDepartment: getCell(header, row, "采购部门"),
    purchaserName: getCell(header, row, "采购员"),
    settlementMethod: getCell(header, row, "结算方式"),
    aliases: [code],
    source,
  };
  if (context.supplierConflictedIdentities.has(identity) || context.supplierConflictedCodes.has(code)) {
    stats.blockedRows += 1;
    context.supplierDiscarded.push({ ...candidate, migrationStatus: "blocked", reason: "supplier_conflicted_group" });
    return;
  }
  const codeIdentity = context.suppliersByCode.get(code);
  if (codeIdentity && codeIdentity !== identity) {
    const first = context.suppliers.get(codeIdentity);
    const identityExisting = context.suppliers.get(identity);
    if (first) {
      context.suppliers.delete(codeIdentity);
      context.supplierDiscarded.push({ ...first, migrationStatus: "blocked", reason: "supplier_code_conflict" });
    }
    if (identityExisting && identityExisting !== first) {
      context.suppliers.delete(identity);
      context.supplierDiscarded.push({ ...identityExisting, migrationStatus: "blocked", reason: "supplier_code_conflict" });
      context.supplierConflictedCodes.add(identityExisting.code);
    }
    context.supplierDiscarded.push({ ...candidate, migrationStatus: "blocked", reason: "supplier_code_conflict" });
    context.supplierConflictedCodes.add(code);
    context.supplierConflictedIdentities.add(codeIdentity);
    context.supplierConflictedIdentities.add(identity);
    reclassifySkippedAsBlocked(
      context.supplierDiscarded,
      item => item.mergeTargetCode === first?.code
        || item.mergeTargetCode === identityExisting?.code
        || item.code === code,
      stats,
      "supplier_code_conflict",
    );
    stats.duplicateRows += 1;
    stats.blockedRows += 1 + (first ? 1 : 0) + (identityExisting && identityExisting !== first ? 1 : 0);
    addIssue(context, "blocking", "supplier_code_conflict", "同一供应商编码对应不同主体；整组阻断，未选择任意一条覆盖。", {
      ...source, module: "suppliers", field: "供应商编码",
    });
    return;
  }
  const existing = context.suppliers.get(identity);
  if (existing) {
    stats.duplicateRows += 1;
    const sameCode = existing.code === code;
    const compatible = sameCode
      ? businessRowsExactlyEqual(existing, candidate, supplierComparisonFields())
      : supplierRowsCompatible(existing, candidate);
    if (compatible) {
      coalesceSupplierRows(existing, candidate);
      context.suppliersByCode.set(code, identity);
      context.supplierDiscarded.push({
        ...candidate,
        migrationStatus: "skipped",
        reason: sameCode ? "supplier_exact_duplicate" : (taxNumber ? "supplier_tax_duplicate_compatible" : "supplier_name_duplicate_compatible"),
        mergeTargetCode: existing.code,
      });
      stats.skippedRows += 1;
      addIssue(context, "info", sameCode ? "supplier_exact_duplicate" : "supplier_identity_duplicate_compatible",
        sameCode
          ? "供应商编码及业务字段完全相同；仅保留一条并保留来源记录。"
          : "同一候选主体的非空关键字段兼容；已合并后续补充字段，并保留来源记录。",
        { ...source, module: "suppliers", field: sameCode ? "供应商编码" : (taxNumber ? "税号" : "供应商名称") });
    } else {
      context.suppliers.delete(identity);
      context.supplierConflictedIdentities.add(identity);
      context.supplierConflictedCodes.add(existing.code);
      context.supplierConflictedCodes.add(code);
      reclassifySkippedAsBlocked(
        context.supplierDiscarded,
        item => item.mergeTargetCode === existing.code || (existing.aliases ?? []).includes(item.code),
        stats,
        "supplier_duplicate_identity_conflict",
      );
      context.supplierDiscarded.push(
        { ...existing, migrationStatus: "blocked", reason: "supplier_duplicate_identity_conflict" },
        { ...candidate, migrationStatus: "blocked", reason: "supplier_duplicate_identity_conflict" },
      );
      stats.blockedRows += 2;
      addIssue(context, "blocking", "supplier_duplicate_identity_conflict",
        "同一候选供应商主体的关键字段不一致；整组阻断，未选择任意一条覆盖。",
        { ...source, module: "suppliers", field: taxNumber ? "税号" : "供应商名称" });
    }
    return;
  }
  context.suppliersByCode.set(code, identity);
  context.suppliers.set(identity, candidate);
}

function inspectExplicitCategoryRow(context, header, row, source) {
  const stats = context.modules.product_categories;
  stats.sourceRows += 1;
  const code = getCell(header, row, "编码", "商品分类编码").toUpperCase();
  const name = getCell(header, row, "商品分类名称（不能重复）", "商品分类名称", "名称");
  const rawParent = getCell(header, row, "上级分类（名称）", "上级分类", "上级名称");
  if (!code || !name) {
    stats.blockedRows += 1;
    context.categoryDiscarded.push({ code, name, source, migrationStatus: "blocked", reason: "product_category_identity_missing" });
    addIssue(context, "blocking", "product_category_identity_missing", "商品分类编码或名称为空，无法导入。", { ...source, module: "product_categories" });
    return;
  }
  const parentName = normalizeEntityName(rawParent) === normalizeEntityName(name) ? "" : rawParent;
  if (rawParent && !parentName) {
    stats.warningRows += 1;
    addIssue(context, "warning", "product_category_self_parent_removed", "上级分类与自身相同；dry-run 已规范为空，避免形成自循环。", {
      ...source, module: "product_categories", field: "上级分类",
    });
  }
  const candidate = { code, name, parentName, source, origin: "explicit" };
  if (context.conflictedCategoryCodes.has(code)) {
    stats.blockedRows += 1;
    context.categoryDiscarded.push({ ...candidate, migrationStatus: "blocked", reason: "product_category_code_conflict" });
    return;
  }
  if (context.explicitCategories.has(code)) {
    stats.duplicateRows += 1;
    const first = context.explicitCategories.get(code);
    if (businessRowsExactlyEqual(first, candidate, ["code", "name", "parentName"])) {
      stats.skippedRows += 1;
      context.categoryDiscarded.push({ ...candidate, migrationStatus: "skipped", reason: "product_category_exact_duplicate", mergeTargetCode: first.code });
      addIssue(context, "info", "product_category_exact_duplicate", "商品分类编码及业务字段完全相同；仅保留一条。", {
        ...source, module: "product_categories", field: "编码",
      });
    } else {
      context.explicitCategories.delete(code);
      context.conflictedCategoryCodes.add(code);
      reclassifySkippedAsBlocked(
        context.categoryDiscarded,
        item => item.code === code,
        stats,
        "product_category_code_conflict",
      );
      stats.blockedRows += 2;
      context.categoryDiscarded.push(
        { ...first, migrationStatus: "blocked", reason: "product_category_code_conflict" },
        { ...candidate, migrationStatus: "blocked", reason: "product_category_code_conflict" },
      );
      addIssue(context, "blocking", "product_category_code_conflict", "同一商品分类编码对应不同资料；整组阻断。", {
        ...source, module: "product_categories", field: "编码",
      });
    }
    return;
  }
  context.explicitCategories.set(code, candidate);
}

function inspectProductRow(context, header, row, source) {
  const stats = context.modules.products;
  stats.sourceRows += 1;
  const oldCode = getCell(header, row, "老系统商品编码").toUpperCase();
  const newCode = getCell(header, row, "新系统商品编码", "商品编码", "编码").toUpperCase();
  const code = newCode || oldCode;
  const name = getCell(header, row, "新系统商品名称", "老系统商品名称", "商品名称", "名称");
  if (!code || !name) {
    stats.blockedRows += 1;
    context.productDiscarded.push({ code, oldCode, name, source, migrationStatus: "blocked", reason: "product_identity_missing" });
    addIssue(context, "blocking", "product_identity_missing", "商品编码或名称为空，无法导入。", { ...source, module: "products" });
    return;
  }
  const brand = getCell(header, row, "商品品牌", "品牌");
  const brandIsPlaceholder = Boolean(brand && isPlaceholder(brand));
  if (brandIsPlaceholder) {
    stats.warningRows += 1;
    addIssue(context, "warning", "product_brand_placeholder_unresolved",
      "商品品牌为占位值；已明确标记为无法解析，不会创建或绑定虚假品牌。",
      { ...source, module: "products", field: "商品品牌" });
  }
  const candidate = {
    code, oldCode, name,
    specification: getCell(header, row, "规格型号", "规格"),
    barcode: getCell(header, row, "条形码", "条码"),
    unit: getCell(header, row, "最小销售单位", "计量单位组", "计量单位"),
    explicitCategory: getCell(header, row, "商品分类"),
    rawBrand: brand,
    brandDataQuality: brandIsPlaceholder ? "placeholder" : (brand ? "valid" : "missing"),
    brandKey: brand && !brandIsPlaceholder ? normalizeEntityName(brand) : "",
    supplier: getCell(header, row, "供应商"),
    taxRate: parseRate(getCellValue(header, row, "税率（写数字加百分号-13%，0%）", "税率")),
    source,
  };
  const rowHash = stableRowHash(header, row);
  if (context.productConflictedCodes.has(code)) {
    stats.blockedRows += 1;
    context.productDiscarded.push({ ...candidate, migrationStatus: "blocked", reason: "product_code_conflict" });
    return;
  }
  if (context.productFullRowHashes.has(rowHash)) {
    stats.duplicateRows += 1;
    stats.skippedRows += 1;
    context.productDiscarded.push({ ...candidate, migrationStatus: "skipped", reason: "product_exact_duplicate", mergeTargetCode: code });
    addIssue(context, "info", "product_exact_duplicate", "商品编码及业务字段完全相同；仅保留一条并保留来源记录。", {
      ...source, module: "products", field: "商品编码",
    });
    return;
  }
  context.productFullRowHashes.add(rowHash);
  const existing = context.productRows.get(code);
  if (existing) {
    context.productRows.delete(code);
    context.productCodes.delete(code);
    context.productConflictedCodes.add(code);
    reclassifySkippedAsBlocked(
      context.productDiscarded,
      item => item.code === code,
      stats,
      "product_code_conflict",
    );
    stats.blockedRows += 2;
    context.productDiscarded.push(
      { ...existing, migrationStatus: "blocked", reason: "product_code_conflict" },
      { ...candidate, migrationStatus: "blocked", reason: "product_code_conflict" },
    );
    addIssue(context, "blocking", "product_code_conflict", "同一商品编码存在内容不同的记录；整组阻断，未选择任意一条覆盖。", { ...source, module: "products", field: "商品编码" });
    return;
  }
  if (brand && !brandIsPlaceholder) {
    const brandKey = normalizeEntityName(brand);
    if (!context.productBrands.has(brandKey)) {
      context.productBrands.set(brandKey, { code: `BR-${shortHash(brandKey)}`, name: brand, source });
    }
  }
  context.productCodes.add(code);
  context.productRows.set(code, candidate);
}

function inspectCustomerRow(context, header, row, source) {
  const stats = context.modules.customers;
  stats.sourceRows += 1;
  const oldCode = getCell(header, row, "老系统客户编码").toUpperCase();
  const code = (getCell(header, row, "新系统客户编码", "客户编码", "编码") || oldCode).toUpperCase();
  const name = getCell(header, row, "新系统客户名称", "老系统客户名称", "客户名称", "名称");
  const rawTax = canonicalTaxNumber(getCell(header, row, "税号", "统一社会信用代码"));
  context.customerRows.push({
    code,
    oldCode,
    name,
    rawTax,
    contactName: getCell(header, row, "联系人"),
    contactPhone: getCell(header, row, "联系电话", "电话"),
    invoiceAddress: getCell(header, row, "地址", "开票地址"),
    invoicePhone: getCell(header, row, "联系电话", "开票电话"),
    bankName: getCell(header, row, "开户银行", "开户行"),
    bankAccount: getCell(header, row, "开户账号", "银行账号"),
    settlementMethod: getCell(header, row, "结算方式"),
    salesRegion: getCell(header, row, "销售区域"),
    salesDepartment: getCell(header, row, "销售部门"),
    salesperson: getCell(header, row, "客户业务员", "业务员"),
    source,
  });
}

function finalizeAnalysis(context) {
  finalizeEmployees(context);
  finalizeWarehouses(context);
  finalizeSuppliers(context);
  finalizeProducts(context);
  finalizeCustomers(context);
  addIssue(context, "info", "inventory_opening_not_provided",
    "资料包不包含可核对的期初库存、批次余额或库存流水；未生成或写入任何库存余额。",
    { module: "warehouses" });
}

function finalizeEmployees(context) {
  const employees = context.modules.employees;
  const byCode = new Map();
  const conflictedCodes = new Set();
  for (const employee of context.employees) {
    const supplement = context.employeeSupplementByCode.get(employee.code)
      ?? context.employeeSupplementByName.get(normalizeEntityName(employee.name));
    const merged = {
      ...employee,
      department: employee.department || supplement?.department || "",
      jobTitle: employee.jobTitle || supplement?.jobTitle || "",
      permissionText: supplement?.permissionText || "",
      supplementSource: supplement?.source ?? null,
    };
    if (employee.department && supplement?.department
      && normalizeEntityName(employee.department) !== normalizeEntityName(supplement.department)) {
      merged.departmentReview = {
        selected: employee.department,
        alternative: supplement.department,
        source: supplement.source,
      };
      employees.warningRows += 1;
      addIssue(context, "warning", "employee_department_conflict_requires_review",
        "员工主档与人事补充表的部门不一致；保留主档部门，并生成带真实来源行的人工复核提案。",
        { ...supplement.source, module: "employees", field: "部门" });
    }
    if (merged.department) context.departmentNames.add(merged.department);
    if (conflictedCodes.has(merged.code)) {
      employees.blockedRows += 1;
      context.employeeDiscarded.push({ ...merged, migrationStatus: "blocked", reason: "employee_code_conflict" });
      continue;
    }
    if (byCode.has(merged.code)) {
      employees.duplicateRows += 1;
      const first = byCode.get(merged.code);
      if (businessRowsExactlyEqual(first, merged, ["originalCode", "name", "department", "jobTitle", "businessAttribute", "phone"])) {
        context.employeeDiscarded.push({ ...merged, migrationStatus: "skipped", reason: "employee_exact_duplicate", mergeTargetCode: first.code });
        employees.skippedRows += 1;
        addIssue(context, "info", "employee_exact_duplicate", "员工编码及业务字段完全相同；仅保留一条并保留来源记录。", {
          ...employee.source, module: "employees", field: "编码",
        });
      } else {
        byCode.delete(merged.code);
        conflictedCodes.add(merged.code);
        reclassifySkippedAsBlocked(
          context.employeeDiscarded,
          item => item.code === merged.code,
          employees,
          "employee_code_conflict",
        );
        context.employeeDiscarded.push(
          { ...first, migrationStatus: "blocked", reason: "employee_code_conflict" },
          { ...merged, migrationStatus: "blocked", reason: "employee_code_conflict" },
        );
        employees.blockedRows += 2;
        addIssue(context, "blocking", "employee_code_conflict", "同一员工编码对应不同资料；整组阻断，未选择任意一条覆盖。", {
          ...employee.source, module: "employees", field: "编码",
        });
      }
      continue;
    }
    byCode.set(merged.code, merged);
  }
  context.finalEmployees = [...byCode.values()];
  employees.candidateRows = context.employees.length;
  employees.uniqueRows = byCode.size;
  employees.readyRows = byCode.size;

  const departments = context.modules.company_departments;
  departments.sourceRows = context.employees.length;
  departments.candidateRows = context.departmentNames.size;
  departments.uniqueRows = context.departmentNames.size;
  departments.readyRows = context.departmentNames.size;
  context.finalDepartments = [...context.departmentNames]
    .sort((left, right) => left.localeCompare(right, "zh-CN"))
    .map(name => ({
      code: `DEPT-${shortHash(normalizeEntityName(name))}`,
      name,
      source: context.departmentSources.get(name),
    }));
  if (context.departmentNames.size) {
    addIssue(context, "warning", "department_hierarchy_unavailable",
      "来源仅能确定部门名称，不能可靠还原上级部门树；dry-run 按一级部门候选处理。",
      { module: "company_departments" });
    departments.warningRows += context.departmentNames.size;
  }
}

function finalizeWarehouses(context) {
  const stats = context.modules.warehouses;
  stats.candidateRows = stats.sourceRows;
  stats.uniqueRows = context.warehouses.size;
  stats.readyRows = context.warehouses.size;
  context.finalWarehouses = [...context.warehouses.values()];
}

function finalizeSuppliers(context) {
  const stats = context.modules.suppliers;
  stats.candidateRows = stats.sourceRows;
  stats.uniqueRows = context.suppliers.size;
  stats.readyRows = context.suppliers.size;
  context.finalSuppliers = [...context.suppliers.values()];
}

function finalizeProducts(context) {
  const productModule = context.modules.products;
  const categoryModule = context.modules.product_categories;
  const brandModule = context.modules.product_brands;
  // This template explicitly uses dotted product trees. Sort only the nodes
  // after identifying them so punctuation cannot hide a descendant.
  const nodes = productHierarchy(context.productCodes);
  const internalCodes = new Set([...nodes.keys()].sort((a, b) => a.localeCompare(b, "en")));
  const resolutionCategories = new Map(context.explicitCategories);
  for (const code of internalCodes) {
    const product = context.productRows.get(code);
    if (product && !resolutionCategories.has(code)) {
      resolutionCategories.set(code, { code, name: product.name });
    }
  }
  const derivedCategories = new Map();
  for (const [code, explicit] of context.explicitCategories) {
    const parentCode = resolveExplicitParentCode(explicit.parentName, resolutionCategories);
    if (parentCode.startsWith("unresolved:") || parentCode.startsWith("ambiguous:") || parentCode === code) {
      context.conflictedCategoryCodes.add(code);
      categoryModule.blockedRows += 1;
      context.categoryDiscarded.push({
        ...explicit,
        parentCode,
        migrationStatus: "blocked",
        reason: parentCode === code ? "product_category_self_parent_conflict" : "product_category_parent_unresolved",
      });
      addIssue(context, "blocking",
        parentCode === code ? "product_category_self_parent_conflict" : "product_category_parent_unresolved",
        "商品分类的上级分类无法唯一解析或形成自循环；该分类已阻断。",
        { ...explicit.source, module: "product_categories", field: "上级分类" });
      continue;
    }
    derivedCategories.set(code, { ...explicit, parentCode });
  }
  for (const code of internalCodes) {
    const product = context.productRows.get(code);
    if (!product) continue;
    const parentCode = parentCodeFor(code, internalCodes, derivedCategories);
    if (context.conflictedCategoryCodes.has(code)) {
      context.conflictedCategoryCodes.delete(code);
      derivedCategories.set(code, {
        code, name: product.name, parentCode, source: product.source, origin: "product_tree_authoritative",
      });
      addIssue(context, "warning", "product_tree_category_overrides_blocked_explicit",
        "该分类被实际商品树引用；商品树分类作为权威主档，冲突的显式分类行保持阻断并待复核。",
        { ...product.source, module: "product_categories", field: "编码" });
      continue;
    }
    if (derivedCategories.has(code)) {
      const explicit = derivedCategories.get(code);
      const explicitParentCode = explicit.parentCode ?? "";
      const sameName = normalizeEntityName(explicit.name) === normalizeEntityName(product.name);
      const sameParent = explicitParentCode === parentCode;
      if (sameName && sameParent) {
        categoryModule.skippedRows += 1;
        categoryModule.duplicateRows += 1;
        context.categoryDiscarded.push({
          code,
          name: product.name,
          parentCode,
          source: product.source,
          origin: "product_tree",
          migrationStatus: "skipped",
          reason: "product_tree_category_matches_explicit",
          mergeTargetCode: code,
        });
        addIssue(context, "info", "product_tree_category_matches_explicit",
          "商品树分类节点与显式分类编码、名称、上级关系一致；复用显式分类并保留商品来源行。",
          { ...product.source, module: "product_categories", field: "编码" });
      } else {
        derivedCategories.set(code, {
          code, name: product.name, parentCode, source: product.source, origin: "product_tree_authoritative",
        });
        context.categoryDiscarded.push({
          ...explicit,
          migrationStatus: "blocked",
          reason: "product_category_explicit_conflicts_with_referenced_tree",
          mergeTargetCode: code,
        });
        categoryModule.blockedRows += 1;
        addIssue(context, "blocking", "product_tree_category_overrides_blocked_explicit",
          "显式分类与被实际商品引用的商品树节点同码但名称或上级关系不同；采用商品树分类，显式行阻断待复核。",
          { ...product.source, module: "product_categories", field: "编码" });
      }
      continue;
    }
    derivedCategories.set(code, { code, name: product.name, parentCode, source: product.source, origin: "product_tree" });
  }

  let removedMissingParent = true;
  while (removedMissingParent) {
    removedMissingParent = false;
    for (const [code, category] of [...derivedCategories]) {
      if (!category.parentCode || derivedCategories.has(category.parentCode)) continue;
      derivedCategories.delete(code);
      context.conflictedCategoryCodes.add(code);
      categoryModule.blockedRows += 1;
      context.categoryDiscarded.push({ ...category, migrationStatus: "blocked", reason: "product_category_parent_missing" });
      addIssue(context, "blocking", "product_category_parent_missing",
        "商品分类引用的上级分类未通过校验；该分类已阻断。",
        { ...category.source, module: "product_categories", field: "上级分类" });
      removedMissingParent = true;
    }
  }
  const categoryOrder = topologicallyOrderCategories(derivedCategories);
  for (const code of categoryOrder.cycleCodes) {
    const category = derivedCategories.get(code);
    derivedCategories.delete(code);
    context.conflictedCategoryCodes.add(code);
    categoryModule.blockedRows += 1;
    context.categoryDiscarded.push({ ...category, migrationStatus: "blocked", reason: "product_category_parent_cycle" });
    addIssue(context, "blocking", "product_category_parent_cycle",
      "商品分类上级关系形成循环；循环内分类已整组阻断。",
      { ...category.source, module: "product_categories", field: "上级分类" });
  }

  const leafProducts = [...context.productRows.values()].filter(product => !internalCodes.has(product.code));
  for (const code of internalCodes) {
    const product = context.productRows.get(code);
    if (!product) continue;
    context.productDiscarded.push({
      ...product,
      migrationStatus: "skipped",
      reason: "product_tree_node_classified",
    });
  }
  productModule.candidateRows = Math.max(0, productModule.sourceRows - productModule.duplicateRows);
  productModule.skippedRows += internalCodes.size;
  categoryModule.candidateRows = derivedCategories.size;
  categoryModule.uniqueRows = derivedCategories.size;
  categoryModule.readyRows = derivedCategories.size;
  const brandCodeOwners = new Map();
  for (const [brandKey, brand] of context.productBrands) {
    const owners = brandCodeOwners.get(brand.code) ?? new Set();
    owners.add(brandKey);
    brandCodeOwners.set(brand.code, owners);
  }
  const finalProducts = [];
  for (const product of leafProducts) {
    const categoryResolution = resolveProductCategory(product, derivedCategories);
    if (categoryResolution.explicitConflict) {
      productModule.warningRows += 1;
      addIssue(context, "warning", "product_explicit_category_conflicts_with_tree",
        "商品行的显式分类与实际商品编码树不一致；采用商品树分类，并保留冲突供复核。",
        { ...product.source, module: "products", field: "商品分类" });
    } else if (new Set(["unresolved", "ambiguous"]).has(categoryResolution.explicitStatus)) {
      productModule.warningRows += 1;
      addIssue(context, "warning", "product_explicit_category_unresolved",
        "商品行的显式分类无法唯一解析；已保留解析状态并继续使用可验证的商品树分类。",
        { ...product.source, module: "products", field: "商品分类" });
    }
    if (!categoryResolution.code) {
      productModule.blockedRows += 1;
      context.productDiscarded.push({
        ...product,
        migrationStatus: "blocked",
        reason: "product_category_unresolved",
      });
      addIssue(context, "blocking", "product_category_unresolved",
        "商品没有可用分类或可回退祖先；整行阻断，不会以空分类写入。",
        { ...product.source, module: "products", field: "商品分类" });
      continue;
    }
    if (categoryResolution.fallback) {
      productModule.warningRows += 1;
      addIssue(context, "warning", "product_category_fallback_to_ancestor",
        "商品的直接分类不可用；已确定性回退到最近的可用祖先分类。",
        { ...product.source, module: "products", field: "商品分类" });
    }
    let brandCode = "";
    if (product.brandKey) {
      const brand = context.productBrands.get(product.brandKey);
      if (!brand || (brandCodeOwners.get(brand.code)?.size ?? 0) !== 1) {
        productModule.blockedRows += 1;
        context.productDiscarded.push({
          ...product,
          categoryCode: categoryResolution.code,
          categoryResolution,
          migrationStatus: "blocked",
          reason: brand ? "product_brand_code_conflict" : "product_brand_unresolved",
        });
        addIssue(context, "blocking", brand ? "product_brand_code_conflict" : "product_brand_unresolved",
          "商品来源品牌无法唯一解析；整行阻断，不会以空品牌绑定写入。",
          { ...product.source, module: "products", field: "商品品牌" });
        continue;
      }
      brandCode = brand.code;
    }
    finalProducts.push({
      ...product,
      categoryCode: categoryResolution.code,
      categoryResolution,
      brandCode,
    });
  }
  productModule.uniqueRows = finalProducts.length;
  productModule.readyRows = finalProducts.length;
  const usedBrandKeys = new Set(finalProducts.filter(product => product.brandKey).map(product => product.brandKey));
  const finalBrands = [...context.productBrands.entries()]
    .filter(([brandKey]) => usedBrandKeys.has(brandKey))
    .map(([, brand]) => brand);
  brandModule.candidateRows = finalBrands.length;
  brandModule.uniqueRows = finalBrands.length;
  brandModule.readyRows = finalBrands.length;
  context.finalCategories = categoryOrder.ordered.filter(category => derivedCategories.has(category.code));
  context.finalBrands = finalBrands;
  context.finalProducts = finalProducts;
  if (internalCodes.size) {
    addIssue(context, "info", "product_tree_nodes_classified",
      "具有下级编码的商品行已识别为分类节点，不会作为可销售 SKU。",
      { module: "products", count: internalCodes.size });
  }
  const placeholderSupplierRows = [...context.productRows.values()].filter(row => isPlaceholder(row.supplier)).length;
  if (placeholderSupplierRows) {
    productModule.warningRows += placeholderSupplierRows;
    addIssue(context, "warning", "product_supplier_placeholder",
      "商品主档的供应商字段包含占位值，无法建立可靠商品—供应商关系。",
      { module: "products", count: placeholderSupplierRows });
  }
}

function finalizeCustomers(context) {
  const customerModule = context.modules.customers;
  const groupModule = context.modules.customer_groups;
  const unitModule = context.modules.customer_org_units;
  const codes = new Set(context.customerRows.map(row => row.code).filter(Boolean));
  const sortedCodes = [...codes].sort((left, right) => left.localeCompare(right, "en"));
  const rootCodes = new Set();
  for (let index = 0; index < sortedCodes.length - 1; index += 1) {
    const code = sortedCodes[index];
    if (sortedCodes[index + 1].startsWith(`${code}.`)) rootCodes.add(code);
  }
  const validTaxGroups = new Map();
  const namesToTaxes = new Map();
  const candidates = [];
  const rowsByCode = new Map();
  for (const row of context.customerRows) {
    if (rootCodes.has(row.code)) {
      customerModule.skippedRows += 1;
      candidates.push({ ...row, migrationStatus: "skipped", skipReason: "customer_code_tree_root" });
      continue;
    }
    customerModule.candidateRows += 1;
    if (!row.code || !row.name || isObviousCustomerPlaceholder(row)) {
      customerModule.blockedRows += 1;
      candidates.push({ ...row, migrationStatus: "blocked", blockReason: "customer_identity_invalid" });
      addIssue(context, "blocking", "customer_identity_invalid", "客户编码/名称为空或属于明显模板占位项，无法导入。", { ...row.source, module: "customers" });
      continue;
    }
    const codeRows = rowsByCode.get(row.code) ?? [];
    codeRows.push(row);
    rowsByCode.set(row.code, codeRows);
  }

  const codeSurvivors = [];
  for (const [code, rows] of rowsByCode) {
    if (rows.length === 1) {
      codeSurvivors.push(rows[0]);
      continue;
    }
    customerModule.duplicateRows += rows.length - 1;
    const canonical = rows[0];
    const exact = rows.every(row => businessRowsExactlyEqual(canonical, row, customerComparisonFields()));
    if (!exact) {
      customerModule.blockedRows += rows.length;
      for (const row of rows) candidates.push({
        ...row, migrationStatus: "blocked", blockReason: "customer_code_conflict",
      });
      addIssue(context, "blocking", "customer_code_conflict",
        "同一客户编码对应不同资料；整组阻断，未选择任意一条覆盖。",
        { ...canonical.source, module: "customers", field: "客户编码", count: rows.length });
      continue;
    }
    codeSurvivors.push(canonical);
    for (const duplicate of rows.slice(1)) {
      customerModule.skippedRows += 1;
      candidates.push({
        ...duplicate,
        migrationStatus: "skipped",
        skipReason: "customer_exact_duplicate",
        mergeTargetCode: code,
      });
      addIssue(context, "info", "customer_exact_duplicate",
        "客户编码及业务字段完全相同；仅保留一条并保留来源记录。",
        { ...duplicate.source, module: "customers", field: "客户编码" });
    }
  }

  for (const row of codeSurvivors) {
    const validTax = TAX_NUMBER_PATTERN.test(row.rawTax) ? row.rawTax : null;
    if (!validTax) {
      customerModule.warningRows += 1;
      const quality = row.rawTax ? "invalid" : "missing";
      candidates.push({
        ...row,
        taxNumber: null,
        migrationStatus: "ready",
        customerStatus: "needs_update",
        taxDataQuality: quality,
        canonicalKey: `code:${row.code}`,
        aliases: [...new Set([row.code, row.oldCode].filter(Boolean))],
      });
      addIssue(context, "warning", row.rawTax ? "customer_tax_invalid_needs_update" : "customer_tax_missing_needs_update",
        row.rawTax
          ? "客户税号格式无效；将以 NULL 入库并标记 needs_update，非法原值只保存在加密原始行。"
          : "客户缺少税号；将以 NULL 入库并标记 needs_update，不会伪造税号。",
        { ...row.source, module: "customers", field: "税号" });
      continue;
    }

    const nameKey = normalizeEntityName(row.name);
    const taxSet = namesToTaxes.get(nameKey) ?? new Set();
    taxSet.add(validTax);
    namesToTaxes.set(nameKey, taxSet);
    const taxRows = validTaxGroups.get(validTax) ?? [];
    taxRows.push({ ...row, taxNumber: validTax });
    validTaxGroups.set(validTax, taxRows);
  }

  for (const [taxNumber, rows] of validTaxGroups) {
    const canonical = rows[0];
    const coalesced = coalesceCustomerRowsIfCompatible(rows);
    if (!coalesced) {
      customerModule.blockedRows += rows.length;
      customerModule.duplicateRows += Math.max(0, rows.length - 1);
      for (const row of rows) candidates.push({
        ...row, migrationStatus: "blocked", blockReason: "customer_duplicate_tax_conflict", taxNumber,
      });
      addIssue(context, "blocking", "customer_duplicate_tax_conflict",
        "同一有效税号对应不兼容的客户资料；整组阻断，未选择任意一条覆盖。",
        { ...canonical.source, module: "customers", field: "税号", count: rows.length });
      continue;
    }
    candidates.push({
      ...coalesced,
      migrationStatus: "ready",
      customerStatus: "active",
      taxDataQuality: "valid",
      canonicalKey: `tax:${taxNumber}`,
      aliases: [...new Set(rows.flatMap(row => [row.code, row.oldCode]).filter(Boolean))],
    });
    for (const duplicate of rows.slice(1)) {
      customerModule.duplicateRows += 1;
      customerModule.skippedRows += 1;
      candidates.push({
        ...duplicate,
        migrationStatus: "skipped",
        skipReason: "customer_duplicate_tax_compatible",
        mergeTargetCode: canonical.code,
        taxNumber,
      });
      addIssue(context, "info", "customer_duplicate_tax_compatible",
        "同一有效税号的资料字段兼容；将合并为一个客户主体并保留源编码别名。",
        { ...duplicate.source, module: "customers", field: "税号" });
    }
  }

  for (const taxSet of namesToTaxes.values()) {
    if (taxSet.size > 1) {
      addIssue(context, "warning", "customer_same_name_different_tax",
        "存在同名但不同税号的客户；不会按名称自动合并。", { module: "customers" });
    }
  }
  const ready = candidates.filter(row => row.migrationStatus === "ready");
  customerModule.uniqueRows = ready.length;
  customerModule.readyRows = ready.length;
  groupModule.sourceRows = customerModule.sourceRows;
  groupModule.candidateRows = customerModule.candidateRows;
  groupModule.uniqueRows = ready.length;
  groupModule.readyRows = ready.length;
  groupModule.blockedRows = customerModule.blockedRows;
  groupModule.skippedRows = customerModule.skippedRows;
  groupModule.duplicateRows = customerModule.duplicateRows;
  groupModule.warningRows = customerModule.warningRows;
  context.finalCustomerCandidates = candidates;
  unitModule.sourceRows = 0;
  unitModule.candidateRows = 0;
  unitModule.uniqueRows = 0;
  unitModule.readyRows = 0;
  addIssue(context, "warning", "customer_org_hierarchy_unavailable",
    "现有客户主表没有可靠的部门/网点层级；不会凭空生成客户部门。",
    { module: "customer_org_units" });
}

function buildReport(context) {
  const manifestHash = createHash("sha256").update(context.manifestParts.sort().join("\n"), "utf8").digest("hex");
  const moduleKeys = BASIC_MASTER_DEPENDENCY_ORDER.filter(key => {
    const value = context.modules[key];
    return Object.values(value).some(count => count > 0) || ["customer_org_units"].includes(key);
  });
  return {
    schemaVersion: BASIC_MASTER_REPORT_SCHEMA_VERSION,
    importerVersion: BASIC_MASTER_IMPORTER_VERSION,
    mode: "dry-run",
    generatedAt: new Date().toISOString(),
    source: {
      packageName: context.sourceLabel,
      fileCount: context.files.length,
      manifestSha256: manifestHash,
    },
    safety: {
      databaseTouched: false,
      sourceFilesModified: false,
      cloudAiCalled: false,
      accountsOrRbacTouched: false,
      inventoryBalancesWritten: false,
      sensitiveValuesIncludedInReport: false,
    },
    dependencyOrder: dependencySortedModules(moduleKeys),
    commit: {
      implemented: true,
      requiredFlags: ["--commit", "--confirm-company-tax=<公司税号>", "--actor-username=<当前管理员用户名>"],
      moduleCapabilities: BASIC_MASTER_COMMIT_CAPABILITIES,
      transactionBoundary: "单一外层事务，并为每个模块建立 SAVEPOINT；任一模块失败会回滚整批数据库写入。",
      guarantees: [
        "迁移项目/文件/记录/问题/结果账本",
        "按公司、来源服务商、映射版本、导入器版本、模块和源文件 SHA-256 校验后幂等复用",
        "敏感原始行及银行账号使用现有 encryptSecret",
        "只读复制源文件到 LOCAL_STORAGE_PATH 的内容寻址对象键，提交阶段仅解析已复核归档副本",
        "不写登录账号、公司成员或 RBAC，不写库存余额",
      ],
      storageSecurity: "迁移器拒绝符号链接、路径重叠和归档哈希/大小变化；LOCAL_STORAGE_PATH 的 Windows ACL 必须由部署安装器配置并维护。",
    },
    summary: {
      files: context.files.length,
      blockingIssues: context.issueSeverityCounts.blocking,
      warningIssues: context.issueSeverityCounts.warning,
      issueSeverityCounts: context.issueSeverityCounts,
      issueCodeCounts: Object.fromEntries([...context.issueCounts.entries()].sort(([a], [b]) => a.localeCompare(b))),
      modules: Object.fromEntries(moduleKeys.map(key => [key, context.modules[key]])),
    },
    files: context.files,
    issues: context.issues,
    issuesTruncated: Math.max(0, [...context.issueCounts.values()].reduce((sum, count) => sum + count, 0) - context.issues.length),
  };
}

async function executeCommit(context, dryRunReport, dependencies) {
  const databaseUrl = String(dependencies.databaseUrl ?? process.env.DATABASE_URL ?? "").trim();
  const storageRoot = String(dependencies.storageRoot ?? process.env.LOCAL_STORAGE_PATH ?? "").trim();
  const encryptionKey = String(process.env.DATA_ENCRYPTION_KEY ?? "").trim();
  if (!databaseUrl && !dependencies.client) throw new BasicMasterImportError("缺少 DATABASE_URL", "database_url_required");
  if (!storageRoot && !dependencies.archiveSources) {
    throw new BasicMasterImportError("正式迁移必须配置 LOCAL_STORAGE_PATH", "local_storage_path_required");
  }
  if ((!dependencies.encryptSecret || !dependencies.decryptStoredBankAccount) && encryptionKey.length < 32) {
    throw new BasicMasterImportError("缺少有效的 DATA_ENCRYPTION_KEY", "data_encryption_key_required");
  }
  if (process.env.STORAGE_DRIVER && process.env.STORAGE_DRIVER !== "local" && !dependencies.archiveSources) {
    throw new BasicMasterImportError("离线迁移器只允许 LOCAL_STORAGE_PATH 本地受控存储", "local_storage_required");
  }

  const secrets = dependencies.encryptSecret && dependencies.decryptStoredBankAccount
    ? null
    : await import("../lib/secrets.ts");
  const encryptSecret = dependencies.encryptSecret ?? secrets.encryptSecret;
  const decryptStoredBankAccount = dependencies.decryptStoredBankAccount ?? secrets.decryptStoredBankAccount;
  const ownsPool = !dependencies.client && !dependencies.pool;
  const pool = dependencies.pool ?? (dependencies.client ? null : new pg.Pool({
    connectionString: databaseUrl,
    max: 1,
    ssl: postgresSslConfig(process.env),
    application_name: "zhixu-offline-basic-master-importer",
  }));
  const client = dependencies.client ?? await pool.connect();
  const projectId = `MIG-OFFLINE-${randomUUID()}`;
  const workbookCache = new Map();
  let company = null;
  let actor = null;
  let transactionStarted = false;
  let commitAttempted = false;
  try {
    company = await selectConfirmedCompany(client, dependencies.confirmedTax);
    actor = await selectConfirmedActor(client, company.id, dependencies.actorUsername);
    await assertCommitSchema(client);
    const archived = dependencies.archiveSources
      ? await dependencies.archiveSources(context, company.id, dryRunReport.source.manifestSha256)
      : await archiveSourceFiles(context, company.id, dryRunReport.source.manifestSha256, storageRoot);
    await validateArchivedObjects(context, archived.objects);
    const preloaded = await preloadArchivedWorkbooks(context, archived.objects);
    for (const [key, workbook] of preloaded) workbookCache.set(key, workbook);

    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`zhixu-basic-master-import:${company.id}`]);
    const locked = await client.query("SELECT id,name,tax_number FROM companies WHERE id=$1 AND tax_number=$2 AND status='active' FOR UPDATE", [
      company.id, dependencies.confirmedTax,
    ]);
    if (locked.rowCount !== 1) throw new BasicMasterImportError("目标公司状态已变化，拒绝提交", "company_changed_during_commit");
    actor = await selectConfirmedActor(client, company.id, dependencies.actorUsername);

    await client.query(`INSERT INTO migration_projects
      (id,company_id,name,source_provider,status,created_by_user_id,mapping_schema_version,summary_json,revision)
      VALUES ($1,$2,$3,'offline_basic_master','committing',$4,$5,$6,1)`, [
      projectId,
      company.id,
      `基础资料离线迁移 ${new Date().toISOString().slice(0, 10)}`,
      actor.id,
      BASIC_MASTER_REPORT_SCHEMA_VERSION,
      JSON.stringify({
        manifestSha256: dryRunReport.source.manifestSha256,
        dryRunSummary: dryRunReport.summary,
        writeBoundary: { accountsOrRbacTouched: false, inventoryBalancesWritten: false },
      }),
    ]);

    const registrations = await registerCommitSources(
      client, context, dryRunReport, archived.objects, company.id, projectId,
    );
    await insertProjectIssues(client, context, company.id, projectId);
    const validationCleanup = await removeValidationCustomerIfUnreferenced(client, company.id, actor);
    const moduleResults = {};
    const businessState = { customerGroupIdsBySourceCode: new Map() };

    for (const moduleName of BASIC_MASTER_DEPENDENCY_ORDER) {
      const savepoint = `basic_master_${moduleName}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        const records = recordsForModule(context, moduleName)
          .filter(record => !registrations.get(registrationKey(record.source?.file, moduleName))?.reused);
        const inserted = await insertModuleRecords({
          client, context, records, registrations, companyId: company.id, projectId, moduleName, encryptSecret, workbookCache,
        });
        const results = await writeModuleBusiness(
          client, moduleName, inserted, company.id, projectId, encryptSecret, decryptStoredBankAccount, businessState,
        );
        await insertMigrationResults(client, company.id, projectId, inserted, results);
        await markModuleFilesCommitted(client, registrations, moduleName, company.id, projectId);
        moduleResults[moduleName] = summarizeCommitResults(inserted, results, registrations, moduleName);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (error) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
        throw error;
      }
    }

    const committedAt = new Date().toISOString();
    const committedSummary = {
      manifestSha256: dryRunReport.source.manifestSha256,
      dryRunSummary: dryRunReport.summary,
      moduleResults,
      validationCleanup,
      writeBoundary: { accountsOrRbacTouched: false, inventoryBalancesWritten: false },
      committedAt,
    };
    await client.query(`UPDATE migration_projects SET status='committed',committed_at=$1,summary_json=$2,
      revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=$3 AND company_id=$4 AND status='committing'`, [
      committedAt, JSON.stringify(committedSummary), projectId, company.id,
    ]);
    await client.query(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES ($1,$2,$3,'offline_basic_master_import','migration_project',$4,$5)`, [
      company.id, actor.id, "离线基础资料迁移器", projectId, JSON.stringify({
        manifestSha256: dryRunReport.source.manifestSha256,
        moduleResults,
        validationCleanup,
        accountsOrRbacTouched: false,
        inventoryBalancesWritten: false,
      }),
    ]);
    commitAttempted = true;
    await client.query("COMMIT");
    transactionStarted = false;
    commitAttempted = false;
    return {
      status: "committed",
      projectId,
      companyId: company.id,
      companyName: company.name,
      manifestSha256: dryRunReport.source.manifestSha256,
      moduleResults,
      validationCleanup,
      safety: { accountsOrRbacTouched: false, inventoryBalancesWritten: false },
    };
  } catch (error) {
    if (commitAttempted) {
      throw new BasicMasterImportError(
        `数据库提交结果未知；归档副本已保留。请按项目编号 ${projectId} 查询 migration_projects 后再决定是否重试。`,
        "commit_outcome_unknown",
        { projectId },
      );
    }
    if (transactionStarted) await client.query("ROLLBACK").catch(() => undefined);
    if (company && actor) {
      await recordFailedCommit(client, company.id, actor.id, projectId, dryRunReport.source.manifestSha256, error).catch(() => undefined);
    }
    if (error instanceof BasicMasterImportError) throw error;
    throw new BasicMasterImportError("数据库提交失败；事务已回滚，归档副本已保留。", "commit_failed");
  } finally {
    workbookCache.clear();
    if (!dependencies.client) client.release();
    if (ownsPool) await pool.end();
  }
}

async function selectConfirmedCompany(client, confirmedTax) {
  const result = await client.query(
    "SELECT id,name,tax_number FROM companies WHERE tax_number=$1 AND status='active'",
    [confirmedTax],
  );
  if (result.rowCount !== 1) {
    throw new BasicMasterImportError("确认税号未匹配唯一的启用公司，未执行迁移", "confirmed_company_not_found");
  }
  return { id: Number(result.rows[0].id), name: String(result.rows[0].name), taxNumber: String(result.rows[0].tax_number) };
}

async function selectConfirmedActor(client, companyId, actorUsername) {
  const result = await client.query(`SELECT u.id,u.username,u.display_name,cm.role FROM company_members cm
    JOIN users u ON u.id=cm.user_id
    WHERE cm.company_id=$1 AND lower(btrim(u.username))=lower(btrim($2))
      AND cm.role IN ('owner','admin') AND cm.status='active' AND u.status='active'
    ORDER BY cm.id LIMIT 2`, [companyId, actorUsername]);
  if (result.rowCount !== 1) {
    throw new BasicMasterImportError("指定操作人不是该公司的唯一启用所有者/管理员，无法形成责任审计", "confirmed_actor_not_authorized");
  }
  return {
    id: Number(result.rows[0].id),
    username: String(result.rows[0].username),
    displayName: String(result.rows[0].display_name),
    role: String(result.rows[0].role),
  };
}

async function assertCommitSchema(client) {
  const tables = await client.query(`SELECT
    to_regclass('public.migration_projects') AS migration_projects,
    to_regclass('public.migration_records') AS migration_records,
    to_regclass('public.employee_permission_proposals') AS employee_permission_proposals`);
  if (!tables.rows[0]?.migration_projects || !tables.rows[0]?.migration_records || !tables.rows[0]?.employee_permission_proposals) {
    throw new BasicMasterImportError("数据库尚未升级到基础资料迁移版本", "migration_schema_not_ready");
  }
  const nullable = await client.query(`SELECT is_nullable FROM information_schema.columns
    WHERE table_schema='public' AND table_name='customers' AND column_name='tax_number'`);
  if (nullable.rows[0]?.is_nullable !== "YES") {
    throw new BasicMasterImportError("数据库尚未应用 0031 客户税号可空迁移", "customer_tax_nullable_migration_required");
  }
}

async function archiveSourceFiles(context, companyId, manifestHash, configuredRoot) {
  const root = path.resolve(configuredRoot);
  await mkdir(root, { recursive: true });
  const rootMetadata = await lstat(root);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new BasicMasterImportError("LOCAL_STORAGE_PATH 必须是非符号链接普通目录", "storage_root_not_regular_directory");
  }
  const rootReal = await realpath(root);
  if (!sameFilesystemPath(root, rootReal)) {
    throw new BasicMasterImportError("LOCAL_STORAGE_PATH 解析到其他位置，拒绝写入重解析目录", "storage_root_reparse_rejected");
  }
  const sourceReal = await realpath(context.sourceRoot);
  assertDisjointPaths(sourceReal, rootReal);
  const objects = new Map();
  const createdPaths = [];
  for (const descriptor of context.files) {
    const internal = context.fileInternals.get(descriptor.relativePath);
    if (!internal?.absolutePath) throw new BasicMasterImportError("来源文件内部索引缺失", "source_internal_index_missing");
    const extension = descriptor.format && /^[a-z0-9]+$/i.test(descriptor.format) ? `.${descriptor.format.toLowerCase()}` : ".bin";
    const objectKey = `migration/offline/company-${companyId}/${manifestHash}/${descriptor.sha256}${extension}`;
    const target = safeStorageObjectPath(rootReal, objectKey);
    await mkdir(path.dirname(target), { recursive: true });
    await assertNoSymlinkBetween(rootReal, path.dirname(target));
    let created = false;
    try {
      await copyFile(internal.absolutePath, target, constants.COPYFILE_EXCL);
      created = true;
      createdPaths.push(target);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existingTarget = await lstat(target);
      if (!existingTarget.isFile() || existingTarget.isSymbolicLink()) {
        throw new BasicMasterImportError("受控存储目标不是普通文件，拒绝复用", "storage_target_not_regular_file");
      }
    }
    await verifyArchivedSource(target, descriptor);
    const metadataPath = `${target}.metadata.json`;
    if (created) {
      await writeFile(metadataPath, JSON.stringify({
        contentType: contentTypeFor(descriptor.format),
        originalName: descriptor.fileName,
        sourceRelativePath: descriptor.relativePath,
        sha256: descriptor.sha256,
        size: descriptor.size,
        storedAt: new Date().toISOString(),
      }, null, 2), { encoding: "utf8", flag: "wx" });
      createdPaths.push(metadataPath);
    }
    objects.set(descriptor.relativePath, { objectKey, target, created });
  }
  return { objects, createdPaths };
}

async function validateArchivedObjects(context, objects) {
  if (!(objects instanceof Map)) throw new BasicMasterImportError("归档回调未返回对象映射", "source_archive_map_invalid");
  const sourceReal = await realpath(context.sourceRoot);
  for (const descriptor of context.files) {
    const archived = objects.get(descriptor.relativePath);
    if (!archived?.objectKey || !archived?.target) {
      throw new BasicMasterImportError("来源文件未完成可验证的受控归档", "source_archive_missing");
    }
    const targetReal = await realpath(archived.target).catch(() => null);
    if (!targetReal) throw new BasicMasterImportError("归档来源文件不可访问", "archived_source_unavailable");
    if (!sameFilesystemPath(path.resolve(archived.target), targetReal)) {
      throw new BasicMasterImportError("归档目标路径包含重解析跳转，拒绝解析", "archive_target_reparse_rejected");
    }
    if (isPathWithin(sourceReal, targetReal)) {
      throw new BasicMasterImportError("归档副本仍位于来源目录内，拒绝提交", "archive_inside_source_rejected");
    }
    await verifyArchivedSource(targetReal, descriptor);
    archived.target = targetReal;
  }
}

async function preloadArchivedWorkbooks(context, objects) {
  const cache = new Map();
  for (const descriptor of context.files) {
    if (descriptor.status !== "inspected" || descriptor.format !== "xlsx" || descriptor.detectedModules.length < 2) continue;
    const archived = objects.get(descriptor.relativePath);
    await verifyArchivedSource(archived.target, descriptor);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(archived.target, { ignoreNodes: ["dataValidations"] });
    cache.set(descriptor.relativePath, workbook);
  }
  return cache;
}

async function verifyArchivedSource(target, descriptor) {
  const metadata = await lstat(target).catch(() => null);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new BasicMasterImportError("受控存储目标不是普通文件，拒绝解析", "storage_target_not_regular_file");
  }
  if (Number(metadata.size) !== Number(descriptor.size)) {
    throw new BasicMasterImportError("受控存储副本大小校验失败", "archived_source_size_mismatch");
  }
  const copiedHash = await sha256File(target);
  if (copiedHash !== descriptor.sha256) {
    throw new BasicMasterImportError("受控存储副本哈希校验失败", "archived_source_hash_mismatch");
  }
}

function assertDisjointPaths(sourceRoot, storageRoot) {
  if (isPathWithin(sourceRoot, storageRoot) || isPathWithin(storageRoot, sourceRoot)) {
    throw new BasicMasterImportError("基础资料包目录与 LOCAL_STORAGE_PATH 不得相同或互相包含", "source_storage_path_overlap");
  }
}

function isPathWithin(parent, child) {
  const relative = path.relative(canonicalFilesystemPath(parent), canonicalFilesystemPath(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function sameFilesystemPath(left, right) {
  return canonicalFilesystemPath(left) === canonicalFilesystemPath(right);
}

function canonicalFilesystemPath(value) {
  const resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  const normalized = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function safeStorageObjectPath(root, objectKey) {
  const parts = objectKey.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw new BasicMasterImportError("对象键无效", "invalid_object_key");
  const target = path.resolve(root, ...parts);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new BasicMasterImportError("对象路径越界", "object_path_escape");
  return target;
}

async function assertNoSymlinkBetween(root, directory) {
  const relative = path.relative(root, directory);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) throw new BasicMasterImportError("受控存储目录包含符号链接，拒绝写入", "storage_symlink_rejected");
  }
}

async function registerCommitSources(client, context, report, archivedObjects, companyId, projectId) {
  const registrations = new Map();
  let sortOrder = 0;
  for (const descriptor of context.files) {
    const archived = archivedObjects.get(descriptor.relativePath);
    if (!archived) throw new BasicMasterImportError("来源文件未完成受控归档", "source_archive_missing");
    const documentId = `DOC-OFFLINE-${companyId}-${descriptor.sha256}`;
    await client.query(`INSERT INTO source_documents
      (id,company_id,object_key,original_name,content_type,size,status,extraction_json)
      VALUES ($1,$2,$3,$4,$5,$6,'stored',NULL)
      ON CONFLICT (id) DO NOTHING`, [
      documentId, companyId, archived.objectKey, descriptor.fileName, contentTypeFor(descriptor.format), descriptor.size,
    ]);
    const ownership = await client.query("SELECT company_id,object_key,size FROM source_documents WHERE id=$1", [documentId]);
    if (ownership.rowCount !== 1 || Number(ownership.rows[0].company_id) !== companyId
      || String(ownership.rows[0].object_key) !== archived.objectKey || Number(ownership.rows[0].size) !== descriptor.size) {
      throw new BasicMasterImportError("来源文档幂等身份冲突", "source_document_identity_conflict");
    }
    if (descriptor.status !== "inspected" || descriptor.format !== "xlsx") continue;
    for (const moduleName of descriptor.detectedModules) {
      if (!BASIC_MASTER_DEPENDENCY_ORDER.includes(moduleName)) continue;
      const reuseCandidates = await client.query(`SELECT f.id,f.project_id FROM migration_files f
        JOIN migration_projects p ON p.id=f.project_id AND p.company_id=f.company_id
        WHERE f.company_id=$1 AND f.module=$2 AND f.file_hash=$3 AND f.status='committed'
          AND p.status='committed' AND p.source_provider='offline_basic_master'
          AND p.mapping_schema_version=$4
          AND f.mapping_json->>'importerVersion'=$5
          AND f.mapping_json->>'mappingSchemaVersion'=$6
        ORDER BY f.created_at`, [
        companyId,
        moduleName,
        descriptor.sha256,
        BASIC_MASTER_REPORT_SCHEMA_VERSION,
        String(BASIC_MASTER_IMPORTER_VERSION),
        String(BASIC_MASTER_REPORT_SCHEMA_VERSION),
      ]);
      let reused = null;
      for (const candidate of reuseCandidates.rows) {
        if (await verifyReusableMigrationFile(client, candidate.id, companyId)) {
          reused = candidate;
          break;
        }
      }
      const fileId = `MF-OFFLINE-${randomUUID()}`;
      await client.query(`INSERT INTO migration_files
        (id,company_id,project_id,source_document_id,module,file_format,file_hash,status,sort_order,mapping_json)
        VALUES ($1,$2,$3,$4,$5,'xlsx',$6,$7,$8,$9)`, [
        fileId, companyId, projectId, documentId, moduleName, descriptor.sha256,
        reused ? "committed" : "ready", sortOrder,
        JSON.stringify({
          importerVersion: BASIC_MASTER_IMPORTER_VERSION,
          mappingSchemaVersion: BASIC_MASTER_REPORT_SCHEMA_VERSION,
          deterministicMapping: true,
          sourceRelativePath: descriptor.relativePath,
          reusedFromFileId: reused?.id ?? null,
          reusedFromProjectId: reused?.project_id ?? null,
          source: { sha256: descriptor.sha256, size: descriptor.size },
        }),
      ]);
      registrations.set(registrationKey(descriptor.relativePath, moduleName), {
        fileId,
        documentId,
        descriptor,
        archivedTarget: archived.target,
        moduleName,
        reused: Boolean(reused),
      });
      sortOrder += 1;
    }
  }
  return registrations;
}

async function verifyReusableMigrationFile(client, fileId, companyId) {
  const ledger = await client.query(`SELECT mr.id,mr.entity_type,mr.external_key,mr.normalized_json,mr.status,
      r.local_entity_type,r.local_entity_id,r.action
    FROM migration_records mr
    LEFT JOIN migration_results r ON r.company_id=mr.company_id AND r.project_id=mr.project_id AND r.record_id=mr.id
    WHERE mr.company_id=$1 AND mr.file_id=$2
    ORDER BY mr.id`, [companyId, fileId]);
  if (!ledger.rowCount) return false;
  const byRecord = new Map();
  for (const row of ledger.rows) {
    const values = byRecord.get(String(row.id)) ?? [];
    values.push(row);
    byRecord.set(String(row.id), values);
  }
  const targets = new Map();
  for (const rows of byRecord.values()) {
    if (rows.length !== 1 || !rows[0].action) return false;
    const row = rows[0];
    if (row.action === "skip") {
      if (row.local_entity_id !== null && row.local_entity_id !== undefined) return false;
      if (!new Set(["blocked", "skipped"]).has(String(row.status))) return false;
      continue;
    }
    if (!new Set(["create", "reuse", "update"]).has(String(row.action)) || !row.local_entity_id) return false;
    if (row.local_entity_type !== row.entity_type) return false;
    if (row.status !== "committed" && !(row.status === "skipped" && row.action === "reuse")) return false;
    const entries = targets.get(row.local_entity_type) ?? [];
    entries.push(row);
    targets.set(row.local_entity_type, entries);
  }
  const tableMap = {
    company_department: ["company_departments", "code"],
    employee: ["employees", "employee_code"],
    product_category: ["product_categories", "code"],
    product_brand: ["product_brands", "code"],
    supplier: ["suppliers", "code"],
    product: ["products", "code"],
    warehouse: ["warehouses", "code"],
    customer_group: ["customer_groups", "code"],
    customer: ["customers", "code"],
  };
  for (const [entityType, entries] of targets) {
    const mapping = tableMap[entityType];
    if (!mapping) return false;
    const [tableName, codeColumn] = mapping;
    const ids = [...new Set(entries.map(row => String(row.local_entity_id)))];
    const existing = await client.query(`SELECT id,upper(btrim(${codeColumn})) AS external_key FROM ${tableName}
      WHERE company_id=$1 AND id::text=ANY($2::text[])`, [companyId, ids]);
    const existingById = new Map(existing.rows.map(row => [String(row.id), String(row.external_key)]));
    for (const row of entries) {
      const targetExternalKey = existingById.get(String(row.local_entity_id));
      if (!targetExternalKey) return false;
      if (row.status === "committed" && row.external_key
        && targetExternalKey !== text(row.external_key).toUpperCase()) return false;
    }
  }
  return true;
}

async function insertProjectIssues(client, context, companyId, projectId) {
  for (const issue of context.issues) {
    await client.query(`INSERT INTO migration_issues
      (company_id,project_id,record_id,severity,code,field,message,status,resolution_json)
      VALUES ($1,$2,NULL,$3,$4,$5,$6,'open',$7)`, [
      companyId,
      projectId,
      issue.severity,
      issue.code,
      issue.field ?? null,
      issue.message,
      JSON.stringify({
        source: { file: issue.file ?? null, sheet: issue.sheet ?? null, row: issue.row ?? null },
        module: issue.module ?? null,
        affectedCount: issue.count ?? 1,
      }),
    ]);
  }
  const total = [...context.issueCounts.values()].reduce((sum, count) => sum + count, 0);
  if (total > context.issues.length) {
    await client.query(`INSERT INTO migration_issues
      (company_id,project_id,record_id,severity,code,field,message,status,resolution_json)
      VALUES ($1,$2,NULL,'info','issue_preview_truncated',NULL,$3,'open',$4)`, [
      companyId, projectId, "逐行问题已在迁移记录状态和加密原始行中保留；项目问题表保存聚合计数。",
      JSON.stringify({ total, preview: context.issues.length, issueCodeCounts: Object.fromEntries(context.issueCounts) }),
    ]);
  }
}

async function recordFailedCommit(client, companyId, actorId, projectId, manifestHash, error) {
  const safeError = error instanceof BasicMasterImportError ? error.code : "commit_failed";
  await client.query("BEGIN");
  try {
    await client.query(`INSERT INTO migration_projects
      (id,company_id,name,source_provider,status,created_by_user_id,mapping_schema_version,summary_json,revision)
      VALUES ($1,$2,'基础资料离线迁移失败','offline_basic_master','failed',$3,$4,$5,1)
      ON CONFLICT (id) DO NOTHING`, [
      projectId, companyId, actorId, BASIC_MASTER_REPORT_SCHEMA_VERSION,
      JSON.stringify({
        manifestSha256: manifestHash,
        failureCode: safeError,
        sensitiveValuesLogged: false,
        archivedOrphansPreserved: true,
      }),
    ]);
    await client.query(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES ($1,$2,'离线基础资料迁移器','offline_basic_master_import_failed','migration_project',$3,$4)`, [
      companyId, actorId, projectId, JSON.stringify({ manifestSha256: manifestHash, failureCode: safeError }),
    ]);
    await client.query("COMMIT");
  } catch (failure) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw failure;
  }
}

function registrationKey(file, moduleName) {
  return `${file ?? ""}\0${moduleName}`;
}

function contentTypeFor(format) {
  if (format === "xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (format === "xls") return "application/vnd.ms-excel";
  return "application/octet-stream";
}

function postgresSslConfig(environment) {
  const mode = environment.DB_SSL_MODE ?? "disable";
  if (mode === "disable") return false;
  const ca = environment.DB_SSL_CA?.replaceAll("\\n", "\n").trim();
  return { ca: ca || undefined, rejectUnauthorized: mode === "verify-ca" || mode === "verify-full" };
}

function recordsForModule(context, moduleName) {
  const departmentByName = new Map(context.finalDepartments.map(item => [item.name, item]));
  if (moduleName === "company_departments") {
    return context.finalDepartments.map(item => migrationRecord({
      source: item.source,
      entityType: "company_department",
      externalKey: item.code,
      normalized: { code: item.code },
      business: item,
    }));
  }
  if (moduleName === "employees") {
    const employeeByCode = new Map(context.finalEmployees.map(item => [item.code, item]));
    const employeeByName = new Map(context.finalEmployees.map(item => [normalizeEntityName(item.name), item]));
    const ready = context.finalEmployees.map(item => migrationRecord({
      source: item.source,
      entityType: "employee",
      externalKey: item.code,
      normalized: { employeeCode: item.code, departmentCode: departmentByName.get(item.department)?.code ?? null },
      customValues: {
        sourceBusinessAttributePresent: Boolean(item.businessAttribute),
        sourcePermissionRequiresReview: Boolean(item.permissionText),
        departmentConflictRequiresReview: Boolean(item.departmentReview),
      },
      proposed: {
        deterministic: true,
        targetEntityType: "employee",
        departmentReview: item.departmentReview ?? null,
      },
      confidence: item.originalCode ? 1 : 0.8,
      business: { ...item, departmentCode: departmentByName.get(item.department)?.code ?? "" },
    }));
    const discarded = context.employeeDiscarded.map(item => migrationRecord({
      source: item.source,
      entityType: "employee",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: { reason: item.reason },
      business: item,
      confidence: 0,
    }));
    const supplementLinks = context.employeeSupplementRows.map(supplement => {
      const target = employeeByCode.get(supplement.code)
        ?? employeeByName.get(normalizeEntityName(supplement.name));
      const departmentReview = target?.departmentReview?.source?.file === supplement.source.file
        && target?.departmentReview?.source?.sheet === supplement.source.sheet
        && target?.departmentReview?.source?.row === supplement.source.row
        ? target.departmentReview
        : null;
      return migrationRecord({
        source: supplement.source,
        entityType: "employee",
        externalKey: (target?.code ?? supplement.code) || null,
        status: target ? "ready" : "blocked",
        normalized: {
          sourceLinkType: "employee_supplement",
          employeeCode: (target?.code ?? supplement.code) || null,
          departmentCode: target ? departmentByName.get(target.department)?.code ?? null : null,
          reason: target ? null : "employee_supplement_target_missing",
        },
        customValues: {
          sourcePermissionRequiresReview: Boolean(supplement.permissionText),
          departmentConflictRequiresReview: Boolean(departmentReview),
        },
        proposed: {
          deterministic: true,
          targetEntityType: "employee",
          sourceLink: "employee_supplement",
          departmentReview,
        },
        confidence: target ? 1 : 0,
        business: target ? {
          ...target,
          source: supplement.source,
          permissionText: supplement.permissionText,
          supplementSource: supplement.source,
          departmentCode: departmentByName.get(target.department)?.code ?? "",
          departmentReview,
        } : supplement,
      });
    });
    return [...ready, ...discarded, ...supplementLinks];
  }
  if (moduleName === "product_categories") {
    const ready = context.finalCategories.map(item => migrationRecord({
      source: item.source,
      entityType: "product_category",
      externalKey: item.code,
      normalized: { code: item.code, parentCode: item.parentCode ?? null, origin: item.origin },
      business: item,
    }));
    return [...ready, ...context.categoryDiscarded.map(item => migrationRecord({
      source: item.source,
      entityType: "product_category",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: {
        reason: item.reason,
        mergeTargetCode: item.mergeTargetCode ?? null,
        categoryCode: item.categoryCode ?? null,
        categoryResolution: item.categoryResolution ?? null,
        brandCode: item.brandCode ?? null,
        brandDataQuality: item.brandDataQuality ?? null,
      },
      business: item,
      confidence: 0,
    }))];
  }
  if (moduleName === "product_brands") {
    return context.finalBrands.map(item => migrationRecord({
      source: item.source,
      entityType: "product_brand",
      externalKey: item.code,
      normalized: { code: item.code },
      business: item,
    }));
  }
  if (moduleName === "suppliers") {
    const ready = context.finalSuppliers.map(item => migrationRecord({
      source: item.source,
      entityType: "supplier",
      externalKey: item.code,
      normalized: { code: item.code, hasValidTaxNumber: Boolean(item.taxNumber) },
      customValues: { sourceBankAccountPresent: Boolean(item.bankAccount) },
      business: item,
    }));
    return [...ready, ...context.supplierDiscarded.map(item => migrationRecord({
      source: item.source,
      entityType: "supplier",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: { reason: item.reason, mergeTargetCode: item.mergeTargetCode ?? null },
      business: item,
      confidence: 0,
    }))];
  }
  if (moduleName === "warehouses") {
    const ready = context.finalWarehouses.map(item => migrationRecord({
      source: item.source,
      entityType: "warehouse",
      externalKey: item.code,
      normalized: { code: item.code, warehouseType: item.warehouseType },
      business: item,
    }));
    return [...ready, ...context.warehouseDiscarded.map(item => migrationRecord({
      source: item.source,
      entityType: "warehouse",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: { reason: item.reason },
      business: item,
      confidence: 0,
    }))];
  }
  if (moduleName === "products") {
    const ready = context.finalProducts.map(item => migrationRecord({
      source: item.source,
      entityType: "product",
      externalKey: item.code,
      normalized: {
        code: item.code,
        categoryCode: item.categoryCode,
        categoryResolution: item.categoryResolution,
        brandCode: item.brandCode || null,
      },
      customValues: {
        oldCodePresent: Boolean(item.oldCode),
        supplierRelationResolved: false,
        categoryFallbackApplied: Boolean(item.categoryResolution?.fallback),
        sourceBrandPresent: Boolean(item.brandKey),
        brandDataQuality: item.brandDataQuality,
      },
      business: item,
    }));
    return [...ready, ...context.productDiscarded.map(item => migrationRecord({
      source: item.source,
      entityType: "product",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: {
        reason: item.reason,
        mergeTargetCode: item.mergeTargetCode ?? null,
        categoryCode: item.categoryCode ?? null,
        categoryResolution: item.categoryResolution ?? null,
        brandCode: item.brandCode ?? null,
        brandDataQuality: item.brandDataQuality ?? null,
      },
      business: item,
      confidence: 0,
    }))];
  }
  if (moduleName === "customer_groups" || moduleName === "customers") {
    return context.finalCustomerCandidates.map(item => migrationRecord({
      source: item.source,
      entityType: moduleName === "customer_groups" ? "customer_group" : "customer",
      externalKey: item.code || null,
      status: item.migrationStatus,
      normalized: {
        code: item.code || null,
        taxDataQuality: item.taxDataQuality ?? null,
        mergeTargetCode: item.mergeTargetCode ?? null,
        reason: item.blockReason ?? item.skipReason ?? null,
      },
      customValues: {
        taxNeedsUpdate: item.taxDataQuality === "missing" || item.taxDataQuality === "invalid",
        sourceAliasCount: Array.isArray(item.aliases) ? item.aliases.length : 0,
      },
      confidence: item.migrationStatus === "ready" ? (item.taxNumber ? 1 : 0.75) : 0,
      business: item,
    }));
  }
  if (moduleName === "customer_org_units") return [];
  return [];
}

function migrationRecord(input) {
  return {
    source: input.source,
    entityType: input.entityType,
    externalKey: input.externalKey ?? null,
    normalized: input.normalized ?? {},
    customValues: input.customValues ?? {},
    proposed: input.proposed ?? { deterministic: true, targetEntityType: input.entityType },
    confidence: input.confidence ?? 1,
    status: input.status ?? "ready",
    business: input.business,
  };
}

async function insertModuleRecords(input) {
  const { records, registrations, moduleName } = input;
  if (!records.length) return [];
  const byFile = new Map();
  for (const record of records) {
    if (!record.source?.file || !record.source?.sheet || !record.source?.row) {
      throw new BasicMasterImportError(`模块 ${moduleName} 存在无法定位的来源记录`, "record_source_coordinate_missing");
    }
    const registration = registrations.get(registrationKey(record.source.file, moduleName));
    if (!registration || registration.reused) continue;
    const values = byFile.get(record.source.file) ?? [];
    values.push(record);
    byFile.set(record.source.file, values);
  }

  const inserted = [];
  for (const [relativePath, fileRecords] of byFile) {
    const registration = registrations.get(registrationKey(relativePath, moduleName));
    if (!registration?.archivedTarget) throw new BasicMasterImportError("迁移文件登记与归档索引不一致", "migration_file_registration_missing");
    const wanted = new Map(fileRecords.map(record => [`${record.source.sheet}\0${record.source.row}`, record]));
    let workbook = input.workbookCache.get(relativePath);
    if (!workbook) {
      await verifyArchivedSource(registration.archivedTarget, registration.descriptor);
      workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(registration.archivedTarget, { ignoreNodes: ["dataValidations"] });
      input.workbookCache.set(relativePath, workbook);
    }
    const pending = [];
    for (const worksheet of workbook.worksheets) {
      const relevant = fileRecords.some(record => record.source.sheet === worksheet.name);
      if (!relevant) continue;
      const header = prepareHeader(worksheet.getRow(1));
      for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
        const record = wanted.get(`${worksheet.name}\0${rowNumber}`);
        if (!record) continue;
        pending.push({ record, raw: rawRowObject(header, worksheet.getRow(rowNumber)) });
        wanted.delete(`${worksheet.name}\0${rowNumber}`);
        if (pending.length >= 200) {
          inserted.push(...await insertMigrationRecordBatch(input, registration.fileId, pending.splice(0)));
        }
      }
    }
    if (pending.length) inserted.push(...await insertMigrationRecordBatch(input, registration.fileId, pending));
    if (wanted.size) throw new BasicMasterImportError("来源工作表行在提交阶段无法重新定位", "source_row_not_found_during_commit");
  }
  return inserted;
}

async function insertMigrationRecordBatch(input, fileId, pending) {
  const protectedRows = await Promise.all(pending.map(async item => ({
    ...item,
    rawEncrypted: await input.encryptSecret(JSON.stringify(item.raw)),
  })));
  const values = [];
  const tuples = protectedRows.map((item, index) => {
    const offset = index * 13;
    values.push(
      input.companyId,
      input.projectId,
      fileId,
      item.record.source.sheet,
      item.record.source.row,
      item.record.entityType,
      item.record.externalKey,
      item.rawEncrypted,
      JSON.stringify(item.record.normalized),
      JSON.stringify(item.record.customValues),
      JSON.stringify(item.record.proposed),
      item.record.confidence,
      item.record.status,
    );
    return `(${Array.from({ length: 13 }, (_, parameter) => `$${offset + parameter + 1}`).join(",")})`;
  });
  const result = await input.client.query(`INSERT INTO migration_records
    (company_id,project_id,file_id,source_sheet,source_row_number,entity_type,external_key,raw_encrypted,
      normalized_json,custom_values_json,proposed_json,confidence,status)
    VALUES ${tuples.join(",")}
    ON CONFLICT (company_id,file_id,source_sheet,source_row_number) DO UPDATE SET
      entity_type=EXCLUDED.entity_type,external_key=EXCLUDED.external_key,raw_encrypted=EXCLUDED.raw_encrypted,
      normalized_json=EXCLUDED.normalized_json,custom_values_json=EXCLUDED.custom_values_json,
      proposed_json=EXCLUDED.proposed_json,confidence=EXCLUDED.confidence,status=EXCLUDED.status,
      revision=migration_records.revision+1,updated_at=CURRENT_TIMESTAMP
    RETURNING id,source_sheet,source_row_number`, values);
  const byCoordinate = new Map(result.rows.map(row => [`${row.source_sheet}\0${row.source_row_number}`, Number(row.id)]));
  return pending.map(item => ({
    ...item.record,
    recordId: byCoordinate.get(`${item.record.source.sheet}\0${item.record.source.row}`),
  }));
}

function rawRowObject(header, row) {
  const result = Object.create(null);
  const counts = new Map();
  for (const column of header.columns) {
    const base = column.label || `COL_${column.index}`;
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    const key = count === 1 ? base : `${base}#${count}`;
    result[key] = scalarCellValue(row.getCell(column.index).value);
  }
  return result;
}

async function markModuleFilesCommitted(client, registrations, moduleName, companyId, projectId) {
  const fileIds = [...registrations.values()]
    .filter(registration => registration.moduleName === moduleName)
    .map(registration => registration.fileId);
  if (!fileIds.length) return;
  await client.query(`UPDATE migration_files SET status='committed',updated_at=CURRENT_TIMESTAMP
    WHERE company_id=$1 AND project_id=$2 AND id=ANY($3::text[])`, [companyId, projectId, fileIds]);
}

function summarizeCommitResults(records, results, registrations, moduleName) {
  const reusedFiles = [...registrations.values()].filter(item => item.reused && item.moduleName === moduleName).length;
  return {
    sourceRecords: records.length,
    created: results.filter(item => item.action === "create").length,
    reused: results.filter(item => item.action === "reuse").length,
    skipped: results.filter(item => item.action === "skip").length,
    reusedFiles,
  };
}

async function insertMigrationResults(client, companyId, projectId, records, businessResults) {
  const byRecord = new Map(businessResults.map(item => [item.recordId, item]));
  const valuesToInsert = records.map(record => byRecord.get(record.recordId) ?? {
    recordId: record.recordId,
    localEntityType: record.entityType,
    localEntityId: null,
    action: "skip",
  });
  for (let start = 0; start < valuesToInsert.length; start += 500) {
    const batch = valuesToInsert.slice(start, start + 500);
    const values = [];
    const tuples = batch.map((item, index) => {
      const offset = index * 6;
      values.push(companyId, projectId, item.recordId, item.localEntityType, item.localEntityId, item.action);
      return `(${Array.from({ length: 6 }, (_, parameter) => `$${offset + parameter + 1}`).join(",")})`;
    });
    await client.query(`INSERT INTO migration_results
      (company_id,project_id,record_id,local_entity_type,local_entity_id,action)
      VALUES ${tuples.join(",")}
      ON CONFLICT (company_id,record_id,local_entity_type) DO NOTHING`, values);
  }
  const committedIds = businessResults.filter(item => item.action !== "skip").map(item => item.recordId);
  for (let start = 0; start < committedIds.length; start += 5_000) {
    await client.query(`UPDATE migration_records SET status='committed',updated_at=CURRENT_TIMESTAMP
      WHERE company_id=$1 AND project_id=$2 AND id=ANY($3::int[]) AND status='ready'`, [
      companyId, projectId, committedIds.slice(start, start + 5_000),
    ]);
  }
}

async function writeModuleBusiness(
  client, moduleName, records, companyId, projectId, encryptSecret, decryptStoredBankAccount, state,
) {
  if (!records.length) return [];
  if (moduleName === "company_departments") return writeDepartments(client, records, companyId, projectId);
  if (moduleName === "employees") return writeEmployees(client, records, companyId, projectId);
  if (moduleName === "product_categories") return writeProductCategories(client, records, companyId, projectId);
  if (moduleName === "product_brands") return writeProductBrands(client, records, companyId, projectId);
  if (moduleName === "suppliers") {
    return writeSuppliers(client, records, companyId, projectId, encryptSecret, decryptStoredBankAccount);
  }
  if (moduleName === "warehouses") return writeWarehouses(client, records, companyId, projectId);
  if (moduleName === "customer_groups") return writeCustomerGroups(client, records, companyId, projectId, state);
  if (moduleName === "customers") {
    return writeCustomers(client, records, companyId, projectId, encryptSecret, decryptStoredBankAccount, state);
  }
  if (moduleName === "customer_org_units") return [];
  if (moduleName === "products") return writeProducts(client, records, companyId, projectId);
  throw new BasicMasterImportError(`不支持的正式迁移模块：${moduleName}`, "unsupported_commit_module");
}

async function writeDepartments(client, records, companyId, projectId) {
  const results = [];
  for (const record of records) {
    if (record.status !== "ready") { results.push(skipResult(record)); continue; }
    const item = record.business;
    const existing = await selectByCode(client, "company_departments", "code", companyId, item.code);
    if (existing) {
      assertCompatibleName(existing.name, item.name, "公司部门", item.code);
      results.push(entityResult(record, "company_department", existing.id, "reuse"));
      continue;
    }
    const inserted = await client.query(`INSERT INTO company_departments
      (company_id,parent_id,code,name,status,sort_order,revision,custom_values)
      VALUES ($1,NULL,$2,$3,'active',0,1,$4) RETURNING id`, [
      companyId, item.code, item.name, JSON.stringify({ migrationProjectId: projectId, hierarchyNeedsReview: true }),
    ]);
    results.push(entityResult(record, "company_department", inserted.rows[0].id, "create"));
  }
  return results;
}

async function writeEmployees(client, records, companyId, projectId) {
  const results = [];
  for (const record of records) {
    if (record.status !== "ready") { results.push(skipResult(record)); continue; }
    const item = record.business;
    let departmentId = null;
    if (item.departmentCode) {
      const department = await selectByCode(client, "company_departments", "code", companyId, item.departmentCode);
      if (!department) throw new BasicMasterImportError("员工引用的部门尚未建立", "employee_department_missing");
      departmentId = Number(department.id);
    }
    const existing = await selectByCode(client, "employees", "employee_code", companyId, item.code);
    let employeeId;
    let action;
    if (existing) {
      assertCompatibleName(existing.name, item.name, "员工", item.code);
      employeeId = Number(existing.id);
      action = "reuse";
    } else {
      const inserted = await client.query(`INSERT INTO employees
        (company_id,user_id,department_id,manager_id,employee_code,name,job_title,email,phone,employment_status,
          hire_date,leave_date,revision,custom_values)
        VALUES ($1,NULL,$2,NULL,$3,$4,$5,NULL,$6,'active',NULL,NULL,1,$7) RETURNING id`, [
        companyId,
        departmentId,
        item.code,
        item.name,
        item.jobTitle || null,
        item.phone || null,
        JSON.stringify({ migrationProjectId: projectId, sourceBusinessAttribute: item.businessAttribute || "" }),
      ]);
      employeeId = Number(inserted.rows[0].id);
      action = "create";
    }
    const reviewSource = item.departmentReview?.source ?? item.supplementSource;
    const reviewReference = reviewSource
      ? `来源:${reviewSource.file}/${reviewSource.sheet}#${reviewSource.row}`
      : "";
    const departmentConflictText = item.departmentReview
      ? `部门冲突待复核:${item.departmentReview.selected}<>${item.departmentReview.alternative}`
      : "";
    const sourceRoleName = text([
      item.jobTitle,
      item.permissionText,
      departmentConflictText,
      reviewReference,
    ].filter(Boolean).join("；")).slice(0, 1000);
    if (sourceRoleName) {
      await client.query(`INSERT INTO employee_permission_proposals
        (company_id,employee_id,source_system,source_role_name,proposed_role,proposed_permissions_json,status)
        VALUES ($1,$2,'offline_basic_master',$3,NULL,'[]','pending')
        ON CONFLICT DO NOTHING`, [companyId, employeeId, sourceRoleName]);
    }
    results.push(entityResult(record, "employee", employeeId, action));
  }
  return results;
}

async function writeProductCategories(client, records, companyId, projectId) {
  const results = [];
  const sorted = sortCategoryRecordsForWrite(records);
  for (const record of sorted) {
    if (record.status !== "ready") { results.push(skipResult(record)); continue; }
    const item = record.business;
    let parentId = null;
    if (item.parentCode) {
      const parent = await selectByCode(client, "product_categories", "code", companyId, item.parentCode);
      if (!parent) throw new BasicMasterImportError("商品分类引用的上级分类尚未建立", "product_category_parent_missing");
      parentId = Number(parent.id);
    }
    const existing = await selectByCode(client, "product_categories", "code", companyId, item.code);
    if (existing) {
      assertCompatibleName(existing.name, item.name, "商品分类", item.code);
      if (existing.status !== "active") {
        throw new BasicMasterImportError("现有商品分类不是启用状态", "product_category_existing_inactive");
      }
      if (nullableNumericId(existing.parent_id) !== nullableNumericId(parentId)) {
        throw new BasicMasterImportError("现有商品分类上级关系与来源映射冲突", "product_category_existing_parent_conflict");
      }
      results.push(entityResult(record, "product_category", existing.id, "reuse"));
      continue;
    }
    const inserted = await client.query(`INSERT INTO product_categories
      (company_id,parent_id,code,name,status,sort_order,revision,custom_values)
      VALUES ($1,$2,$3,$4,'active',0,1,$5) RETURNING id`, [
      companyId, parentId, item.code, item.name, JSON.stringify({ migrationProjectId: projectId, sourceOrigin: item.origin }),
    ]);
    results.push(entityResult(record, "product_category", inserted.rows[0].id, "create"));
  }
  return results;
}

function sortCategoryRecordsForWrite(records) {
  const ready = records.filter(record => record.status === "ready");
  const skipped = records.filter(record => record.status !== "ready");
  const byCode = new Map(ready.map(record => [record.business.code, record]));
  const indegree = new Map(ready.map(record => [record.business.code, 0]));
  const children = new Map();
  for (const record of ready) {
    const parentCode = record.business.parentCode;
    if (!parentCode || !byCode.has(parentCode)) continue;
    indegree.set(record.business.code, 1);
    const values = children.get(parentCode) ?? [];
    values.push(record.business.code);
    children.set(parentCode, values);
  }
  const queue = [...indegree.entries()]
    .filter(([, count]) => count === 0)
    .map(([code]) => code)
    .sort((left, right) => left.localeCompare(right, "en"));
  const sorted = [];
  while (queue.length) {
    const code = queue.shift();
    sorted.push(byCode.get(code));
    for (const child of (children.get(code) ?? []).sort((left, right) => left.localeCompare(right, "en"))) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) queue.push(child);
    }
    queue.sort((left, right) => left.localeCompare(right, "en"));
  }
  if (sorted.length !== ready.length) {
    throw new BasicMasterImportError("ready 商品分类仍存在循环依赖", "ready_product_category_cycle");
  }
  return [...sorted, ...skipped];
}

async function writeProductBrands(client, records, companyId, projectId) {
  const results = [];
  for (const record of records) {
    if (record.status !== "ready") { results.push(skipResult(record)); continue; }
    const item = record.business;
    const existing = await selectByCode(client, "product_brands", "code", companyId, item.code);
    if (existing) {
      assertCompatibleName(existing.name, item.name, "商品品牌", item.code);
      if (existing.status !== "active") {
        throw new BasicMasterImportError("现有商品品牌不是启用状态", "product_brand_existing_inactive");
      }
      results.push(entityResult(record, "product_brand", existing.id, "reuse"));
      continue;
    }
    const inserted = await client.query(`INSERT INTO product_brands
      (company_id,code,name,status,revision,custom_values)
      VALUES ($1,$2,$3,'active',1,$4) RETURNING id`, [
      companyId, item.code, item.name, JSON.stringify({ migrationProjectId: projectId, derivedFromProductMaster: true }),
    ]);
    results.push(entityResult(record, "product_brand", inserted.rows[0].id, "create"));
  }
  return results;
}

async function writeSuppliers(client, records, companyId, projectId, encryptSecret, decryptStoredBankAccount) {
  const results = [];
  const bySourceCode = new Map();
  for (const record of records.filter(item => item.status === "ready")) {
    const item = record.business;
    const byCode = await selectByCode(client, "suppliers", "code", companyId, item.code);
    const byTax = item.taxNumber
      ? (await client.query("SELECT * FROM suppliers WHERE company_id=$1 AND tax_number=$2", [companyId, item.taxNumber])).rows[0]
      : null;
    if (byCode && byTax && Number(byCode.id) !== Number(byTax.id)) {
      throw new BasicMasterImportError("供应商编码与税号分别命中不同主体", "supplier_existing_identity_conflict");
    }
    const existing = byCode ?? byTax;
    let supplierId;
    let action;
    if (existing) {
      assertCompatibleName(existing.name, item.name, "供应商", item.code);
      const existingTax = canonicalTaxNumber(existing.tax_number);
      if (item.taxNumber && !existingTax) {
        throw new BasicMasterImportError("现有供应商税号为空，来源有效税号不能静默补写", "supplier_existing_tax_missing_conflict");
      }
      if (item.taxNumber && existingTax !== item.taxNumber) {
        throw new BasicMasterImportError("现有供应商税号与来源税号冲突", "supplier_existing_tax_conflict");
      }
      assertIncomingFieldsMatchExisting(item, existing, [
        ["shortName", "short_name"],
        ["contactName", "contact_name"],
        ["contactPhone", "contact_phone"],
        ["address", "address"],
        ["bankName", "bank_name"],
        ["purchasingDepartment", "purchasing_department"],
        ["purchaserName", "purchaser_name"],
        ["settlementMethod", "settlement_method"],
      ], "supplier_existing_field_conflict");
      if (item.bankAccount) {
        const existingBankAccount = await decryptStoredBankAccount(text(existing.bank_account_encrypted));
        if (normalizeComparable(existingBankAccount) !== normalizeComparable(item.bankAccount)) {
          throw new BasicMasterImportError("现有供应商银行账号与来源资料不一致", "supplier_existing_bank_account_conflict");
        }
      }
      supplierId = Number(existing.id);
      action = "reuse";
    } else {
      const encryptedBankAccount = await encryptSecret(item.bankAccount || "");
      const inserted = await client.query(`INSERT INTO suppliers
        (company_id,code,name,short_name,tax_number,contact_name,contact_phone,address,bank_name,
          bank_account_encrypted,purchasing_department,purchaser_name,settlement_method,status,revision,custom_values)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'active',1,$14) RETURNING id`, [
        companyId, item.code, item.name, item.shortName || "", item.taxNumber || null,
        item.contactName || null, item.contactPhone || null, item.address || "", item.bankName || "",
        encryptedBankAccount, item.purchasingDepartment || "", item.purchaserName || "", item.settlementMethod || "",
        JSON.stringify({ migrationProjectId: projectId }),
      ]);
      supplierId = Number(inserted.rows[0].id);
      action = "create";
    }
    bySourceCode.set(item.code, supplierId);
    for (const alias of item.aliases ?? []) bySourceCode.set(alias, supplierId);
    results.push(entityResult(record, "supplier", supplierId, action));
  }
  for (const record of records.filter(item => item.status !== "ready")) {
    if (record.status === "skipped" && record.business.mergeTargetCode && bySourceCode.has(record.business.mergeTargetCode)) {
      results.push(entityResult(record, "supplier", bySourceCode.get(record.business.mergeTargetCode), "reuse"));
    } else results.push(skipResult(record));
  }
  return results;
}

async function writeWarehouses(client, records, companyId, projectId) {
  const results = [];
  for (const record of records) {
    if (record.status !== "ready") { results.push(skipResult(record)); continue; }
    const item = record.business;
    const existing = await selectByCode(client, "warehouses", "code", companyId, item.code);
    if (existing) {
      assertCompatibleName(existing.name, item.name, "仓库", item.code);
      results.push(entityResult(record, "warehouse", existing.id, "reuse"));
      continue;
    }
    const inserted = await client.query(`INSERT INTO warehouses
      (company_id,code,name,warehouse_group,warehouse_type,batch_managed,address,shipping_warehouse,returns_warehouse,
        allow_negative_stock,allow_over_shipment,manager_name,shipping_priority,returns_priority,status,revision,custom_values)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'active',1,$15) RETURNING id`, [
      companyId, item.code, item.name, item.warehouseGroup || "", item.warehouseType, item.batchManaged,
      item.address || null, item.shippingWarehouse, item.returnsWarehouse, item.allowNegativeStock, item.allowOverShipment,
      item.managerName || "", item.shippingPriority, item.returnsPriority,
      JSON.stringify({ migrationProjectId: projectId, sourceNotePresent: Boolean(item.note) }),
    ]);
    results.push(entityResult(record, "warehouse", inserted.rows[0].id, "create"));
  }
  return results;
}

async function writeCustomerGroups(client, records, companyId, projectId, state) {
  const results = [];
  for (const record of records.filter(item => item.status === "ready")) {
    const item = record.business;
    let existingGroup = null;
    if (item.taxNumber) {
      const existingCustomer = await client.query(`SELECT c.id,c.customer_group_id,c.code,c.name,c.tax_number,g.name AS group_name
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.company_id=$1 AND c.tax_number=$2`, [companyId, item.taxNumber]);
      if (existingCustomer.rowCount > 1) throw new BasicMasterImportError("现有客户税号唯一性异常", "existing_customer_tax_not_unique");
      if (existingCustomer.rowCount === 1) {
        assertCompatibleName(existingCustomer.rows[0].name, item.name, "客户", item.code);
        existingGroup = { id: Number(existingCustomer.rows[0].customer_group_id), name: existingCustomer.rows[0].group_name };
      }
    }
    const byCode = await selectByCode(client, "customer_groups", "code", companyId, item.code);
    if (existingGroup && byCode && Number(existingGroup.id) !== Number(byCode.id)) {
      throw new BasicMasterImportError("客户来源编码与有效税号命中不同客户集团", "customer_group_existing_identity_conflict");
    }
    existingGroup ??= byCode;
    let groupId;
    let action;
    if (existingGroup) {
      assertCompatibleName(existingGroup.name, item.name, "客户集团", item.code);
      groupId = Number(existingGroup.id);
      action = "reuse";
    } else {
      const inserted = await client.query(`INSERT INTO customer_groups
        (company_id,code,name,status,revision,custom_values)
        VALUES ($1,$2,$3,'active',1,$4) RETURNING id`, [
        companyId, item.code, item.name,
        JSON.stringify({ migrationProjectId: projectId, sourceAliases: item.aliases ?? [item.code] }),
      ]);
      groupId = Number(inserted.rows[0].id);
      action = "create";
    }
    state.customerGroupIdsBySourceCode.set(item.code, groupId);
    for (const alias of item.aliases ?? []) state.customerGroupIdsBySourceCode.set(alias, groupId);
    results.push(entityResult(record, "customer_group", groupId, action));
  }
  for (const record of records.filter(item => item.status !== "ready")) {
    const target = record.business.mergeTargetCode
      ? state.customerGroupIdsBySourceCode.get(record.business.mergeTargetCode)
      : null;
    if (record.status === "skipped" && target) {
      state.customerGroupIdsBySourceCode.set(record.business.code, target);
      results.push(entityResult(record, "customer_group", target, "reuse"));
    } else results.push(skipResult(record));
  }
  return results;
}

async function writeCustomers(client, records, companyId, projectId, encryptSecret, decryptStoredBankAccount, state) {
  const results = [];
  const customerIdsBySourceCode = new Map();
  for (const record of records.filter(item => item.status === "ready")) {
    const item = record.business;
    const groupId = state.customerGroupIdsBySourceCode.get(item.code);
    if (!groupId) throw new BasicMasterImportError("客户所属集团未建立", "customer_group_missing");
    const byCode = await selectByCode(client, "customers", "code", companyId, item.code);
    const byTax = item.taxNumber
      ? (await client.query("SELECT * FROM customers WHERE company_id=$1 AND tax_number=$2", [companyId, item.taxNumber])).rows[0]
      : null;
    if (byCode && byTax && Number(byCode.id) !== Number(byTax.id)) {
      throw new BasicMasterImportError("客户编码与税号分别命中不同主体", "customer_existing_identity_conflict");
    }
    const existing = byCode ?? byTax;
    let customerId;
    let action;
    if (existing) {
      assertCompatibleName(existing.name, item.name, "客户", item.code);
      if (Number(existing.customer_group_id) !== Number(groupId)) {
        throw new BasicMasterImportError("现有客户编码所属集团与迁移映射冲突", "customer_existing_group_conflict");
      }
      const existingTax = canonicalTaxNumber(existing.tax_number);
      if (item.taxNumber && !existingTax) {
        throw new BasicMasterImportError("现有客户税号为空，来源有效税号不能静默补写", "customer_existing_tax_missing_conflict");
      }
      if (item.taxNumber && existingTax !== item.taxNumber) {
        throw new BasicMasterImportError("现有客户税号与来源税号冲突", "customer_existing_tax_conflict");
      }
      assertIncomingFieldsMatchExisting(item, existing, [
        ["contactName", "contact_name"],
        ["contactPhone", "contact_phone"],
      ], "customer_existing_field_conflict");
      customerId = Number(existing.id);
      action = "reuse";
    } else {
      const inserted = await client.query(`INSERT INTO customers
        (company_id,customer_group_id,is_primary,code,name,tax_number,contact_name,contact_phone,status,custom_values)
        VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [
        companyId,
        groupId,
        item.code,
        item.name,
        item.taxNumber || null,
        item.contactName || null,
        item.contactPhone || null,
        item.customerStatus,
        JSON.stringify({
          migrationProjectId: projectId,
          sourceAliases: item.aliases ?? [item.code],
          taxDataQuality: item.taxDataQuality,
          settlementMethod: item.settlementMethod || "",
          salesRegion: item.salesRegion || "",
          salesDepartment: item.salesDepartment || "",
          salesperson: item.salesperson || "",
        }),
      ]);
      customerId = Number(inserted.rows[0].id);
      action = "create";
    }
    if (item.invoiceAddress || item.invoicePhone || item.bankName || item.bankAccount) {
      const profile = await client.query(`SELECT invoice_address,invoice_phone,bank_name,bank_account_encrypted
        FROM customer_tax_profiles WHERE customer_id=$1 FOR UPDATE`, [customerId]);
      if (profile.rowCount > 1) throw new BasicMasterImportError("客户开票资料唯一性异常", "customer_tax_profile_not_unique");
      if (profile.rowCount === 1) {
        const existingProfile = profile.rows[0];
        assertIncomingFieldsMatchExisting(item, existingProfile, [
          ["invoiceAddress", "invoice_address"],
          ["invoicePhone", "invoice_phone"],
          ["bankName", "bank_name"],
        ], "customer_existing_tax_profile_conflict");
        if (item.bankAccount) {
          const existingBankAccount = await decryptStoredBankAccount(text(existingProfile.bank_account_encrypted));
          if (normalizeComparable(existingBankAccount) !== normalizeComparable(item.bankAccount)) {
            throw new BasicMasterImportError("现有客户银行账号与来源开票资料不一致", "customer_existing_bank_account_conflict");
          }
        }
      } else {
        const encryptedBankAccount = await encryptSecret(item.bankAccount || "");
        await client.query(`INSERT INTO customer_tax_profiles
          (customer_id,invoice_address,invoice_phone,bank_name,bank_account_encrypted,version,approved_at)
          VALUES ($1,$2,$3,$4,$5,1,NULL)`, [
          customerId, item.invoiceAddress || null, item.invoicePhone || null, item.bankName || null, encryptedBankAccount || null,
        ]);
        if (action === "reuse") action = "update";
      }
    }
    customerIdsBySourceCode.set(item.code, customerId);
    for (const alias of item.aliases ?? []) customerIdsBySourceCode.set(alias, customerId);
    results.push(entityResult(record, "customer", customerId, action));
  }
  for (const record of records.filter(item => item.status !== "ready")) {
    const target = record.business.mergeTargetCode
      ? customerIdsBySourceCode.get(record.business.mergeTargetCode)
      : null;
    if (record.status === "skipped" && target) {
      customerIdsBySourceCode.set(record.business.code, target);
      results.push(entityResult(record, "customer", target, "reuse"));
    } else results.push(skipResult(record));
  }
  return results;
}

async function writeProducts(client, records, companyId, projectId) {
  const results = records.filter(record => record.status !== "ready").map(skipResult);
  const ready = records.filter(record => record.status === "ready");
  const categories = await loadCodeMap(client, "product_categories", companyId);
  const brands = await loadCodeMap(client, "product_brands", companyId);
  const bindings = new Map();
  for (const record of ready) {
    const item = record.business;
    if (!item.categoryCode) {
      throw new BasicMasterImportError("ready 商品缺少分类映射，拒绝写入", "ready_product_category_missing");
    }
    const categoryId = categories.get(item.categoryCode.toUpperCase())?.id ?? null;
    if (!categoryId) throw new BasicMasterImportError("商品引用的分类不存在", "product_category_missing");
    if (item.brandKey && !item.brandCode) {
      throw new BasicMasterImportError("ready 商品的来源品牌未形成品牌映射", "ready_product_brand_missing");
    }
    const brandId = item.brandCode ? brands.get(item.brandCode.toUpperCase())?.id ?? null : null;
    if (item.brandCode && !brandId) throw new BasicMasterImportError("商品引用的品牌不存在", "product_brand_missing");
    bindings.set(record, { categoryId, brandId });
  }
  for (let start = 0; start < ready.length; start += 500) {
    const batch = ready.slice(start, start + 500);
    const values = [];
    const tuples = batch.map((record, index) => {
      const item = record.business;
      const { categoryId, brandId } = bindings.get(record);
      const offset = index * 13;
      values.push(
        companyId, categoryId, brandId, null, item.code, item.name, item.specification || null, null,
        item.barcode || null, item.unit || null, validTaxRate(item.taxRate), "active",
        JSON.stringify({
          migrationProjectId: projectId,
          supplierRelationResolved: false,
          categoryResolution: item.categoryResolution,
          sourceBrandPresent: Boolean(item.brandKey),
        }),
      );
      return `(${Array.from({ length: 13 }, (_, parameter) => `$${offset + parameter + 1}`).join(",")})`;
    });
    const inserted = await client.query(`INSERT INTO products
      (company_id,category_id,brand_id,primary_supplier_id,code,name,specification,model,barcode,unit,tax_rate,status,custom_values)
      VALUES ${tuples.join(",")} ON CONFLICT DO NOTHING RETURNING id,code`, values);
    const createdCodes = new Set(inserted.rows.map(row => String(row.code).trim().toUpperCase()));
    const codes = batch.map(record => record.business.code.trim().toUpperCase());
    const selected = await client.query(`SELECT id,code,name,category_id,brand_id FROM products
      WHERE company_id=$1 AND upper(btrim(code))=ANY($2::text[])`, [companyId, codes]);
    const byCode = new Map(selected.rows.map(row => [String(row.code).trim().toUpperCase(), row]));
    for (const record of batch) {
      const item = record.business;
      const existing = byCode.get(item.code.trim().toUpperCase());
      if (!existing) throw new BasicMasterImportError("商品批量写入后无法定位", "product_insert_missing");
      assertCompatibleName(existing.name, item.name, "商品", item.code);
      const expected = bindings.get(record);
      if (Number(existing.category_id) !== Number(expected.categoryId)) {
        throw new BasicMasterImportError("现有商品分类绑定与来源映射冲突", "product_existing_category_conflict");
      }
      if (item.brandCode && Number(existing.brand_id) !== Number(expected.brandId)) {
        throw new BasicMasterImportError("现有商品品牌绑定与来源映射冲突", "product_existing_brand_conflict");
      }
      results.push(entityResult(record, "product", existing.id, createdCodes.has(item.code.trim().toUpperCase()) ? "create" : "reuse"));
    }
    const aliases = batch.filter(record => record.business.oldCode).map(record => ({
      productId: Number(byCode.get(record.business.code.trim().toUpperCase()).id),
      externalCode: record.business.oldCode,
    }));
    if (aliases.length) {
      const expectedAliases = new Map();
      for (const alias of aliases) {
        const key = text(alias.externalCode).toUpperCase();
        if (expectedAliases.has(key) && expectedAliases.get(key) !== alias.productId) {
          throw new BasicMasterImportError("同一来源商品编码指向多个商品", "product_external_code_source_conflict");
        }
        expectedAliases.set(key, alias.productId);
      }
      const aliasValues = [];
      const aliasTuples = aliases.map((item, index) => {
        const offset = index * 4;
        aliasValues.push(companyId, item.productId, "legacy_basic_master", item.externalCode);
        return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4})`;
      });
      await client.query(`INSERT INTO product_external_codes
        (company_id,product_id,source_system,external_code)
        VALUES ${aliasTuples.join(",")} ON CONFLICT DO NOTHING`, aliasValues);
      const selectedAliases = await client.query(`SELECT product_id,external_code FROM product_external_codes
        WHERE company_id=$1 AND lower(btrim(source_system))='legacy_basic_master'
          AND upper(btrim(external_code))=ANY($2::text[])`, [companyId, [...expectedAliases.keys()]]);
      const actualAliases = new Map(selectedAliases.rows.map(row => [
        text(row.external_code).toUpperCase(), Number(row.product_id),
      ]));
      for (const [externalCode, productId] of expectedAliases) {
        if (actualAliases.get(externalCode) !== productId) {
          throw new BasicMasterImportError("商品来源编码已绑定到其他商品，拒绝静默复用", "product_external_code_identity_conflict");
        }
      }
    }
  }
  return results;
}

async function removeValidationCustomerIfUnreferenced(client, companyId, actor) {
  const exactName = "【录入验证】非真实示例客户-20260721";
  const matches = await client.query(`SELECT id,customer_group_id,code FROM customers
    WHERE company_id=$1 AND name=$2 FOR UPDATE`, [companyId, exactName]);
  if (!matches.rowCount) return { found: 0, deleted: 0, skippedReferenced: 0 };
  let deleted = 0;
  let skippedReferenced = 0;
  for (const row of matches.rows) {
    const customerId = Number(row.id);
    const refs = await client.query(`SELECT
      (SELECT COUNT(*) FROM orders WHERE company_id=$1 AND (customer_id=$2 OR customer_group_id=$3))
      + (SELECT COUNT(*) FROM review_tasks WHERE company_id=$1 AND customer_id=$2)
      + (SELECT COUNT(*) FROM document_extraction_rows WHERE company_id=$1 AND (customer_id=$2 OR customer_group_id=$3))
      + (SELECT COUNT(*) FROM data_import_rows WHERE company_id=$1
          AND (customer_id=$2 OR imported_customer_id=$2 OR customer_group_id=$3)) AS count`, [
      companyId, customerId, Number(row.customer_group_id),
    ]);
    if (Number(refs.rows[0]?.count ?? 0) > 0) {
      skippedReferenced += 1;
      continue;
    }
    await client.query("DELETE FROM customer_tax_profiles WHERE customer_id=$1", [customerId]);
    await client.query("DELETE FROM customer_org_units WHERE company_id=$1 AND customer_id=$2", [companyId, customerId]);
    await client.query("DELETE FROM customers WHERE company_id=$1 AND id=$2 AND name=$3", [companyId, customerId, exactName]);
    await client.query(`DELETE FROM customer_groups g WHERE g.company_id=$1 AND g.id=$2
      AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.company_id=g.company_id AND c.customer_group_id=g.id)`, [
      companyId, Number(row.customer_group_id),
    ]);
    await client.query(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES ($1,$2,'离线基础资料迁移器','delete_validation_customer','customer',$3,$4)`, [
      companyId, actor.id, String(customerId), JSON.stringify({ exactNameMatched: true, businessReferences: 0, sourceCode: row.code }),
    ]);
    deleted += 1;
  }
  return { found: matches.rowCount, deleted, skippedReferenced };
}

async function selectByCode(client, table, codeColumn, companyId, code) {
  const allowed = new Set([
    "company_departments:code", "employees:employee_code", "product_categories:code", "product_brands:code",
    "suppliers:code", "warehouses:code", "customer_groups:code", "customers:code",
  ]);
  if (!allowed.has(`${table}:${codeColumn}`)) throw new BasicMasterImportError("内部代码查询目标无效", "unsafe_internal_table_reference");
  const result = await client.query(`SELECT * FROM ${table}
    WHERE company_id=$1 AND upper(btrim(${codeColumn}))=upper(btrim($2)) LIMIT 2`, [companyId, code]);
  if (result.rowCount > 1) throw new BasicMasterImportError(`${table} 编码唯一性异常`, "existing_code_not_unique");
  return result.rows[0] ?? null;
}

async function loadCodeMap(client, table, companyId) {
  if (!new Set(["product_categories", "product_brands"]).has(table)) {
    throw new BasicMasterImportError("内部代码表无效", "unsafe_internal_table_reference");
  }
  const result = await client.query(`SELECT id,code,name FROM ${table} WHERE company_id=$1 AND status='active'`, [companyId]);
  const mapped = new Map();
  for (const row of result.rows) {
    const code = String(row.code).trim().toUpperCase();
    if (!code || mapped.has(code)) {
      throw new BasicMasterImportError(`${table} 存在规范化重复或空编码`, "existing_code_map_not_unique");
    }
    mapped.set(code, { id: Number(row.id), name: row.name });
  }
  return mapped;
}

function assertCompatibleName(existing, proposed, label, code) {
  if (normalizeEntityName(existing) !== normalizeEntityName(proposed)) {
    throw new BasicMasterImportError(`${label}编码 ${code} 已存在但名称不一致，拒绝覆盖`, "existing_entity_name_conflict");
  }
}

function assertIncomingFieldsMatchExisting(incoming, existing, mappings, errorCode) {
  for (const [incomingField, existingField] of mappings) {
    const proposed = normalizeComparable(incoming?.[incomingField]);
    if (!proposed) continue;
    if (normalizeComparable(existing?.[existingField]) !== proposed) {
      throw new BasicMasterImportError("现有业务资料与来源非空字段不一致，拒绝静默覆盖或丢弃", errorCode);
    }
  }
}

function nullableNumericId(value) {
  return value === null || value === undefined || value === "" ? null : Number(value);
}

function entityResult(record, localEntityType, localEntityId, action) {
  return { recordId: record.recordId, localEntityType, localEntityId: String(localEntityId), action };
}

function skipResult(record) {
  return { recordId: record.recordId, localEntityType: record.entityType, localEntityId: null, action: "skip" };
}

function validTaxRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function addIssue(context, severity, code, message, location = {}) {
  context.issueCounts.set(code, (context.issueCounts.get(code) ?? 0) + 1);
  context.issueSeverityCounts[severity] += 1;
  if (context.issues.length >= ISSUE_PREVIEW_LIMIT) return;
  const safeLocation = {};
  for (const key of ["file", "sheet", "row", "module", "field", "count"]) {
    if (location[key] !== undefined && location[key] !== null && location[key] !== "") safeLocation[key] = location[key];
  }
  context.issues.push({ severity, code, message, ...safeLocation });
}

function prepareHeader(row) {
  const columns = [];
  const counts = new Map();
  const duplicates = [];
  const max = Math.max(0, Number(row.cellCount ?? 0));
  for (let index = 1; index <= max; index += 1) {
    const label = cellText(row.getCell(index).value);
    const normalized = normalizeHeader(label);
    if (normalized) {
      const count = (counts.get(normalized) ?? 0) + 1;
      counts.set(normalized, count);
      if (count > 1) duplicates.push(label);
    }
    columns.push({ index, label, normalized });
  }
  return { columns, duplicates };
}

function getCell(header, row, ...aliases) {
  return text(getCellValue(header, row, ...aliases));
}

function getCellValue(header, row, ...aliases) {
  const normalizedAliases = aliases.map(normalizeHeader).filter(Boolean);
  for (const alias of normalizedAliases) {
    const exact = header.columns.find(column => column.normalized === alias);
    if (exact) return scalarCellValue(row.getCell(exact.index).value);
  }
  for (const alias of normalizedAliases) {
    const partial = header.columns.find(column => column.normalized.startsWith(alias) || alias.startsWith(column.normalized));
    if (partial) return scalarCellValue(row.getCell(partial.index).value);
  }
  return "";
}

function stableRowHash(header, row) {
  const values = header.columns.map(column => {
    const value = scalarCellValue(row.getCell(column.index).value);
    if (SENSITIVE_HEADER.test(column.label)) {
      return value === "" ? "" : `sha256:${createHash("sha256").update(String(value), "utf8").digest("hex")}`;
    }
    return value;
  });
  return createHash("sha256").update(JSON.stringify(values), "utf8").digest("hex");
}

function scalarCellValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (typeof value === "object") {
    if (Array.isArray(value.richText)) return value.richText.map(part => text(part?.text)).join("");
    if (value.result !== undefined) return scalarCellValue(value.result);
    if (value.text !== undefined) return text(value.text);
    if (value.error !== undefined) return text(value.error);
  }
  return "";
}

function cellText(value) {
  return text(scalarCellValue(value));
}

function text(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeHeader(value) {
  return text(value).normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/[\s_\-—–·,，。:：;；()（）/\\\[\]【】=]+/g, "");
}

function rowHasMeaningfulCell(row) {
  let meaningful = false;
  row.eachCell({ includeEmpty: false }, cell => {
    if (text(scalarCellValue(cell.value))) meaningful = true;
  });
  return meaningful;
}

function countMeaningfulDataRows(worksheet) {
  let count = 0;
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    if (rowHasMeaningfulCell(worksheet.getRow(rowNumber))) count += 1;
  }
  return count;
}

function yesNo(value) {
  const normalized = text(value).toLocaleLowerCase("zh-CN");
  if (["是", "yes", "y", "true", "1"].includes(normalized)) return 1;
  return 0;
}

function normalizeWarehouseType(value) {
  const normalized = text(value);
  if (/发货/.test(normalized)) return "shipping";
  if (/退货/.test(normalized)) return "returns";
  if (/残次|临期|不良/.test(normalized)) return "defective";
  if (/备货/.test(normalized)) return "reserve";
  return "general";
}

function parseRate(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1 ? value / 100 : value;
  const source = text(value);
  if (!source) return null;
  const numeric = Number.parseFloat(source.replace("%", ""));
  if (!Number.isFinite(numeric)) return null;
  return source.includes("%") || numeric > 1 ? numeric / 100 : numeric;
}

function nonNegativeInteger(value) {
  const numeric = Number.parseInt(text(value), 10);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
}

function isPlaceholder(value) {
  return !text(value) || /^(\/|\\|-|--|无|暂无|不详|未知|null|n\/a)$/i.test(text(value));
}

function parentCodeFor(code, internalCodes, categories) {
  const segments = code.split(".");
  for (let length = segments.length - 1; length > 0; length -= 1) {
    const candidate = segments.slice(0, length).join(".");
    if (internalCodes.has(candidate) || categories.has(candidate)) return candidate;
  }
  return "";
}

function resolveExplicitParentCode(parentName, categories) {
  if (!text(parentName)) return "";
  const normalized = normalizeEntityName(parentName);
  const exactCodes = [...categories.keys()].filter(code => normalizeComparable(code) === normalizeComparable(parentName));
  if (exactCodes.length === 1) return exactCodes[0];
  const nameMatches = [...categories.entries()]
    .filter(([, category]) => normalizeEntityName(category.name) === normalized)
    .map(([code]) => code);
  if (nameMatches.length === 1) return nameMatches[0];
  if (nameMatches.length > 1 || exactCodes.length > 1) return `ambiguous:${normalized}`;
  return `unresolved:${normalized}`;
}

function topologicallyOrderCategories(categories) {
  const indegree = new Map();
  const children = new Map();
  for (const [code, category] of categories) {
    indegree.set(code, category.parentCode ? 1 : 0);
    if (category.parentCode) {
      const values = children.get(category.parentCode) ?? [];
      values.push(code);
      children.set(category.parentCode, values);
    }
  }
  const queue = [...indegree.entries()]
    .filter(([, value]) => value === 0)
    .map(([code]) => code)
    .sort((left, right) => left.localeCompare(right, "en"));
  const ordered = [];
  while (queue.length) {
    const code = queue.shift();
    ordered.push(categories.get(code));
    for (const child of (children.get(code) ?? []).sort((left, right) => left.localeCompare(right, "en"))) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) {
        queue.push(child);
        queue.sort((left, right) => left.localeCompare(right, "en"));
      }
    }
  }
  return {
    ordered,
    cycleCodes: [...indegree.entries()].filter(([, value]) => value > 0).map(([code]) => code),
  };
}

function resolveProductCategory(product, categories) {
  const segments = text(product.code).split(".").filter(Boolean);
  const ancestors = [];
  for (let length = segments.length - 1; length > 0; length -= 1) {
    ancestors.push(segments.slice(0, length).join("."));
  }
  const explicit = resolveReadyCategoryReference(product.explicitCategory, categories);
  for (let index = 0; index < ancestors.length; index += 1) {
    const candidate = ancestors[index];
    if (categories.has(candidate)) {
      return {
        code: candidate,
        mode: index === 0 ? "direct_parent" : "ancestor_fallback",
        fallback: index > 0,
        requestedCode: ancestors[0] ?? "",
        attemptedCodes: ancestors.slice(0, index + 1),
        selectedOrigin: categories.get(candidate)?.origin ?? "unknown",
        explicitStatus: explicit.status,
        explicitResolvedCode: explicit.code,
        explicitConflict: Boolean(explicit.code && explicit.code !== candidate),
      };
    }
  }
  if (categories.has(product.code)) {
    return {
      code: product.code,
      mode: "same_code_category",
      fallback: false,
      requestedCode: product.code,
      attemptedCodes: ancestors,
      selectedOrigin: categories.get(product.code)?.origin ?? "unknown",
      explicitStatus: explicit.status,
      explicitResolvedCode: explicit.code,
      explicitConflict: Boolean(explicit.code && explicit.code !== product.code),
    };
  }
  if (explicit.code) {
    return {
      code: explicit.code,
      mode: "explicit_category",
      fallback: false,
      requestedCode: explicit.code,
      attemptedCodes: ancestors,
      selectedOrigin: categories.get(explicit.code)?.origin ?? "unknown",
      explicitStatus: explicit.status,
      explicitResolvedCode: explicit.code,
      explicitConflict: false,
    };
  }
  return {
    code: "",
    mode: "unresolved",
    fallback: false,
    requestedCode: ancestors[0] ?? "",
    attemptedCodes: ancestors,
    selectedOrigin: null,
    explicitStatus: explicit.status,
    explicitResolvedCode: "",
    explicitConflict: false,
  };
}

function resolveReadyCategoryReference(reference, categories) {
  const value = text(reference);
  if (!value) return { code: "", status: "not_provided" };
  const codeMatches = [...categories.keys()].filter(code => normalizeComparable(code) === normalizeComparable(value));
  if (codeMatches.length === 1) return { code: codeMatches[0], status: "resolved_by_code" };
  if (codeMatches.length > 1) return { code: "", status: "ambiguous" };
  const nameMatches = [...categories.entries()]
    .filter(([, category]) => normalizeEntityName(category.name) === normalizeEntityName(value))
    .map(([code]) => code);
  if (nameMatches.length === 1) return { code: nameMatches[0], status: "resolved_by_name" };
  return { code: "", status: nameMatches.length > 1 ? "ambiguous" : "unresolved" };
}

function isObviousCustomerPlaceholder(row) {
  const normalized = normalizeEntityName(row.name);
  return /^(?:test|dummy|sample|n\/a|null|测试|测试客户|示例|示例客户|模板|占位|占位客户|无|暂无)$/.test(normalized);
}

function customerRowsCompatible(left, right) {
  const textFields = [
    "name", "contactName", "contactPhone", "invoiceAddress", "invoicePhone", "bankName", "bankAccount",
    "settlementMethod", "salesRegion", "salesDepartment", "salesperson",
  ];
  return textFields.every(field => {
    const leftValue = normalizeComparable(left[field]);
    const rightValue = normalizeComparable(right[field]);
    return !leftValue || !rightValue || leftValue === rightValue;
  });
}

function supplierComparisonFields() {
  return [
    "code", "name", "shortName", "rawTax", "taxNumber", "contactName", "contactPhone", "address", "bankName",
    "bankAccount", "purchasingDepartment", "purchaserName", "settlementMethod",
  ];
}

function warehouseComparisonFields() {
  return [
    "code", "name", "warehouseGroup", "warehouseType", "batchManaged", "shippingWarehouse", "returnsWarehouse",
    "allowNegativeStock", "allowOverShipment", "managerName", "address", "shippingPriority", "returnsPriority", "note",
  ];
}

function customerComparisonFields() {
  return [
    "code", "oldCode", "name", "rawTax", "contactName", "contactPhone", "invoiceAddress", "invoicePhone",
    "bankName", "bankAccount", "settlementMethod", "salesRegion", "salesDepartment", "salesperson",
  ];
}

function businessRowsExactlyEqual(left, right, fields) {
  return fields.every(field => normalizeComparable(left?.[field]) === normalizeComparable(right?.[field]));
}

function reclassifySkippedAsBlocked(items, predicate, stats, reason) {
  for (const item of items) {
    if (item.migrationStatus !== "skipped" || !predicate(item)) continue;
    item.migrationStatus = "blocked";
    item.reason = reason;
    delete item.mergeTargetCode;
    stats.skippedRows = Math.max(0, stats.skippedRows - 1);
    stats.blockedRows += 1;
  }
}

function supplierRowsCompatible(left, right) {
  return supplierComparisonFields().filter(field => field !== "code").every(field => {
    const leftValue = normalizeComparable(left?.[field]);
    const rightValue = normalizeComparable(right?.[field]);
    return !leftValue || !rightValue || leftValue === rightValue;
  });
}

function coalesceSupplierRows(target, addition) {
  for (const field of supplierComparisonFields().filter(field => !["code", "taxNumber"].includes(field))) {
    if (!text(target[field]) && text(addition[field])) target[field] = addition[field];
  }
  target.aliases = [...new Set([...(target.aliases ?? [target.code]), ...(addition.aliases ?? [addition.code])])];
  return target;
}

function coalesceCustomerRowsIfCompatible(rows) {
  if (!rows.length) return null;
  const result = { ...rows[0] };
  const fields = customerComparisonFields().filter(field => !["code", "oldCode", "rawTax"].includes(field));
  for (const row of rows.slice(1)) {
    if (!customerRowsCompatible(result, row)) return null;
    for (const field of fields) {
      if (!text(result[field]) && text(row[field])) result[field] = row[field];
    }
  }
  return result;
}

function normalizeComparable(value) {
  return text(value).normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase("zh-CN");
}

function shortHash(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 12).toUpperCase();
}

async function assertDirectory(directory) {
  try {
    await access(directory);
    const metadata = await stat(directory);
    if (!metadata.isDirectory()) throw new Error("not-directory");
  } catch {
    throw new BasicMasterImportError("基础资料包目录不存在或不可访问", "source_root_unavailable");
  }
}

async function listSourceFiles(root) {
  const results = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile() && !entry.name.startsWith("~$")) results.push(absolute);
    }
  }
  await walk(root);
  return results;
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

function parseCli(argv) {
  const options = { commit: false, confirmCompanyTax: "", actorUsername: "", reportPath: "", sourceRoot: "" };
  for (const argument of argv) {
    if (argument === "--commit") options.commit = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument.startsWith("--confirm-company-tax=")) options.confirmCompanyTax = argument.slice(argument.indexOf("=") + 1);
    else if (argument.startsWith("--actor-username=")) options.actorUsername = argument.slice(argument.indexOf("=") + 1);
    else if (argument.startsWith("--report=")) options.reportPath = argument.slice(argument.indexOf("=") + 1);
    else if (!argument.startsWith("--") && !options.sourceRoot) options.sourceRoot = argument;
    else throw new BasicMasterImportError(`无法识别的参数：${argument}`, "unknown_argument");
  }
  return options;
}

function usage() {
  return [
    "用法：",
    "  node scripts/import-basic-master-data.mjs <基础资料包目录> [--report=<报告.json>]",
    "  node scripts/import-basic-master-data.mjs <基础资料包目录> --commit --confirm-company-tax=<公司税号> --actor-username=<当前管理员用户名> [--report=<结果.json>]",
    "",
    "默认只执行 dry-run，不连接数据库、不修改源文件。",
    "正式提交从 DATABASE_URL、DATA_ENCRYPTION_KEY、LOCAL_STORAGE_PATH 读取本机服务配置。",
  ].join("\n");
}

async function main() {
  try {
    const options = parseCli(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    const result = options.commit
      ? await commitBasicMasterData(options.sourceRoot, options)
      : await analyzeBasicMasterData(options.sourceRoot, options);
    const serialized = `${JSON.stringify(result, null, 2)}\n`;
    if (options.reportPath) {
      const reportPath = path.resolve(options.reportPath);
      await mkdir(path.dirname(reportPath), { recursive: true });
      await writeFile(reportPath, serialized, { encoding: "utf8", flag: "w" });
      process.stdout.write(`${options.commit ? "正式迁移" : "Dry-run"}完成：${reportPath}\n`);
    } else {
      process.stdout.write(serialized);
    }
  } catch (error) {
    const code = error instanceof BasicMasterImportError ? error.code : "unexpected_error";
    const message = error instanceof BasicMasterImportError
      ? error.message
      : "离线迁移失败；未输出内部错误详情。";
    process.stderr.write(`${JSON.stringify({ status: "failed", code, message }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  await main();
}
