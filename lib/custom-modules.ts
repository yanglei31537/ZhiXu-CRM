export const MODULE_GROUPS = { sales: "销售", purchase: "采购", inventory: "仓储", production: "生产", finance: "财务", hr: "人事", "master-data": "基础资料", data: "数据中心" } as const;
export type ModuleField = { key: string; label: string; type: "text" | "textarea" | "number" | "date" | "select" | "boolean"; options?: string[]; required: boolean };
export type ModuleMode = "record" | "stat" | "receivable" | "payable";
export type ModuleDefinition = {
  name: string; group: keyof typeof MODULE_GROUPS; description: string;
  access: "managers" | "team"; fields: ModuleField[]; mode: ModuleMode;
  calculation?: { left: string; op: "value" | "add" | "subtract" | "multiply"; right?: string };
};
export type BusinessModule = ModuleDefinition & { id: number; revision: number; status: "active" | "archived"; canWrite: boolean; canApprove: boolean };
export type ModuleRecord = {
  id: number; number: string; businessDate: string; dueDate: string; partyName: string; amount: string | null;
  values: Record<string, string | boolean>; definition: ModuleDefinition; revision: number;
  status: "recorded" | "pending" | "posted" | "void"; billNumber: string | null; billStatus: string | null;
};
export type ModuleList = { modules: BusinessModule[]; canManage: boolean };
export type ModuleDetail = {
  module: BusinessModule; records: ModuleRecord[]; canManage: boolean; total: number; pending: number;
  summary: { revision: number; mode: ModuleMode; count: number; amount: string }[];
};

function fail(message: string): never { throw new RangeError(message); }

function scaled(value: unknown) {
  if (typeof value !== "string" || !/^-?\d{1,14}(?:\.\d{1,4})?$/.test(value)) fail("数字最多 14 位整数、4 位小数，请勿使用千位分隔符。");
  const [integer, fraction = ""] = value.replace(/^-/, "").split(".");
  return BigInt(integer + fraction.padEnd(4, "0")) * BigInt(value.startsWith("-") ? -1 : 1);
}

// Multiply before rounding. Convert the final result once, half away from zero.
export function calculateModuleAmount(definition: ModuleDefinition, values: Record<string, string | boolean>): string | null {
  if (definition.mode === "record") return null;
  const rule = definition.calculation;
  if (!rule) fail("请选择计算规则");
  const left = scaled(values[rule.left]);
  const right = rule.op === "value" ? BigInt(0) : scaled(values[rule.right || ""]);
  const subtotal = rule.op === "multiply" ? left * right :
    (rule.op === "add" ? left + right : rule.op === "subtract" ? left - right : left) * BigInt(10000);
  const precision = definition.mode === "stat" ? 4 : 2;
  const divisor = BigInt(10 ** (8 - precision));
  const negative = subtotal < BigInt(0);
  const result = ((negative ? -subtotal : subtotal) + divisor / BigInt(2)) / divisor;
  if (precision === 2 && (negative || !result)) fail("应收或应付金额四舍五入后必须大于零");
  const digits = result.toString().padStart(precision + 1, "0");
  if (digits.length > 14 + precision) fail("计算结果超出范围，请检查录入的数字");
  return (negative && result ? "-" : "") + digits.slice(0, -precision) + "." + digits.slice(-precision);
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("请核对表单格式");
  return value as Record<string, unknown>;
}

function clean(value: unknown, label: string, length: number, optional = false): string {
  if (optional && value == null) return "";
  if (typeof value !== "string" || (!value.trim() && !optional) || value.trim().length > length || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/.test(value)) fail(label + "格式不正确，最多 " + length + " 字");
  return value.trim();
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) fail("请在可选项中选择");
  return value as T;
}

export function parseModuleDefinition(value: unknown): ModuleDefinition {
  const data = obj(value);
  if (!Array.isArray(data.fields) || !data.fields.length || data.fields.length > 32) fail("请设置 1 至 32 个字段");
  const keys = new Set<string>(), labels = new Set<string>();
  const fields = data.fields.map((input): ModuleField => {
    const raw = obj(input);
    const key = clean(raw.key, "字段标识", 40), label = clean(raw.label, "字段名称", 32);
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || key in Object.prototype || ["prototype", "constructor"].includes(key) || keys.has(key) || labels.has(label.toLowerCase())) fail("字段名称或标识无效或重复");
    labels.add(label.toLowerCase()); keys.add(key);
    const type = choice(raw.type, ["number", "date", "select", "text", "textarea", "boolean"] as const);
    if (typeof raw.required !== "boolean") fail("请设置字段是否必填");
    const field: ModuleField = { key, label, type, required: raw.required };
    if (type === "select") {
      if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 40) fail("请选择 2 至 40 个选项");
      field.options = raw.options.map(o => clean(o,"选项",40));
      if (new Set(field.options).size !== field.options.length) fail("选项不能重复");
    }
    return field;
  });
  const definition: ModuleDefinition = {
    name: clean(data.name,"功能名称",32),
    description: clean(data.description,"说明",200,true),
    group: choice(data.group,Object.keys(MODULE_GROUPS) as (keyof typeof MODULE_GROUPS)[]),
    access: choice(data.access,["managers", "team"] as const),
    mode: choice(data.mode,["record", "stat", "receivable", "payable"] as const),
    fields,
  };
  if (definition.mode !== "record") {
    const calc = obj(data.calculation);
    const op = choice(calc.op, ["value","add","subtract","multiply"] as const);
    const operand = (value: unknown) => {
      const field = fields.find(f => f.key === value && f.type === "number" && f.required);
      if (!field) fail("参与计算的字段必须是必填数字");
      return field.key;
    };
    definition.calculation = { op, left: operand(calc.left), ...(op === "value" ? {} : {right: operand(calc.right)}) };
  }
  return definition;
}

export function moduleDate(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) fail("日期无效");
  return value;
}

export function parseModuleValues(definition: ModuleDefinition, input: unknown) {
  const data = obj(input);
  if (Object.keys(data).some(k => !definition.fields.some(f => f.key === k))) fail("存在未定义的字段，请刷新后再试");
  const values: Record<string,string|boolean> = {};
  for (const field of definition.fields) {
    const raw = data[field.key];
    if (raw == null || (typeof raw === "string" && !raw.trim())) {
      if (field.required) fail("请填写" + field.label);
      continue;
    }
    if (field.type === "boolean") {
      if (typeof raw !== "boolean") fail("请确认" + field.label);
      values[field.key] = raw;
    } else {
      const value = clean(raw,field.label,field.type === "textarea" ? 2000 : 200);
      if (field.type === "select" && !field.options?.includes(value)) fail(field.label + "选项无效");
      if (field.type === "date") moduleDate(value);
      if (field.type === "number") scaled(value);
      values[field.key] = value;
    }
  }
  return values;
}
