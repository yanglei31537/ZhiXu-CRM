// Sales prices include tax. Round each line to cents before summing the order.
// Fixed-point arithmetic avoids binary floating-point errors in financial inputs.
export type SalesOrderLine = {
  productId: number | null; productCode: string; productName: string; specification: string;
  quantity: number; unit: string; unitPrice: number; amountExcludingTax: number;
  taxAmount: number; amountIncludingTax: number; taxRate: number;
};

function scaled(value: unknown, scale: number, label: string) {
  const text = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  const pattern = new RegExp(`^\\d{1,12}(?:\\.\\d{1,${scale}})?$`);
  if (!pattern.test(text)) throw new RangeError(`${label}须为非负数，最多 ${scale} 位小数`);
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * BigInt(10 ** scale) + BigInt(fraction.padEnd(scale, "0"));
}

function divideRounded(numerator: bigint, denominator: bigint) {
  return (numerator + denominator / BigInt(2)) / denominator;
}

function textField(value: unknown, max: number, label: string, required = false) {
  const result = value == null ? "" : typeof value === "string" ? value.trim() : "";
  if ((required && !result) || result.length > max) throw new RangeError(`${label}${required ? "不能为空且" : ""}不能超过 ${max} 字`);
  return result;
}

export function calculateSalesLine(quantity: unknown, unitPrice: unknown, taxRate: unknown) {
  const qty = scaled(quantity, 4, "数量");
  const price = scaled(unitPrice, 4, "含税单价");
  const rate = scaled(taxRate, 6, "税率");
  if (qty <= BigInt(0)) throw new RangeError("数量必须大于零");
  if (rate > BigInt(1_000_000)) throw new RangeError("税率不能超过 100%");
  const grossCents = divideRounded(qty * price, BigInt(1_000_000));
  if (grossCents <= BigInt(0) || grossCents > BigInt("99999999999999")) throw new RangeError("商品行含税金额须在 0.01 至 999999999999.99 之间");
  const netCents = divideRounded(grossCents * BigInt(1_000_000), BigInt(1_000_000) + rate);
  return {
    quantity: Number(qty) / 10000, unitPrice: Number(price) / 10000, taxRate: Number(rate) / 1000000,
    amountExcludingTax: Number(netCents) / 100, taxAmount: Number(grossCents - netCents) / 100,
    amountIncludingTax: Number(grossCents) / 100,
  };
}

export function parseSalesOrderLines(value: unknown, defaultTaxRate: unknown): SalesOrderLine[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 200) throw new RangeError("订单明细最多 200 行");
  return value.map((entry, index) => {
    try {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new RangeError("商品行格式无效");
      const item = entry as Record<string, unknown>;
      const productId = item.productId == null || item.productId === "" ? null : Number(item.productId);
      if (productId !== null && (!Number.isSafeInteger(productId) || productId <= 0)) throw new RangeError("商品编号无效");
      const calculation = calculateSalesLine(item.quantity, item.unitPrice, item.taxRate ?? defaultTaxRate);
      if (calculation.taxRate !== Number(defaultTaxRate)) throw new RangeError("同一订单的税率必须一致，不同税率请分别开单");
      if (item.amountIncludingTax != null && scaled(item.amountIncludingTax, 2, "含税金额") !== BigInt(Math.round(calculation.amountIncludingTax * 100))) {
        throw new RangeError("含税金额必须等于数量乘以含税单价，折扣请计入单价");
      }
      return { productId, productCode: textField(item.productCode, 100, "商品编码"),
        productName: textField(item.productName, 200, "商品名称", true),
        specification: textField(item.specification, 200, "规格"), unit: textField(item.unit, 32, "单位"), ...calculation };
    } catch (error) { throw new RangeError(`第 ${index + 1} 行：${error instanceof Error ? error.message : "商品资料无效"}`); }
  });
}

export function sumSalesOrderLines(lines: SalesOrderLine[]) {
  const sum = (field: "amountIncludingTax" | "amountExcludingTax" | "taxAmount") =>
    lines.reduce((total, line) => total + BigInt(Math.round(line[field] * 100)), BigInt(0));
  const gross = sum("amountIncludingTax");
  if (gross > BigInt("99999999999999")) throw new RangeError("订单总金额超出支持范围");
  return { amountIncludingTax: Number(gross) / 100, amountExcludingTax: Number(sum("amountExcludingTax")) / 100, taxAmount: Number(sum("taxAmount")) / 100 };
}
