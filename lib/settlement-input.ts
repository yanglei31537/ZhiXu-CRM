export function settlementMoney(value: unknown, label = "金额") {
  if (typeof value !== "string" || !/^\d{1,14}(?:\.\d{1,2})?$/.test(value.trim())) throw new Error(`${label}须为最多 14 位整数、2 位小数的金额字符串`);
  const [whole, part = ""] = value.trim().split(".");
  const cents = BigInt(whole) * BigInt(100) + BigInt(part.padEnd(2, "0"));
  if (cents <= BigInt(0)) throw new Error(`${label}必须大于零`);
  return `${BigInt(whole)}.${part.padEnd(2, "0")}`;
}
