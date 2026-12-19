type ReceiptPrice = { id: number; receivedQuantity: string; remainingQuantity: string; unitPrice: string; taxRate: string };

const million = BigInt(1_000_000);
function exact(value: string) {
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * million + BigInt(fraction.padEnd(6, "0"));
}

// Match the receipt SQL: round cumulative net and its tax to cents, then
// subtract the previous posted amounts. A split delivery can differ by a cent.
function cumulative(qty: bigint, price: bigint, rate: bigint) {
  const divisor = BigInt(10_000_000_000);
  const net = (qty * price + divisor / BigInt(2)) / divisor;
  const tax = (net * rate + million / BigInt(2)) / million;
  return net + tax;
}

export function purchaseCreditPreview(lines: ReceiptPrice[], received: Record<number, { quantity: string }>): string | null {
  let cents = BigInt(0);
  for (const line of lines) {
    const value = received[line.id]?.quantity.trim();
    if (!value) continue;
    const added = exact(value), prior = exact(line.receivedQuantity), remaining = exact(line.remainingQuantity);
    const price = exact(line.unitPrice), rate = exact(line.taxRate);
    if (added === null || prior === null || remaining === null || added > remaining || price === null || rate === null || rate > million) return null;
    cents += cumulative(prior + added, price, rate) - cumulative(prior, price, rate);
  }
  return String(cents / BigInt(100)) + "." + String(cents % BigInt(100)).padStart(2, "0");
}
