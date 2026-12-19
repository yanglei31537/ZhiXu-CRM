import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiScope } from "./ai-assistant-service";
import type { AiCard, AiModuleRef } from "./ai-assistant-types";
import { AuthError, type CompanyPermission } from "./auth";
import { accessibleModules, modulePermissions, readModuleSummary } from "./custom-module-access";
import { addModuleEntry, validateModuleEntry } from "./custom-module-entry";
import { moduleDate, type BusinessModule } from "./custom-modules";
import { assertOnlyKeys, assertReportableField } from "./enterprise-api-security";

type Data = Record<string, unknown>;
const modes = {record:"仅记录", stat:"统计", receivable:"应收", payable:"应付"};
const entryKeys = ["moduleId", "revision", "businessDate", "values", "partyName", "dueDate"];

function available(item: BusinessModule) {
  if (item.status !== "active") return false;
  // The normal form can handle protected fields. Keep them out of AI prompts and previews.
  try {
    assertReportableField("", item.name);
    for (const field of item.fields) assertReportableField(field.key, field.label);
    return true;
  } catch (error) {
    if (error instanceof AuthError && error.code === "protected_field_rule") return false;
    throw error;
  }
}

async function catalog(db: PostgresDatabase, companyId: number, permissions: readonly string[], forPaste: boolean) {
  if (!permissions.includes("company.read")) return [];
  const {modules} = await accessibleModules(db, companyId, permissions);
  return modules.filter(m => available(m) && (!forPaste || m.canWrite)).map(m => ({
    moduleId: m.id, name: m.name, revision: m.revision, mode: m.mode, canWrite: m.canWrite,
    fields: m.fields.map(({key, label, type, required, options}) => ({
      key, label, type, required, ...(forPaste && options ? {options} : {}),
    })),
  }));
}

export function writableModuleCatalog(db: PostgresDatabase, companyId: number, permissions: readonly string[]) {
  return catalog(db, companyId, permissions, true);
}

/** Untrusted schema labels only. Never send descriptions, option values, or existing records. */
export async function moduleCatalog(db: PostgresDatabase, companyId: number, permissions: readonly string[], requestText = ""): Promise<string> {
  const items = await catalog(db, companyId, permissions, false);
  // Prioritize a named module even in companies with more than 20 active forms.
  if (requestText) items.sort((a,b)=>Number(requestText.includes(b.name))-Number(requestText.includes(a.name)));
  const descriptors: string[] = [];
  let remaining = 12000 - 2;
  for (const item of items) {
    const json = JSON.stringify(item);
    if (json.length + 1 > remaining) continue;
    descriptors.push(json);
    remaining -= json.length + 1;
    if (descriptors.length === 20) break;
  }
  return "[" + descriptors.join(",") + "]";
}

/** A group, access setting or schema may have changed even when the user's role has not. */
export async function canReadModuleHistory(db: PostgresDatabase, scope: AiScope, refs: readonly AiModuleRef[]): Promise<boolean> {
  if (!refs.length) return true;
  if (!scope.permissions.includes("company.read")) return false;
  const {modules} = await accessibleModules(db, scope.companyId, scope.permissions);
  const versions = new Map(modules.filter(available).map(m => [m.id, m.revision]));
  return refs.every(ref => !!ref && Number.isSafeInteger(ref.revision) && versions.get(ref.moduleId) === ref.revision);
}

function forbidden(): never {
  throw new AuthError("自定义功能不可用或无权操作，请刷新权限后重试。", 403, "ai_module_forbidden");
}

async function authorizeModule(db: PostgresDatabase, scope: AiScope, id: unknown, write: boolean, lock = false) {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new RangeError("请指定有效的功能编号");
  if (!scope.permissions.includes("company.read")) forbidden();
  await scope.authorize("company.read");
  const {modules: [item]} = await accessibleModules(db, scope.companyId, scope.permissions, id, lock);
  if (!item || item.id !== id || !available(item) || (write && !item.canWrite)) forbidden();
  const grants = modulePermissions(item, scope.permissions, write);
  if (!grants) forbidden();
  for (const grant of grants) await scope.authorize(grant);
  const required: CompanyPermission[] = ["company.read", ...grants];
  return {item, required};
}

export async function prepareModuleEntry(db: PostgresDatabase, scope: AiScope, raw: Data): Promise<{
  data: Data; label: string; summary: string; required: CompanyPermission[];
}> {
  assertOnlyKeys(raw, ["capability", ...entryKeys]);
  if (raw.capability !== "modules.add") throw new RangeError("只支持新增自定义记录");
  const {item, required} = await authorizeModule(db, scope, raw.moduleId, true);
  const {def, values, amount, date, financial, party, due} = validateModuleEntry(item, {revision: item.revision, ...raw});
  if (!financial && (raw.partyName || raw.dueDate)) throw new RangeError("仅应收、应付功能可填写往来方和到期日");
  const data = {moduleId: item.id, revision: item.revision, businessDate: date, values,
    ...(financial ? {partyName: party, dueDate: due} : {})};
  const parts = [date, ...def.fields.filter(f => Object.hasOwn(values, f.key)).map(f => {
    const value = values[f.key];
    return f.label + " " + (typeof value === "boolean" ? (value ? "是" : "否") : JSON.stringify(value));
  })];
  if (amount !== null) parts.push(modes[def.mode] + " " + amount);
  if (financial) parts.push("往来方 " + JSON.stringify(party), "到期 " + due, "提交后待审核，未入账");
  return {data, label: "新增" + def.name, summary: parts.join("，"), required};
}

export async function postModuleEntry(
  tx: PostgresDatabase, scope: AiScope, actor: {id:number; displayName:string}, data: Data, requestId: string,
): Promise<string> {
  assertOnlyKeys(data, entryKeys);
  if (actor.id !== scope.userId) forbidden();
  const {item} = await authorizeModule(tx, scope, data.moduleId, true, true);
  const row = await addModuleEntry(tx, scope.companyId, actor, item, {...data, requestId}, "assistant");
  const financial = item.mode === "receivable" || item.mode === "payable";
  const status = row.repeated ? "已提交过，未重复写入" : financial ? "待审核，未入账" : "已登记";
  return item.name + " CM-" + item.id + "-" + row.id + " " + status;
}

export async function queryModuleSummary(db: PostgresDatabase, scope: AiScope, raw: Data): Promise<{
  card: AiCard; required: CompanyPermission[];
}> {
  assertOnlyKeys(raw, ["dataset", "moduleId", "from", "to"]);
  if (raw.dataset !== "modules") throw new RangeError("请指定自定义功能");
  const from = moduleDate(raw.from), to = moduleDate(raw.to);
  if (from > to) throw new RangeError("开始日期不能晚于结束日期");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='10s'").run();
    const {item, required} = await authorizeModule(tx, scope, raw.moduleId, false);
    const rows = await readModuleSummary(tx, scope.companyId, [item], from, to);
    const card: AiCard = {
      title: item.name + "汇总（" + from + " 至 " + to + "）",
      source: "自定义功能，按版本统计已登记及已入账记录，不含待审核和作废",
      moduleRef: {moduleId: item.id, revision: item.revision},
      columns: [{key:"revision",label:"版本"}, {key:"mode",label:"类型"}, {key:"count",label:"记录数"}, {key:"sum_amount",label:"合计"}],
      rows: rows.slice(0, 20).map(row => ({revision: String(row.revision), mode: modes[row.mode],
        count: String(row.count), sum_amount: row.mode === "record" ? "" : row.amount})),
      observedAt: new Date().toISOString(), truncated: rows.length > 20,
    };
    return {card, required};
  });
}
