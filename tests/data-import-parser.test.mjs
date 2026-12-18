import assert from "node:assert/strict";
import test from "node:test";

import ExcelJS from "exceljs";
import JSZip from "jszip";

import {
  DATA_IMPORT_MAX_BYTES,
  DATA_IMPORT_MAX_CELL_TEXT,
  DATA_IMPORT_MAX_COLUMNS,
  DATA_IMPORT_MAX_ROWS,
  DATA_IMPORT_MAX_SHEET_ROWS,
  DataImportParserError,
  parseDataImportFile,
} from "../lib/data-import-parser.ts";
import {
  DATA_IMPORT_AI_MAPPING_INPUT_CHAR_LIMIT,
  DATA_IMPORT_MAX_MULTIPART_BYTES,
} from "../lib/data-import-limits.js";

const encode = value => new TextEncoder().encode(value);
const textFile = (name, type, value) => ({ name, type, buffer: encode(value) });

test("CSV parser handles UTF-8 BOM, quotes, commas, CRLF and physical row numbers", async () => {
  const result = await parseDataImportFile(textFile(
    "history.csv",
    "text/csv;charset=utf-8",
    '\uFEFF客户名称,备注\r\n"甲,乙","第一行\r\n第二行"\r\n丙,\r\n',
  ));

  assert.deepEqual(result.warnings, []);
  assert.equal(result.sheets.length, 1);
  assert.equal(result.sheets[0].name, "history");
  assert.deepEqual(result.sheets[0].headers, ["客户名称", "备注"]);
  assert.deepEqual(result.sheets[0].rows, [
    { rowNumber: 2, values: { 客户名称: "甲,乙", 备注: "第一行\n第二行" } },
    { rowNumber: 4, values: { 客户名称: "丙", 备注: null } },
  ]);
});

test("CSV parser auto-detects semicolon and tab delimiters used by different providers", async () => {
  const semicolon = await parseDataImportFile(textFile("provider-a.csv", "text/csv", "客户;部门;金额\n甲公司;研发部;12.5\n"));
  assert.deepEqual(semicolon.sheets[0].rows[0].values, { 客户: "甲公司", 部门: "研发部", 金额: "12.5" });
  assert.ok(semicolon.warnings.some(warning => /分号/.test(warning)));

  const tab = await parseDataImportFile(textFile("provider-b.csv", "text/csv", "客户\t部门\t金额\n乙公司\t生产部\t20\n"));
  assert.deepEqual(tab.sheets[0].rows[0].values, { 客户: "乙公司", 部门: "生产部", 金额: "20" });
  assert.ok(tab.warnings.some(warning => /制表符/.test(warning)));
});

test("JSON parser accepts object arrays and multi-sheet payloads while preserving scalar types", async () => {
  const simple = await parseDataImportFile(textFile("customers.json", "application/json", JSON.stringify([
    { name: "甲公司", active: true, count: 3, note: null },
  ])));
  assert.deepEqual(simple.sheets[0], {
    name: "customers",
    headers: ["name", "active", "count", "note"],
    rows: [{ rowNumber: 1, values: { name: "甲公司", active: true, count: 3, note: null } }],
  });

  const multi = await parseDataImportFile(textFile("migration.json", "application/json", JSON.stringify({ sheets: [
    { name: "客户", rows: [{ code: "C1", name: "甲" }] },
    { name: "订单", headers: ["number", "amount"], rows: [{ number: "O1", amount: 12.5 }] },
  ] })));
  assert.deepEqual(multi.sheets.map(sheet => sheet.name), ["客户", "订单"]);
  assert.equal(multi.sheets[1].rows[0].values.amount, 12.5);
});

test("JSON prototype-pollution keys are filtered and nested cells are rejected", async () => {
  const source = '{"sheets":[{"name":"safe","rows":[{"name":"A","__proto__":"x","constructor":"y","prototype":"z","active":true}]}]}';
  const result = await parseDataImportFile(textFile("safe.json", "application/json", source));
  const sheet = result.sheets[0];
  assert.deepEqual(sheet.headers, ["name", "active"]);
  assert.equal(Object.getPrototypeOf(sheet.rows[0].values), Object.prototype);
  assert.equal(Object.hasOwn(sheet.rows[0].values, "__proto__"), false);
  assert.ok(result.warnings.some(warning => /危险列名/.test(warning)));

  await assert.rejects(
    parseDataImportFile(textFile("nested.json", "application/json", '[{"name":"A","nested":{"x":1}}]')),
    error => error instanceof DataImportParserError && error.code === "nested_json_value_not_allowed",
  );
});

test("XLSX parser reads multiple sheets and only uses cached formula results", async () => {
  const workbook = new ExcelJS.Workbook();
  const orders = workbook.addWorksheet("订单");
  orders.addRow(["订单号", "含税金额", "未缓存公式"]);
  orders.getCell("A2").value = "O-1";
  orders.getCell("B2").value = { formula: "1+1", result: 2 };
  orders.getCell("C2").value = { formula: "2+2" };
  const customers = workbook.addWorksheet("客户");
  customers.addRow(["名称", "正常"]);
  customers.addRow(["甲公司", true]);

  const buffer = await workbook.xlsx.writeBuffer();
  const result = await parseDataImportFile({
    name: "migration.xlsx",
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: new Uint8Array(buffer),
  });

  assert.deepEqual(result.sheets.map(sheet => sheet.name), ["订单", "客户"]);
  assert.equal(result.excelDateSystem, "1900");
  assert.deepEqual(result.sheets[0].rows[0], {
    rowNumber: 2,
    values: { 订单号: "O-1", 含税金额: 2, 未缓存公式: null },
  });
  assert.ok(result.warnings.some(warning => /B2.*缓存结果/.test(warning)));
  assert.ok(result.warnings.some(warning => /C2.*没有缓存结果/.test(warning)));
});

test("XLSX parser preserves the workbook date system for unformatted numeric date cells", async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.properties.date1904 = true;
  const sheet = workbook.addWorksheet("日期");
  sheet.addRow(["订单日期"]);
  sheet.addRow([40544]);
  const result = await parseDataImportFile({
    name: "date-1904.xlsx",
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: new Uint8Array(await workbook.xlsx.writeBuffer()),
  });
  assert.equal(result.excelDateSystem, "1904");
  assert.equal(result.sheets[0].rows[0].values["订单日期"], 40544);
});

test("XLSX parser rejects external links and embedded macros before workbook parsing", async () => {
  const linkedWorkbook = new ExcelJS.Workbook();
  const linkedSheet = linkedWorkbook.addWorksheet("Sheet1");
  linkedSheet.addRow(["name", "url"]);
  linkedSheet.addRow(["A", { text: "external", hyperlink: "https://example.com" }]);
  const linkedBuffer = new Uint8Array(await linkedWorkbook.xlsx.writeBuffer());
  await assert.rejects(
    parseDataImportFile({ name: "linked.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: linkedBuffer }),
    error => error instanceof DataImportParserError && error.code === "external_link_not_allowed",
  );

  const cleanWorkbook = new ExcelJS.Workbook();
  const cleanSheet = cleanWorkbook.addWorksheet("Sheet1");
  cleanSheet.addRow(["name"]);
  cleanSheet.addRow(["A"]);
  const zip = await JSZip.loadAsync(await cleanWorkbook.xlsx.writeBuffer());
  zip.file("xl/vbaProject.bin", new Uint8Array([0, 1, 2]));
  const macroBuffer = await zip.generateAsync({ type: "uint8array" });
  await assert.rejects(
    parseDataImportFile({ name: "hidden-macro.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: macroBuffer }),
    error => error instanceof DataImportParserError && error.code === "macro_not_allowed",
  );
});

test("parser rejects duplicate or empty headers and empty tables", async () => {
  await assert.rejects(
    parseDataImportFile(textFile("duplicate.csv", "text/csv", "Name, name \nA,B\n")),
    error => error instanceof DataImportParserError && error.code === "duplicate_header",
  );
  await assert.rejects(
    parseDataImportFile(textFile("empty-header.csv", "text/csv", "name,\nA,B\n")),
    error => error instanceof DataImportParserError && error.code === "empty_header",
  );
  await assert.rejects(
    parseDataImportFile(textFile("empty.csv", "text/csv", "name,amount\n")),
    error => error instanceof DataImportParserError && error.code === "empty_table",
  );
  await assert.rejects(
    parseDataImportFile(textFile("empty.json", "application/json", "[]")),
    error => error instanceof DataImportParserError && error.code === "empty_table",
  );
});

test("file, sheet, workbook, column and cell limits are enforced", async () => {
  assert.equal(DATA_IMPORT_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(DATA_IMPORT_MAX_MULTIPART_BYTES, 21 * 1024 * 1024);
  assert.equal(DATA_IMPORT_MAX_ROWS, 5_000);
  assert.equal(DATA_IMPORT_MAX_SHEET_ROWS, 2_000);
  assert.equal(DATA_IMPORT_AI_MAPPING_INPUT_CHAR_LIMIT, 80_000);
  await assert.rejects(
    parseDataImportFile({ name: "large.csv", type: "text/csv", buffer: new Uint8Array(DATA_IMPORT_MAX_BYTES + 1) }),
    error => error instanceof DataImportParserError && error.code === "file_too_large",
  );

  const tooManySheetRows = Array.from({ length: DATA_IMPORT_MAX_SHEET_ROWS + 1 }, (_, index) => ({ id: index }));
  await assert.rejects(
    parseDataImportFile(textFile("rows.json", "application/json", JSON.stringify(tooManySheetRows))),
    error => error instanceof DataImportParserError && error.code === "too_many_sheet_rows",
  );

  const counts = [1_667, 1_667, DATA_IMPORT_MAX_ROWS - 3_334 + 1];
  const sheets = counts.map((count, sheetIndex) => ({
    name: `S${sheetIndex + 1}`,
    rows: Array.from({ length: count }, (_, rowIndex) => ({ id: rowIndex })),
  }));
  await assert.rejects(
    parseDataImportFile(textFile("total.json", "application/json", JSON.stringify({ sheets }))),
    error => error instanceof DataImportParserError && error.code === "too_many_rows",
  );

  const headers = Array.from({ length: DATA_IMPORT_MAX_COLUMNS + 1 }, (_, index) => `h${index}`).join(",");
  await assert.rejects(
    parseDataImportFile(textFile("columns.csv", "text/csv", `${headers}\n${headers}\n`)),
    error => error instanceof DataImportParserError && error.code === "too_many_columns",
  );
  await assert.rejects(
    parseDataImportFile(textFile("cell.csv", "text/csv", `name\n${"x".repeat(DATA_IMPORT_MAX_CELL_TEXT + 1)}\n`)),
    error => error instanceof DataImportParserError && error.code === "cell_too_long",
  );
});

test("legacy XLS and macro-enabled XLSM extensions are rejected", async () => {
  await assert.rejects(
    parseDataImportFile({ name: "legacy.xls", type: "application/vnd.ms-excel", buffer: new Uint8Array([1]) }),
    error => error instanceof DataImportParserError && error.code === "xls_not_allowed",
  );
  await assert.rejects(
    parseDataImportFile({ name: "macro.xlsm", type: "application/vnd.ms-excel.sheet.macroEnabled.12", buffer: new Uint8Array([1]) }),
    error => error instanceof DataImportParserError && error.code === "macro_not_allowed",
  );
});
