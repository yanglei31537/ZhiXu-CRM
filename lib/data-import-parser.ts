import ExcelJS, { type Cell, type Row, type Worksheet } from "exceljs";
import JSZip, { type JSZipObject } from "jszip";
import {
  DATA_IMPORT_MAX_BYTES,
  DATA_IMPORT_MAX_CELL_TEXT,
  DATA_IMPORT_MAX_COLUMNS,
  DATA_IMPORT_MAX_MIB,
  DATA_IMPORT_MAX_ROWS,
  DATA_IMPORT_MAX_SHEET_ROWS,
} from "./data-import-limits.js";

export {
  DATA_IMPORT_MAX_BYTES,
  DATA_IMPORT_MAX_CELL_TEXT,
  DATA_IMPORT_MAX_COLUMNS,
  DATA_IMPORT_MAX_ROWS,
  DATA_IMPORT_MAX_SHEET_ROWS,
} from "./data-import-limits.js";

const MAX_WARNINGS = 200;
const MAX_XLSX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_XLSX_XML_BYTES = 5 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export type ParsedImportCellValue = string | number | boolean | null;

export type ParsedImportRow = {
  rowNumber: number;
  values: Record<string, ParsedImportCellValue>;
};

export type ParsedImportSheet = {
  name: string;
  headers: string[];
  rows: ParsedImportRow[];
};

export type ParsedImportWorkbook = {
  sheets: ParsedImportSheet[];
  warnings: string[];
  excelDateSystem?: "1900" | "1904";
};

export type DataImportFileInput = {
  name: string;
  type: string;
  buffer: Uint8Array | Buffer;
};

export class DataImportParserError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "DataImportParserError";
    this.code = code;
  }
}

type ImportFormat = "csv" | "xlsx" | "json";
type CsvRecord = { cells: string[]; rowNumber: number };
type HeaderColumn = { name: string; sourceIndex: number };
type PreparedHeaders = { headers: string[]; columns: HeaderColumn[]; sourceColumnCount: number };

/**
 * Parses an untrusted import file without evaluating spreadsheet formulas.
 * Callers must still apply domain validation before persisting returned rows.
 */
export async function parseDataImportFile(input: {
  name: string;
  type: string;
  buffer: Uint8Array | Buffer;
}): Promise<ParsedImportWorkbook> {
  if (!input || typeof input.name !== "string" || typeof input.type !== "string" || !isByteBuffer(input.buffer)) {
    throw new DataImportParserError("导入文件参数无效", "invalid_input");
  }
  const bytes = toUint8Array(input.buffer);
  if (bytes.byteLength === 0) throw new DataImportParserError("导入文件为空", "empty_file");
  if (bytes.byteLength > DATA_IMPORT_MAX_BYTES) {
    throw new DataImportParserError(`导入文件不能超过 ${DATA_IMPORT_MAX_MIB} MiB`, "file_too_large");
  }

  const warnings = new WarningCollector();
  const format = detectFormat(input.name, input.type);
  let sheets: ParsedImportSheet[];
  let excelDateSystem: ParsedImportWorkbook["excelDateSystem"];
  if (format === "csv") sheets = [parseCsv(bytes, baseName(input.name), warnings)];
  else if (format === "json") sheets = parseJson(bytes, baseName(input.name), warnings);
  else {
    const parsed = await parseXlsx(bytes, warnings);
    sheets = parsed.sheets;
    excelDateSystem = parsed.excelDateSystem;
  }

  validateWorkbookLimits(sheets);
  return { sheets, warnings: warnings.values(), ...(excelDateSystem ? { excelDateSystem } : {}) };
}

function detectFormat(name: string, type: string): ImportFormat {
  const normalizedName = name.trim().toLocaleLowerCase();
  const extension = /(?:^|\.)([^.]+)$/.exec(normalizedName)?.[1] ?? "";
  const mime = type.split(";", 1)[0].trim().toLocaleLowerCase();

  if (extension === "xls") {
    throw new DataImportParserError("不支持旧版 XLS 文件，请另存为 XLSX、CSV 或 JSON", "xls_not_allowed");
  }
  if (extension === "xlsm" || /macroenabled/.test(mime)) {
    throw new DataImportParserError("不允许导入 XLSM 或其他含宏的表格", "macro_not_allowed");
  }
  if (extension === "csv") return "csv";
  if (extension === "xlsx") return "xlsx";
  if (extension === "json") return "json";
  if (mime === "application/vnd.ms-excel") {
    throw new DataImportParserError("不支持旧版 XLS 文件，请另存为 XLSX、CSV 或 JSON", "xls_not_allowed");
  }
  if (["text/csv", "application/csv"].includes(mime)) return "csv";
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (["application/json", "text/json"].includes(mime)) return "json";
  throw new DataImportParserError("仅支持 CSV、XLSX 或 JSON 文件", "unsupported_format");
}

function parseCsv(bytes: Uint8Array, sheetName: string, warnings: WarningCollector): ParsedImportSheet {
  const source = decodeUtf8(bytes).replace(/^\uFEFF/, "");
  const delimiter = detectCsvDelimiter(source);
  if (delimiter !== ",") warnings.add(`CSV 使用${delimiter === "\t" ? "制表符" : "分号"}分隔，系统已自动识别`);
  const records = parseCsvRecords(source, delimiter);
  const nonEmpty = records.filter(record => record.cells.some(cell => cell.trim() !== ""));
  if (!nonEmpty.length) throw new DataImportParserError("CSV 中没有可导入的表格", "empty_table");

  const prepared = prepareHeaders(nonEmpty[0].cells, `${sheetName} 表头`, warnings);
  const dataRecords = nonEmpty.slice(1);
  if (!dataRecords.length) throw new DataImportParserError(`工作表“${sheetName}”没有数据行`, "empty_table");
  assertSheetRowLimit(sheetName, dataRecords.length);

  const rows = dataRecords.map(record => {
    if (record.cells.length > prepared.sourceColumnCount
      && record.cells.slice(prepared.sourceColumnCount).some(cell => cell.trim() !== "")) {
      throw new DataImportParserError(`CSV 第 ${record.rowNumber} 行的列数超过表头`, "row_has_extra_columns");
    }
    const values: Record<string, ParsedImportCellValue> = {};
    for (const column of prepared.columns) {
      const value = record.cells[column.sourceIndex] ?? "";
      assertCellTextLimit(value, `${sheetName} 第 ${record.rowNumber} 行“${column.name}”`);
      values[column.name] = value === "" ? null : value;
    }
    return { rowNumber: record.rowNumber, values };
  });
  return { name: sheetName, headers: prepared.headers, rows };
}

function parseCsvRecords(source: string, delimiter: "," | ";" | "\t"): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  let line = 1;
  let recordLine = 1;
  let inQuotes = false;
  let quoteClosed = false;

  const finishField = () => {
    assertCellTextLimit(field, `CSV 第 ${recordLine} 行`);
    cells.push(field);
    field = "";
    if (cells.length > DATA_IMPORT_MAX_COLUMNS) {
      throw new DataImportParserError(`CSV 第 ${recordLine} 行超过 ${DATA_IMPORT_MAX_COLUMNS} 列`, "too_many_columns");
    }
  };
  const finishRecord = () => {
    finishField();
    records.push({ cells, rowNumber: recordLine });
    cells = [];
    quoteClosed = false;
  };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          quoteClosed = true;
        }
      } else if (character === "\r" || character === "\n") {
        if (character === "\r" && source[index + 1] === "\n") index += 1;
        field += "\n";
        line += 1;
      } else {
        field += character;
      }
      if (field.length > DATA_IMPORT_MAX_CELL_TEXT) {
        throw new DataImportParserError(`CSV 第 ${recordLine} 行单元格文本超过 ${DATA_IMPORT_MAX_CELL_TEXT} 个字符`, "cell_too_long");
      }
      continue;
    }

    if (quoteClosed) {
      if (character === delimiter) {
        finishField();
        quoteClosed = false;
        continue;
      }
      if (character === " " || character === "\t") continue;
      if (character === "\r" || character === "\n") {
        finishRecord();
        if (character === "\r" && source[index + 1] === "\n") index += 1;
        line += 1;
        recordLine = line;
        continue;
      }
      throw new DataImportParserError(`CSV 第 ${line} 行引号结束后存在非法字符`, "invalid_csv_quote");
    }

    if (character === '"') {
      if (field.length !== 0) throw new DataImportParserError(`CSV 第 ${line} 行引号位置无效`, "invalid_csv_quote");
      inQuotes = true;
    } else if (character === delimiter) {
      finishField();
    } else if (character === "\r" || character === "\n") {
      finishRecord();
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      line += 1;
      recordLine = line;
    } else {
      field += character;
      if (field.length > DATA_IMPORT_MAX_CELL_TEXT) {
        throw new DataImportParserError(`CSV 第 ${recordLine} 行单元格文本超过 ${DATA_IMPORT_MAX_CELL_TEXT} 个字符`, "cell_too_long");
      }
    }
  }

  if (inQuotes) throw new DataImportParserError(`CSV 第 ${recordLine} 行存在未闭合的引号`, "unclosed_csv_quote");
  if (field !== "" || cells.length > 0 || quoteClosed) finishRecord();
  return records;
}

function detectCsvDelimiter(source: string): "," | ";" | "\t" {
  const counts = new Map<"," | ";" | "\t", number>([[",", 0], [";", 0], ["\t", 0]]);
  let quoted = false;
  for (let index = 0; index < Math.min(source.length, 20_000); index += 1) {
    const character = source[index];
    if (character === '"') {
      if (quoted && source[index + 1] === '"') index += 1;
      else quoted = !quoted;
      continue;
    }
    if (!quoted && (character === "\r" || character === "\n")) break;
    if (!quoted && counts.has(character as "," | ";" | "\t")) {
      const delimiter = character as "," | ";" | "\t";
      counts.set(delimiter, (counts.get(delimiter) ?? 0) + 1);
    }
  }
  return ([",", ";", "\t"] as const).reduce((best, candidate) =>
    (counts.get(candidate) ?? 0) > (counts.get(best) ?? 0) ? candidate : best, ",");
}

function parseJson(bytes: Uint8Array, fallbackName: string, warnings: WarningCollector): ParsedImportSheet[] {
  const source = decodeUtf8(bytes).replace(/^\uFEFF/, "");
  let payload: unknown;
  try {
    payload = JSON.parse(source) as unknown;
  } catch {
    throw new DataImportParserError("JSON 文件格式无效", "invalid_json");
  }

  let definitions: Array<{ name: string; headers?: unknown; rows: unknown }>;
  if (Array.isArray(payload)) {
    definitions = [{ name: fallbackName, rows: payload }];
  } else if (isPlainObject(payload) && Array.isArray(payload.sheets)) {
    definitions = payload.sheets.map((raw, index) => {
      if (!isPlainObject(raw)) throw new DataImportParserError(`JSON 第 ${index + 1} 个工作表定义无效`, "invalid_json_shape");
      const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `Sheet${index + 1}`;
      return { name, headers: raw.headers, rows: raw.rows };
    });
  } else {
    throw new DataImportParserError("JSON 必须是对象数组或 {sheets:[...]} 结构", "invalid_json_shape");
  }
  if (!definitions.length) throw new DataImportParserError("JSON 中没有工作表", "empty_table");

  const seenSheetNames = new Set<string>();
  const sheets = definitions.map(definition => {
    const normalizedSheetName = definition.name.toLocaleLowerCase();
    if (seenSheetNames.has(normalizedSheetName)) {
      throw new DataImportParserError(`JSON 工作表名称重复：${definition.name}`, "duplicate_sheet_name");
    }
    seenSheetNames.add(normalizedSheetName);
    return parseJsonSheet(definition, warnings);
  });
  return sheets;
}

function parseJsonSheet(
  definition: { name: string; headers?: unknown; rows: unknown },
  warnings: WarningCollector,
): ParsedImportSheet {
  if (!Array.isArray(definition.rows) || definition.rows.length === 0) {
    throw new DataImportParserError(`工作表“${definition.name}”没有数据行`, "empty_table");
  }
  assertSheetRowLimit(definition.name, definition.rows.length);
  const objectRows = definition.rows.map((row, index) => {
    if (!isPlainObject(row)) {
      throw new DataImportParserError(`工作表“${definition.name}”第 ${index + 1} 行必须是对象`, "invalid_json_row");
    }
    return row;
  });

  const rawHeaders: string[] = [];
  if (definition.headers !== undefined) {
    if (!Array.isArray(definition.headers)) {
      throw new DataImportParserError(`工作表“${definition.name}”的 headers 必须是数组`, "invalid_json_headers");
    }
    for (const value of definition.headers) {
      if (typeof value !== "string") {
        throw new DataImportParserError(`工作表“${definition.name}”的表头必须是字符串`, "invalid_json_headers");
      }
      rawHeaders.push(value);
    }
  }
  const known = new Set(rawHeaders);
  for (const row of objectRows) {
    for (const key of Object.keys(row)) {
      if (!known.has(key)) {
        rawHeaders.push(key);
        known.add(key);
      }
    }
  }
  const prepared = prepareHeaders(rawHeaders, `${definition.name} 表头`, warnings);

  const rows = objectRows.map((row, index) => {
    const values: Record<string, ParsedImportCellValue> = {};
    for (const header of prepared.headers) {
      values[header] = normalizeJsonValue(Object.hasOwn(row, header) ? row[header] : null, `${definition.name} 第 ${index + 1} 行“${header}”`);
    }
    return { rowNumber: index + 1, values };
  });
  return { name: definition.name, headers: prepared.headers, rows };
}

async function parseXlsx(bytes: Uint8Array, warnings: WarningCollector) {
  await inspectXlsxArchive(bytes);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(Uint8Array.from(bytes).buffer);
  } catch (error) {
    if (error instanceof DataImportParserError) throw error;
    throw new DataImportParserError("XLSX 文件损坏、加密或格式无效", "invalid_xlsx");
  }
  if (!workbook.worksheets.length) throw new DataImportParserError("XLSX 中没有工作表", "empty_table");

  let totalRows = 0;
  const sheets = workbook.worksheets.map(worksheet => {
    const parsed = parseXlsxSheet(worksheet, warnings);
    totalRows += parsed.rows.length;
    if (totalRows > DATA_IMPORT_MAX_ROWS) {
      throw new DataImportParserError(`所有工作表合计不能超过 ${DATA_IMPORT_MAX_ROWS} 行`, "too_many_rows");
    }
    return parsed;
  });
  return { sheets, excelDateSystem: workbook.properties.date1904 ? "1904" as const : "1900" as const };
}

function parseXlsxSheet(worksheet: Worksheet, warnings: WarningCollector): ParsedImportSheet {
  const populatedRows: Row[] = [];
  worksheet.eachRow({ includeEmpty: false }, row => {
    if (rowHasMeaningfulCell(row)) populatedRows.push(row);
  });
  if (!populatedRows.length) throw new DataImportParserError(`工作表“${worksheet.name}”为空`, "empty_table");

  const headerRow = populatedRows[0];
  const headerColumnCount = lastMeaningfulColumn(headerRow);
  if (headerColumnCount > DATA_IMPORT_MAX_COLUMNS) {
    throw new DataImportParserError(`工作表“${worksheet.name}”超过 ${DATA_IMPORT_MAX_COLUMNS} 列`, "too_many_columns");
  }
  const rawHeaders: string[] = [];
  for (let column = 1; column <= headerColumnCount; column += 1) {
    const value = normalizeExcelCell(headerRow.getCell(column), worksheet.name, headerRow.number, warnings);
    rawHeaders.push(value === null ? "" : String(value));
  }
  const prepared = prepareHeaders(rawHeaders, `${worksheet.name} 表头`, warnings);

  const dataRows = populatedRows.slice(1);
  if (!dataRows.length) throw new DataImportParserError(`工作表“${worksheet.name}”没有数据行`, "empty_table");
  assertSheetRowLimit(worksheet.name, dataRows.length);

  const rows = dataRows.map(row => {
    const lastColumn = lastMeaningfulColumn(row);
    if (lastColumn > prepared.sourceColumnCount) {
      throw new DataImportParserError(`工作表“${worksheet.name}”第 ${row.number} 行的列数超过表头`, "row_has_extra_columns");
    }
    const normalizedCells = new Map<number, ParsedImportCellValue>();
    for (let columnNumber = 1; columnNumber <= prepared.sourceColumnCount; columnNumber += 1) {
      normalizedCells.set(columnNumber, normalizeExcelCell(row.getCell(columnNumber), worksheet.name, row.number, warnings));
    }
    const values: Record<string, ParsedImportCellValue> = {};
    for (const column of prepared.columns) {
      values[column.name] = normalizedCells.get(column.sourceIndex + 1) ?? null;
    }
    return { rowNumber: row.number, values };
  });
  return { name: worksheet.name, headers: prepared.headers, rows };
}

async function inspectXlsxArchive(bytes: Uint8Array) {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false });
  } catch {
    throw new DataImportParserError("XLSX 不是有效的 Open XML 压缩包", "invalid_xlsx");
  }

  const entries = Object.values(zip.files).filter(entry => !entry.dir);
  let totalUncompressed = 0;
  for (const entry of entries) {
    const name = entry.name.replaceAll("\\", "/");
    if (name.startsWith("/") || name.split("/").includes("..")) {
      throw new DataImportParserError("XLSX 包含非法文件路径", "invalid_xlsx");
    }
    totalUncompressed += zipEntryUncompressedSize(entry);
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new DataImportParserError("XLSX 解压后体积过大", "xlsx_expansion_too_large");
    }
    const lower = name.toLocaleLowerCase();
    if (lower === "xl/vbaproject.bin" || lower === "xl/vbaprojectsignature.bin"
      || lower.startsWith("xl/macrosheets/") || lower.startsWith("xl/dialogsheets/")) {
      throw new DataImportParserError("XLSX 包含宏或宏工作表，已拒绝导入", "macro_not_allowed");
    }
    if (lower.startsWith("xl/externallinks/") || lower === "xl/connections.xml" || lower.startsWith("xl/querytables/")) {
      throw new DataImportParserError("XLSX 包含外部数据链接，已拒绝导入", "external_link_not_allowed");
    }
  }

  const contentTypes = findZipEntry(zip, "[content_types].xml");
  if (contentTypes) {
    const xml = await readSmallXml(contentTypes);
    if (/macroenabled|vbaproject|macrosheet/i.test(xml)) {
      throw new DataImportParserError("XLSX 声明了宏内容，已拒绝导入", "macro_not_allowed");
    }
    if (/externalLink|externalConnection/i.test(xml)) {
      throw new DataImportParserError("XLSX 声明了外部数据链接，已拒绝导入", "external_link_not_allowed");
    }
  }
  for (const entry of entries.filter(item => item.name.toLocaleLowerCase().endsWith(".rels"))) {
    const xml = await readSmallXml(entry);
    if (/TargetMode\s*=\s*["']External["']/i.test(xml) || /relationships\/externalLink/i.test(xml)) {
      throw new DataImportParserError("XLSX 包含外部关系，已拒绝导入", "external_link_not_allowed");
    }
  }
}

function prepareHeaders(rawHeaders: readonly unknown[], context: string, warnings: WarningCollector): PreparedHeaders {
  if (!rawHeaders.length) throw new DataImportParserError(`${context}为空`, "empty_header");
  if (rawHeaders.length > DATA_IMPORT_MAX_COLUMNS) {
    throw new DataImportParserError(`${context}超过 ${DATA_IMPORT_MAX_COLUMNS} 列`, "too_many_columns");
  }
  const seen = new Set<string>();
  const headers: string[] = [];
  const columns: HeaderColumn[] = [];
  rawHeaders.forEach((raw, sourceIndex) => {
    const header = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    assertCellTextLimit(header, context);
    if (!header) throw new DataImportParserError(`${context}包含空列名`, "empty_header");
    const normalized = header.toLocaleLowerCase();
    if (seen.has(normalized)) throw new DataImportParserError(`${context}列名重复：${header}`, "duplicate_header");
    seen.add(normalized);
    if (isForbiddenKey(header)) {
      warnings.add(`${context}中的危险列名“${header}”已过滤`);
      return;
    }
    headers.push(header);
    columns.push({ name: header, sourceIndex });
  });
  if (!headers.length) throw new DataImportParserError(`${context}过滤后没有可用列`, "empty_header");
  return { headers, columns, sourceColumnCount: rawHeaders.length };
}

function normalizeJsonValue(value: unknown, context: string): ParsedImportCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    assertCellTextLimit(value, context);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new DataImportParserError(`${context}包含非有限数字`, "invalid_cell_value");
    return value;
  }
  if (typeof value === "boolean") return value;
  throw new DataImportParserError(`${context}只能是字符串、数字、布尔值或 null`, "nested_json_value_not_allowed");
}

function normalizeExcelCell(cell: Cell, sheetName: string, rowNumber: number, warnings: WarningCollector): ParsedImportCellValue {
  const raw = cell.value as unknown;
  if (isFormulaValue(raw)) {
    const result = raw.result;
    if (result === undefined || result === null) {
      warnings.add(`工作表“${sheetName}”单元格 ${cell.address} 包含公式且没有缓存结果，已置空`);
      return null;
    }
    warnings.add(`工作表“${sheetName}”单元格 ${cell.address} 包含公式，仅使用缓存结果`);
    return normalizeExcelValue(result, `${sheetName} 第 ${rowNumber} 行 ${cell.address}`);
  }
  return normalizeExcelValue(raw, `${sheetName} 第 ${rowNumber} 行 ${cell.address}`);
}

function normalizeExcelValue(value: unknown, context: string): ParsedImportCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    assertCellTextLimit(value, context);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new DataImportParserError(`${context}包含非有限数字`, "invalid_cell_value");
    return value;
  }
  if (typeof value === "boolean") return value;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new DataImportParserError(`${context}包含无效日期`, "invalid_cell_value");
    return value.toISOString();
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.hyperlink === "string") {
      if (!record.hyperlink.startsWith("#")) {
        throw new DataImportParserError(`${context}包含外部超链接`, "external_link_not_allowed");
      }
      const text = String(record.text ?? "");
      assertCellTextLimit(text, context);
      return text || null;
    }
    if (Array.isArray(record.richText)) {
      const text = record.richText.map(part => isPlainObject(part) ? String(part.text ?? "") : "").join("");
      assertCellTextLimit(text, context);
      return text || null;
    }
    if (typeof record.error === "string") {
      assertCellTextLimit(record.error, context);
      return record.error;
    }
  }
  throw new DataImportParserError(`${context}包含不支持的单元格类型`, "unsupported_cell_value");
}

function rowHasMeaningfulCell(row: Row) {
  let found = false;
  row.eachCell({ includeEmpty: false }, cell => {
    if (isMeaningfulExcelValue(cell.value)) found = true;
  });
  return found;
}

function lastMeaningfulColumn(row: Row) {
  let last = 0;
  row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
    if (isMeaningfulExcelValue(cell.value)) last = Math.max(last, columnNumber);
  });
  return last;
}

function isMeaningfulExcelValue(value: unknown) {
  return value !== null && value !== undefined && (typeof value !== "string" || value.trim() !== "");
}

function isFormulaValue(value: unknown): value is { formula?: string; sharedFormula?: string; result?: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) return false;
  const record = value as Record<string, unknown>;
  return typeof record.formula === "string" || typeof record.sharedFormula === "string";
}

function validateWorkbookLimits(sheets: readonly ParsedImportSheet[]) {
  if (!sheets.length) throw new DataImportParserError("导入文件中没有工作表", "empty_table");
  let totalRows = 0;
  for (const sheet of sheets) {
    if (!sheet.rows.length || !sheet.headers.length) throw new DataImportParserError(`工作表“${sheet.name}”为空`, "empty_table");
    assertSheetRowLimit(sheet.name, sheet.rows.length);
    if (sheet.headers.length > DATA_IMPORT_MAX_COLUMNS) {
      throw new DataImportParserError(`工作表“${sheet.name}”超过 ${DATA_IMPORT_MAX_COLUMNS} 列`, "too_many_columns");
    }
    totalRows += sheet.rows.length;
  }
  if (totalRows > DATA_IMPORT_MAX_ROWS) {
    throw new DataImportParserError(`所有工作表合计不能超过 ${DATA_IMPORT_MAX_ROWS} 行`, "too_many_rows");
  }
}

function assertSheetRowLimit(name: string, rowCount: number) {
  if (rowCount > DATA_IMPORT_MAX_SHEET_ROWS) {
    throw new DataImportParserError(`工作表“${name}”不能超过 ${DATA_IMPORT_MAX_SHEET_ROWS} 行`, "too_many_sheet_rows");
  }
}

function assertCellTextLimit(value: string, context: string) {
  if (value.length > DATA_IMPORT_MAX_CELL_TEXT) {
    throw new DataImportParserError(`${context}的文本超过 ${DATA_IMPORT_MAX_CELL_TEXT} 个字符`, "cell_too_long");
  }
}

function decodeUtf8(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DataImportParserError("文本文件必须使用 UTF-8 编码", "invalid_utf8");
  }
}

function isForbiddenKey(value: string) {
  return FORBIDDEN_KEYS.has(value.trim().toLocaleLowerCase());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isByteBuffer(value: unknown): value is Uint8Array | Buffer {
  return value instanceof Uint8Array;
}

function toUint8Array(value: Uint8Array | Buffer) {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function baseName(name: string) {
  const normalized = name.trim().replaceAll("\\", "/").split("/").at(-1) || "Sheet1";
  const withoutExtension = normalized.replace(/\.[^.]+$/, "").trim();
  return withoutExtension || "Sheet1";
}

function zipEntryUncompressedSize(entry: JSZipObject) {
  const size = Number((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0);
  return Number.isSafeInteger(size) && size >= 0 ? size : 0;
}

function findZipEntry(zip: JSZip, lowerName: string) {
  return Object.values(zip.files).find(entry => entry.name.toLocaleLowerCase() === lowerName);
}

async function readSmallXml(entry: JSZipObject) {
  const size = zipEntryUncompressedSize(entry);
  if (size > MAX_XLSX_XML_BYTES) throw new DataImportParserError("XLSX 关系文件异常过大", "invalid_xlsx");
  return entry.async("string");
}

class WarningCollector {
  private readonly messages: string[] = [];
  private readonly seen = new Set<string>();
  private truncated = false;

  add(message: string) {
    if (this.seen.has(message)) return;
    this.seen.add(message);
    if (this.messages.length < MAX_WARNINGS) this.messages.push(message);
    else this.truncated = true;
  }

  values() {
    return this.truncated ? [...this.messages, `警告超过 ${MAX_WARNINGS} 条，其余已省略`] : [...this.messages];
  }
}
