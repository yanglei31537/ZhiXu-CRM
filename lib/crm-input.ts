import { isStrictCalendarDate } from "./business-date";

export const CRM_STAGES = ["new", "contacted", "qualified", "proposal", "won", "lost"] as const;
export type CrmStage = typeof CRM_STAGES[number];
export const STAGE_NAMES: Record<CrmStage, string> = {
  new: "新线索", contacted: "已联系", qualified: "需求确认", proposal: "方案报价", won: "赢单", lost: "失单",
};
export const LOSS_CATEGORIES = ["预算或价格", "需求不符", "竞品胜出", "交付周期", "项目暂停", "联系中断", "其他"] as const;
export type LossCategory = typeof LOSS_CATEGORIES[number];
export const CRM_KINDS = ["call", "email", "meeting", "note", "task"] as const;
export const CRM_ENTITIES = ["contact", "opportunity", "activity"] as const;
export type CrmEntity = typeof CRM_ENTITIES[number];

export function crmAmount(value: unknown): string {
  const raw = String(value ?? "0").trim();
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(raw)) throw new Error("预计金额须为非负数字，最多 14 位整数和 2 位小数");
  const [whole, fraction = ""] = raw.split(".");
  return `${BigInt(whole).toString()}.${fraction.padEnd(2, "0")}`;
}

export function crmDate(value: unknown, label: string, required = false): string | null {
  if (value == null || value === "") { if (required) throw new Error(`请填写${label}`); return null; }
  if (!isStrictCalendarDate(value) || value < "1900-01-01") throw new Error(`${label}不是有效日期`);
  return value;
}

export function validateCrmStageChange(before: CrmStage, next: CrmStage, canCorrect: boolean) {
  if (!CRM_STAGES.includes(before) || !CRM_STAGES.includes(next)) throw new Error("商机阶段无效");
  if (canCorrect) return;
  if (before === "won" || before === "lost") throw new Error("已结束商机仅管理员可以重新开启");
  if (before === next) return;
  if (next !== "lost" && CRM_STAGES.indexOf(next) < CRM_STAGES.indexOf(before)) throw new Error("回退商机阶段需要管理员更正权限");
}
