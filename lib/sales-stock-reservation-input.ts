import { AuthError } from "./auth";
import { assertOnlyKeys, optionalText, plainObject, requiredText } from "./enterprise-api-security";

const scale = BigInt(1_000_000);
export function reservationQuantity(value: unknown, label = "预占数量") {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(text)) throw new AuthError(`${label}须为最多14位整数、6位小数的精确正数，小数请使用文本`, 400, "invalid_reservation_quantity");
  const units = reservationUnits(text);
  if (units <= BigInt(0)) throw new AuthError(`${label}必须大于零`, 400, "invalid_reservation_quantity");
  return reservationText(units);
}
export function reservationUnits(value: string) {
  if (!/^\d+(?:\.\d{1,6})?$/.test(value)) throw new Error("Invalid exact stock quantity");
  const [integer, fraction = ""] = value.split(".");
  return BigInt(integer) * scale + BigInt(fraction.padEnd(6, "0"));
}
export function reservationText(value: bigint) {
  const fraction = (value % scale).toString().padStart(6, "0").replace(/0+$/, "");
  return `${value / scale}${fraction ? `.${fraction}` : ""}`;
}
function identifier(value: unknown, label: string) {
  if (!((typeof value === "number" && Number.isInteger(value)) || (typeof value === "string" && /^[1-9]\d{0,9}$/.test(value)))) throw new AuthError(`${label}无效`, 400, "invalid_identifier");
  const id = Number(value);
  if (id < 1 || id > 2_147_483_647) throw new AuthError(`${label}无效`, 400, "invalid_identifier");
  return id;
}
export function parseReservationMutation(payload: Record<string, unknown>, action: "reserve_stock" | "release_stock") {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason", "lines", ...(action === "reserve_stock" ? ["warehouseId"] : [])]);
  const reason = requiredText(payload.reason, "操作原因", 500);
  if (reason.length < 4) throw new AuthError("操作原因至少4个字符", 400, "reason_too_short");
  if (!Array.isArray(payload.lines) || payload.lines.length < 1 || payload.lines.length > 100) throw new AuthError("预占或释放明细须为1–100行", 400, "invalid_reservation_lines");
  const seen = new Set<number>();
  const lines = payload.lines.map((entry, index) => {
    const row = plainObject(entry, `第${index + 1}行`);
    assertOnlyKeys(row, action === "reserve_stock" ? ["orderItemId", "quantity", "batchNumber"] : ["reservationId", "quantity"]);
    const id = identifier(action === "reserve_stock" ? row.orderItemId : row.reservationId, "来源明细");
    if (seen.has(id)) throw new AuthError("同一来源明细本次只能出现一次，不同批次请分次操作", 400, "duplicate_reservation_line");
    seen.add(id);
    const quantity = reservationQuantity(row.quantity);
    return { id, quantity, batchNumber: action === "reserve_stock" ? optionalText(row.batchNumber, "批次", 100) : "" };
  });
  return { reason, lines, warehouseId: action === "reserve_stock" ? identifier(payload.warehouseId, "预占仓库") : null };
}

/** Original reservation IDs are already ordered by creation time then ID. */
export function allocateReservationConsumption(rows: { id: number; remainingQuantity: string }[], quantity: string) {
  let left = reservationUnits(quantity);
  const events: { reservationId: number; quantity: string }[] = [];
  for (const row of rows) {
    if (left === BigInt(0)) break;
    const available = reservationUnits(row.remainingQuantity);
    const amount = available < left ? available : left;
    if (amount > BigInt(0)) events.push({ reservationId: row.id, quantity: reservationText(amount) });
    left -= amount;
  }
  return { events, consumedQuantity: reservationText(reservationUnits(quantity) - left), unreservedQuantity: reservationText(left) };
}
