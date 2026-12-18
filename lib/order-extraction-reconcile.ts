export type ExtractionRowType = "detail" | "subtotal" | "grand_total";

export type ReconcileExtractionRow = {
  rowKey: string;
  rowNumber: number;
  rowType: ExtractionRowType;
  amountIncludingTax: number;
  customerGroupId?: number | null;
  customerId?: number | null;
  orgUnitId?: number | null;
};

export type ExtractionReconciliationIssue = {
  code: "duplicate_row_key" | "missing_detail" | "subtotal_mismatch" | "grand_total_mismatch" | "multiple_grand_totals";
  rowKey?: string;
  message: string;
  expected?: number;
  actual?: number;
  difference?: number;
};

export type ExtractionReconciliation = {
  ok: boolean;
  detailCount: number;
  detailAmount: number;
  controlAmount: number;
  issues: ExtractionReconciliationIssue[];
};

export type OrgUnitMatchCandidate = {
  id: number;
  companyId: number;
  customerGroupId: number;
  customerId: number;
  name: string;
  status?: string;
};

/**
 * Reconciles extracted source rows without ever treating source totals as ledger
 * rows. The returned detailAmount is the only amount callers may post.
 */
export function reconcileExtractionRows(
  rows: readonly ReconcileExtractionRow[],
  tolerance = 0.01,
): ExtractionReconciliation {
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) throw new Error("对账容差无效");
  const issues: ExtractionReconciliationIssue[] = [];
  const seenKeys = new Set<string>();
  for (const row of rows) {
    if (seenKeys.has(row.rowKey)) {
      issues.push({ code: "duplicate_row_key", rowKey: row.rowKey, message: `源行标识重复：${row.rowKey}` });
    }
    seenKeys.add(row.rowKey);
  }

  const details = rows.filter(row => row.rowType === "detail");
  const subtotals = rows.filter(row => row.rowType === "subtotal");
  const grandTotals = rows.filter(row => row.rowType === "grand_total");
  const detailAmount = roundMoney(details.reduce((sum, row) => sum + row.amountIncludingTax, 0));
  if (!details.length) issues.push({ code: "missing_detail", message: "识别结果没有可入账的明细行" });
  if (grandTotals.length > 1) {
    issues.push({ code: "multiple_grand_totals", message: "同一份总表只能包含一个公司总计行" });
  }

  for (const subtotal of subtotals) {
    const scopedDetails = details.filter(detail => sameSubtotalScope(detail, subtotal));
    const expected = roundMoney(scopedDetails.reduce((sum, row) => sum + row.amountIncludingTax, 0));
    const actual = roundMoney(subtotal.amountIncludingTax);
    const difference = roundMoney(actual - expected);
    if (!scopedDetails.length || Math.abs(difference) > tolerance + Number.EPSILON) {
      issues.push({
        code: "subtotal_mismatch",
        rowKey: subtotal.rowKey,
        message: `第 ${subtotal.rowNumber} 行小计与对应明细不一致`,
        expected,
        actual,
        difference,
      });
    }
  }

  for (const grandTotal of grandTotals) {
    const actual = roundMoney(grandTotal.amountIncludingTax);
    const difference = roundMoney(actual - detailAmount);
    if (Math.abs(difference) > tolerance + Number.EPSILON) {
      issues.push({
        code: "grand_total_mismatch",
        rowKey: grandTotal.rowKey,
        message: `第 ${grandTotal.rowNumber} 行公司总计与全部明细不一致`,
        expected: detailAmount,
        actual,
        difference,
      });
    }
  }

  return {
    ok: issues.length === 0,
    detailCount: details.length,
    detailAmount,
    controlAmount: roundMoney([...subtotals, ...grandTotals].reduce((sum, row) => sum + row.amountIncludingTax, 0)),
    issues,
  };
}

/** Department names are only meaningful inside one purchasing entity. */
export function matchOrgUnitWithinCustomer(
  candidates: readonly OrgUnitMatchCandidate[],
  input: { companyId: number; customerGroupId: number; customerId: number; name: string },
) {
  const expectedName = normalizeName(input.name);
  if (!expectedName) return { kind: "missing" as const, matches: [] as OrgUnitMatchCandidate[] };
  const matches = candidates.filter(candidate =>
    candidate.companyId === input.companyId
    && candidate.customerGroupId === input.customerGroupId
    && candidate.customerId === input.customerId
    && candidate.status !== "archived"
    && normalizeName(candidate.name) === expectedName,
  );
  if (matches.length === 1) return { kind: "matched" as const, unit: matches[0], matches };
  return matches.length === 0
    ? { kind: "missing" as const, matches }
    : { kind: "ambiguous" as const, matches };
}

function sameSubtotalScope(detail: ReconcileExtractionRow, subtotal: ReconcileExtractionRow) {
  if (subtotal.customerGroupId != null && detail.customerGroupId !== subtotal.customerGroupId) return false;
  if (subtotal.customerId != null && detail.customerId !== subtotal.customerId) return false;
  if (subtotal.orgUnitId != null && detail.orgUnitId !== subtotal.orgUnitId) return false;
  return true;
}

function normalizeName(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("zh-CN");
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
