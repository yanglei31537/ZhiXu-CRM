import { AuthError } from "./auth";
import { assertOnlyKeys, enumValue, plainObject } from "./enterprise-api-security";
import { type RuleInput, triggers, triggerKinds } from "./growth-automation-types";
import { isStrictCalendarDate } from "./business-date";

export function bounded(value: unknown, label: string, low = 1, high = 2147483647) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high)
    throw new AuthError(`${label}必须是 ${low} 到 ${high} 之间的整数`, 400, "invalid_rule_number");
  return value;
}

const keys = ["op", "kind", "companyId"];
export function parseCommand(value: unknown) {
  const body = plainObject(value);
  const companyId = bounded(body.companyId, "公司");
  const op = enumValue(body.op, ["save", "toggle", "preview", "run", "claim"] as const, "操作");
  const kind = enumValue(body.kind, triggerKinds, "触发条件");
  if (op === "claim") {
    assertOnlyKeys(body, [...keys, "sourceId", "date"]);
    if (!isStrictCalendarDate(body.date)) throw new AuthError("来源日期无效", 400, "invalid_source_date");
    return { op, kind, companyId, sourceId: bounded(body.sourceId, "来源"), date: body.date };
  }
  const revision = bounded(body.revision, "版本", op === "save" || op === "preview" ? 0 : 1);
  if (op === "toggle") {
    assertOnlyKeys(body, [...keys, "revision", "enabled"]);
    if (typeof body.enabled !== "boolean") throw new AuthError("请选择启用或停用", 400, "invalid_rule_state");
    return { op, kind, companyId, revision, enabled: body.enabled };
  }
  if (op === "run") {
    assertOnlyKeys(body, [...keys, "revision"]);
    return { op, kind, companyId, revision };
  }
  assertOnlyKeys(body, [...keys, "revision", "config"]);
  const config = plainObject(body.config, "经营规则");
  assertOnlyKeys(config, ["days", "dueDays", "assignment", "assigneeId", "action", "supervisorId", "escalationDays"]);
  const input: RuleInput = {
    kind, days: bounded(config.days, "条件天数", triggers[kind].minimum, 3650),
    dueDays: bounded(config.dueDays, "待办期限", 0, 90),
    assignment: enumValue(config.assignment, ["fixed", "source"] as const, "分派方式"),
    assigneeId: bounded(config.assigneeId, "指定负责人"),
    action: enumValue(config.action, ["task", "escalate"] as const, "处理动作"),
    supervisorId: config.supervisorId === null ? null : bounded(config.supervisorId, "升级主管"),
    escalationDays: bounded(config.escalationDays, "升级天数", 1, 90),
  };
  if ((input.action === "escalate") !== (input.supervisorId !== null) || input.supervisorId === input.assigneeId) {
    throw new AuthError("启用升级时请选择不同于指定负责人的主管，关闭升级时请清空主管", 400, "invalid_supervisor");
  }
  return { op, kind, companyId, revision, input };
}
export type AutomationCommand = ReturnType<typeof parseCommand>;
