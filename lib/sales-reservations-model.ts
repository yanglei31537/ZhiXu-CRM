import type { SalesReservationStatus } from "./sales-reservations-types";

export const SALES_RESERVATION_STATUS_LABELS: Record<SalesReservationStatus, string> = {
  active: "未动用有效", partial: "部分释放或发货，仍有余量", released: "全部释放", consumed: "全部发货消耗", closed: "释放与发货合计结清",
};
/** Fixed-point conversion accepts decimal strings only; never round source quantities. */
export function reservationQuantityUnits(value: string): bigint {
  if (typeof value !== "string" || !/^\d{1,32}(?:\.\d{1,6})?$/.test(value)) throw new Error("预占数量格式无效");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * BigInt(1_000_000) + BigInt(fraction.padEnd(6, "0"));
}
export function reservationQuantityString(value: bigint): string {
  if (value < BigInt(0)) throw new Error("预占余量不能为负数");
  return `${value / BigInt(1_000_000)}.${String(value % BigInt(1_000_000)).padStart(6, "0")}`;
}
export function reservationQuantities(quantity: string, released: string, consumed: string) {
  const original = reservationQuantityUnits(quantity), releasedUnits = reservationQuantityUnits(released), consumedUnits = reservationQuantityUnits(consumed);
  const remaining = original - releasedUnits - consumedUnits;
  if (original <= BigInt(0) || remaining < BigInt(0)) throw new Error("预占累计数量不一致，请核对原始记录");
  const status: SalesReservationStatus = remaining > BigInt(0) ? releasedUnits + consumedUnits === BigInt(0) ? "active" : "partial"
    : consumedUnits === BigInt(0) ? "released" : releasedUnits === BigInt(0) ? "consumed" : "closed";
  return { quantity: reservationQuantityString(original), releasedQuantity: reservationQuantityString(releasedUnits), consumedQuantity: reservationQuantityString(consumedUnits), remainingQuantity: reservationQuantityString(remaining), status };
}
