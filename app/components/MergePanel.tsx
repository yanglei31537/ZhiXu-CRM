"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, RefreshCw, Search } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import {
  combinedAmount, mergeFields, mergeKeys, mergePermissions, type MergeField, type MergeImpact,
  type MergeOption, type MergePage, type MergePreview,
} from "../../lib/customer-merge";
import styles from "./MergePanel.module.css";

type Selection = { masterId: number; sourceId: number; undoId?: number };
const endpoint = "/api/growth/merge";
const message = (error: unknown) => error instanceof Error ? error.message : "读取失败，请刷新后重试";
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });
const money = (value: string) => "¥" + combinedAmount(value, "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
function pair(a: MergeOption, b: MergeOption): Selection {
  return !a.hasTax && b.hasTax ? { masterId: b.id, sourceId: a.id } : { masterId: a.id, sourceId: b.id };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(endpoint + path, { cache: "no-store", credentials: "same-origin", ...init });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "操作失败，请刷新后重试");
  return data;
}

function useRead<T>(path: string, refresh: number, delay = 0) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  const key = path + "#" + refresh;
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const data = await request<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted) setResult({ key, data });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key, error: message(error) });
      }
    }, delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, path, delay]);
  return result?.key === key ? result : { key };
}

function Picker({ companyId, label, initialId, value, onSelect, refresh }: {
  companyId: number; label: string; initialId?: number; value: MergeOption | null;
  onSelect: (option: MergeOption | null) => void; refresh: number;
}) {
  const [query, setQuery] = useState("");
  const search = new URLSearchParams({ companyId: String(companyId), mode: "find", q: query });
  if (initialId && !query) search.set("id", String(initialId));
  const { data, error } = useRead<{ options: MergeOption[] }>(value ? "" : "?" + search, refresh, 240);
  return <section className={styles.card}>
    <strong>{label}</strong>
    {value ? <div className={styles.row}><span>{value.name} · {value.code}</span>
      <button type="button" onClick={() => onSelect(null)}>重选</button></div> : <>
      <input aria-label={label + "检索"} value={query} maxLength={80} placeholder="按名称、编号或税号查找" onChange={e => setQuery(e.target.value)} />
      {error ? <p role="alert">{error}</p> : !data ? <p>正在查找…</p> : !data.options.length ? <p>没有匹配的有效客户</p> :
        <div className={styles.options}>{data.options.map(option => <button type="button" key={option.id} onClick={() => onSelect(option)}>
          {option.name} · {option.code}<small>{option.groupName} · {option.hasTax ? "已填税号" : "待补税号"}</small>
        </button>)}</div>}
    </>}
  </section>;
}

function Board({ companyId, targetId, select, onOpen, refresh, history, setHistory }: {
  companyId: number; targetId?: number; select: (value: Selection) => void; onOpen: GrowthProps["onOpen"];
  refresh: number; history: boolean; setHistory: (value: boolean) => void;
}) {
  const [page, setPage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const [manual, setManual] = useState(Boolean(targetId));
  const [master, setMaster] = useState<MergeOption | null>(null);
  const [source, setSource] = useState<MergeOption | null>(null);
  const { data, error } = useRead<MergePage>(manual ? "" : `?companyId=${companyId}&page=${page}&historyPage=${historyPage}`, refresh);
  const current = history ? historyPage : page;
  const go = history ? setHistoryPage : setPage;
  return <>
    <nav className={styles.nav} aria-label="客户归并方式">
      <button type="button" aria-pressed={!manual && !history} onClick={() => { setManual(false); setHistory(false); }}>疑似重复</button>
      <button type="button" aria-pressed={manual} onClick={() => setManual(true)}><Search size={15} />手动查找</button>
      <button type="button" aria-pressed={!manual && history} onClick={() => { setManual(false); setHistory(true); }}>归并记录</button>
    </nav>
    {manual ? <>
      <div className={styles.columns}>
        <Picker label="保留的主档" value={master} initialId={targetId} onSelect={setMaster} companyId={companyId} refresh={refresh} />
        <Picker label="归入的来源" value={source} onSelect={setSource} companyId={companyId} refresh={refresh} />
      </div>
      <div className={styles.row}><button type="button" className={styles.primary} disabled={!master || !source || master.id === source.id}
        onClick={() => master && source && select({ masterId: master.id, sourceId: source.id })}>比较两份档案</button>
        {master && master.id === source?.id && <span>请选择两个不同客户</span>}</div>
    </> : error ? <p role="alert">{error}</p> : !data ? <p>正在读取客户资料…</p> : <>
      {history ? <>
        {!data.history.length && <p>暂无归并记录</p>}
        {data.history.map(item => <article key={item.id} className={styles.card}>
          <div className={styles.row}><strong>#{item.id}　{item.source} → {item.master}</strong>
            {item.undoneAt ? <span>已撤销</span> : <button type="button" onClick={() => select({ masterId: item.masterId, sourceId: item.sourceId, undoId: item.id })}>预览撤销</button>}</div>
          <p>{item.actor} · {date(item.createdAt)} · {item.reason}</p>
          <small>{item.fields.length ? "采用来源的" + item.fields.map(key => mergeFields[key]).join("、") : "主档资料未变"}</small>
          <details>
            <summary>查看归并当时的字段和金额</summary>
            {item.fields.map(key => <p key={key}>{mergeFields[key]}　{item.changes[key]?.before || "未填"} → {item.changes[key]?.after || "未填"}</p>)}
            <Impact left={item.impact.master} right={item.impact.source} included={item.impact.included} undo={false} />
          </details>
          {item.undoneAt && <p>撤销人 {item.undoneBy} · {date(item.undoneAt)} · {item.undoReason}</p>}
          {onOpen && <div className={styles.actions}><button type="button" onClick={() => onOpen("customer", item.masterId)}>查看主档</button>
            <button type="button" onClick={() => onOpen("customer", item.sourceId)}>查看原档</button></div>}
        </article>)}
      </> : <>
        <p>只列出名称相似或电话相同的相邻候选。集团下的不同采购主体可能共用总机，请先核实身份。</p>
        {!data.pairs.length && <p>当前没有匹配的候选。仍可手动选择两份档案比较。</p>}
        {data.pairs.map(({ first, second, reasons }) => <article className={styles.candidate} key={first.id + "-" + second.id}>
          <div><strong>{first.name}</strong><small>{first.code} · {first.groupName}</small></div>
          <div><strong>{second.name}</strong><small>{second.code} · {second.groupName}</small></div>
          <span>{reasons.join("、")}</span>
          <button type="button" onClick={() => select(pair(first, second))}>比较档案</button>
        </article>)}
      </>}
      {(current > 1 || (history ? data.historyNext : data.candidatesNext)) && <div className={styles.actions}>
        <button type="button" disabled={current <= 1} onClick={() => go(current - 1)}>上一页</button>
        第 {current} 页
        <button type="button" disabled={!(history ? data.historyNext : data.candidatesNext)} onClick={() => go(current + 1)}>下一页</button>
      </div>}
    </>}
  </>;
}

const amounts = [
  ["amount","已确认订单含税额"], ["net","净应收"], ["collected","净收款"], ["outstanding","待收款"], ["refunds","销售退货含税额"],
] as const;
const counts = [
  ["orders","全部订单"], ["confirmed","已确认订单"], ["bills","有效账单"], ["returns","销售退货"],
  ["contacts","联系人"], ["activities","跟进与待办"], ["opportunities","商机"], ["quotes","报价"],
  ["cases","售后工单"], ["units","采购部门"],
] as const;

function Impact({ left, right, included, undo }: { left: MergeImpact; right: MergeImpact; included: number; undo: boolean }) {
  return <section className={styles.card}>
    <strong>关联业务核对</strong>
    <p>主档侧{included ? `含另 ${included} 个已归并来源` : "仅含自身记录"}。原始单据、客户编号、负责人和金额均保留。订单额不扣退货，净应收按已确认账单计算。</p>
    <div className={styles.tableWrap}><table><thead><tr><th>业务</th><th>主档侧</th><th>本次来源</th><th>{undo ? "撤销前合计" : "归并后合计"}</th></tr></thead>
      <tbody>{amounts.map(([key, label]) => <tr key={key}><th>{label}</th><td>{money(left[key])}</td><td>{money(right[key])}</td><td>{money(combinedAmount(left[key], right[key]))}</td></tr>)}
        {counts.map(([key, label]) => <tr key={key}><th>{label}</th><td>{left[key]}</td><td>{right[key]}</td><td>{left[key] + right[key]}</td></tr>)}</tbody></table></div>
    <small>相关负责人（主档侧）　{left.owners || "暂无"}</small><small>相关负责人（本次来源）　{right.owners || "暂无"}</small>
  </section>;
}

function Review({ data, select, onOpen, submit, disabled }: {
  data: MergePreview; select: (pair: Selection) => void; onOpen: GrowthProps["onOpen"];
  submit: (data: MergePreview, fields: MergeField[], reason: string) => void; disabled: boolean;
}) {
  const { master, source, undo, blockers } = data;
  const [fields, setFields] = useState<MergeField[]>([]);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  function choose(key: MergeField, useSource: boolean) {
    setConfirmed(false);
    setFields(current => useSource ? [...current.filter(k => k !== key), key] : current.filter(k => k !== key));
  }
  return <>
    <div className={styles.row}><strong>{undo ? `撤销归并 #${undo.id}` : "核对主体及归属"}</strong>
      {!undo && <button type="button" disabled={disabled} onClick={() => select({ masterId: source.id, sourceId: master.id })}><ArrowLeftRight size={15} />互换主档与来源</button>}</div>
    <div className={styles.columns}>{[master, source].map((row, index) => <section key={row.id} className={styles.card}>
      <small>{index ? (undo ? "待恢复来源" : "归入的来源") : "保留的主档"} · {row.code} · 版本 {row.version}</small>
      <strong>{row.name}</strong>
      <p>归属 {row.groupName} · {row.isPrimary ? "主采购主体" : "采购主体"}</p>
      <p>税号 {row.taxNumber || "未填写"} · {row.credit ? "启用授信" : "未启用授信"}</p>
      {onOpen && <button type="button" disabled={disabled} onClick={() => onOpen("customer", row.id)}>查看档案</button>}
    </section>)}</div>
    {blockers.length > 0 && <aside role="alert" className={styles.warning}><strong>暂不能{undo ? "撤销" : "归并"}</strong>{blockers.map(reason => <p key={reason}>{reason}</p>)}</aside>}
    <section className={styles.card}>
      <strong>{undo ? "确认主档将恢复的资料" : "逐项选择主档资料"}</strong>
      <p>{undo ? "后续改过的字段沿用当前值。归并后新增的业务仍在主档。" : "名称、税号、集团、银行及自定义资料随主档保留。归并后来源归档，新业务请选择主档。"}</p>
      {!undo && <p>历史单据仍关联原客户。开票资料会影响后续开票和读取当前资料的单据详情，请核实后勾选。</p>}
      {undo && source.isPrimary && source.hasOtherPrimary && <p>原集团已有新主采购主体，来源将作为普通主体恢复。</p>}
      {mergeKeys.map(key => {
        const change = undo?.changes[key];
        const retained = undo?.retained.includes(key);
        if (undo) return <div key={key} className={styles.field}>
          <strong>{mergeFields[key]}</strong><span>{master.fields[key] || "未填"}</span>
          <span>{retained ? "保留后续更改" : change ? "恢复为 " + (change.before || "未填") : "保持原值"}</span>
        </div>;
        return <div key={key} className={styles.field}>
          <strong>{mergeFields[key]}</strong>
          {[master, source].map((row, index) => <label key={row.id}>
            <input type="radio" name={"merge-" + key} disabled={disabled || (index === 1 && !source.fields[key]?.trim())}
              checked={fields.includes(key) === (index === 1)} onChange={() => choose(key, index === 1)} />
            <span>{index ? "来源" : "主档"} · {row.fields[key] || "未填"}</span>
          </label>)}
        </div>;
      })}
    </section>
    <Impact left={data.left} right={data.right} included={data.included} undo={Boolean(undo)} />
    {!blockers.length && <section className={styles.card}>
      {master.credit && <p>主档已启用授信。归并期间，来源的未结款项也占用主档额度。</p>}
      <label>{undo ? "撤销原因" : "身份核实依据"}<textarea disabled={disabled} maxLength={500} rows={2} placeholder="请填写 4 至 500 字，不要填写银行账号或证件号码"
        value={reason} onChange={e => setReason(e.target.value)} /></label>
      <label className={styles.check}><input type="checkbox" checked={confirmed} disabled={disabled} onChange={e => setConfirmed(e.target.checked)} />
        {undo ? "我已核对要恢复的资料和拆分后的业务归属" : "我已核对两档属于同一客户，确认字段、归属和金额"}</label>
      <button type="button" className={styles.primary} disabled={disabled || !confirmed || reason.trim().length < 4}
        onClick={() => submit(data, fields, reason.trim())}>{disabled ? "正在核对并提交…" : undo ? "确认撤销归并" : "确认归并"}</button>
    </section>}
  </>;
}

function Workspace({ companyId, targetId, onChanged, onOpen }: GrowthProps) {
  const [selected, select] = useState<Selection | null>(null);
  const [history, setHistory] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sending = useRef(false);
  const live = useRef(true);
  const receipt = useRef<{ fingerprint: string; id: string } | null>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const path = selected ? `?companyId=${companyId}&mode=preview&masterId=${selected.masterId}&sourceId=${selected.sourceId}${selected.undoId ? "&undoId=" + selected.undoId : ""}` : "";
  const preview = useRead<MergePreview>(path, refresh);
  function choose(next: Selection | null) {
    if (sending.current) return;
    select(next); setRefresh(n => n + 1); setNotice(""); setError("");
  }
  async function submit(view: MergePreview, fields: MergeField[], reason: string) {
    if (sending.current) return;
    sending.current = true; setSaving(true); setError("");
    try {
      const body = { companyId, masterId: view.master.id, sourceId: view.source.id, version: view.version, reason,
        ...(view.undo ? { action: "undo", undoId: view.undo.id } : { action: "merge", fields }) };
      const fingerprint = JSON.stringify(body);
      if (receipt.current?.fingerprint !== fingerprint) receipt.current = { fingerprint, id: crypto.randomUUID() };
      const result = await request<{ id: number; undone: boolean }>("", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, requestId: receipt.current.id }) });
      if (!live.current) return;
      setNotice(`归并记录 #${result.id} ${result.undone ? "已撤销" : "已生效"}。历史单据和金额保留。`);
      setHistory(true); select(null); setRefresh(n => n + 1);
      try { await onChanged?.(); } catch { if (live.current) setError("记录已保存，请刷新其他业务页面。"); }
    } catch (failure) { if (live.current) setError(message(failure)); }
    finally { sending.current = false; if (live.current) setSaving(false); }
  }
  return <section className={styles.root} aria-label="重复客户治理">
    <div className={styles.row}>{selected ? <button type="button" disabled={saving} onClick={() => choose(null)}>返回列表</button> :
      <strong>归并客户，保留每份原始档案</strong>}
      <button type="button" disabled={saving} onClick={() => choose(selected)}><RefreshCw size={15} />{selected ? "重新预览" : "刷新"}</button>
    </div>
    {notice && <p className={styles.notice} role="status">{notice}</p>}
    {selected ? preview.error ? <p role="alert">{preview.error}</p> : preview.data ?
      <Review key={preview.key} data={preview.data} select={choose} onOpen={onOpen} disabled={saving} submit={submit} /> : <p>正在核对两档的关联业务和金额…</p> :
      <Board companyId={companyId} select={choose} onOpen={onOpen} refresh={refresh} targetId={history ? undefined : targetId} history={history} setHistory={setHistory} />}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export default function MergePanel(props: GrowthProps) {
  if (!mergePermissions.every(key => props.permissions.includes(key))) return <p>仅企业所有者和管理员可以核对并归并客户。</p>;
  return <Workspace key={`${props.companyId}-${props.currentUserId}-${props.targetId ?? ""}`} {...props} />;
}
