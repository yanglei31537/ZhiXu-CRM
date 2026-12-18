import { AuthError } from "./auth";
import { assertOnlyKeys, jsonRecord, plainObject } from "./enterprise-api-security";

export const WAREHOUSE_LOCATION_ACTIONS = ["create", "update", "archive", "restore"] as const;
export type WarehouseLocationAction = typeof WAREHOUSE_LOCATION_ACTIONS[number];
export type WarehouseLocationKindInput = "zone" | "rack" | "bin";
export class WarehouseLocationError extends AuthError {
  readonly fieldErrors: Record<string, string>;
  constructor(message: string, status = 400, code = "warehouse_location_input_invalid", fieldErrors: Record<string, string> = {}) {
    super(message, status, code); this.fieldErrors = fieldErrors;
  }
}
export function locationFault(field: string, message: string, status = 400, code = "warehouse_location_input_invalid"): never {
  throw new WarehouseLocationError(message, status, code, field ? { [field]: message } : {});
}
function integer(value: unknown, field: string, min = 1, max = 2147483647) {
  if ((typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && !/^\d+$/.test(value))) locationFault(field, "必须填写有效整数");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) locationFault(field, `整数必须在 ${min} 到 ${max} 之间`);
  return n;
}
function text(value: unknown, field: string, max: number, optional = false, multiline = false) {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || value.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) locationFault(field, `内容无效或超过 ${max} 个字符`);
  const s = value.trim(); if (!optional && !s) locationFault(field, "此项不能为空"); return s;
}
type Identity = { companyId: number; action: WarehouseLocationAction; requestId: string; reason: string };
type Fields = { parentId: number | null; code: string; name: string; notes: string; sortOrder: number; customValues: Record<string, unknown> };
export type WarehouseLocationMutationInput =
  | Identity & Fields & { action: "create"; warehouseId: number; kind: WarehouseLocationKindInput }
  | Identity & Fields & { action: "update"; id: number; revision: number }
  | Identity & { action: "archive" | "restore"; id: number; revision: number };

export function parseWarehouseLocationMutation(value: unknown): WarehouseLocationMutationInput {
  const body = plainObject(value);
  if (!WAREHOUSE_LOCATION_ACTIONS.includes(body.action as WarehouseLocationAction)) locationFault("action", "不支持的位置操作");
  const action = body.action as WarehouseLocationAction, common = ["companyId", "action", "requestId", "reason"];
  const editable = ["parentId", "code", "name", "notes", "sortOrder", "customValues"];
  assertOnlyKeys(body, [...common, ...(action === "create" ? ["warehouseId", "kind", ...editable] : action === "update" ? ["id", "revision", ...editable] : ["id", "revision"])]);
  const companyId = integer(body.companyId, "companyId"), requestId = text(body.requestId, "requestId", 100), reason = text(body.reason, "reason", 500);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) locationFault("requestId", "请求标识必须为 8–100 位字母、数字、下划线或短横线");
  if (reason.length < 4) locationFault("reason", "操作原因至少 4 个字符");
  const base = { companyId, requestId, reason };
  const target = action === "create" ? null : { id: integer(body.id, "id"), revision: integer(body.revision, "revision") };
  if (action === "archive" || action === "restore") return { ...base, action, ...target! };
  if (!Object.hasOwn(body, "parentId")) locationFault("parentId", "请明确选择上级位置；仓库直属位置填写 null");
  const parentId = body.parentId === null ? null : integer(body.parentId, "parentId"), code = text(body.code, "code", 60).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]{0,59}$/.test(code)) locationFault("code", "编码以字母或数字开头，仅支持字母、数字、点、下划线和短横线");
  let customValues: Record<string, unknown>;
  try { customValues = jsonRecord(body.customValues, "位置自定义字段"); }
  catch (error) { locationFault("customValues", error instanceof Error ? error.message : "自定义字段无效"); }
  const fields = { parentId, code, name: text(body.name, "name", 120), notes: text(body.notes, "notes", 1000, true, true), sortOrder: body.sortOrder === undefined ? 0 : integer(body.sortOrder, "sortOrder", 0, 1_000_000), customValues };
  if (action === "update") return { ...base, ...fields, ...target!, action };
  if (!["zone", "rack", "bin"].includes(String(body.kind))) locationFault("kind", "位置类型必须为库区、货架或货位");
  const kind = body.kind as WarehouseLocationKindInput;
  if ((kind === "zone" && parentId !== null) || (kind === "rack" && parentId === null)) locationFault("parentId", kind === "zone" ? "库区必须直属仓库" : "货架必须选择所属库区");
  return { ...base, ...fields, action, warehouseId: integer(body.warehouseId, "warehouseId"), kind };
}
