import { randomUUID } from "node:crypto";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership } from "./auth";
import { businessToday } from "./business-date";
import { mutateCrm } from "./crm-service";
import { safeAuditJson } from "./enterprise-api-security";
import {
  automationPermissions, includesAll, managePermissions, triggers, triggerKinds,
  type AutomationDashboard, type AutomationMember, type AutomationRule, type AutomationRun,
  type PreviewRow, type RuleInput, type TriggerKind, type AutomationSuggestion,
} from "./growth-automation-types";
import {
  currentThresholds, matchingSources, publicSuggestion, visibleKinds, type SourceMatch,
} from "./growth-automation-query";
import type { AutomationCommand } from "./growth-automation-input";

export { listAutomationSuggestions } from "./growth-automation-query";
export type { AutomationSuggestion } from "./growth-automation-types";

const BATCH = 20;
const PAGE_SIZE = 24;
type Actor = { id: number; displayName: string; permissions: readonly string[]; admin: boolean };
type MemberRow = { id: number; display_name: string; role: string; access_policy: unknown };
const ruleColumns = `kind,threshold_days AS days,due_days AS "dueDays",assignment,assignee_id AS "assigneeId",
  action,supervisor_id AS "supervisorId",escalation_days AS "escalationDays",creator_id AS "creatorId",
  enabled,revision,last_run AS "lastRun"`;
const modes = { scheduled: "后台运行", manual: "手动运行", preview: "试跑", claim: "个人创建" };

function requireRights(actor: Actor | undefined, kind: TriggerKind, managing: boolean): asserts actor is Actor {
  if (!actor || !includesAll(actor.permissions, managing ? managePermissions : automationPermissions) ||
      !includesAll(actor.permissions, triggers[kind].permissions)) {
    throw new AuthError("账号已失效或不再具备此规则的操作权限", 403, "automation_not_allowed");
  }
}

async function activeMembers(tx: Db, companyId: number, ids?: number[]) {
  const rows = await tx.prepare(`SELECT u.id,u.display_name,m.role,m.access_policy FROM company_members m
    JOIN users u ON u.id=m.user_id WHERE m.company_id=? AND m.status='active' AND u.status='active'
    AND u.must_change_password=0 ${ids ? `AND m.user_id IN (${ids.map(() => "?").join(",")})` : ""}
    ORDER BY u.id ${ids ? "FOR SHARE OF m,u" : ""}`).bind(companyId, ...ids ?? []).all<MemberRow>();
  const members = new Map<number, Actor>();
  for (const row of rows.results) {
    if (isCompanyRole(row.role)) members.set(row.id, {
      id: row.id, displayName: row.display_name, admin: ["owner", "admin"].includes(row.role),
      permissions: permissionsForMembership(row.role, row.access_policy),
    });
  }
  return members;
}

function canReceive(member: Actor | undefined, kind: TriggerKind, sourceOwner: number | null = null): member is Actor {
  return !!member && includesAll(member.permissions, automationPermissions) &&
    includesAll(member.permissions, triggers[kind].permissions) &&
    (kind !== "mail_unread" || member.admin || member.id === sourceOwner);
}

async function recipients(tx: Db, companyId: number, rule: RuleInput, matches: SourceMatch[] = []) {
  const ids = new Set([rule.assigneeId]);
  if (rule.supervisorId) ids.add(rule.supervisorId);
  if (rule.assignment === "source") for (const row of matches) if (row.ownerUserId) ids.add(row.ownerUserId);
  const members = await activeMembers(tx, companyId, [...ids]);
  const fixed = members.get(rule.assigneeId);
  if (!canReceive(fixed, rule.kind)) throw new AuthError("指定负责人无权处理来源或待办，请重新选择", 409, "automation_recipient_invalid");
  const supervisor = members.get(rule.supervisorId ?? 0);
  if (rule.action === "escalate" && (!canReceive(supervisor, rule.kind) || !supervisor.admin)) {
    throw new AuthError("主管须是具备处理权限的企业所有者或管理员", 409, "automation_supervisor_invalid");
  }
  return matches.map(source => {
    const owner = members.get(source.ownerUserId ?? 0);
    const preferOwner = rule.assignment === "source" && owner?.id !== rule.supervisorId && canReceive(owner, rule.kind, source.ownerUserId);
    return { source, recipient: source.escalate ? supervisor! : preferOwner ? owner! : fixed };
  });
}

export async function automationDashboard(db: Db, companyId: number, userId: number,
  permissions: readonly string[], page: number, filter?: TriggerKind, taskId?: number): Promise<AutomationDashboard> {
  const kinds = visibleKinds(permissions, userId);
  if (!kinds.length || filter && !kinds.includes(filter) || taskId && !includesAll(permissions, ["crm.read", "customers.read"]))
    throw new AuthError("没有此类来源的查看权限", 403, "automation_source_denied");
  const today = businessToday();
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    const thresholds = await currentThresholds(tx, companyId, kinds);
    const rows = await matchingSources(tx, { companyId, userId, kinds: filter ? [filter] : kinds,
      thresholds, today, limit: PAGE_SIZE + 1, offset: (page - 1) * PAGE_SIZE, taskId });
    const dashboard: AutomationDashboard = {
      items: rows.slice(0, PAGE_SIZE).map(row => publicSuggestion(row, permissions)), hasMore: rows.length > PAGE_SIZE,
      kinds, thresholds, canManage: includesAll(permissions, managePermissions),
      canCreate: includesAll(permissions, automationPermissions), today, rules: [], members: [], runs: [],
    };
    if (taskId && !filter && page === 1 && !dashboard.items.length) {
      const prior = await previousSource(tx, companyId, userId, taskId, kinds);
      if (prior) dashboard.items.push(prior);
    }
    if (!dashboard.canManage) return dashboard;
    dashboard.rules = (await tx.prepare(`SELECT ${ruleColumns} FROM growth_automation_rules
      WHERE company_id=? ORDER BY kind`).bind(companyId).all<AutomationRule>()).results;
    dashboard.runs = (await tx.prepare(`SELECT kind,mode,created,escalated,message,failed,created_at AS at
      FROM growth_automation_runs WHERE company_id=? ORDER BY id DESC LIMIT 30`).bind(companyId).all<AutomationRun>()).results;
    const members = await activeMembers(tx, companyId);
    dashboard.members = Array.from(members.values(), (member): AutomationMember => ({
      id: member.id, name: member.displayName, supervisor: member.admin,
      kinds: triggerKinds.filter(kind => canReceive(member, kind)),
    })).filter(m => m.kinds.length);
    return dashboard;
  });
}

// Once the condition clears, the immutable receipt still links the task back
// to its source. Check today's access; do not replay amounts or old mail text.
async function previousSource(tx: Db, companyId: number, userId: number, taskId: number,
  kinds: TriggerKind[]): Promise<AutomationSuggestion | null> {
  const row = await tx.prepare(`SELECT e.kind,e.source_id,e.anchor_date::text AS date,
      CASE WHEN a.status='archived' THEN 'archived' ELSE a.task_status END AS task_state
    FROM growth_automation_tasks e
    JOIN crm_activities a ON a.company_id=e.company_id AND a.id=e.activity_id
    WHERE e.company_id=? AND e.activity_id=? AND (e.kind<>'mail_unread' OR EXISTS (
      SELECT 1 FROM customer_inbox_messages m
      JOIN company_members cm ON cm.company_id=m.company_id AND cm.user_id=? AND cm.status='active'
      JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.company_id=m.company_id AND ct.customer_id=m.customer_id
      JOIN customers c ON c.id=m.customer_id AND c.company_id=m.company_id
      WHERE m.company_id=e.company_id AND m.activity_id=e.source_id
        AND (cm.role IN ('owner','admin') OR (ct.owner_user_id=cm.user_id AND ct.status='active' AND c.status<>'archived'))))`)
    .bind(companyId, taskId, userId).first<{ kind: TriggerKind; source_id: number; date: string; task_state: string }>();
  if (!row || !kinds.includes(row.kind)) return null;
  const trigger = triggers[row.kind];
  return { kind: row.kind, id: row.source_id, date: row.date, title: "原始记录 #" + row.source_id,
    reason: "这条提醒已不再触发，请核对来源后处理原待办", action: "核对最新状态", priority: 3,
    target: trigger.target, customerId: null, ownerUserId: null, taskId, taskState: row.task_state };
}

async function audit(tx: Db, companyId: number, actor: Actor, kind: TriggerKind, action: string, detail: object) {
  await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,'growth_automation',?,?)`).bind(companyId, actor.id, actor.displayName, action, kind,
    safeAuditJson({ triggerLabel: triggers[kind].label, ...detail })).run();
}

type RunStats = Pick<AutomationRun, "created" | "escalated" | "message" | "failed">;
async function recordRun(tx: Db, companyId: number, actorId: number, kind: TriggerKind, revision: number,
  mode: AutomationRun["mode"], stats: RunStats, operator?: Actor) {
  await tx.prepare(`INSERT INTO growth_automation_runs(company_id,kind,creator_id,revision,mode,created,escalated,message,failed)
    VALUES (?,?,?,?,?,?,?,?,?)`).bind(companyId, kind, actorId, revision, mode, stats.created, stats.escalated, stats.message, stats.failed).run();
  if (operator) await audit(tx, companyId, operator, kind,
    mode === "claim" ? "automation_claim" : mode === "preview" ? "automation_preview" : "automation_run",
    { revision, modeLabel: modes[mode], createdCount: stats.created, escalatedCount: stats.escalated, reason: stats.message });
}

async function lockCompany(tx: Db, companyId: number) {
  // Same lock order as CRM. Re-read memberships and rule revisions inside the lock.
  const live = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
  if (!live) throw new AuthError("公司已停用或不存在", 403, "company_access_denied");
}

async function getRule(tx: Db, companyId: number, kind: TriggerKind) {
  return tx.prepare(`SELECT ${ruleColumns} FROM growth_automation_rules WHERE company_id=? AND kind=? FOR UPDATE`)
    .bind(companyId, kind).first<AutomationRule>();
}

async function saveRule(tx: Db, companyId: number, actor: Actor, rule: RuleInput, revision: number) {
  await recipients(tx, companyId, rule);
  await tx.prepare(`INSERT INTO growth_automation_rules(company_id,kind,threshold_days,due_days,assignment,assignee_id,
      action,supervisor_id,escalation_days,creator_id,revision,enabled)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,false)
    ON CONFLICT(company_id,kind) DO UPDATE SET threshold_days=excluded.threshold_days,due_days=excluded.due_days,
      assignment=excluded.assignment,assignee_id=excluded.assignee_id,action=excluded.action,supervisor_id=excluded.supervisor_id,
      escalation_days=excluded.escalation_days,creator_id=excluded.creator_id,revision=excluded.revision,
      enabled=false,updated_at=now(),last_run=NULL`)
    .bind(companyId, rule.kind, rule.days, rule.dueDays, rule.assignment, rule.assigneeId, rule.action,
      rule.supervisorId, rule.escalationDays, actor.id, revision + 1).run();
  await audit(tx, companyId, actor, rule.kind, "automation_save", {
    revision: revision + 1, enabled: false, thresholdDays: rule.days, dueDays: rule.dueDays, assigneeId: rule.assigneeId,
    assignmentMode: rule.assignment === "fixed" ? "指定成员" : "来源负责人优先",
    actionLabel: rule.action === "task" ? "创建待办" : "创建待办并按期升级",
    supervisorId: rule.supervisorId, escalationDays: rule.supervisorId ? rule.escalationDays : null,
  });
  return { message: "已保存为停用状态，确认后可启用" };
}

async function makeTask(tx: Db, companyId: number, creator: Actor, source: SourceMatch, owner: Actor,
  revision: number, today: string, dueDays: number) {
  // CRM activities are visible more widely than a finance entry, quote, or inbox.
  // Do not copy protected fields, untrusted text, or a document's contents to CRM.
  const tag = source.escalate ? "主管复核" : "经营跟进";
  const crmOnly = source.kind === "task_late" || source.kind === "followup_late";
  const label = crmOnly ? triggers[source.kind].label : "核对来源并跟进";
  const dueDate = new Date(Date.parse(today) + dueDays * 86400000).toISOString().slice(0, 10);
  const record = await mutateCrm(tx, companyId, {
    id: creator.id, displayName: creator.displayName, canCorrect: creator.permissions.includes("records.correct"),
  }, {
    companyId, entity: "activity", action: "create", kind: "task", customerId: source.customerId,
    opportunityId: source.opportunityId, ownerUserId: owner.id, occurredDate: today, dueDate,
    requestId: "automation-" + randomUUID(), subject: `${tag} · ${label}`,
    content: `请在经营助手中按本待办编号查看来源。${source.escalate ? "原待办 #" + source.taskId + " 已逾期，请协调处理。" : ""}处理前请核实最新状态。`,
    reason: "经营助手创建待办",
  });
  const taskId = record.record.id;
  await tx.prepare(`INSERT INTO growth_automation_tasks(company_id,kind,source_id,anchor_date,escalation,
    activity_id,creator_id,rule_revision) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(companyId, source.kind, source.id, source.date, source.escalate, taskId, creator.id, revision).run();
  return taskId;
}

async function claim(tx: Db, companyId: number, actor: Actor, kind: TriggerKind, sourceId: number, date: string) {
  const thresholds = await currentThresholds(tx, companyId, [kind]);
  const today = businessToday();
  const [source] = await matchingSources(tx, { companyId, userId: actor.id, kinds: [kind], thresholds, today, limit: 1, sourceId });
  if (!source || source.date !== date) throw new AuthError("来源已变化或不再需要跟进，请刷新", 409, "automation_source_stale");
  if (source.taskId) return { message: "已有对应待办，无需重复创建", taskId: source.taskId, created: 0 };
  const taskId = await makeTask(tx, companyId, actor, source, actor, 0, today, 0);
  const stats = { message: "已创建今天的个人待办", created: 1, escalated: 0, failed: false };
  await recordRun(tx, companyId, actor.id, kind, 0, "claim", stats, actor);
  return { ...stats, taskId };
}

async function evaluate(tx: Db, companyId: number, creator: Actor, rule: RuleInput) {
  const today = businessToday();
  const sources = await matchingSources(tx, { companyId, userId: creator.id, kinds: [rule.kind],
    thresholds: { [rule.kind]: rule.days }, today, limit: BATCH + 1, rule });
  const plans = await recipients(tx, companyId, rule, sources.slice(0, BATCH));
  return { today, plans, more: sources.length > BATCH };
}

async function preview(tx: Db, companyId: number, actor: Actor, rule: RuleInput, revision: number) {
  const { plans, more } = await evaluate(tx, companyId, actor, rule);
  const items: PreviewRow[] = plans.map(({ source, recipient }) => ({
    ...publicSuggestion(source, actor.permissions), recipient: recipient.displayName, escalate: source.escalate,
  }));
  const message = `本批预计创建 ${plans.length} 条，含升级 ${items.filter(r => r.escalate).length} 条${more ? "，还有下一批" : ""}。未创建待办`;
  await recordRun(tx, companyId, actor.id, rule.kind, revision, "preview",
    { message, created: 0, escalated: 0, failed: false }, actor);
  return { items, message };
}

async function executeRule(tx: Db, companyId: number, rule: AutomationRule, operator?: Actor): Promise<RunStats> {
  const mode = operator ? "manual" : "scheduled";
  let creator: Actor | undefined;
  let stats: RunStats;
  await tx.prepare("SAVEPOINT automation_batch").run();
  try {
    creator = (await activeMembers(tx, companyId, [rule.creatorId])).get(rule.creatorId);
    requireRights(creator, rule.kind, true);
    const { today, plans, more } = await evaluate(tx, companyId, creator, rule);
    for (const { source, recipient } of plans) {
      await makeTask(tx, companyId, creator, source, recipient, rule.revision, today, rule.dueDays);
    }
    const created = plans.length;
    const escalated = plans.filter(p => p.source.escalate).length;
    stats = { created, escalated, failed: false, message: created
      ? `已创建 ${created} 条待办，含升级 ${escalated} 条${more ? "，还有下一批" : ""}`
      : "当前没有需新增或升级的待办" };
  } catch (error) {
    await tx.prepare("ROLLBACK TO SAVEPOINT automation_batch").run();
    const reason = error instanceof AuthError ? error.message : "创建失败，请检查来源与待办设置";
    stats = { created: 0, escalated: 0, failed: true, message: `本批已回滚并停用规则。${reason}` };
  }
  await tx.prepare("RELEASE SAVEPOINT automation_batch").run();
  await tx.prepare(`UPDATE growth_automation_rules SET last_run=clock_timestamp(),enabled=?,
    revision=revision+? WHERE company_id=? AND kind=?`).bind(!stats.failed, stats.failed ? 1 : 0, companyId, rule.kind).run();
  // Idle polling updates the rule heartbeat only. No empty periodic audit flood.
  if (operator || stats.created || stats.failed) {
    await recordRun(tx, companyId, rule.creatorId, rule.kind, rule.revision, mode, stats,
      operator ?? creator ?? { id: rule.creatorId, displayName: "经营规则定时检查", admin: false, permissions: [] });
  }
  return stats;
}

export async function changeAutomation(db: Db, userId: number, command: AutomationCommand) {
  const { companyId, kind } = command;
  return db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const actor = (await activeMembers(tx, companyId, [userId])).get(userId);
    requireRights(actor, kind, command.op !== "claim");
    if (command.op === "claim") return claim(tx, companyId, actor, kind, command.sourceId, command.date);
    const current = await getRule(tx, companyId, kind);
    if ((current?.revision ?? 0) !== command.revision) throw new AuthError("规则已变化，请刷新后重新确认", 409, "automation_rule_stale");
    if (command.op === "save") return saveRule(tx, companyId, actor, command.input, command.revision);
    if (command.op === "preview") return preview(tx, companyId, actor, command.input, command.revision);
    if (!current) throw new AuthError("请先保存规则", 409, "automation_rule_absent");
    if (command.op === "toggle") {
      if (command.enabled) {
        const author = (await activeMembers(tx, companyId, [current.creatorId])).get(current.creatorId);
        requireRights(author, kind, true);
        await recipients(tx, companyId, current);
      }
      await tx.prepare(`UPDATE growth_automation_rules SET enabled=?,revision=revision+1,updated_at=now(),
        last_run=NULL WHERE company_id=? AND kind=?`).bind(command.enabled, companyId, kind).run();
      await audit(tx, companyId, actor, kind, "automation_toggle", { revision: current.revision + 1, enabled: command.enabled });
      return { message: command.enabled ? "规则已启用，后台将定期执行" : "已停用，不再创建或升级待办" };
    }
    if (!current.enabled) throw new AuthError("规则已停用，可先试跑再启用", 409, "automation_disabled");
    return executeRule(tx, companyId, current, actor);
  });
}

/** Called by the server timer. Multiple workers may scan the same schedule;
 * after acquiring the company lock, eligibility is checked again. */
export async function runAutomationTick(db: Db) {
  const pending = await db.prepare(`SELECT r.company_id,r.kind FROM growth_automation_rules r
    JOIN companies c ON c.id=r.company_id AND c.status='active'
    WHERE r.enabled AND (r.last_run IS NULL OR r.last_run<=now()-interval '4 minutes')
    ORDER BY r.last_run NULLS FIRST,r.company_id,r.kind LIMIT 100`).all<{ company_id: number; kind: TriggerKind }>();
  const stats = { processed: 0, failed: 0, created: 0 };
  for (const { company_id: companyId, kind } of pending.results) {
    try {
      const run = await db.transaction(async tx => {
        await tx.prepare("SET LOCAL lock_timeout='3s'").run();
        await lockCompany(tx, companyId);
        const rule = await tx.prepare(`SELECT ${ruleColumns} FROM growth_automation_rules
          WHERE company_id=? AND kind=? AND enabled AND (last_run IS NULL OR last_run<=clock_timestamp()-interval '4 minutes')
          FOR UPDATE`).bind(companyId, kind).first<AutomationRule>();
        return rule ? executeRule(tx, companyId, rule) : null;
      });
      if (run) {
        stats.processed++;
        stats.created += run.created;
        if (run.failed) stats.failed++;
      }
    } catch {
      // Connection or locking failures leave the schedule due for the next tick.
      stats.failed++;
    }
  }
  return stats;
}
