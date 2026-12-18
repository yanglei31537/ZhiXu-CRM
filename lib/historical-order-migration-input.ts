import { normalizeHistoricalOrderDate, type ExcelDateSystem } from "./business-date";

export type HistoricalMigrationIssue = { recordId?: number; field: string; code: string; message: string };
export type HistoricalSourceRecord = {
  id: number; revision: number; entityType: "order" | "order_item"; fileId: string; sourceDocumentId: string;
  sourceSheet: string; sourceRowNumber: number; fileName?: string; excelDateSystem?: ExcelDateSystem; normalized: Record<string, unknown>;
  customValues: Record<string, unknown>; decision: string; sourceHash: string; hasResult: boolean; mappingNeedsReview?: boolean;
};
export type HistoricalPreviewLine = {
  recordId: number; externalLineKey: string; productCode: string; productName: string; specification: string;
  unit: string; quantity: string; unitPrice: string; amountExcludingTax: string; taxAmount: string;
  amountIncludingTax: string; taxRate: string; customerCode: string; departmentCode: string;
  customerOrderNumber: string; status: string; invoiceStatus: string; paymentStatus: string;
  sourceSheet: string; sourceRowNumber: number;
};
export type HistoricalPartition = {
  partitionKey: string; customerId: number; customerGroupId: number; customerName: string;
  orgUnitId: number | null; orgUnitName: string; taxRate: string; lineCount: number;
  amountExcludingTax: string; taxAmount: string; amountIncludingTax: string;
};
export type HistoricalOutput = { id: number; orderNumber: string; customerId: number; orgUnitId: number | null; taxRate: string; amountIncludingTax: string };
export type HistoricalMigrationGroup = {
  externalOrderKey: string; sourceOrderNumber: string; businessDate: string; lineCount: number; headerCount: number;
  recordIds: number[]; groupFingerprint: string; state: "ready" | "blocked" | "committed";
  amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; issues: HistoricalMigrationIssue[];
  partitions: HistoricalPartition[]; sourceRecords: Array<{ recordId: number; fileId: string; sourceDocumentId: string; fileName?: string; sourceSheet: string; sourceRowNumber: number; entityType: string; revision: number }>;
  lines: HistoricalPreviewLine[]; includesLines: boolean; committed: null | { sourceGroupId: number; orders: HistoricalOutput[] };
};
export type HistoricalMigrationListing = {
  projectRevision: number; sourceProvider: string; groups: HistoricalMigrationGroup[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
  counts: { ready: number; blocked: number; committed: number }; issues: HistoricalMigrationIssue[];
  capabilities: { mode: "archive_only"; maxCommitGroups: 20; maxProjectRecords: 5000; stockReplayed: false; cashReplayed: false; invoiceReplayed: false };
};
export type HistoricalCommitResult = { projectRevision: number; replayed: boolean; results: Array<{ sourceGroupId: number; externalOrderKey: string; orders: HistoricalOutput[]; recordIds: number[] }> };
export type HistoricalDomainGroup = { group: HistoricalMigrationGroup; records: HistoricalSourceRecord[]; header: HistoricalSourceRecord | null; lines: HistoricalPreviewLine[] };
export const historicalText = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
export function historicalIssue(field: string, message: string, code = "historical_order_invalid", recordId?: number): HistoricalMigrationIssue { return { ...(recordId ? { recordId } : {}), field, message, code }; }

// Numeric spreadsheet cells are allowed only while their lexical decimal form is
// provably within the supported scale and conservative 15-significant-digit range.
export function historicalDecimal(value: unknown, scale: number, field: string): string {
  if (typeof value === "number" && (!Number.isFinite(value) || /e/i.test(String(value)) || String(value).replace(/[.\-]/g, "").replace(/^0+/, "").length > 15)) throw new RangeError(`${field}源数字超出可靠精度，请改为十进制文本核对`);
  const text = historicalText(value);
  if (!new RegExp(`^\\d{1,12}(?:\\.\\d{1,${scale}})?$`).test(text)) throw new RangeError(`${field}须明确填写非负十进制数，最多12位整数和${scale}位小数，不会自动舍入`);
  const [whole, fraction = ""] = text.split(".");
  return `${BigInt(whole)}.${fraction.padEnd(scale, "0")}`;
}
export function historicalScaled(value: string, scale: number) { const [whole, fraction = ""] = value.split("."); return BigInt(whole) * BigInt(10) ** BigInt(scale) + BigInt(fraction.padEnd(scale, "0")); }
export function historicalFixed(value: bigint, scale: number): string { const divisor = BigInt(10) ** BigInt(scale); return `${value / divisor}.${(value % divisor).toString().padStart(scale, "0")}`; }
export function historicalSum(lines: Array<{ amountExcludingTax: string; taxAmount: string; amountIncludingTax: string }>) {
  const total = (field: "amountExcludingTax" | "taxAmount" | "amountIncludingTax") => historicalFixed(lines.reduce((sum, line) => sum + historicalScaled(line[field], 2), BigInt(0)), 2);
  return { amountExcludingTax: total("amountExcludingTax"), taxAmount: total("taxAmount"), amountIncludingTax: total("amountIncludingTax") };
}
export function historicalSourceKey(record: HistoricalSourceRecord) { return historicalText(record.normalized.externalOrderKey) || historicalText(record.normalized.orderNumber); }
const statuses = { status: ["stored", "completed", "pending_review", "cancelled", "exception"], invoiceStatus: ["pending", "issued", "cancelled"], paymentStatus: ["unpaid", "partial", "paid"] } as const;

export function buildHistoricalOrderGroups(records: HistoricalSourceRecord[], options: { currency: string; priceBasis: string; today?: string }): HistoricalDomainGroup[] {
  const grouped = new Map<string, HistoricalSourceRecord[]>();
  for (const record of records) { const key = historicalSourceKey(record); grouped.set(key, [...(grouped.get(key) ?? []), record]); }
  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b, "zh-CN")).map(([externalOrderKey, source]) => {
    const headers = source.filter(r => r.entityType === "order"), details = source.filter(r => r.entityType === "order_item"), header = headers.length === 1 ? headers[0] : null;
    const issues: HistoricalMigrationIssue[] = [], lines: HistoricalPreviewLine[] = [], dates = new Set<string>();
    const issue = (record: HistoricalSourceRecord | null, field: string, message: string, code?: string) => issues.push(historicalIssue(field, message, code, record?.id));
    const safeText = (value: unknown, limit: number, label: string, required = false) => {
      const text = historicalText(value);
      if ((required && !text) || text.length > limit || /[\u0000-\u001f]/.test(text) || (value != null && !["string", "number"].includes(typeof value)) || (typeof value === "number" && !Number.isSafeInteger(value))) throw new RangeError(`${label}${required ? "必填，" : ""}最多${limit}字且不能含控制字符；数字编码必须是安全整数，否则须以文本提供`);
      return text;
    };
    if (!externalOrderKey || externalOrderKey.length > 200 || /[\u0000-\u001f]/.test(externalOrderKey)) issue(null, "externalOrderKey", "必须明确稳定的来源订单键，最多200字；不能用物理行号替代", "historical_order_key_missing");
    if (headers.length > 1) issue(null, "order", "同一来源订单存在多个头记录；请核对来源身份，不会自动合并", "historical_order_duplicate_header");
    if (!details.length) issue(null, "lines", "原单没有商品明细，不能只迁移一个金额空壳", "historical_order_lines_missing");
    if (options.currency !== "CNY") issue(null, "currency", "请明确确认本批币种为人民币 CNY；其他币种暂不支持", "historical_currency_required");
    if (options.priceBasis !== "tax_inclusive") issue(null, "priceBasis", "请明确确认本批单价为含税单价 tax_inclusive", "historical_price_basis_required");
    for (const record of source) {
      if (record.mappingNeedsReview) issue(record, "fieldMapping", "来源字段映射方向尚未确认，请先重新映射此工作表", "migration_mapping_direction_review");
      for (const field of ["externalOrderKey", "orderNumber", "customerCode", "departmentCode", "customerOrderNumber", "productCode", "externalLineKey", "lineNumber"]) {
        const v = record.normalized[field];
        if (typeof v === "number" && !Number.isSafeInteger(v)) issue(record, field, "来源标识超出数字的可靠精度或不是整数；必须使用文本编码，不能将舍入结果作为身份", "historical_identity_precision");
      }
      if (record.decision === "skip" || record.decision === "reuse") issue(record, "decision", "原单组含跳过或复用记录，不能声明完整归档；请先核对全部行", "historical_order_incomplete");
      for (const field of ["currency", "priceBasis"] as const) if (historicalText(record.normalized[field]) && historicalText(record.normalized[field]) !== options[field]) issue(record, field, "源字段与本批确认的币种或单价口径不同，不能自动转换", "historical_source_basis_mismatch");
    }
    const lineKeys = new Set<string>();
    const inherit = (record: HistoricalSourceRecord, field: string) => historicalText(record.normalized[field]) ? record.normalized[field] : header?.normalized[field];
    if (header) {
      const date = normalizeHistoricalOrderDate(header.normalized.orderDate, { excelDateSystem: header.excelDateSystem, today: options.today });
      if (date.issue) issue(header, "orderDate", "原单头日期缺失、无效或晚于今天；不能用迁移时间代替", "historical_order_date_invalid"); else dates.add(date.value);
    }
    for (const record of details) {
      try {
        const n = record.normalized, lineKey = safeText(historicalText(n.externalLineKey) ? n.externalLineKey : n.lineNumber, 200, "来源明细键", true);
        if (lineKeys.has(lineKey)) issue(record, "externalLineKey", "同一来源原单的明细键重复，不能自动删重或叠加", "historical_order_duplicate_line");
        lineKeys.add(lineKey);
        const dateValue = inherit(record, "orderDate"), date = normalizeHistoricalOrderDate(dateValue, { excelDateSystem: historicalText(n.orderDate) ? record.excelDateSystem : header?.excelDateSystem, today: options.today });
        if (date.issue) issue(record, "orderDate", "明细原业务日期缺失、无效或晚于今天", "historical_order_date_invalid"); else dates.add(date.value);
        const quantity = historicalDecimal(n.quantity, 4, "数量"), unitPrice = historicalDecimal(n.unitPrice, 4, "含税单价"), taxRate = historicalDecimal(n.taxRate, 6, "税率");
        const amountExcludingTax = historicalDecimal(n.amountExcludingTax, 2, "未税金额"), taxAmount = historicalDecimal(n.taxAmount, 2, "税额"), amountIncludingTax = historicalDecimal(n.amountIncludingTax, 2, "含税金额");
        if (historicalScaled(quantity, 4) <= BigInt(0)) issue(record, "quantity", "明细数量须大于零；负数退货不能按销售订单重放", "historical_quantity_invalid");
        if (historicalScaled(taxRate, 6) > BigInt(1000000)) issue(record, "taxRate", "税率须为0至1的小数", "historical_tax_rate_invalid");
        if (historicalScaled(amountExcludingTax, 2) + historicalScaled(taxAmount, 2) !== historicalScaled(amountIncludingTax, 2)) issue(record, "amountIncludingTax", "源未税额加税额不等于含税额；不会自动调差", "historical_amount_mismatch");
        const expectedGross = (historicalScaled(quantity, 4) * historicalScaled(unitPrice, 4) + BigInt(500000)) / BigInt(1000000);
        if (expectedGross !== historicalScaled(amountIncludingTax, 2)) issue(record, "unitPrice", "源数量×含税单价到分与源含税金额不一致；折扣或精度差异须先核对", "historical_price_mismatch");
        const expectedTax = (historicalScaled(amountExcludingTax, 2) * historicalScaled(taxRate, 6) + BigInt(500000)) / BigInt(1000000);
        const grossCents = historicalScaled(amountIncludingTax, 2), rate = historicalScaled(taxRate, 6), divisor = BigInt(1000000) + rate;
        const inclusiveTax = grossCents - (grossCents * BigInt(1000000) + divisor / BigInt(2)) / divisor;
        if (expectedTax !== historicalScaled(taxAmount, 2) && inclusiveTax !== historicalScaled(taxAmount, 2)) issue(record, "taxAmount", "源税额既不符合未税计税也不符合含税拆税到分规则；保留源值，请核对", "historical_tax_mismatch");
        const state: Record<string, string> = {};
        for (const field of Object.keys(statuses) as Array<keyof typeof statuses>) {
          const value = historicalText(inherit(record, field)); state[field] = value;
          if (!(statuses[field] as readonly string[]).includes(value)) issue(record, field, `请明确映射源状态为 ${statuses[field].join(" / ")}，不能猜测历史状态`, "historical_status_invalid");
          if (header && historicalText(header.normalized[field]) && historicalText(n[field]) && historicalText(header.normalized[field]) !== historicalText(n[field])) issue(record, field, "原单头与明细的历史状态不同，必须先核对，不能用明细覆盖原单状态", "historical_header_state_conflict");
        }
        lines.push({ recordId: record.id, externalLineKey: lineKey, productCode: safeText(n.productCode, 100, "源商品编码"), productName: safeText(n.productName, 200, "源商品名称", true), specification: safeText(n.specification, 200, "规格"), unit: safeText(n.unit, 32, "源单位", true), quantity, unitPrice, amountExcludingTax, taxAmount, amountIncludingTax, taxRate, customerCode: safeText(inherit(record, "customerCode"), 100, "客户编码", true), departmentCode: safeText(inherit(record, "departmentCode"), 100, "部门编码"), customerOrderNumber: safeText(inherit(record, "customerOrderNumber"), 120, "客户订单号"), status: state.status, invoiceStatus: state.invoiceStatus, paymentStatus: state.paymentStatus, sourceSheet: record.sourceSheet, sourceRowNumber: record.sourceRowNumber });
      } catch (error) { issue(record, "line", error instanceof Error ? error.message : "明细无效", "historical_line_invalid"); }
    }
    if (dates.size > 1) issue(null, "orderDate", "同一来源订单日期冲突，必须核对原单身份，不能按不同日期暗中拆单", "historical_order_date_conflict");
    const amounts = historicalSum(lines);
    if (historicalScaled(amounts.amountIncludingTax, 2) > BigInt("99999999999999")) issue(null, "amountIncludingTax", "原单总额超出支持范围", "historical_amount_out_of_range");
    if (header) {
      const n = header.normalized;
      if (["amountExcludingTax", "taxAmount", "amountIncludingTax"].some(k => historicalText(n[k]))) {
        for (const field of ["amountExcludingTax", "taxAmount", "amountIncludingTax"] as const) try {
          if (historicalDecimal(n[field], 2, `原单头${field}`) !== amounts[field]) issue(header, field, "原单头源金额与全部明细合计不一致，可能存在漏行或重复行", "historical_header_amount_mismatch");
        } catch (e) { issue(header, field, e instanceof Error ? e.message : "原单总额无效", "historical_header_amount_invalid"); }
      }
      if (historicalText(n.sourceLineCount) && (!/^[1-9]\d*$/.test(historicalText(n.sourceLineCount)) || Number(n.sourceLineCount) !== details.length)) issue(header, "sourceLineCount", "源明细总行数与实际归组行数不一致", "historical_line_count_mismatch");
    }
    const sourceNumbers = [...new Set(source.map(r => historicalText(r.normalized.orderNumber)).filter(Boolean))];
    if (sourceNumbers.some(n => n.length > 200 || /[\u0000-\u001f]/.test(n))) issue(null, "orderNumber", "原始订单号最多200字且不能含控制字符", "historical_order_number_invalid");
    if (sourceNumbers.length > 1) issue(null, "orderNumber", "同一来源订单键对应多个不同原单号，请核对来源身份", "historical_order_number_conflict");
    const group: HistoricalMigrationGroup = { externalOrderKey, sourceOrderNumber: sourceNumbers.length === 1 ? sourceNumbers[0] : externalOrderKey, businessDate: dates.size === 1 ? [...dates][0] : "", lineCount: details.length, headerCount: headers.length, recordIds: source.map(r => r.id).sort((a,b) => a-b), groupFingerprint: "", state: issues.length ? "blocked" : "ready", ...amounts, issues, partitions: [], sourceRecords: source.map(r => ({ recordId: r.id, fileId: r.fileId, sourceDocumentId: r.sourceDocumentId, fileName: r.fileName, sourceSheet: r.sourceSheet, sourceRowNumber: r.sourceRowNumber, entityType: r.entityType, revision: r.revision })), lines, includesLines: true, committed: null };
    return { group, records: source, header, lines };
  });
}
