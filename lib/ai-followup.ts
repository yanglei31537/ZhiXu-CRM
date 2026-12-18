import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiBusinessDraft } from "./ai-assistant-types";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { CRM_KINDS, crmDate } from "./crm-input";
import { mutateCrm } from "./crm-service";

type Activity = {
  customerId: number; kind: string; subject: string; content: string;
  occurredDate: string; dueDate: string | null;
};

function plan(draft: AiBusinessDraft, today: string, replay = false) {
  const issues: string[] = [];
  const entries: Activity[] = [];
  if (draft.kind !== "crm.followup" || draft.status !== "draft") return { entries, issues: ["请重新打开待办理的客户跟进草稿"] };
  const customerId = draft.customerId;
  if (!customerId || !Number.isSafeInteger(customerId) || customerId < 1) issues.push("请选择跟进客户");
  const text = (input: unknown, label: string, limit = 200) => {
    if (input === undefined) return "";
    if (typeof input !== "string" || input.includes("\0") || input.trim().length > limit) {
      issues.push(`${label}必须为不超过 ${limit} 字的文本`);
      return "";
    }
    return input.trim();
  };
  const date = (value: unknown, label: string) => {
    try { return crmDate(value, label, true); }
    catch { issues.push(`请填写有效的${label}`); return null; }
  };
  const f = draft.fields;
  const kind = f.activityKind || "note";
  if (!CRM_KINDS.some(item => item === kind)) issues.push("请选择有效的跟进类型");
  const subject = text(f.subject, "跟进主题");
  const content = text(f.content, "跟进内容", 2000);
  if (!subject) issues.push(kind === "task" ? "请填写待办主题" : "请填写跟进主题");
  const occurredDate = date(f.businessDate, "业务日期");
  if (kind !== "task" && occurredDate && occurredDate > today) issues.push("已发生的跟进不能填写未来日期");
  const dueDate = kind === "task" ? date(f.dueDate, "待办截止日期") : null;
  if (!replay && dueDate && (dueDate < today || (occurredDate && dueDate < occurredDate))) issues.push("待办截止日期不能早于今天或业务日期");
  const nextSubject = text(f.nextSubject, "回访主题");
  const nextContent = text(f.nextContent, "回访内容", 2000);
  const append = !!(nextSubject || nextContent || f.nextDueDate);
  const nextDueDate = append ? date(f.nextDueDate, "回访截止日期") : null;
  if (append) {
    if (kind === "task") issues.push("已有待办不能再追加回访，请先选择实际发生的跟进类型");
    if (!content) issues.push("请补充本次跟进内容");
    if (!nextSubject) issues.push("请填写回访主题");
    if (nextDueDate && occurredDate && nextDueDate < occurredDate) issues.push("回访截止日期不能早于本次跟进日期");
    else if (!replay && nextDueDate && nextDueDate < today) issues.push("回访截止日期已过，请重新选择");
  }
  if (!issues.length && customerId && occurredDate) {
    entries.push({ customerId, kind, subject, content, occurredDate, dueDate });
    if (nextDueDate) entries.push({ customerId, kind: "task", subject: nextSubject, content: nextContent, occurredDate, dueDate: nextDueDate });
  }
  return { entries, issues };
}

async function conflicts(tx: PostgresDatabase, companyId: number, actorId: number, entries: Activity[]) {
  const warnings: string[] = [];
  const common = "SELECT id FROM crm_activities WHERE company_id=? AND customer_id=? AND owner_user_id=? AND status='active'";
  for (const entry of entries) {
    if (entry.kind === "task") {
      const task = await tx.prepare(`${common} AND kind='task' AND task_status='open' AND due_date=?::date
        AND lower(btrim(subject))=lower(?) LIMIT 1`)
        .bind(companyId, entry.customerId, actorId, entry.dueDate, entry.subject).first();
      if (task) warnings.push("该客户在同一截止日已有你的同主题未完成待办，请先核对“我的跟进”");
    } else {
      const note = await tx.prepare(`${common} AND kind=? AND occurred_date=?::date AND subject=? AND content=? LIMIT 1`)
        .bind(companyId, entry.customerId, actorId, entry.kind, entry.occurredDate, entry.subject, entry.content).first();
      if (note) warnings.push("该客户已有你在当天登记的相同跟进，若只需添加回访请单独创建待办");
    }
  }
  return warnings;
}

/** Preview is advisory. The company lock and checks at confirmation are authoritative. */
export async function checkFollowup(tx: PostgresDatabase, companyId: number, actorId: number, draft: AiBusinessDraft): Promise<string[]> {
  if (draft.status === "posted") return [];
  const { entries, issues } = plan(draft, businessToday());
  if (issues.length) return issues;
  const customer = await tx.prepare("SELECT id FROM customers WHERE id=? AND company_id=? AND status!='archived'")
    .bind(entries[0].customerId, companyId).first();
  if (!customer) return ["请重新选择当前公司的未归档客户"];
  return conflicts(tx, companyId, actorId, entries);
}

export async function postFollowup(tx: PostgresDatabase, companyId: number, actor: { id: number; displayName: string },
  draft: AiBusinessDraft, requestId: string): Promise<string> {
  if (typeof requestId !== "string" || requestId.length < 8 || requestId.length > 115 || requestId.trim() !== requestId || requestId.includes("\0")) {
    throw new AuthError("跟进请求编号无效", 400, "ai_followup_request_invalid");
  }
  // PostgresDatabase reuses the caller's transaction, including the locked AI
  // task, so a failed second create rolls back the first record and its audit.
  return tx.transaction(async locked => {
    const company = await locked.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    const ids = [requestId, requestId + "-next"];
    const receipts = await locked.prepare("SELECT request_id FROM crm_mutation_requests WHERE company_id=? AND request_id IN (?,?)")
      .bind(companyId, ...ids).all<{ request_id: string }>();
    // A retry after the deadline only reads already committed receipts.
    const { entries, issues } = plan(draft, businessToday(), receipts.results.length > 0);
    if (issues.length) throw new AuthError(issues.join("。"), 400, "ai_followup_invalid");
    if (receipts.results.length) {
      // A replay must match the entire pair. mutateCrm verifies each payload
      // fingerprint and actor; never append a new action to an old receipt.
      if (receipts.results.length !== entries.length || !entries.every((_, i) => receipts.results.some(r => r.request_id === ids[i]))) {
        throw new AuthError("本次跟进与已有办理记录不一致，请刷新核对", 409, "ai_followup_replay_conflict");
      }
    } else {
      const warnings = await conflicts(locked, companyId, actor.id, entries);
      if (warnings.length) throw new AuthError(warnings.join("。"), 409, "ai_followup_duplicate");
    }
    const confirmations: string[] = [];
    for (const [i, entry] of entries.entries()) {
      const result = await mutateCrm(locked, companyId, { ...actor, canCorrect: false, canReadOrders: false }, {
        companyId, entity: "activity", action: "create", requestId: ids[i], ...entry,
      });
      confirmations.push(entry.kind === "task"
        ? `${i ? "回访" : ""}待办 #${result.record.id} 已登记，截止 ${entry.dueDate}`
        : `客户跟进记录 #${result.record.id} 已保存`);
    }
    return confirmations.join("。");
  });
}
