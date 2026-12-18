import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, type CompanyPermission } from "./auth";
import { analyticsPermissions, runAnalytics } from "./ai-analytics";
import { aiCapability, isAiWriteCapability, parseAiIntent, type AiIntent } from "./ai-assistant-registry";
import type { AiCard, AiResult } from "./ai-assistant-types";
import { matchQuoteProducts } from "./ai-quote-match";
import { businessToday } from "./business-date";
import { prepareAiBusinessDraft } from "./ai-business-service";
import type { AiScope } from "./ai-assistant-service";

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const common = { capability: null, mode: "model" } as const;
export class PlanError extends Error {}
class MissingReference extends Error {}

export function canReadAiResult(result: AiResult, permissions: readonly string[]) {
  return (!result.capability || aiCapability(result.capability)?.permissions.every(p => permissions.includes(p)))
    && (result.requiredPermissions ?? []).every(p => permissions.includes(p));
}

export function summarize(card: AiCard) {
  if (!card.rows.length) return card.title + "未找到匹配记录。";
  const first = card.rows[0];
  const keys = card.columns.filter(c => c.key === "count" || /^(avg|sum|max|min)_/.test(c.key));
  const highlights = (keys.length ? [...card.columns.filter(c => !keys.includes(c)), ...keys] : card.columns)
    .filter(c => !["contact", "phone", "taxNumber", "customerCode", "productCode"].includes(c.key) && first[c.key] !== "")
    .slice(0, keys.length ? 8 : 5).map(c => c.label + " " + first[c.key]).join("，");
  const prefix = card.truncated ? "显示前" + card.rows.length + "项，首项" : card.rows.length > 1 ? "共" + card.rows.length + "项，首项" : "";
  const note = card.firstRank === "tied" ? "首位存在并列。" : card.firstRank === "missing" ? "没有可用于排名的值。" : "";
  return card.title + " · " + prefix + (highlights || (keys.length ? "没有可统计的值" : "见明细")) + "。" + note;
}

// Differences use scaled integers, including PostgreSQL numeric averages.
function compare(cards: AiCard[], specs: Row[]) {
  if (cards.length !== 2 || specs[0].dataset !== specs[1].dataset ||
      cards.some(c => c.rows.length !== 1 || c.columns.length !== 1 || c.truncated)) return "";
  const column = cards[0].columns[0], key = column.key;
  if (cards[1].columns[0].key !== key || !/^(count$|(?:sum|avg|min|max)_)/.test(key)) return "";
  const values = cards.map(c => c.rows[0][key]);
  if (values.some(s => !/^-?\d+(\.\d+)?$/.test(s))) return "";
  const scale = Math.max(...values.map(s => s.split(".")[1]?.length ?? 0));
  const [a,b] = values.map(s => { const [int, dec=""] = s.split("."); return BigInt(int + dec.padEnd(scale, "0")); });
  if (a === b) return "两组" + column.label + "相同。";
  const digits = (a > b ? a-b : b-a).toString().padStart(scale+1, "0");
  const number = scale ? digits.slice(0,-scale) + "." + digits.slice(-scale) : digits;
  return "第 2 组" + column.label + "比第 1 组" + (a > b ? "少 " : "多 ") + number + "。";
}

function resolveValue(value: unknown, cards: AiCard[], previous?: AiCard) {
  if (typeof value !== "string" || !value.startsWith("$")) return value;
  const match = /^\$(last|[1-4])(?:\.([1-9]|1\d|20))?\.(customerCode|customer|productCode|product|number|code|name|orderNumber)$/.exec(value);
  if (!match) throw new PlanError("引用格式应为 $1.customerCode 或 $last.2.customerCode");
  const card = match[1] === "last" ? previous : cards[Number(match[1])-1];
  if (!card || !card.rows.length) throw new MissingReference("没有可引用的记录，请提供客户或商品编码。");
  // A display limit of one cannot resolve duplicate names. Never infer a
  // winner from the database's fallback ordering or from an older saved card.
  const hiddenAlternatives = card.truncated && card.rows.length === 1;
  if (card.firstRank === "tied" && (hiddenAlternatives || !match[2] || match[1] !== "last")) {
    throw new MissingReference("排名并列，无法确定唯一对象。请展开结果并指定编码。");
  }
  if (hiddenAlternatives && card.firstRank !== "unique") {
    throw new MissingReference("还有其他匹配记录，请提供唯一编码或先查看完整候选列表。");
  }
  if (!match[2] && card.rows.length !== 1) throw new MissingReference("有多条匹配记录，请指定第几行或提供唯一编码。");
  const row = card.rows[Number(match[2] || 1)-1];
  if (match[1] !== "last" && row?.customer && card.rows.some(other => other.customer === row.customer && other.customerCode !== row.customerCode)) {
    throw new MissingReference("存在多个同名客户，请核对客户编码后再选择。");
  }
  const item = row?.[match[3]];
  if (!item || !card.columns.some(c => c.key === match[3]) || item.length > 120) throw new MissingReference("指定行没有可用的关联字段，请核对编码和行号。");
  return item;
}

export async function prepareMatchedDraft(db: PostgresDatabase, scope: AiScope, intent: AiIntent, requireMatch = false) {
  const draft = prepareAiBusinessDraft(intent);
  // An issue date defaults to the CRM business day. Do not supply an expiry, price or tax rate.
  if (draft.kind === "quotations.create" && !draft.fields.businessDate) draft.fields = { ...draft.fields, businessDate: businessToday() };
  if (draft.query && ["crm.followup","quotations.create"].includes(draft.kind)) {
    const rows = await db.prepare("SELECT id FROM customers WHERE company_id=? AND status!='archived' AND (code=? OR name=?) LIMIT 2")
      .bind(scope.companyId, draft.query, draft.query).all<{ id: number }>();
    if (rows.results.length === 1) draft.customerId = Number(rows.results[0].id);
    else if (requireMatch) throw new MissingReference("未能唯一匹配当前客户，请核对客户编码。");
  }
  return draft.kind === "quotations.create" ? matchQuoteProducts(db,scope.companyId,draft) : draft;
}

/** Model describes a bounded composition. Results and reference values stay in the trusted executor. */
export async function executeAiWorkflow(db: PostgresDatabase, scope: AiScope, raw: unknown, previous?: AiResult | null): Promise<AiResult> {
  if (!object(raw)) throw new PlanError("需要一个对象");
  const keys = Object.keys(raw);
  if (keys.length === 1 && raw.importCustomers === true) {
    const requiredPermissions: CompanyPermission[] = ["customers.read", "customers.write"];
    for (const p of requiredPermissions) await scope.authorize(p);
    return { ...common, status: "needs_input", importCustomers: true, requiredPermissions, text: "请选客户表，我会先匹配表头并检查重复和缺失。核对预览后再确认导入。" };
  }
  for (const key of ["question", "advice"]) {
    const value = raw[key];
    if (keys.length === 1 && typeof value === "string" && value.trim() && value.length <= 1500) {
      return { ...common, status: key === "question" ? "needs_input" : "completed", guidance: true,
        text: (key === "advice" ? "一般建议（未查账、未办理）\n" : "需要你补充信息（未办理）\n") + value.trim() };
    }
  }
  if (keys.some(key => !["steps","action"].includes(key)) || !Array.isArray(raw.steps) ||
      raw.steps.length > 4 || (!raw.steps.length && !raw.action) || !raw.steps.every(object)) throw new PlanError("请用1到4步查询，可附1项办理");
  const specs = raw.steps as Row[];
  const cards: AiCard[] = [];
  const permissions = new Set<CompanyPermission>();
  const requireAll = async (list: readonly CompanyPermission[]) => {
    for (const p of list) {
      if (!scope.permissions.includes(p)) throw new AuthError("无业务权限",403,"ai_forbidden");
      await scope.authorize(p);
      permissions.add(p);
    }
  };
  const result = (): AiResult => ({ ...common, status:"completed", cards, requiredPermissions:[...permissions],
    text: [...cards.map((c,i) => (cards.length > 1 ? (i+1) + ". " : "") + summarize(c)),compare(cards,specs)].filter(Boolean).join("\n") });
  try {
    const previousCard = previous?.cards?.at(-1) ?? previous?.card;
    const value = async (v: unknown) => {
      if (typeof v === "string" && v.startsWith("$last.")) {
        if (!previous || !canReadAiResult(previous,scope.permissions)) throw new MissingReference("请重新查询要引用的资料。");
        await requireAll([...(previous.requiredPermissions ?? []), ...(aiCapability(previous.capability)?.permissions ?? [])]);
      }
      return resolveValue(v,cards,previousCard);
    };
    for (const spec of specs) {
      const normalized = { ...spec };
      if (Array.isArray(spec.filters)) {
        if (spec.filters.length > 8) throw new PlanError("最多8个筛选条件");
        normalized.filters = await Promise.all(spec.filters.map(async f => {
          if (!object(f) || f.value === undefined) return f;
          const v = await value(f.value);
          return { ...f, value: typeof v === "number" && Number.isSafeInteger(v) ? String(v) : v };
        }));
      }
      let required;
      try { required = analyticsPermissions(normalized); }
      catch (error) { throw new PlanError(error instanceof Error ? error.message : "查询规格有误"); }
      await requireAll(required);
      cards.push(await runAnalytics(db,scope.companyId,normalized));
    }
    if (raw.action !== undefined) {
      if (!object(raw.action)) throw new PlanError("办理字段格式不正确");
      let intent;
      const query = await value(raw.action.query ?? "");
      try { intent = parseAiIntent({ ...raw.action, query }); }
      catch { throw new PlanError("请检查办理能力、查询条件与草稿字段"); }
      if (!isAiWriteCapability(intent.capability)) throw new PlanError("办理需指定已开放的草稿类型");
      await requireAll(aiCapability(intent.capability)!.permissions);
      const draft = await prepareMatchedDraft(db,scope,intent,true);
      const response = result();
      return { ...response, capability: intent.capability, draft, text: [response.text,
        "已起草" + aiCapability(intent.capability)!.name + "。请核对后确认办理，业务数据尚未变更。"].filter(Boolean).join("\n") };
    }
    return result();
  } catch (error) {
    if (!(error instanceof MissingReference)) throw error;
    const response = result();
    return { ...response, status: "needs_input", text: [response.text,error.message,"没有写入业务数据。"].filter(Boolean).join("\n") };
  }
}
