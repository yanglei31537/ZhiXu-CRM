// Shared catalogue used by the definition editor, sales form, server and reports.
// A field's identity and explicit role, never its display name, decide what it does.
export const ruleLabels = {
  record: "仅记录",
  group: "按选项统计笔数和销售额",
  sum: "数值独立求和",
  ratio: "按含税销售额 × 比例计算",
  credit: "匹配时赊销并确认应收",
} as const;
export type RuleKind = keyof typeof ruleLabels;
export type SalesFieldRule = { kind: RuleKind; match?: string };
export type FieldSnapshot = SalesFieldRule & { fieldKey: string; label: string; revision: number };
export type SalesField = {
  fieldKey: string; label: string; revision?: number; dataType: string; options: unknown[];
  validation: Record<string,unknown>;
};
export function ruleChoices(entity: string, type: string) {
  const choices: RuleKind[] = ["record"];
  if (!["order","order_item"].includes(entity)) return choices;
  if (type === "number") choices.push("sum", "ratio");
  if (type === "boolean" || type === "select") {
    choices.push("group");
    if (entity === "order") choices.push("credit");
  }
  return choices;
}

export function parseFieldRule(entity: string, type: string, options: unknown[], input: unknown): SalesFieldRule {
  if (input === undefined) return {kind:"record"};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RangeError("请选择字段用途");
  const rule = input as Record<string, unknown>;
  if (Object.keys(rule).some(key => key !== "kind" && key !== "match") ||
      !ruleChoices(entity, type).includes(rule.kind as RuleKind)) throw new RangeError("该对象或字段类型不支持此用途");
  if (rule.kind === "credit" && type === "select") {
    if (typeof rule.match !== "string" || !rule.match || !options.includes(rule.match)) throw new RangeError("请从单选项中指定赊销对应的值");
    return {kind:"credit",match:rule.match};
  }
  if (rule.match !== undefined) throw new RangeError("只有赊销单选字段能指定匹配值");
  return {kind:rule.kind as RuleKind};
}

export function fieldRule(field: Pick<SalesField,"validation">): SalesFieldRule {
  return (field.validation?.calculation ?? {kind:"record"}) as SalesFieldRule;
}
export function fieldVersion(fields: Pick<SalesField,"fieldKey"|"revision">[]) {
  return fields.map(field => field.fieldKey + ":" + field.revision).sort().join("|");
}
export function isCredit(rule: SalesFieldRule, value: unknown) {
  return rule.kind === "credit" && value === (rule.match ?? true);
}
export function requiresCredit(fields: SalesField[], values: Record<string,unknown>) {
  return fields.some(f => isCredit(fieldRule(f), values[f.fieldKey]));
}
export function hasFieldValue(value: unknown) {
  return value != null && (typeof value !== "string" || !!value.trim()) && (!Array.isArray(value) || value.length > 0);
}
export function scaledMetric(value: unknown, kind: RuleKind) {
  if (typeof value !== "number" || !Number.isFinite(value) || !/^-?\d{1,11}(?:\.\d{1,4})?$/.test(String(value)))
    throw new RangeError("统计数字最多 11 位整数和 4 位小数");
  if (kind === "ratio" && (value < 0 || value > 100)) throw new RangeError("销售比例请填写 0 到 100 之间的百分数");
  const [whole,part=""] = String(Math.abs(value)).split(".");
  return BigInt(whole + part.padEnd(4, "0")) * BigInt(value < 0 ? -1 : 1);
}
export function salesCents(value: string) {
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(value)) throw new RangeError("销售金额格式错误，最多两位小数");
  const [whole,part=""] = value.split(".");
  return BigInt(whole + part.padEnd(2, "0"));
}
export function ratioCents(gross: bigint, value: unknown) {
  return (gross * scaledMetric(value, "ratio") + BigInt(500000)) / BigInt(1000000);
}
export function asDecimal(value: bigint, digits: number) {
  const raw = (value < BigInt(0) ? -value : value).toString().padStart(digits + 1, "0");
  return (value < BigInt(0) ? "-" : "") + raw.slice(0, -digits) + "." + raw.slice(-digits);
}

export type SalesPreset = { fieldKey:string; revision:number; label:string; option:string|boolean; credit:boolean };
export function salesPresets(fields:SalesField[]):SalesPreset[] {
  return fields.flatMap(field=>{
    const rule=fieldRule(field);
    if (!field.revision || !["group","credit"].includes(rule.kind)) return [];
    const choices = field.dataType==="boolean" ? [true] : field.options.filter((v):v is string=>typeof v==="string");
    return choices.map(option=>({fieldKey:field.fieldKey,revision:Number(field.revision),label:field.label,option,credit:isCredit(rule,option)}));
  });
}
