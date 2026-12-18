export function buildSplitCustomerOrderNumber(sourceNumber: string, orgUnitId: number | null, taxRate: number, orderDate: string) {
  const suffix = `~U${orgUnitId ?? 0}-T${Math.round(taxRate * 1_000_000)}-D${orderDate.replaceAll("-", "")}`;
  return `${sourceNumber.slice(0, Math.max(0, 120 - suffix.length))}${suffix}`;
}
