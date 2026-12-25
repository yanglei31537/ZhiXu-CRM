"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { triggers, type AutomationDashboard, type AutomationRule, type AutomationSuggestion,
  type PreviewRow, type RuleInput, type TriggerKind } from "../../lib/growth-automation-types";
import type { GrowthProps } from "../../lib/growth-types";
import styles from "./AutomationPanel.module.css";

type Tab = "items" | "rules" | "history";
type ResponseData = { message: string; failed?: boolean; items?: PreviewRow[]; created?: number };
type Send = (params: object) => Promise<ResponseData | undefined>;
type Open = GrowthProps["onOpen"];
const tasks: Record<string, string> = { done: "已完成", cancelled: "已取消", archived: "已归档", open: "待处理" };
const modes = { scheduled: "定时", manual: "手动", claim: "个人", preview: "试跑" };
const fmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai", hour12: false,
});
const endpoint = "/api/growth/automation";
async function response<T>(result: Response): Promise<T> {
  if (result.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const body = await result.json().catch(() => ({}));
  if (!result.ok || !Object.keys(body).length) throw new Error(body.error || "暂时无法获取经营提醒，请刷新重试");
  return body;
}

function Source({ item, open }: { item: AutomationSuggestion; open: Open }) {
  return <div className={styles.source}>
    <div>
      <span className={item.priority === 1 ? styles.urgent : styles.tag}>{triggers[item.kind].label}</span>
      <button type="button" className={styles.link} onClick={() => open?.(item.target, item.id)}
        title="查看来源" disabled={!open}>{item.title}<ArrowUpRight size={14} aria-hidden /></button>
    </div>
    <p>{item.reason}</p>
    <small>{item.date} · {item.action}</small>
  </div>;
}

function RuleEditor({ data, kind, rule, userId, send, busy, open }: {
  data: AutomationDashboard; kind: TriggerKind; rule?: AutomationRule; userId: number; send: Send; busy: boolean; open: Open;
}) {
  const choices = data.members.filter(member => member.kinds.includes(kind));
  const trigger = triggers[kind];
  const initial: Omit<RuleInput, "kind"> = {
    days: rule?.days ?? trigger.days, assignment: rule?.assignment ?? "source",
    assigneeId: rule?.assigneeId ?? userId, action: rule?.action ?? "task",
    dueDays: rule?.dueDays ?? 1, supervisorId: rule?.supervisorId ?? null, escalationDays: rule?.escalationDays ?? 1,
  };
  const [config, setConfig] = useState(initial);
  const [trial, setTrial] = useState<ResponseData>();
  const patch = (next: Partial<typeof config>) => { setConfig({ ...config, ...next }); setTrial(undefined); };
  const dirty = JSON.stringify(initial) !== JSON.stringify(config);
  const revision = rule?.revision ?? 0;
  const supervisors = choices.filter(member => member.supervisor && member.id !== config.assigneeId);
  const invalid = !choices.some(m => m.id === config.assigneeId) ||
    config.action === "escalate" && !supervisors.some(m => m.id === config.supervisorId);
  const numeric = (field: "days" | "dueDays" | "escalationDays", label: string, min: number, max: number) =>
    <label>{label}（天）<input type="number" inputMode="numeric" required min={min} max={max}
      value={Number.isFinite(config[field]) ? config[field] : ""}
      onChange={e => patch({ [field]: e.target.valueAsNumber })} /></label>;
  return <section className={styles.editor}>
    <div className={styles.row}>
      <strong>{trigger.label}</strong>
      <span className={rule?.enabled ? styles.active : styles.tag}>{rule ? rule.enabled ? "已启用" : "已停用" : "未配置"}</span>
      {rule && <small>第 {rule.revision} 版 · {rule.lastRun ? "上次运行 " + fmt.format(new Date(rule.lastRun)) : "本版尚未运行"}</small>}
      {rule && <div className={styles.actions}>
        <button type="button" disabled={busy || !rule.enabled && (dirty || invalid)} onClick={() => void send({
          op: "toggle", kind, revision, enabled: !rule.enabled,
        })}>{rule.enabled ? "停用规则" : "启用规则"}</button>
        {rule.enabled && <button type="button" disabled={busy || dirty} onClick={() => void send({ op: "run", kind, revision })}>立即执行一批</button>}
      </div>}
    </div>
    <p>{trigger.action}。按上海日期判断。每批最多 20 条，同一来源和业务日期只派一次。</p>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy || invalid) return;
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      const op = submitter?.getAttribute("value") === "save" ? "save" : "preview";
      const result = await send({ op, kind, revision, config });
      setTrial(op === "preview" ? result : undefined);
    }}>
      <fieldset className={styles.fields} disabled={busy}>
        {numeric("days", trigger.threshold, trigger.minimum, 3650)}
        <label>动作<select value={config.action}
          onChange={e => patch({ action: e.target.value as RuleInput["action"], supervisorId: null })}>
          <option value="task">创建 CRM 待办</option>
          <option value="escalate">创建待办，逾期升级</option>
        </select></label>
        <label>分派方式<select value={config.assignment}
          onChange={e => patch({ assignment: e.target.value as RuleInput["assignment"] })}>
          <option value="source">来源负责人优先</option>
          <option value="fixed">指定成员</option>
        </select></label>
        <label>{config.assignment === "source" ? "备用负责人" : "负责人"}<select value={config.assigneeId}
          onChange={e => patch({ assigneeId: Number(e.target.value),
            supervisorId: Number(e.target.value) === config.supervisorId ? null : config.supervisorId })}>
          {!choices.some(m => m.id === config.assigneeId) && <option value={config.assigneeId}>请重新选择成员</option>}
          {choices.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>
        {numeric("dueDays", "创建后限期", 0, 90)}
        {config.action === "escalate" && <>
          {numeric("escalationDays", "待办逾期至少", 1, 90)}
          <label>升级主管<select value={config.supervisorId ?? ""} required onChange={e => patch({ supervisorId: Number(e.target.value) || null })}>
            <option value="">选择其他管理员</option>
            {supervisors.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select></label>
        </>}
      </fieldset>
      <small>{config.assignment === "source" && "来源无适合人选时分给备用负责人。"}
        期限为 0 表示当天到期。{config.action === "escalate" && "原待办未完成且条件仍成立时，再给主管派一条待办。"}</small>
      {invalid && <p className={styles.warning}>请核对接收人的权限。升级主管需为另一名有权限的所有者或管理员。</p>}
      <div className={styles.row}>
        <button type="submit" value="preview" disabled={busy || invalid}>试跑当前条件</button>
        <button type="submit" value="save" className={styles.primary} disabled={busy || invalid}>{rule?.enabled ? "保存并停用" : "保存规则"}</button>
        <small>保存后须手动启用，后台才会创建待办。</small>
      </div>
    </form>
    {trial?.items && <div className={styles.trial}>
      <strong>{trial.message}</strong>
      {trial.items.map(item => <div className={styles.entry} key={item.id}>
        <Source item={item} open={open} /><span>{item.escalate ? "升级给" : "分派给"} {item.recipient}</span>
      </div>)}
    </div>}
  </section>;
}

type Heartbeat = { items: { label: string; status: string; lastSuccess: string | null }[] };
function WorkerStatus({ companyId }: { companyId: number }) {
  const [data, setData] = useState<Heartbeat | null>();
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/growth/workers?companyId=" + companyId, { cache: "no-store", signal: controller.signal })
      .then(result => response<Heartbeat>(result))
      .then(value => { if (!controller.signal.aborted) setData(value); })
      .catch(() => { if (!controller.signal.aborted) setData(null); });
    return () => controller.abort();
  }, [companyId]);
  return <section className={styles.heartbeat} aria-label="后台检查状态">
    <p>服务器自动检查 · 上次成功时间（上海）</p>
    {data ? <div>{data.items.map(row => <div key={row.label}>
      <strong>{row.label}</strong><span data-ok={row.status === "正常"}>{row.status}</span>
      <small>{row.lastSuccess ? fmt.format(new Date(row.lastSuccess)) : "尚无成功记录"}</small>
    </div>)}</div> : <p role="status">{data === null ? "暂时无法读取，请刷新重试。" : "正在读取…"}</p>}
    <small>这里只显示检查是否运行。具体分配、升级和待办以公司规则和下方记录为准。</small>
  </section>;
}

function Workspace({ companyId, currentUserId, onOpen, onChanged, targetId }: GrowthProps) {
  const [tab, setTab] = useState<Tab>("items");
  const [filter, setFilter] = useState("");
  const [taskId, setTaskId] = useState(targetId ? String(targetId) : "");
  const [search, setSearch] = useState(taskId);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<TriggerKind>("quote_expiring");
  const [data, setData] = useState<AutomationDashboard>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const refresh = (clear = false) => {
    setError("");
    setLoading(true);
    if (clear) { setData(undefined); setMessage(""); }
    setReload(x => x + 1);
  };
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ companyId: String(companyId), page: String(page) });
    if (filter) params.set("kind", filter);
    if (taskId) params.set("taskId", taskId);
    fetch(endpoint + "?" + params, { signal: controller.signal, cache: "no-store" })
      .then(result => response<AutomationDashboard>(result))
      .then(body => { if (!controller.signal.aborted) setData(body); })
      .catch(err => {
        if (!controller.signal.aborted) {
          setData(undefined);
          setError(err instanceof Error ? err.message : "加载失败，请刷新重试");
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [companyId, filter, taskId, page, reload]);

  const send: Send = async params => {
    if (mutation.current || loading) return;
    setError(""); setMessage(""); setBusy(true);
    const controller = new AbortController();
    mutation.current = controller;
    try {
      const result = await response<ResponseData>(await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, ...params }), signal: controller.signal,
      }));
      if (controller.signal.aborted) return;
      refresh();
      if (result.failed) setError(result.message);
      else if (!result.items) setMessage(result.message);
      if (result.created) void onChanged?.();
      return result;
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "操作未确认，请刷新后查看结果");
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const locked = busy || loading;
  const rule = data?.rules.find(row => row.kind === selected);
  const apply = (kind: string, id: string, next = 1) => {
    setFilter(kind); setPage(next); setTaskId(id); setSearch(id); setLoading(true); setError(""); setMessage("");
    setReload(r => r + 1);
  };
  const tabs: [Tab, string][] = [["items", "待处理提醒"]];
  if (data?.canManage) tabs.push(["rules", "企业规则"], ["history", "运行日志"]);
  return <div className={styles.wrap} aria-busy={locked}>
    <div className={styles.toolbar}>
      <div className={styles.row}>{tabs.map(([id, label]) => <button key={id} type="button" disabled={busy}
        aria-pressed={tab === id} onClick={() => { setTab(id); setError(""); setMessage(""); }}>{label}</button>)}</div>
      <button type="button" disabled={locked} onClick={() => refresh(true)}><RefreshCw size={14} aria-hidden />刷新</button>
    </div>
    {error && <div role="alert" className={styles.warning}>{error}</div>}
    {(message || locked) && <div role="status" className={styles.notice}>{busy ? "正在处理…" : loading ? "正在核对业务记录…" : message}</div>}
    {!data && !locked && (filter || taskId) && <button type="button" onClick={() => apply("", "")}>清除筛选</button>}
    {data && tab === "items" && <section>
      <div className={styles.toolbar}>
        <select value={filter} aria-label="提醒类型" disabled={locked} onChange={e => apply(e.target.value, "")}>
          <option value="">全部提醒</option>
          {data.kinds.map(kind => <option key={kind} value={kind}>{triggers[kind].label}</option>)}
        </select>
        <form className={styles.row} onSubmit={e => { e.preventDefault(); apply("", search.trim()); }}>
          <input value={search} placeholder="输入经营待办编号" aria-label="经营待办编号" inputMode="numeric"
            pattern="[1-9][0-9]{0,9}" maxLength={10} onChange={e => setSearch(e.target.value)} />
          <button type="submit" disabled={locked}>查来源</button>
          {taskId && <button type="button" disabled={locked} onClick={() => apply("", "")}>清除</button>}
        </form>
      </div>
      <p className={styles.note}>截至 {data.today}（上海）。{filter ? triggers[filter as TriggerKind].threshold + data.thresholds[filter as TriggerKind] + " 天。" : ""}
        原始状态变化后提醒会更新，已建待办需人工处理。</p>
      {!data.items.length && !loading && <div className={styles.empty}>
        {taskId ? "未找到当前仍触发且有权查看的来源。" : page > 1 ? "本页已没有提醒，请返回上一页。" : "目前没有符合条件的提醒。"}</div>}
      {data.items.map(item => <article className={styles.entry} key={item.kind + "." + item.id}>
        <Source item={item} open={onOpen} />
        <div className={styles.row}>
          {item.taskId ? <button type="button" disabled={!onOpen} onClick={() => onOpen?.("activity", item.taskId!)}>
            待办 #{item.taskId} · {tasks[item.taskState || "open"]}</button> :
          data.canCreate && <button type="button" disabled={locked} onClick={() => void send({
            op: "claim", kind: item.kind, sourceId: item.id, date: item.date,
          })}>加入我的待办</button>}
        </div>
      </article>)}
      {(page > 1 || data.hasMore) && <div className={styles.pager}>
        <button type="button" disabled={locked || page === 1} onClick={() => apply(filter, taskId, page - 1)}>上一页</button>
        <span>第 {page} 页</span>
        <button type="button" disabled={locked || !data.hasMore} onClick={() => apply(filter, taskId, page + 1)}>下一页</button>
      </div>}
    </section>}
    {data?.canManage && tab === "rules" && <div className={styles.rules}>
      <div className={styles.triggers}>{data.kinds.map(kind => {
        const current = data.rules.find(r => r.kind === kind);
        return <button type="button" key={kind} aria-pressed={kind === selected} disabled={locked}
          onClick={() => { setSelected(kind); setError(""); setMessage(""); }}>
          {triggers[kind].label}<small className={current?.enabled ? styles.active : undefined}>
            {current ? current.enabled ? "启用" : "停用" : "未设"}
          </small>
        </button>;
      })}</div>
      <RuleEditor key={selected + "." + rule?.revision} kind={selected} rule={rule} data={data} open={onOpen}
        userId={currentUserId} busy={locked} send={send} />
    </div>}
    {data?.canManage && tab === "history" && <section>
      <WorkerStatus key={reload} companyId={companyId} />
      <p className={styles.note}>最近 30 次记录（上海时间）。后台未命中时只更新规则的上次运行时间。</p>
      {!data.runs.length && <div className={styles.empty}>尚未执行规则或创建待办。</div>}
      {data.runs.map((run, i) => <div key={run.at + i} className={styles.entry}>
        <div><strong>{triggers[run.kind].label}</strong> · {modes[run.mode]}
          <p className={run.failed ? styles.warning : undefined}>{run.message}</p></div>
        <small>{fmt.format(new Date(run.at))}</small>
      </div>)}
    </section>}
  </div>;
}

export default function AutomationPanel(props: GrowthProps) {
  return <Workspace key={[props.companyId, props.currentUserId, props.permissions.join(","), props.targetId].join(":")} {...props} />;
}
