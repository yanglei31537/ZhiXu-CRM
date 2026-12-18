/** Quote all cells; neutralize spreadsheet formulas even after leading whitespace. */
export function csvCell(value: string): string {
  const safeValue = /^[=+\-@]/.test(value.trimStart()) ? `'${value}` : value;
  return `"${safeValue.replaceAll('"', '""')}"`;
}
