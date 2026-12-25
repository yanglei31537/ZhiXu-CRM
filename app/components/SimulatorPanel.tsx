"use client";

import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw, Search } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import type { SimulationSource } from "../../lib/growth-simulator-source";
import { maySimulate, resolveScenario, type ScenarioKind, type ScenarioResult } from "../../lib/growth-simulator";
import { amount, concise, decimal, hasUndated, initialAssumptions, preview, units, type Assumptions } from "../../lib/growth-simulator-form";
import styles from "./SimulatorPanel.module.css";

const endpoint = "/api/growth/simulator";
type Props = GrowthProps & { initialPhrase?: string };
type Prompt = ReturnType<typeof resolveScenario>;
type Navigate = Pick<Props, "onOpen">;
const modes = [["cash", "回款延迟"], ["cost", "原料涨跌"], ["order", "新单备货"]] as const;
export default function SimulatorPanel(props: Props) {
  const { companyId, currentUserId, permissions, targetId, initialPhrase } = props;
  if (!maySimulate(permissions, "cash")) return <p>需具备报表、财务、订单及客户查看权限。</p>;
  return <Workspace key={JSON.stringify([companyId, currentUserId, permissions, targetId, initialPhrase])} {...props} />;
}

function Workspace({ companyId, targetId, permissions, initialPhrase, onOpen }: Props) {
  const prompt = resolveScenario(initialPhrase);
  const [kind, setKind] = useState<ScenarioKind>(prompt.kind);
  const [target, setTarget] = useState(prompt.kind === "cash" ? targetId : undefined);
  const [search, setSearch] = useState(""), [query, setQuery] = useState("");
  const [version, setVersion] = useState(0);
  const params = new URLSearchParams({ companyId: String(companyId), kind, q: query });
  if (target) params.set("targetId", String(target));
  const url = endpoint + "?" + params;
  const reset = (next: ScenarioKind) => {
    setKind(next); setSearch(""); setQuery(""); setTarget(next === "cash" ? targetId : undefined);
  };
  return <div className={styles.panel}>
    <div className={styles.row}>
      {modes.map(([mode, label]) => <button type="button" key={mode} aria-pressed={kind === mode}
        disabled={!maySimulate(permissions, mode)} onClick={() => reset(mode)}>{label}</button>)}
      <span className={styles.note}>仅作试算 · 人民币元 · 不记账、不占库存</span>
    </div>
    {prompt.notice && kind === "cash" && <p className={styles.warning}>{prompt.notice}</p>}
    {!maySimulate(permissions, "order") && <p className={styles.note}>原料与备货情景还需查看商品、库存及供应商的权限。</p>}
    {maySimulate(permissions, kind) && <>
      <form className={styles.row} onSubmit={e => { e.preventDefault(); setQuery(search.trim()); setTarget(undefined); }}>
        <input aria-label="搜索对象" placeholder={kind === "cash" ? "按客户名称搜索" : "按商品编码或名称搜索"}
          maxLength={60} value={search} onChange={e => setSearch(e.target.value)} />
        <button type="submit"><Search size={15} />查找</button>
        {(query || target) && <button type="button" onClick={() => { setSearch(""); setQuery(""); setTarget(undefined); }}>全部</button>}
        <button type="button" onClick={() => setVersion(v => v + 1)}><RefreshCw size={15} />刷新并重置</button>
      </form>
      <Snapshot key={url + "#" + version} url={url} companyId={companyId} kind={kind} select={setTarget} onOpen={onOpen} prompt={prompt} />
    </>}
  </div>;
}
function Snapshot({ url, companyId, kind, select, onOpen, prompt }: Navigate & {
  url: string; companyId: number; kind: ScenarioKind; select: (id: number) => void; prompt: Prompt;
}) {
  const [source, setSource] = useState<SimulationSource | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "读取失败");
        if (data.companyId !== companyId || data.kind !== kind) throw new Error("数据范围不符，请刷新");
        if (!controller.signal.aborted) setSource(data);
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "读取失败，请刷新"); }
    })();
    return () => controller.abort();
  }, [url, companyId, kind]);
  if (error) return <p className={styles.warning} role="alert">{error}</p>;
  if (!source) return <p role="status">正在读取本公司数据…</p>;
  const cash = source.kind === "cash", chosen = source.chosen;
  const options = cash ? source.customers : source.products;
  return <>
    <div className={styles.row}>
      {!!options.length && <select aria-label={cash ? "客户" : "商品"} value={chosen ?? ""} onChange={e => select(Number(e.target.value))}>
        {options.map(o => <option key={o.id} value={o.id}>{o.name}{"amount" in o ? " · 应收 " + concise(o.amount) : o.unit ? " · " + o.unit : ""}</option>)}
      </select>}
      {!options.length && <span className={styles.warning}>未找到{cash ? "客户" : "启用商品"}，可手填假设。</span>}
      {cash && onOpen && chosen && <button type="button" onClick={() => onOpen("customer", chosen)}>客户<ArrowUpRight size={15} /></button>}
      {cash && onOpen && source.bill && <button type="button" onClick={() => onOpen("bill", source.bill!)}>最大应收单<ArrowUpRight size={15} /></button>}
      {!cash && onOpen && source.sale && <button type="button" onClick={() => onOpen("order", source.sale!.orderId)}>参考订单<ArrowUpRight size={15} /></button>}
      <span className={styles.note}>{source.today} · 上海时间{options.length === 40 ? " · 仅列前 40 项，可搜索" : ""}</span>
    </div>
    <ScenarioForm source={source} prompt={prompt} invalidate={setError} />
  </>;
}

function ScenarioForm({ source, prompt, invalidate }: { source: SimulationSource; prompt: Prompt; invalidate: (s: string) => void }) {
  const defaults = initialAssumptions(source, prompt);
  const [fields, setFields] = useState(defaults), [delay, setDelay] = useState(prompt.delay);
  const [checked, setChecked] = useState<{ body: string; engine?: string; result?: ScenarioResult; error?: string }>();
  const local = preview(source, fields);
  const body = local.scenario ? JSON.stringify({ companyId: source.companyId, scenario: local.scenario }) : "";
  useEffect(() => {
    if (!body) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) { invalidate("权限已变更或登录已失效，请刷新"); return; }
        if (!response.ok || data.companyId !== source.companyId || data.result?.kind !== source.kind) throw new Error();
        setChecked({ body, engine: data.engine, result: data.result });
      } catch { if (!controller.signal.aborted) setChecked({ body, error: "服务端复核未完成，当前显示本地试算" }); }
    }, 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [body, source.companyId, source.kind, invalidate]);
  const verified = checked?.body === body ? checked : null;
  const result = verified?.result ?? local.result;
  function field(key: keyof Assumptions, label: string, placeholder = "请填写假设") {
    const changed = fields[key] !== defaults[key];
    return <label>{label}
      <input value={fields[key]} placeholder={placeholder} maxLength={32} inputMode={key === "shock" ? "text" : "decimal"}
        onChange={e => {
          const v = e.target.value;
          setFields(prev => ({ ...prev, [key]: v, ...(key === "cost" && prev.exposed === prev.cost ? { exposed: v } : {}) }));
        }} />
      {changed && <small>手填{defaults[key] !== "" && " · 初值 " + defaults[key]}</small>}
    </label>;
  }
  return <div className={styles.layout}>
    <section className={styles.inputs}>
      <div className={styles.row}><strong>试算条件</strong>
        <button type="button" onClick={() => { setFields(defaults); setDelay(prompt.delay); }}>还原初值</button></div>
      {source.kind === "cash" ? <>
        <p className={styles.note}>按 90 天内到期及未定期的未收金额排列客户。先看最低备付金，填入现金后再看缺口。</p>
        <div className={styles.grid}>
          {field("cash", "当前可用现金", "选填，含银行可用余额")}
          <label>所选客户延迟回款<select value={delay} onChange={e => setDelay(Number(e.target.value))}>
            {[30,60,90].map(n => <option key={n} value={n}>{n} 天</option>)}
          </select></label>
        </div>
        {hasUndated(source) && <>
          <p className={styles.warning}>未排期收款 {concise(source.undated.incoming)}，付款 {concise(source.undated.outgoing)}。其中所选客户应收 {concise(source.undated.selected)}。</p>
          {field("undatedDay", "这些款项统一计入第几天", "留空排除，今天填 0")}
        </>}
        <details open={!source.days.length}><summary>另加一组预计收付款</summary>
          <p className={styles.note}>仅填账单以外的金额。新增收款也随客户延期，付款日期不变。</p>
          <div className={styles.grid}>{field("extraIn", "新增客户回款", "选填")}{field("extraOut", "新增支出", "选填")}
            {field("extraDay", "原定第几天", "0 至 90")}</div>
        </details>
      </> : <>
        <p className={styles.note}>
          {source.sale ? "售价和销项税率取自 " + source.sale.date + " 的同单位订单。" : "缺同单位销售参考，请填售价和税率。"}
          {source.kind === "cost" && !prompt.qty && source.sale?.qty && "数量取近 90 天订单合计。"}
        </p>
        <div className={styles.grid}>
          {field("qty", source.kind === "cost" ? "预计销量" : "新单数量")}
          {field("sale", "含税售价")}{field("vat", "销项税率（%）")}
        </div>
        {source.kind === "cost" ? <>
          <p className={styles.note}>{source.version ? "按物料清单 V" + source.version + " 的直接材料估算。" :
            source.receipt ? "使用 " + source.receipt.date + " 收货的未税采购价。" : "无可用物料清单或采购价，请填写单位成本。"}
            初始假设全部成本随价格变动，可改为仅部分受影响。</p>
          {!!source.materials.length && <details><summary>直接材料 · 每件成本</summary>
            {source.materials.map((m, i) => <div className={styles.line} key={i}>{m.name} · {m.date || "无同单位收货价"}
              {m.amount !== null && <button type="button" onClick={() => setFields({ ...fields, exposed: concise(m.amount) })}>只调 {concise(m.amount)} 元</button>}
            </div>)}</details>}
          {source.materials.some(m => m.amount === null) && <p className={styles.warning}>材料单价缺失，请补充完整成本假设。</p>}
          <div className={styles.grid}>
            {field("cost", "未税单位成本")}{field("exposed", "其中受影响部分")}
            {field("shock", "涨跌幅（%）", "降价填负数")}
          </div>
          <div className={styles.row}>{["-10","5","10","20"].map(n => <button type="button" key={n}
            aria-pressed={fields.shock === n} onClick={() => setFields({ ...fields, shock: n })}>{n.startsWith("-") ? n : "+" + n}%</button>)}</div>
        </> : <>
          <p className={styles.note}>{source.stock.available === null ? "无符合条件的库存记录，确认无货可填 0。" :
            "可用量已扣除预占 " + concise(source.stock.reserved) + "，按剩余量加权成本。"}
            {source.receipt ? "补货参考 " + source.receipt.date + " 收货价。" : "无同单位收货价，缺货时需填写采购假设。"}</p>
          <div className={styles.grid}>
            {field("available", "可用库存")}{field("stockCost", "库存单位成本", "使用现货时必填")}
            {field("buy", "未税补货单价", "缺货时必填")}{field("buyVat", "采购税率（%）", "缺货时必填")}
            {field("cash", "可用现金", "选填，用于算缺口")}
          </div>
        </>}
      </>}
    </section>
    <section className={styles.results}>
      {result ? <>
        <Results result={result} delay={delay} delayed={local.delayed} today={source.today} />
        <p className={styles.note}>{verified?.error || (verified?.engine === "rust" ? "本地 Rust 已复核" : verified?.engine === "ts" ? "内置计算已复核" : "本地即时试算")} · 解读在本地生成</p>
      </> : <p role="status" className={styles.empty}>{local.error}</p>}
      <details className={styles.basis}><summary>数据来源与限制</summary>
        {source.kind === "cash" ? <p>当前未结账单 {source.billCount} 笔，含已逾期 {source.pastDue} 笔按今天到期。另有 {source.later} 笔超出 90 天。
          账款已扣净收付及退货抵减，应退款按反方向未排期处理。只移动所选客户的销售应收和另加回款。按日末收支净额找最大缺口，未记账费用、融资和日内波动未计入。</p> :
        <p>取同单位的最近有效正式销售订单及采购收货。含税售价乘数量后按分取整，再扣税。{source.kind === "cost" ?
          "物料清单仅计直接材料，按各材料最近未税收货价折算每件成本，未计人工、费用和多层用料。未发生库存重估。" :
          "只计启用且标为发货仓的普通仓和发货仓，逐批扣预占、负数按零。假定不足部分即买即付，按采购额另计税，未计销售预收、运费和调拨。"}</p>}
      </details>
    </section>
  </div>;
}

function dayLabel(today: string, days: number | null) {
  if (days === null) return "—";
  if (days === 0) return "今天";
  return new Date(Date.parse(today + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}
function Highlights({ values }: { values: [string, string][] }) {
  return <div className={styles.highlights} aria-live="polite">
    {values.map(([title, value]) => <div key={title}><span>{title}</span><strong>{value}</strong></div>)}
  </div>;
}
const rate = (r: string | null) => r === null ? "—" : decimal(r) + "%";
function Results({ result, delay, delayed, today }: { result: ScenarioResult; delay: number; delayed: bigint; today: string }) {
  if (result.kind === "cash") {
    const base = result.rows[0], selected = result.rows.find(row => row.delay === delay)!;
    const increased = BigInt(selected.reserve) - BigInt(base.reserve);
    return <>
      <Highlights values={[["延后回款", amount(delayed)], ["最低备付金", amount(selected.reserve)], ["最大资金缺口", amount(selected.gap)]]} />
      <p className={styles.explain}>{delayed === BigInt(0) ? "所选客户没有排期内的待收款，延期不会改变结果。可指定未排期天数或另加预计回款。" :
        "延后 " + delay + " 天，较按期回款多需准备 " + amount(increased) + " 元。"}
        {selected.firstGap !== null ? "首次出现缺口在" + dayLabel(today, selected.firstGap) + "。" :
          selected.gap !== null ? "已填现金可覆盖本次排期。" : "输入当前现金后可查看首次缺口日期。"}
      </p>
      <div className={styles.table}><table>
        <caption>{selected.gap === null ? "未填现金，以下为累计净收支" : "以下为预计日末余额"}</caption>
        <thead><tr><th>回款</th><th>第 30 天</th><th>第 60 天</th><th>第 90 天</th><th>最低备付金</th><th>备付高峰日</th><th>最大缺口</th></tr></thead>
        <tbody>{result.rows.map(row => <tr key={row.delay} data-highlight={row.delay === delay}>
          <th>{row.delay ? "晚 " + row.delay + " 天" : "按期"}</th>
          {row.checkpoints.map((n, i) => <td key={i} data-loss={n.startsWith("-")}>{amount(n)}</td>)}
          <td>{amount(row.reserve)}</td><td>{dayLabel(today, row.peakDay)}</td><td>{amount(row.gap)}</td>
        </tr>)}</tbody>
      </table></div>
    </>;
  }
  if (result.kind === "cost") {
    const change = BigInt(result.after.profit) - BigInt(result.before.profit);
    return <>
      <Highlights values={[["试算毛利", amount(result.after.profit)], ["毛利变化", amount(change)], ["试算毛利率", rate(result.after.rate)]]} />
      <p className={styles.explain}>若售价及销量不变，新单位成本为 {units(result.next)} 元。
        {change < BigInt(0) ? "要维持原毛利，未税收入需增加 " + amount(-change) + " 元。" :
          change > BigInt(0) ? "按当前销量可节省 " + amount(change) + " 元。" : "按分取整后毛利不变。"}
        {result.after.profit.startsWith("-") && "试算收入不足以覆盖成本。"}
      </p>
      <div className={styles.table}><table>
        <thead><tr><th>对比</th><th>未税收入</th><th>成本</th><th>毛利</th><th>毛利率</th></tr></thead>
        <tbody>{[result.before, result.after].map((row, i) => <tr key={i} data-highlight={i === 1}>
          <th>{i ? "变动后" : "原条件"}</th><td>{amount(result.net)}</td><td>{amount(row.cost)}</td>
          <td data-loss={row.profit.startsWith("-")}>{amount(row.profit)}</td><td>{rate(row.rate)}</td>
        </tr>)}</tbody>
      </table></div>
    </>;
  }
  return <>
    <Highlights values={[["需补货", units(result.missing)], ["含税采购付款", amount(result.payment)], ["资金缺口", amount(result.gap)]]} />
    <p className={styles.explain}>{result.missing === "0" ? "现货可覆盖本单。" : "需先补足 " + units(result.missing) + "，请核对交期和可用现金。"}
      预计毛利 {amount(result.profit)} 元，毛利率 {rate(result.rate)}。
      {result.profit.startsWith("-") && "当前报价低于试算成本。"}</p>
    <div className={styles.table}><table>
      <thead><tr><th>项目</th><th>本单使用</th><th>剩余</th><th>未税成本</th></tr></thead>
      <tbody>
        <tr><th>当前库存</th><td>{units(result.used)}</td><td>{units(result.remaining)}</td><td>{amount(result.inventory)}</td></tr>
        <tr><th>新采购</th><td>{units(result.missing)}</td><td>0</td><td>{amount(result.purchase)}</td></tr>
        <tr data-highlight="true"><th>未税收入</th><td>{amount(result.net)}</td><th>总成本</th><td>{amount(result.cost)}</td></tr>
      </tbody>
    </table></div>
  </>;
}
