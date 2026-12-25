import type { QuotationOutputDocument } from "./quotation-output";

type Quote = QuotationOutputDocument["quote"];
export const decisions = { accept: "接受报价", decline: "拒绝报价", revise: "要求修改" } as const;
export type Decision = keyof typeof decisions;
export const receiptStates = {
  pending: "未发起", issued: "链接待回复", expired: "链接已截止", revoked: "已撤销",
  invalid: "已失效", unavailable: "未批准", accept: "已接受", decline: "已拒绝", revise: "要求修改",
};
export type ReceiptState = keyof typeof receiptStates;
export type CurrentReceipt = { revision: number; state: ReceiptState; expiresOn: string | null };
export function conversionBlockedBy(state: ReceiptState) {
  if (state === "decline" || state === "revise") {
    return "此版本" + receiptStates[state] + "，不能转单。请另制报价并重新提交审批。";
  }
  if (state === "issued") return "请等待回复，或撤销链接并登记线下回执后再转单。";
  if (state === "invalid" || state === "unavailable") return "仅已批准且有效的当前报价可转单。";
  return "";
}
export type ReceiptSummary = {
  id: number; quoteNumber: string; customerName: string; revision: number; status: string;
  validUntil: string; lastId: number; state: ReceiptState; expiresOn: string | null;
};
export type ReceiptEvent = {
  id: number; kind: "issue" | "revoke" | "online" | "offline"; revision: number; linkId: number | null;
  decision: Decision | null; actor: string; respondent: string; memo: string; createdAt: string; expiresOn: string | null;
};
export type ReceiptDetail = ReceiptSummary & {
  ownerId: number; today: string; deadline: string; snapshot: ReceiptSnapshot;
  versions: { revision: number; action: string }[]; events: ReceiptEvent[]; hasOlder: boolean;
};

// Keep this positive list independent of additions to internal quotation models.
export function receiptSnapshot(q: Quote, seller: string, shareNotes: boolean) {
  return {
    seller, customerName: q.customerName, quoteNumber: q.quoteNumber, revision: q.revision,
    quoteDate: q.quoteDate, validUntil: q.validUntil, notes: shareNotes ? q.notes : "",
    amountExcludingTax: q.amountExcludingTax, taxAmount: q.taxAmount, amountIncludingTax: q.amountIncludingTax,
    lines: q.lines.map(l => ({
      lineNumber: l.lineNumber, productName: l.productName, productCode: l.productCode, specification: l.specification,
      unit: l.unit, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate,
      amountExcludingTax: l.amountExcludingTax, taxAmount: l.taxAmount, amountIncludingTax: l.amountIncludingTax,
      notes: shareNotes ? l.notes : "",
    })),
  };
}
export type ReceiptSnapshot = ReturnType<typeof receiptSnapshot>;

export function displayTax(value: string) {
  const [whole, fraction = ""] = value.split(".");
  const digits = fraction.padEnd(2, "0");
  const decimal = digits.slice(2).replace(/0+$/, "");
  return Number(whole + digits.slice(0, 2)) + (decimal ? "." + decimal : "") + "%";
}

export type ReceiptChange = { item: string; field: string; before: string; after: string };
const lineFields = [
  ["productName", "商品"], ["specification", "规格"], ["unit", "单位"], ["quantity", "数量"],
  ["unitPrice", "含税单价"], ["taxRate", "税率"], ["amountIncludingTax", "价税合计"], ["notes", "行条款 / 备注"],
] as const;
const headerFields = [
  ["customerName", "客户"], ["orgUnitName", "采购部门"], ["quoteDate", "报价日期"],
  ["validUntil", "有效期"], ["notes", "报价条款 / 备注"], ["amountIncludingTax", "价税合计"],
  ["amountExcludingTax", "未税合计"], ["taxAmount", "税额合计"],
] as const;

// Editing a draft recreates its database line IDs. Pair exact rows first, then
// compare remaining occurrences of the same product code in document order.
export function compareReceiptQuotes(before: Quote, after: Quote) {
  const changes: ReceiptChange[] = [];
  for (const [key, field] of headerFields) {
    if (before[key] !== after[key]) changes.push({ item: "整单", field, before: before[key], after: after[key] });
  }
  const remaining = new Set(after.lines);
  const unmatched = before.lines.filter(line => {
    const exact = Array.from(remaining).find(row => row.productCode === line.productCode &&
      lineFields.every(([key]) => row[key] === line[key]));
    if (!exact) return true;
    remaining.delete(exact);
    if (line.lineNumber !== exact.lineNumber) changes.push({
      item: line.productCode + " · " + line.productName, field: "行号",
      before: String(line.lineNumber), after: String(exact.lineNumber),
    });
    return false;
  });
  const describe = (l: Quote["lines"][number]) => lineFields.map(([key, field]) =>
    field + " " + (key === "taxRate" ? displayTax(l[key]) : l[key] || "—")).join(" · ");
  for (const line of unmatched) {
    const next = Array.from(remaining).find(row => row.productCode === line.productCode);
    if (!next) {
      changes.push({ item: "第 " + line.lineNumber + " 行 · " + line.productCode, field: "移除", before: describe(line), after: "" });
      continue;
    }
    remaining.delete(next);
    const item = "#" + line.lineNumber + (line.lineNumber !== next.lineNumber ? " → #" + next.lineNumber : "") +
      " · " + line.productCode + " " + line.productName;
    for (const [key, field] of lineFields) {
      if (line[key] === next[key]) continue;
      changes.push({ item, field, before: key === "taxRate" ? displayTax(line[key]) : line[key],
        after: key === "taxRate" ? displayTax(next[key]) : next[key] });
    }
  }
  for (const line of remaining) {
    changes.push({ item: "第 " + line.lineNumber + " 行 · " + line.productCode, field: "新增", before: "", after: describe(line) });
  }
  return changes;
}
