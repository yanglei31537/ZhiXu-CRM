import type { CrmStage, LossCategory } from "./crm-input";
export const MIN_FORECAST_SAMPLE = 5;
export const FORECAST_PAGE_SIZE = 6;
export const isOpenStage = (stage: CrmStage) => stage !== "won" && stage !== "lost";

export type ForecastCard = {
  id: number; revision: number; title: string; customerName: string; customerId: number | null;
  ownerUserId: number | null; ownerName: string; stage: CrmStage; stageDays: number | null;
  expectedAmount: string; expectedCloseDate: string | null; nextFollowUpDate: string | null;
  lossCategory: LossCategory | null; reason: string;
  orders?: { count: number; amount: string; firstId: number };
};
export type ForecastLane = {
  stage: CrmStage; count: number; amount: string; page: number; cards: ForecastCard[];
  history?: { won: number; total: number; rate: string | null };
  open?: { count: number; amount: string; weighted: string | null };
};
export type Forecast = {
  companyId: number; today: string; owners: { id: number; name: string }[];
  lanes: ForecastLane[]; losses: { category: LossCategory | "未分类"; count: number; amount: string }[];
  sales?: {
    openCount: number; openAmount: string; weighted: string | null; pendingCount: number; pendingAmount: string;
    orderCount: number; orderAmount: string; netPaid?: string;
  };
};

// PostgreSQL numerics are strings. Round once per stage, using the actual fraction.
function cents(amount: string) {
  if (!/^-?\d+(\.\d{1,2})?$/.test(amount)) throw new Error("金额格式无效");
  const [whole, part = ""] = amount.replace("-", "").split(".");
  return BigInt(whole + part.padEnd(2, "0")) * BigInt(amount.startsWith("-") ? -1 : 1);
}
function decimal(value: bigint) {
  const digits = value.toString().replace("-", "").padStart(3, "0");
  return (value < BigInt(0) ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
}
export function sumMoney(amounts: string[]) {
  return decimal(amounts.reduce((sum, value) => sum + cents(value), BigInt(0)));
}
export function weightStage(amount: string, won: number, total: number) {
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(won) || won < 0 || won > total) throw new Error("商机样本数无效");
  if (total < MIN_FORECAST_SAMPLE) return { rate: null, weighted: null };
  const weight = (value: bigint) => decimal((value * BigInt(won) + BigInt(Math.floor(total / 2))) / BigInt(total));
  return { rate: weight(BigInt(10000)) + "%", weighted: weight(cents(amount)) };
}
export function summarizeOpen(lanes: ForecastLane[]) {
  const open = lanes.flatMap(lane => lane.open && lane.open.count ? [lane.open] : []);
  const pending = open.filter(item => item.weighted === null);
  const weighted = open.flatMap(item => item.weighted === null ? [] : [item.weighted]);
  return {
    openCount: open.reduce((sum, item) => sum + item.count, 0), openAmount: sumMoney(open.map(item => item.amount)),
    weighted: weighted.length ? sumMoney(weighted) : null,
    pendingCount: pending.reduce((sum, item) => sum + item.count, 0), pendingAmount: sumMoney(pending.map(item => item.amount)),
  };
}
