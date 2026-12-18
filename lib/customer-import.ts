export const CUSTOMER_IMPORT_MAX_BYTES = 256 * 1024;
export const CUSTOMER_IMPORT_MAX_ROWS = 200;

export type CustomerImportRow = {
  rowNumber: number;
  name: string;
  taxNumber: string;
  contactName: string;
  contactPhone: string;
  invoiceAddress: string;
  invoicePhone: string;
  bankName: string;
  bankAccount: string;
};

export type CustomerImportValidationError = {
  row: number;
  field: string;
  message: string;
};

export type CustomerImportParseResult = {
  rows: CustomerImportRow[];
  rowCount: number;
  errors: CustomerImportValidationError[];
};

export class CustomerImportFormatError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "CustomerImportFormatError";
    this.code = code;
  }
}

type CustomerField = Exclude<keyof CustomerImportRow, "rowNumber">;
type CsvRecord = { cells: string[]; rowNumber: number };

const HEADER_ALIASES: Record<string, CustomerField> = {
  "客户名称": "name",
  name: "name",
  customername: "name",
  "统一社会信用代码": "taxNumber",
  "税号": "taxNumber",
  taxnumber: "taxNumber",
  "联系人": "contactName",
  contactname: "contactName",
  "联系电话": "contactPhone",
  "联系方式": "contactPhone",
  contactphone: "contactPhone",
  "开票地址": "invoiceAddress",
  invoiceaddress: "invoiceAddress",
  "开票电话": "invoicePhone",
  invoicephone: "invoicePhone",
  "开户行": "bankName",
  "银行名称": "bankName",
  bankname: "bankName",
  "银行账号": "bankAccount",
  "账号": "bankAccount",
  bankaccount: "bankAccount",
};

const FIELD_LABELS: Record<CustomerField, string> = {
  name: "客户名称",
  taxNumber: "统一社会信用代码",
  contactName: "联系人",
  contactPhone: "联系电话",
  invoiceAddress: "开票地址",
  invoicePhone: "开票电话",
  bankName: "开户行",
  bankAccount: "银行账号",
};

const FIELD_LIMITS: Record<CustomerField, number> = {
  name: 200,
  taxNumber: 20,
  contactName: 100,
  contactPhone: 50,
  invoiceAddress: 500,
  invoicePhone: 50,
  bankName: 200,
  bankAccount: 100,
};

const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function parseCustomerImportCsv(source: string): CustomerImportParseResult {
  const records = parseCsvRecords(source.replace(/^\uFEFF/, ""));
  const nonEmpty = records.filter(record => record.cells.some(cell => cell.trim() !== ""));
  if (nonEmpty.length === 0) throw new CustomerImportFormatError("CSV 文件为空", "empty_csv");

  const header = resolveHeader(nonEmpty[0]);
  const dataRecords = nonEmpty.slice(1);
  if (dataRecords.length === 0) throw new CustomerImportFormatError("CSV 中没有可导入的客户记录", "empty_data");
  if (dataRecords.length > CUSTOMER_IMPORT_MAX_ROWS) {
    throw new CustomerImportFormatError(`单次最多导入 ${CUSTOMER_IMPORT_MAX_ROWS} 条客户记录`, "too_many_rows");
  }

  const rows: CustomerImportRow[] = [];
  const errors: CustomerImportValidationError[] = [];
  const nameRows = new Map<string, number>();
  const taxRows = new Map<string, number>();

  for (const record of dataRecords) {
    if (record.cells.length > header.length) {
      errors.push({ row: record.rowNumber, field: "整行", message: `列数超过表头的 ${header.length} 列` });
      continue;
    }
    const values = Object.fromEntries(Object.keys(FIELD_LABELS).map(field => [field, ""])) as Record<CustomerField, string>;
    for (let index = 0; index < header.length; index += 1) {
      values[header[index]] = (record.cells[index] ?? "").trim();
    }
    values.taxNumber = values.taxNumber.toUpperCase();

    validateRequired(record.rowNumber, "name", values.name, errors);
    for (const field of Object.keys(FIELD_LABELS) as CustomerField[]) {
      const value = values[field];
      if (value.length > FIELD_LIMITS[field]) {
        errors.push({ row: record.rowNumber, field: FIELD_LABELS[field], message: `最多 ${FIELD_LIMITS[field]} 个字符` });
      }
      if (FORBIDDEN_CONTROL.test(value)) {
        errors.push({ row: record.rowNumber, field: FIELD_LABELS[field], message: "包含不允许的控制字符" });
      }
    }
    if (values.taxNumber && !/^[0-9A-Z]{15,20}$/.test(values.taxNumber)) {
      errors.push({ row: record.rowNumber, field: FIELD_LABELS.taxNumber, message: "必须是 15-20 位数字或大写字母" });
    }

    const normalizedName = normalizeCustomerName(values.name);
    if (normalizedName) {
      const firstRow = nameRows.get(normalizedName);
      if (firstRow) errors.push({ row: record.rowNumber, field: FIELD_LABELS.name, message: `与第 ${firstRow} 行客户名称重复` });
      else nameRows.set(normalizedName, record.rowNumber);
    }
    if (values.taxNumber) {
      const firstRow = taxRows.get(values.taxNumber);
      if (firstRow) errors.push({ row: record.rowNumber, field: FIELD_LABELS.taxNumber, message: `与第 ${firstRow} 行税号重复` });
      else taxRows.set(values.taxNumber, record.rowNumber);
    }

    rows.push({ rowNumber: record.rowNumber, ...values });
  }
  return { rows, rowCount: dataRecords.length, errors };
}

function resolveHeader(record: CsvRecord): CustomerField[] {
  if (record.cells.length > 16) throw new CustomerImportFormatError("CSV 表头列数过多", "too_many_columns");
  const fields: CustomerField[] = [];
  const seen = new Set<CustomerField>();
  for (const rawHeader of record.cells) {
    const normalized = normalizeHeader(rawHeader);
    if (!normalized) throw new CustomerImportFormatError("表头不能包含空列名", "empty_header");
    const field = HEADER_ALIASES[normalized];
    if (!field) throw new CustomerImportFormatError(`不支持的列名：${rawHeader.trim()}`, "unknown_header");
    if (seen.has(field)) throw new CustomerImportFormatError(`表头列重复：${FIELD_LABELS[field]}`, "duplicate_header");
    seen.add(field);
    fields.push(field);
  }
  for (const required of ["name"] as CustomerField[]) {
    if (!seen.has(required)) throw new CustomerImportFormatError(`缺少必填列：${FIELD_LABELS[required]}`, "missing_required_header");
  }
  return fields;
}

function parseCsvRecords(source: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  let line = 1;
  let recordLine = 1;
  let inQuotes = false;
  let quoteClosed = false;

  const finishRecord = () => {
    cells.push(field);
    records.push({ cells, rowNumber: recordLine });
    cells = [];
    field = "";
    quoteClosed = false;
  };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1; }
        else { inQuotes = false; quoteClosed = true; }
      } else if (character === "\r" || character === "\n") {
        if (character === "\r" && source[index + 1] === "\n") index += 1;
        field += "\n";
        line += 1;
      } else field += character;
      continue;
    }

    if (quoteClosed) {
      if (character === ",") { cells.push(field); field = ""; quoteClosed = false; continue; }
      if (character === " " || character === "\t") continue;
      if (character === "\r" || character === "\n") {
        finishRecord();
        if (character === "\r" && source[index + 1] === "\n") index += 1;
        line += 1;
        recordLine = line;
        continue;
      }
      throw new CustomerImportFormatError(`第 ${line} 行引号结束后存在非法字符`, "invalid_quote_suffix");
    }

    if (character === '"') {
      if (field.length !== 0) throw new CustomerImportFormatError(`第 ${line} 行引号位置无效`, "invalid_quote_position");
      inQuotes = true;
    } else if (character === ",") {
      cells.push(field);
      field = "";
    } else if (character === "\r" || character === "\n") {
      finishRecord();
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      line += 1;
      recordLine = line;
    } else field += character;
  }

  if (inQuotes) throw new CustomerImportFormatError(`第 ${recordLine} 行存在未闭合的引号`, "unclosed_quote");
  if (field !== "" || cells.length > 0 || quoteClosed) finishRecord();
  return records;
}

function validateRequired(row: number, field: CustomerField, value: string, errors: CustomerImportValidationError[]) {
  if (!value) errors.push({ row, field: FIELD_LABELS[field], message: "不能为空" });
}

function normalizeHeader(value: string) {
  return value.trim().toLocaleLowerCase().replace(/[\s_-]+/g, "");
}

function normalizeCustomerName(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("zh-CN");
}
