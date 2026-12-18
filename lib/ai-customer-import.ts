import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import {
  CUSTOMER_IMPORT_MAX_BYTES, CUSTOMER_IMPORT_MAX_ROWS, CustomerImportFormatError, parseCustomerImportCsv,
  type CustomerImportRow, type CustomerImportValidationError,
} from "./customer-import";
import { parseDataImportFile } from "./data-import-parser";

export const ASSISTANT_CUSTOMER_FILE_LIMIT = 2 * 1024 * 1024;
const REVIEW_MS = 10 * 60 * 1000;
type Field = Exclude<keyof CustomerImportRow, "rowNumber">;
type Mapping = (Field | "")[];
const columns: Record<Field, string[]> = {
  name: ["客户名称", "客户名", "客户全称", "单位名称", "公司名称", "购货单位", "name", "customername", "companyname"],
  taxNumber: ["统一社会信用代码", "纳税人识别号", "税号", "社会信用代码", "taxnumber", "taxid"],
  contactName: ["联系人", "联系人姓名", "客户联系人", "contactname", "contact"],
  contactPhone: ["联系电话", "手机号码", "手机号", "手机", "电话", "联系人电话", "联系方式", "contactphone", "phone", "mobile"],
  invoiceAddress: ["开票地址", "发票地址", "invoiceaddress"],
  invoicePhone: ["开票电话", "发票电话", "invoicephone"],
  bankName: ["开户行", "开户银行", "银行名称", "bankname"],
  bankAccount: ["银行账号", "银行账户", "开户账号", "bankaccount"],
};
const fields = (Object.keys(columns) as Field[]).map(key => ({ key, label: columns[key][0] }));
const failure = (message: string) => new CustomerImportFormatError(message, "invalid_customer_sheet");

export type CustomerSheetPreview = {
  headers: string[]; fields: typeof fields; mapping: Mapping; rowCount: number; needsUpdate: number;
  sample: { row: number; name: string; phone: string; tax: string }[];
  errors: CustomerImportValidationError[]; errorCount: number; reviewToken?: string;
};
type Scope = { companyId: number; userId: number; sessionHash: string };
type FileInput = { format: "xlsx" | "csv"; bytes: Buffer; mapping?: string[] };

function resolveMapping(headers: string[], supplied?: string[]): Mapping {
  if (supplied) {
    if (headers.length !== supplied.length || supplied.some(value => value && !Object.hasOwn(columns, value))) {
      throw failure("列对应关系与表格不符，请重新选取文件");
    }
    return supplied as Mapping;
  }
  const guesses = headers.map(header => {
    const normalized = header.toLowerCase().replace(/[\s_-]/g, "");
    return fields.find(({ key }) => columns[key].includes(normalized))?.key ?? "";
  });
  // Never choose one column arbitrarily when two source labels mean the same thing.
  return guesses.map(field => guesses.indexOf(field) === guesses.lastIndexOf(field) ? field : "");
}

const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
const masked = (value: string) => value ? "••••" + (value.length > 4 ? value.slice(-4) : "") : "";
const normalizedName = (name: string) => name.trim().replace(/\s+/g, " ").toLocaleLowerCase("zh-CN");

async function conflicts(db: PostgresDatabase, companyId: number, rows: CustomerImportRow[]) {
  const names = rows.map(row => normalizedName(row.name));
  const taxes = rows.map(row => row.taxNumber).filter(Boolean);
  const matches = await db.prepare(
    "SELECT name,tax_number FROM customers WHERE company_id=? AND (" +
    "lower(regexp_replace(trim(name),'[[:space:]]+',' ','g')) IN (SELECT jsonb_array_elements_text(?::jsonb)) " +
    "OR upper(trim(tax_number)) IN (SELECT jsonb_array_elements_text(?::jsonb)))"
  ).bind(companyId, JSON.stringify(names), JSON.stringify(taxes)).all<{ name: string; tax_number: string | null }>();
  const taken = new Set(matches.results.map(row => normalizedName(row.name)));
  const occupied = new Set(matches.results.map(row => row.tax_number?.trim().toUpperCase()));
  const issues: CustomerImportValidationError[] = [];
  for (const row of rows) {
    if (taken.has(normalizedName(row.name))) issues.push({ row: row.rowNumber, field: "客户名称", message: "当前公司已有同名客户" });
    if (row.taxNumber && occupied.has(row.taxNumber)) issues.push({ row: row.rowNumber, field: "统一社会信用代码", message: "当前公司已有相同税号" });
  }
  return issues;
}

// Stateless confirmation binds a clean preview to the original bytes, mapped values, employee and login.
function sign(scope: Scope, input: FileInput, mapping: Mapping, csv: string, expires: number) {
  const key = process.env.DATA_ENCRYPTION_KEY?.trim();
  if (!key || key.length < 32) throw new Error("导入确认服务未配置");
  const digest = createHash("sha256").update(input.bytes).digest("hex");
  return createHmac("sha256", key).update(JSON.stringify([
    "assistant.customer-import.v1", scope.companyId, scope.userId, scope.sessionHash, input.format, digest, mapping, csv, expires,
  ])).digest("hex");
}

/** Only preview may be serialized. The canonical CSV stays inside the server until the standard importer receives it. */
export async function prepareAssistantCustomers(db: PostgresDatabase, scope: Scope, input: FileInput, confirmation?: string) {
  if (input.bytes.length > ASSISTANT_CUSTOMER_FILE_LIMIT) throw failure("客户表格不能超过 2 MiB");
  const workbook = await parseDataImportFile({ name: "客户表." + input.format, type: "", buffer: input.bytes });
  if (workbook.sheets.length !== 1) throw failure("请将要导入的客户表单独另存，避免误导入其他工作表");
  if (workbook.warnings.some(warning => !warning.startsWith("CSV 使用"))) {
    throw failure("表格含公式或受限表头，请粘贴为纯值并检查列名");
  }
  const { headers, rows } = workbook.sheets[0];
  if (rows.length > CUSTOMER_IMPORT_MAX_ROWS) throw failure("单次最多导入 200 位客户，大表请使用数据迁移");
  const mapping = resolveMapping(headers, input.mapping);
  const preview: CustomerSheetPreview = {
    headers, fields, mapping, rowCount: rows.length, sample: [], errors: [], errorCount: 0, needsUpdate: 0,
  };
  const selected = fields.filter(({ key }) => mapping.includes(key)).map(field => ({ ...field, header: headers[mapping.indexOf(field.key)] }));
  const issues: CustomerImportValidationError[] = [];
  if (!mapping.includes("name")) issues.push({ row: 0, field: "客户名称", message: "请指定唯一的客户名称列" });
  if (selected.length !== mapping.filter(Boolean).length) issues.push({ row: 0, field: "表头", message: "多个来源列指向同一字段，请只保留一列" });

  // Preserve original line numbers even when Excel has blank rows or a quoted field spans several lines.
  const original = new Map<number, number>();
  let csv = selected.map(({ label }) => quote(label)).join(",") + "\n";
  if (!issues.length) {
    let nextLine = 2;
    for (const row of rows) {
      original.set(nextLine, row.rowNumber);
      const values = selected.map(({ header, label, key }) => {
        const raw = row.values[header];
        const value = String(raw ?? "").trim().replace(/\r\n?/g, "\n");
        if (typeof raw === "number" && (["bankAccount", "taxNumber"].includes(key) || !Number.isSafeInteger(raw))
          || ["bankAccount", "taxNumber", "contactPhone", "invoicePhone"].includes(key) && /^\d+(\.\d+)?e[+-]?\d+$/i.test(value)) {
          issues.push({ row: row.rowNumber, field: label, message: "数字可能丢失精度或前导零，请从原系统按文本重新导出" });
        }
        return value;
      });
      if (!values.some(Boolean)) issues.push({ row: row.rowNumber, field: "整行", message: "选中的列均为空，请核对映射或删除此行" });
      const line = values.map(quote).join(",") + "\n";
      nextLine += line.split("\n").length - 1;
      csv += line;
    }
    if (Buffer.byteLength(csv) > CUSTOMER_IMPORT_MAX_BYTES) throw failure("映射后的数据超过 256 KiB，请拆成较小的表格");
  }
  if (!issues.length) {
    const parsed = parseCustomerImportCsv(csv);
    if (parsed.rowCount !== rows.length) throw failure("校验后的客户数与原表不符，已停止导入");
    const errors = [...parsed.errors];
    if (!errors.length) errors.push(...await conflicts(db, scope.companyId, parsed.rows));
    for (const error of errors) {
      issues.push({ ...error, row: original.get(error.row) ?? error.row,
        message: error.message.replace(/第 (\d+) 行/g, (_, n) => "第 " + (original.get(Number(n)) ?? n) + " 行") });
    }
    preview.needsUpdate = parsed.rows.filter(row => !row.taxNumber).length;
    preview.sample = parsed.rows.slice(0, 3).map(row => ({
      row: original.get(row.rowNumber) ?? row.rowNumber, name: row.name, phone: masked(row.contactPhone), tax: masked(row.taxNumber),
    }));
  }
  preview.errors = issues.slice(0, 20);
  preview.errorCount = issues.length;
  if (issues.length) return { preview };
  if (confirmation === undefined) {
    const expires = Date.now() + REVIEW_MS;
    preview.reviewToken = expires + "." + sign(scope, input, mapping, csv, expires);
    return { preview };
  }
  const [timestamp, signature] = confirmation.split(".");
  const expires = Number(timestamp);
  if (!input.mapping || !/^\d{13}\.[0-9a-f]{64}$/.test(confirmation) || expires <= Date.now()
    || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(scope, input, mapping, csv, expires)))) {
    throw failure("核对已过期或文件、列、登录信息发生变化，请重新预检");
  }
  return { preview, csv };
}
