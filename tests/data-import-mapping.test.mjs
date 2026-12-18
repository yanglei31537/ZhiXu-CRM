import assert from "node:assert/strict";
import test from "node:test";

import {
  buildMappingAiInput,
  customerSuggestionBatches,
  departmentSuggestionBatches,
  MAPPING_AI_INPUT_LIMIT,
  normalizeImportRows,
} from "../lib/data-import-mapping.ts";
import {
  applyCustomerSuggestions,
  applyDepartmentSuggestions,
  customerCandidatesForResolution,
  departmentCandidatesForResolution,
  resolveImportOrganizations,
} from "../lib/data-import-organization.ts";

function normalizePaymentState(source) {
  const values = { 客户: "甲公司", 单号: "LEGACY-01", 日期: "2025-01-02", 商品: "零件", 数量: 1, 单价: 10, 金额: 10, 税率: 0.13, 付款: source };
  const workbook = { warnings: [], sheets: [{ name: "历史订单", headers: Object.keys(values), rows: [{ rowNumber: 2, values }] }] };
  const mapping = { schemaVersion: 1, targetType: "orders", sheets: [{ sheetName: "历史订单", confidence: 1, warnings: [], fields: {
    customerName: "客户", customerOrderNumber: "单号", orderDate: "日期", productName: "商品", quantity: "数量", unitPriceIncludingTax: "单价", amountIncludingTax: "金额", taxRate: "税率", paymentStatus: "付款",
  } }] };
  return normalizeImportRows("orders", workbook, mapping)[0];
}

test("negative payment labels are never classified as paid by a substring", () => {
  for (const source of ["unpaid", "UNPAID", "not paid", "not_paid", "not-paid", "not yet paid", "unsettled", "未付款", "未支付", "未回款", "未结清", "待收款"]) {
    const row = normalizePaymentState(source);
    assert.equal(row.normalized.paymentStatus, "unpaid", source);
    assert.equal(row.raw.付款, source);
    assert.equal(row.blocked, false, source);
  }
});

test("complete and partial payment labels use explicit normalized aliases", () => {
  for (const source of ["paid", " PAID ", "fully_paid", "paid in full", "settled", "已付款", "已支付", "已回款", "结清", "已结清"]) {
    assert.equal(normalizePaymentState(source).normalized.paymentStatus, "paid", source);
  }
  for (const source of ["partial", "PARTIALLY PAID", "partially_paid", "part-paid", "部分付款", "已部分回款", "部分已付款", "部分已收款"]) {
    assert.equal(normalizePaymentState(source).normalized.paymentStatus, "partial", source);
  }
});

test("ambiguous payment text keeps its source and requires review instead of inventing payment facts", () => {
  for (const source of ["prepaid", "paid?", "not partially paid", "客户说已付款", "未结清，部分已付", "not settled"]) {
    const row = normalizePaymentState(source);
    assert.equal(row.normalized.paymentStatus, "unpaid", source);
    assert.equal(row.raw.付款, source);
    assert.equal(row.blocked, true, source);
    assert.match(row.warnings.join("；"), /付款状态无法识别.*不代表已核实未收款/);
  }
  assert.equal(normalizePaymentState(null).normalized.paymentStatus, "unpaid");
});

test("AI mapping input stays bounded for many wide sheets while preserving exact source headers", () => {
  const sheets = Array.from({ length: 30 }, (_, sheetIndex) => {
    const headers = Array.from({ length: 100 }, (_, headerIndex) => `供应商${sheetIndex}超长字段${headerIndex}-${"说明".repeat(60)}`);
    return {
      name: `工作表-${sheetIndex}`,
      headers,
      rows: [{ rowNumber: 2, values: Object.fromEntries(headers.map(header => [header, "敏感样例1234567890".repeat(8)])) }],
    };
  });
  const { input, coverage } = buildMappingAiInput("orders", { warnings: [], sheets });
  assert.ok(JSON.stringify(input).length <= MAPPING_AI_INPUT_LIMIT);
  assert.equal(coverage.length, 30);
  assert.ok(input.sheets.length > 0 && input.sheets.length <= 20);
  for (const sheet of input.sheets) {
    const source = sheets.find(item => item.name === sheet.sheetName);
    assert.ok(source);
    assert.ok(sheet.headers.every(header => source.headers.includes(header)));
  }
  assert.ok(coverage.some(item => !item.included || item.includedHeaders < item.totalHeaders));
});

test("enhanced AI customer and department work is split into complete bounded batches", () => {
  const customerInputs = Array.from({ length: 101 }, (_, index) => ({
    key: `customer-source-${index}`,
    source: { groupName: `集团${index}`, customerName: `来源客户${index}`, taxNumber: "" },
    candidates: [{ key: `candidate-${index}`, groupName: `集团${index}`, customerName: `候选客户${index}`, taxNumber: `TAX${index}`, departmentPaths: ["事业部 / 演示组"] }],
  }));
  const customerBatches = customerSuggestionBatches(customerInputs);
  assert.deepEqual(customerBatches.map(batch => batch.length), [30, 30, 30, 11]);
  assert.deepEqual(customerBatches.flat().map(item => item.key), customerInputs.map(item => item.key));
  assert.ok(customerBatches.every(batch => JSON.stringify({ rows: batch }).length <= 75_100));

  const departmentInputs = Array.from({ length: 201 }, (_, index) => ({
    key: `department-source-${index}`,
    groupName: "集团",
    customerName: "采购主体",
    sourceDepartment: `事业部 / 采购${index}部`,
    candidatePaths: ["事业部 / 演示组"],
    businessContext: [`商品${index}`],
  }));
  const departmentBatches = departmentSuggestionBatches(departmentInputs);
  assert.deepEqual(departmentBatches.map(batch => batch.length), [30, 30, 30, 30, 30, 30, 21]);
  assert.deepEqual(departmentBatches.flat().map(item => item.key), departmentInputs.map(item => item.key));
  assert.ok(departmentBatches.every(batch => JSON.stringify({ rows: batch }).length <= 75_100));
});

test("order migration carries merged-cell ownership, separates departments and skips totals", () => {
  const workbook = { warnings: [], sheets: [{
    name: "历史订单",
    headers: ["公司", "税号", "部门", "单号", "日期", "品名", "数量", "单价", "金额"],
    rows: [
      { rowNumber: 2, values: { 公司: "甲公司", 税号: "TEST00000000000901", 部门: "样例D部 / 演示组", 单号: "PO-1", 日期: "2025/01/02", 品名: "零件A", 数量: 2, 单价: 10, 金额: 20 } },
      { rowNumber: 3, values: { 公司: null, 税号: null, 部门: "B事业部 / 演示组", 单号: "PO-2", 日期: null, 品名: "零件B", 数量: 1, 单价: 30, 金额: 30 } },
      { rowNumber: 4, values: { 公司: null, 税号: null, 部门: null, 单号: null, 日期: null, 品名: "合计", 数量: null, 单价: null, 金额: 50 } },
    ],
  }] };
  const mapping = { schemaVersion: 1, targetType: "orders", sheets: [{
    sheetName: "历史订单", confidence: 0.96, warnings: [], fields: {
      groupName: null, customerName: "公司", taxNumber: "税号", departmentPath: "部门", customerOrderNumber: "单号", orderDate: "日期",
      productCode: null, productName: "品名", specification: null, quantity: "数量", unit: null,
      unitPriceIncludingTax: "单价", amountIncludingTax: "金额", taxRate: null, orderStatus: null, invoiceStatus: null, paymentStatus: null, rowType: null,
    },
  }] };
  const rows = normalizeImportRows("orders", workbook, mapping);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].normalized.customerName, "甲公司");
  assert.equal(rows[1].normalized.taxNumber, "TEST00000000000901");
  assert.equal(rows[1].normalized.departmentPath, "B事业部 / 演示组");
  assert.equal(rows[1].normalized.orderDate, "");
  assert.equal(rows[1].blocked, true);
  assert.match(rows[1].warnings.join("；"), /订单日期缺失/);
  assert.equal(rows[2].skipped, true);
  assert.equal(rows[2].normalized.rowType, "subtotal");
});

test("order dates carry only inside one order and summary rows never pollute carry state", () => {
  const workbook = { warnings: [], sheets: [{
    name: "历史订单",
    headers: ["公司", "单号", "日期", "品名", "数量", "单价", "金额", "行类型"],
    rows: [
      { rowNumber: 2, values: { 公司: "甲公司", 单号: "PO-A", 日期: "2025-01-02", 品名: "零件A", 数量: 1, 单价: 10, 金额: 10, 行类型: "明细" } },
      { rowNumber: 3, values: { 公司: null, 单号: null, 日期: null, 品名: "零件B", 数量: 1, 单价: 10, 金额: 10, 行类型: "明细" } },
      { rowNumber: 4, values: { 公司: null, 单号: "PO-SUM", 日期: "2099-12-31", 品名: "小计", 数量: null, 单价: null, 金额: 20, 行类型: "小计" } },
      { rowNumber: 5, values: { 公司: null, 单号: "PO-A", 日期: null, 品名: "零件C", 数量: 1, 单价: 10, 金额: 10, 行类型: "明细" } },
      { rowNumber: 6, values: { 公司: null, 单号: "PO-B", 日期: null, 品名: "零件D", 数量: 1, 单价: 10, 金额: 10, 行类型: "明细" } },
    ],
  }] };
  const mapping = { schemaVersion: 1, targetType: "orders", sheets: [{
    sheetName: "历史订单", confidence: 1, warnings: [], fields: {
      groupName: null, customerName: "公司", taxNumber: null, departmentPath: null, customerOrderNumber: "单号", orderDate: "日期",
      productCode: null, productName: "品名", specification: null, quantity: "数量", unit: null,
      unitPriceIncludingTax: "单价", amountIncludingTax: "金额", taxRate: null, orderStatus: null, invoiceStatus: null,
      paymentStatus: null, rowType: "行类型",
    },
  }] };

  const rows = normalizeImportRows("orders", workbook, mapping);
  assert.equal(rows[1].normalized.customerOrderNumber, "PO-A");
  assert.equal(rows[1].normalized.orderDate, "2025-01-02");
  assert.equal(rows[2].skipped, true);
  assert.equal(rows[3].normalized.orderDate, "", "a summary row must end order-number and order-date carry state");
  assert.match(rows[3].warnings.join("；"), /订单日期缺失/);
  assert.equal(rows[4].normalized.orderDate, "", "a new order number must not inherit the previous order date");
  assert.match(rows[4].warnings.join("；"), /订单日期缺失/);
});

test("an omitted customer group remains empty source data while organization resolution may use customer name", () => {
  const workbook = { warnings: [], sheets: [{
    name: "客户", headers: ["客户名称", "税号", "客户集团"], rows: [
      { rowNumber: 2, values: { 客户名称: "甲公司", 税号: "TEST00000000000901", 客户集团: "" } },
      { rowNumber: 3, values: { 客户名称: "甲公司", 税号: "TEST00000000000901", 客户集团: "甲集团" } },
    ],
  }] };
  const mapping = { schemaVersion: 1, targetType: "customers", sheets: [{
    sheetName: "客户", confidence: 1, warnings: [], fields: {
      groupName: "客户集团", customerName: "客户名称", taxNumber: "税号", contactName: null, contactPhone: null,
      invoiceAddress: null, invoicePhone: null, bankName: null, bankAccount: null, departmentPath: null,
    },
  }] };
  const rows = normalizeImportRows("customers", workbook, mapping);
  assert.equal(rows[0].normalized.groupName, "");
  assert.equal(rows[1].normalized.groupName, "甲集团");
  const resolved = resolveImportOrganizations("customers", [rows[0]], { groups: [], customers: [], units: [] });
  assert.equal(resolved[0].proposed.groupName, "甲公司");
});

test("department resolution is scoped to the purchasing entity and never crosses same-name departments", () => {
  const baseRow = (rowNumber, customerName, taxNumber, departmentPath) => ({
    sheetName: "订单", rowNumber, rowKey: `订单:${rowNumber}`, raw: {}, confidence: 0.9, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: customerName, customerName, taxNumber, departmentPath, customerOrderNumber: `PO-${rowNumber}`, orderDate: "2025-01-01",
      productCode: "", productName: "商品", specification: "", quantity: 1, unit: "件", unitPriceIncludingTax: 10,
      amountIncludingTax: 10, taxRate: 0.13, orderStatus: "stored", invoiceStatus: "pending", paymentStatus: "unpaid", rowType: "detail",
    },
  });
  const context = {
    groups: [{ id: 1, name: "甲集团" }, { id: 2, name: "乙集团" }],
    customers: [
      { id: 11, customer_group_id: 1, name: "甲公司", tax_number: "TEST00000000000901", group_name: "甲集团" },
      { id: 22, customer_group_id: 2, name: "乙公司", tax_number: "TESTPUBLIC00000003", group_name: "乙集团" },
    ],
    units: [
      { id: 101, parent_id: null, name: "演示组", customer_id: 11, customer_group_id: 1, path: "演示组" },
      { id: 202, parent_id: null, name: "演示组", customer_id: 22, customer_group_id: 2, path: "演示组" },
    ],
  };
  const resolved = resolveImportOrganizations("orders", [
    baseRow(2, "甲公司", "TEST00000000000901", "演示组"),
    baseRow(3, "乙公司", "TESTPUBLIC00000003", "演示组"),
    baseRow(4, "甲公司", "TEST00000000000901", "新项目部"),
  ], context);
  assert.equal(resolved[0].customerId, 11);
  assert.equal(resolved[0].orgUnitId, 101);
  assert.equal(resolved[1].customerId, 22);
  assert.equal(resolved[1].orgUnitId, 202);
  assert.equal(resolved[2].proposed.action, "create_department");
  assert.equal(resolved[2].orgUnitId, null);
});

test("customer migration stages one new entity with multiple department rows for confirmation", () => {
  const rows = ["A部门", "B部门"].map((departmentPath, index) => ({
    sheetName: "客户", rowNumber: index + 2, rowKey: `客户:${index + 2}`, raw: {}, confidence: 0.95, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: "新集团", customerName: "新采购主体", taxNumber: "TESTPUBLIC00000007", contactName: "", contactPhone: "",
      invoiceAddress: "", invoicePhone: "", bankName: "", bankAccount: "", departmentPath,
    },
  }));
  const resolved = resolveImportOrganizations("customers", rows, { groups: [], customers: [], units: [] });
  assert.deepEqual(resolved.map(row => row.status), ["ready", "ready"]);
  assert.deepEqual(resolved.map(row => row.proposed.action), ["create_customer", "create_customer"]);
  assert.deepEqual(resolved.map(row => row.proposed.departmentPath), ["A部门", "B部门"]);
});

test("existing customer migration clearly preserves the current profile while allowing department import", () => {
  const row = {
    sheetName: "客户", rowNumber: 2, rowKey: "客户:2", raw: {}, confidence: 1, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: "甲集团", customerName: "甲公司", taxNumber: "TEST00000000000901", contactName: "来源联系人", contactPhone: "13900000013",
      invoiceAddress: "来源地址", invoicePhone: "051200000000", bankName: "来源银行", bankAccount: "6222000000000000", departmentPath: "新部门",
    },
  };
  const [resolved] = resolveImportOrganizations("customers", [row], {
    groups: [{ id: 1, name: "甲集团" }],
    customers: [{ id: 11, customer_group_id: 1, name: "甲公司", tax_number: "TEST00000000000901", group_name: "甲集团" }],
    units: [],
  });
  assert.equal(resolved.status, "ready");
  assert.equal(resolved.proposed.action, "create_department");
  assert.match(resolved.warnings.join("；"), /不会覆盖现有联系人、开票或银行资料/);
});

test("enhanced AI mapping receives bounded real business samples", () => {
  const sensitiveValues = {
    客户名称: "虚构演示科技有限公司",
    联系人: "张三",
    联系电话: "13900000010",
    开票地址: "江苏省示例市秘密路八十八号",
    产品名称: "内部专用精密控制器X9",
    税号: "TEST00000000000901",
  };
  const { input } = buildMappingAiInput("customers", {
    warnings: [],
    sheets: [{
      name: "客户资料",
      headers: Object.keys(sensitiveValues),
      rows: Array.from({ length: 25 }, (_, index) => ({ rowNumber: index + 2, values: { ...sensitiveValues, 客户名称: `${sensitiveValues.客户名称}${index}` } })),
    }],
  });
  const serialized = JSON.stringify(input);
  for (const [key, value] of Object.entries(sensitiveValues)) {
    if (key === "客户名称") continue;
    assert.equal(serialized.includes(value), true, `AI 输入缺少真实业务样例 ${value}`);
  }
  assert.equal(input.sheets[0].samples.length, 20);
  assert.equal(serialized.includes(`${sensitiveValues.客户名称}19`), true);
  assert.equal(serialized.includes(`${sensitiveValues.客户名称}20`), false);
  assert.ok(serialized.length <= MAPPING_AI_INPUT_LIMIT);
});

test("missing or invalid tax rates use 13 percent only for blocked preview and order number is required", () => {
  const headers = ["公司", "税号", "单号", "日期", "品名", "数量", "单价", "金额", "税率"];
  const base = { 公司: "甲公司", 税号: "TEST00000000000901", 日期: "2025-01-02", 品名: "零件", 数量: 1, 单价: 100, 金额: 100 };
  const workbook = { warnings: [], sheets: [{
    name: "订单", headers, rows: [
      { rowNumber: 2, values: { ...base, 单号: "PO-1", 税率: null } },
      { rowNumber: 3, values: { ...base, 单号: "PO-2", 税率: "不是税率" } },
      { rowNumber: 4, values: { ...base, 单号: "PO-3", 税率: "130%" } },
      { rowNumber: 5, values: { ...base, 单号: "PO-4", 税率: "13%" } },
    ],
  }] };
  const mapping = { schemaVersion: 1, targetType: "orders", sheets: [{
    sheetName: "订单", confidence: 1, warnings: [], fields: {
      groupName: null, customerName: "公司", taxNumber: "税号", departmentPath: null, customerOrderNumber: "单号", orderDate: "日期",
      productCode: null, productName: "品名", specification: null, quantity: "数量", unit: null,
      unitPriceIncludingTax: "单价", amountIncludingTax: "金额", taxRate: "税率", orderStatus: null, invoiceStatus: null, paymentStatus: null, rowType: null,
    },
  }] };
  const rows = normalizeImportRows("orders", workbook, mapping);
  assert.deepEqual(rows.slice(0, 3).map(row => row.normalized.taxRate), [0.13, 0.13, 0.13]);
  assert.ok(rows.slice(0, 3).every(row => row.blocked));
  assert.match(rows[0].warnings.join("；"), /税率缺失/);
  assert.match(rows[1].warnings.join("；"), /税率格式无效/);
  assert.match(rows[2].warnings.join("；"), /税率格式无效/);
  assert.equal(rows[3].blocked, false);
  assert.equal(rows[3].normalized.taxRate, 0.13);
  const [missingOrderNumber] = normalizeImportRows("orders", {
    warnings: [], sheets: [{ name: "订单", headers, rows: [{ rowNumber: 2, values: { ...base, 单号: "", 税率: "13%" } }] }],
  }, mapping);
  assert.equal(missingOrderNumber.blocked, true);
  assert.match(missingOrderNumber.warnings.join("；"), /订单号.*不能为空/);
});

test("a non-empty malformed tax number never falls back to a same-name customer", () => {
  const row = {
    sheetName: "订单", rowNumber: 2, rowKey: "订单:2", raw: {}, confidence: 1, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: "甲集团", customerName: "甲公司", taxNumber: "BAD#TAX", departmentPath: "演示组", customerOrderNumber: "PO-1",
      orderDate: "2025-01-01", productCode: "", productName: "零件", specification: "", quantity: 1, unit: "件",
      unitPriceIncludingTax: 10, amountIncludingTax: 10, taxRate: 0.13, orderStatus: "stored", invoiceStatus: "pending",
      paymentStatus: "unpaid", rowType: "detail",
    },
  };
  const context = {
    groups: [{ id: 7, name: "甲集团" }],
    customers: [{ id: 987654321, customer_group_id: 7, name: "甲公司", tax_number: "TEST00000000000901", group_name: "甲集团" }],
    units: [{ id: 123456789, parent_id: null, name: "演示组", customer_id: 987654321, customer_group_id: 7, path: "演示组" }],
  };
  const [resolution] = resolveImportOrganizations("orders", [row], context);
  assert.equal(resolution.status, "blocked");
  assert.equal(resolution.customerId, null);
  assert.equal(resolution.proposed.action, "blocked");
  assert.match(resolution.warnings.join("；"), /税号格式无效.*不会按同名/);
});

test("enhanced AI can match a taxless customer alias through opaque company-scoped candidates", () => {
  const makeRow = (taxNumber = "") => ({
    sheetName: "订单", rowNumber: 2, rowKey: "订单:2", raw: { 客户: "绝密科技" }, confidence: 0.97, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: "绝密集团", customerName: "绝密科技", taxNumber, departmentPath: "采购中心", customerOrderNumber: "PO-2",
      orderDate: "2025-01-02", productCode: "X1", productName: "精密零件", specification: "A", quantity: 1, unit: "件",
      unitPriceIncludingTax: 10, amountIncludingTax: 10, taxRate: 0.13, orderStatus: "stored", invoiceStatus: "pending",
      paymentStatus: "unpaid", rowType: "detail",
    },
  });
  const context = {
    groups: [{ id: 7, name: "绝密集团" }, { id: 8, name: "其他集团" }],
    customers: [
      { id: 987654321, customer_group_id: 7, name: "绝密科技有限公司", tax_number: "TEST00000000000901", group_name: "绝密集团" },
      { id: 222222222, customer_group_id: 8, name: "其他公司", tax_number: "TESTPUBLIC00000003", group_name: "其他集团" },
    ],
    units: [{ id: 123456789, parent_id: null, name: "采购中心", customer_id: 987654321, customer_group_id: 7, path: "采购中心" }],
  };
  const initial = resolveImportOrganizations("orders", [makeRow()], context);
  assert.equal(initial[0].status, "blocked");
  const [input] = customerCandidatesForResolution(initial, context);
  assert.match(input.key, /^customer_source_[a-f0-9]{32}$/);
  assert.equal(input.source.customerName, "绝密科技");
  const candidate = input.candidates.find(item => item.customerName === "绝密科技有限公司");
  assert.ok(candidate);
  assert.match(candidate.key, /^customer_candidate_[a-f0-9]{32}$/);
  assert.equal(JSON.stringify(input).includes("987654321"), false);

  applyCustomerSuggestions(initial, context, [{ key: input.key, matchedCustomerKey: candidate.key, confidence: 0.94, reason: "简称与集团一致" }]);
  const resolved = resolveImportOrganizations("orders", initial.map(item => item.row), context);
  assert.equal(resolved[0].status, "ready");
  assert.equal(resolved[0].customerId, 987654321);
  assert.equal(resolved[0].row.normalized.taxNumber, "TEST00000000000901");
  assert.match(resolved[0].warnings.join("；"), /AI 已自动匹配采购主体/);

  const invalid = resolveImportOrganizations("orders", [makeRow()], context);
  applyCustomerSuggestions(invalid, context, [{ key: input.key, matchedCustomerKey: "customer_candidate_not_allowed", confidence: 1, reason: "越权" }]);
  assert.equal(invalid[0].row.normalized.taxNumber, "");
  assert.equal(customerCandidatesForResolution(resolveImportOrganizations("orders", [makeRow("TESTPUBLIC00000007")], context), context).length, 0);
});

test("same-company opaque keys cannot be replayed across source rows and non-empty tax is never overwritten", () => {
  const makeRow = (rowNumber, groupName, customerName, taxNumber = "") => ({
    sheetName: "订单", rowNumber, rowKey: `订单:${rowNumber}`, raw: {}, confidence: 1, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName, customerName, taxNumber, departmentPath: "演示组", customerOrderNumber: `PO-${rowNumber}`,
      orderDate: "2025-01-01", productCode: "", productName: "零件", specification: "", quantity: 1, unit: "件",
      unitPriceIncludingTax: 10, amountIncludingTax: 10, taxRate: 0.13, orderStatus: "stored", invoiceStatus: "pending",
      paymentStatus: "unpaid", rowType: "detail",
    },
  });
  const customers = [
    { id: 1, customer_group_id: 1, name: "甲星科技有限公司", tax_number: "TESTPUBLIC00000008", group_name: "甲星集团" },
    { id: 2, customer_group_id: 2, name: "乙辰实业有限公司", tax_number: "TESTPUBLIC00000009", group_name: "乙辰集团" },
    ...Array.from({ length: 39 }, (_, index) => ({
      id: index + 3, customer_group_id: index + 3, name: `无关企业${index}`, tax_number: `91320583067695${String(index).padStart(4, "0")}`, group_name: `无关集团${index}`,
    })),
  ];
  const context = { groups: [], customers, units: [] };
  const rows = [makeRow(2, "甲星集团", "甲星科技"), makeRow(3, "乙辰集团", "乙辰实业")];
  const resolutions = resolveImportOrganizations("orders", rows, context);
  const inputs = customerCandidatesForResolution(resolutions, context);
  const alpha = inputs.find(input => input.source.customerName === "甲星科技");
  const beta = inputs.find(input => input.source.customerName === "乙辰实业");
  assert.ok(alpha && beta);
  const betaKey = beta.candidates.find(candidate => candidate.customerName === "乙辰实业有限公司")?.key;
  assert.ok(betaKey);
  applyCustomerSuggestions(resolutions, context, [{ key: alpha.key, matchedCustomerKey: betaKey, confidence: 1, reason: "重放其他来源行候选" }]);
  assert.equal(resolutions[0].row.normalized.customerName, "甲星科技");
  assert.equal(resolutions[0].row.normalized.taxNumber, "");
  assert.match(resolutions[0].row.warnings.join("；"), /不在当前公司候选范围内/);

  const alphaKey = alpha.candidates.find(candidate => candidate.customerName === "甲星科技有限公司")?.key;
  assert.ok(alphaKey);
  for (const taxNumber of ["TESTPUBLIC00000010", "BAD#TAX"]) {
    const protectedResolution = resolveImportOrganizations("orders", [makeRow(4, "甲星集团", "甲星科技", taxNumber)], context);
    assert.equal(customerCandidatesForResolution(protectedResolution, context).length, 0);
    applyCustomerSuggestions(protectedResolution, context, [{ key: alpha.key, matchedCustomerKey: alphaKey, confidence: 1, reason: "尝试覆盖税号" }]);
    assert.equal(protectedResolution[0].row.normalized.customerName, "甲星科技");
    assert.equal(protectedResolution[0].row.normalized.taxNumber, taxNumber);
  }
});

test("enhanced department AI sees business context, keeps opaque keys and only auto-normalizes at high confidence", () => {
  const makeRow = () => ({
    sheetName: "订单", rowNumber: 2, rowKey: "订单:2", raw: {}, confidence: 1, warnings: [], blocked: false, skipped: false,
    normalized: {
      groupName: "绝密集团", customerName: "绝密采购公司", taxNumber: "TEST00000000000901", departmentPath: "华东事业部 / 采购一部",
      customerOrderNumber: "PO-1", orderDate: "2025-01-01", productCode: "", productName: "零件", specification: "", quantity: 1,
      unit: "件", unitPriceIncludingTax: 10, amountIncludingTax: 10, taxRate: 0.13, orderStatus: "stored", invoiceStatus: "pending",
      paymentStatus: "unpaid", rowType: "detail",
    },
  });
  const context = {
    groups: [{ id: 7, name: "绝密集团" }],
    customers: [{ id: 987654321, customer_group_id: 7, name: "绝密采购公司", tax_number: "TEST00000000000901", group_name: "绝密集团" }],
    units: [{ id: 123456789, parent_id: null, name: "采购中心", customer_id: 987654321, customer_group_id: 7, path: "采购中心" }],
  };

  const first = resolveImportOrganizations("orders", [makeRow()], context);
  const [candidate] = departmentCandidatesForResolution(first, context);
  const serialized = JSON.stringify(candidate);
  assert.match(candidate.key, /^dept_[a-f0-9]{32}$/);
  assert.equal(candidate.customerName, "绝密采购公司");
  assert.equal(candidate.groupName, "绝密集团");
  assert.deepEqual(candidate.businessContext, ["零件"]);
  assert.equal(serialized.includes("绝密采购公司"), true);
  assert.equal(serialized.includes("TEST00000000000901"), false);
  assert.equal(serialized.includes("987654321"), false);
  assert.equal(serialized.includes("123456789"), false);

  applyDepartmentSuggestions(first, context, [{
    key: candidate.key, matchedPath: null, normalizedPath: "华东事业部 / 采购一部 / 管理层", confidence: 0.99, reason: "模型猜测",
  }]);
  assert.equal(first[0].proposed.departmentPath, "华东事业部 / 采购一部 / 管理层");
  assert.equal(first[0].proposed.action, "create_department");
  assert.equal(first[0].orgUnitId, null);
  assert.match(first[0].warnings.join("；"), /AI 已自动规范部门路径/);

  const second = resolveImportOrganizations("orders", [makeRow()], context);
  const [secondCandidate] = departmentCandidatesForResolution(second, context);
  applyDepartmentSuggestions(second, context, [{
    key: secondCandidate.key, matchedPath: "采购中心", normalizedPath: "华东事业部 / 采购一部", confidence: 0.79, reason: "不确定",
  }]);
  assert.equal(second[0].orgUnitId, null);
  assert.equal(second[0].proposed.departmentPath, "华东事业部 / 采购一部");
  assert.match(second[0].warnings.join("；"), /置信度不足.*未修改/);

  for (const [normalizedPath, confidence] of [
    ["完全无关财务部", 0.899],
    ["华东事业部 / 一 / 二 / 三 / 四 / 五 / 六 / 七 / 八", 0.99],
    [`华东事业部 / 采购一部\u0001`, 0.99],
  ]) {
    const bounded = resolveImportOrganizations("orders", [makeRow()], context);
    const [boundedCandidate] = departmentCandidatesForResolution(bounded, context);
    applyDepartmentSuggestions(bounded, context, [{ key: boundedCandidate.key, matchedPath: null, normalizedPath, confidence, reason: "边界测试" }]);
    assert.equal(bounded[0].proposed.departmentPath, "华东事业部 / 采购一部");
    assert.equal(bounded[0].orgUnitId, null);
  }
});
