import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiBusinessDraft, AiResult, AiRowRef } from "./ai-assistant-types";
import type { AiScope } from "./ai-assistant-service";
import { aiCapability, parseAiDraftFields } from "./ai-assistant-registry";
import { AuthError, type CompanyPermission } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";

export class ReviewNeeded extends Error {}

export function permissionsOf(result: AiResult) {
  const extra = result.requiredPermissions ?? [];
  const registered = result.capability ? aiCapability(result.capability) : null;
  if (result.capability && !registered) throw new AuthError("权限已变化",403,"ai_permission");
  return [...new Set<CompanyPermission>([...extra, ...(registered?.permissions ?? [])])];
}

/** Values from previous cards stay on the server. A client may identify only a specific visible row. */
export async function selectFollowupCustomer(db: PostgresDatabase, scope: AiScope, conversationId: string, source: AiRowRef) {
  const task = await db.prepare("SELECT result_json FROM ai_tasks WHERE id=? AND conversation_id=? AND company_id=? AND user_id=? AND status='completed'")
    .bind(source.taskId, conversationId, scope.companyId, scope.userId).first<{result_json:AiResult}>();
  const result = task?.result_json;
  if (!result) throw new ReviewNeeded("这条查询不在当前会话中，请重新查找客户。");
  const required = [...new Set([...permissionsOf(result), ...aiCapability("crm.followup")!.permissions])];
  for (const p of required) await scope.authorize(p);
  const card = (result.cards ?? (result.card ? [result.card] : []))[source.card-1];
  const row = card?.rows[source.row-1];
  const customerSearch = result.capability === "customers.search";
  const code = customerSearch ? row?.code : row?.customerCode;
  const name = customerSearch ? row?.name : row?.customer;
  if (!code || !name || code.length > 120) throw new ReviewNeeded("该行缺少唯一客户编码，请重新查询。");
  const matches = await db.prepare("SELECT id FROM customers WHERE company_id=? AND code=? AND name=? AND status!='archived' LIMIT 2")
    .bind(scope.companyId,code,name).all<{id:number}>();
  if (matches.results.length !== 1) throw new ReviewNeeded("客户资料已变化，请重新查询并选择客户。");
  return { code, name, id:Number(matches.results[0].id), required };
}

export function updateFollowup(draft: AiBusinessDraft, raw: unknown): AiBusinessDraft {
  if (draft.kind !== "crm.followup" || draft.status !== "draft") throw new ReviewNeeded("只能调整未提交的跟进草稿。");
  const allowed = draft.fields.activityKind === "task" ? ["subject","content","businessDate","dueDate"] :
    ["subject","content","businessDate","nextSubject","nextDueDate","nextContent"];
  const fail = () => new ReviewNeeded("请说明需要修改的主题、内容或截止日期。原草稿仍保留。");
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length || Object.keys(raw).some(k=>!allowed.includes(k))) throw fail();
  let patch;
  try { patch = parseAiDraftFields(raw); }
  catch { throw fail(); }
  for (const value of [patch.businessDate,patch.dueDate,patch.nextDueDate]) {
    if (value !== undefined && (!isStrictCalendarDate(value) || value < "1900-01-01")) throw fail();
  }
  if (Object.values(patch).some(v=>!v)) throw fail();
  const fields = { ...draft.fields, ...patch };
  const today = businessToday();
  if (fields.activityKind !== "task" && fields.businessDate && fields.businessDate > today) throw new ReviewNeeded("已发生的沟通不能在未来，原草稿保留。");
  if (fields.activityKind === "task" && fields.dueDate && (fields.dueDate < today || (fields.businessDate && fields.dueDate < fields.businessDate))) {
    throw new ReviewNeeded("待办截止日期不能早于今天或业务日期，原草稿保留。");
  }
  if (fields.nextDueDate && (fields.nextDueDate < today || (fields.businessDate && fields.nextDueDate < fields.businessDate))) {
    throw new ReviewNeeded("新回访日期不能早于今天或本次沟通，原草稿保留。");
  }
  if (fields.nextDueDate && !fields.nextSubject) throw new ReviewNeeded("原草稿没有回访待办。请说明需要安排的回访内容与日期。");
  return { ...draft, fields, revision:1 };
}

export type PriorDraft = { id:string; result:AiResult; draft:AiBusinessDraft };
export function latestFollowup(row?: { id:string; result_json: AiResult }): PriorDraft | undefined {
  const draft = row?.result_json?.draft;
  return row && draft?.kind === "crm.followup" && draft.status === "draft" ? { id:row.id, draft, result:row.result_json } : undefined;
}
// Only a rejected edit may point back to its own draft. Never scan unrelated older messages.
export async function resolveFollowup(db:PostgresDatabase,scope:AiScope,conversationId:string,row?:{id:string;result_json:AiResult}) {
  const previous = row?.result_json;
  const retry = previous?.status === "needs_input" && previous.retryFollowup;
  if (!retry) return latestFollowup(row);
  const task = await db.prepare("SELECT result_json FROM ai_tasks WHERE id=? AND conversation_id=? AND company_id=? AND user_id=? AND status='completed'")
    .bind(retry.id, conversationId, scope.companyId, scope.userId).first<{result_json:AiResult}>();
  const prior = task && latestFollowup({id:retry.id, result_json:task.result_json});
  if (!prior || prior.draft.revision !== retry.revision) return undefined;
  for (const p of permissionsOf(prior.result)) await scope.authorize(p);
  return prior;
}

// A factual CRM note must be traceable to the current employee's input, even when the model paraphrases.
export function groundFollowup(result: AiResult, input: string): AiResult {
  const draft = result.draft;
  if (!draft || draft.kind !== "crm.followup" || draft.status !== "draft" || draft.fields.activityKind === "task"
    || result.replacesTaskId || result.mode !== "model" || !input.trim()) return result;
  const content = draft.fields.content?.trim();
  if (content && input.includes(content)) return result;
  const original = input.trim().length <= 2000 ? input.trim() : "";
  return { ...result, draft:{...draft, fields:{...draft.fields, content:original}},
    text:result.text + (original ? " 跟进正文已保留你的原文，请删去不需要存档的指令。" : " 原文过长，无法核实提取的正文，请补充实际沟通内容。") };
}

export async function reviseFollowup(scope: AiScope, prior: PriorDraft | undefined, raw: unknown): Promise<AiResult> {
  if (!prior) throw new ReviewNeeded("上一条没有可调整的跟进草稿，已办理的记录不会被修改。");
  const requiredPermissions = permissionsOf(prior.result);
  for (const p of requiredPermissions) await scope.authorize(p);
  return { status:"completed", capability:"crm.followup", mode:"model", requiredPermissions,
    draft:updateFollowup(prior.draft,raw), replacesTaskId:prior.id,
    text:"已按补充说明更新草稿。请核对完整内容，原草稿将不再单独办理。" };
}

/** Called in the same transaction that finalizes the new turn. No failed or expired worker can retire a draft. */
export async function retireDraft(tx:PostgresDatabase,scope:AiScope,conversationId:string,prior:PriorDraft) {
  const row = await tx.prepare("SELECT result_json FROM ai_tasks WHERE id=? AND conversation_id=? AND company_id=? AND user_id=? AND status='completed' FOR UPDATE")
    .bind(prior.id,conversationId,scope.companyId,scope.userId).first<{result_json:AiResult}>();
  const old = row?.result_json;
  if (!old?.draft || old.draft.status !== "draft" || old.draft.kind !== "crm.followup" || old.draft.revision !== prior.draft.revision) return false;
  const result: AiResult = { ...old, superseded:true, text:"此草稿已由后续更正替代，请使用新草稿。" };
  delete result.draft;
  await tx.prepare("UPDATE ai_tasks SET result_json=?::jsonb,updated_at=now() WHERE id=?").bind(JSON.stringify(result),prior.id).run();
  return true;
}
