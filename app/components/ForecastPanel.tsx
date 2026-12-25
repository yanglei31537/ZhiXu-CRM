"use client";

import { ArrowRight, ChevronLeft, ChevronRight, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { GrowthProps } from "../../lib/growth-types";
import { STAGE_NAMES, type CrmStage } from "../../lib/crm-input";
import { FORECAST_PAGE_SIZE, MIN_FORECAST_SAMPLE, isOpenStage, type Forecast, type ForecastCard, type ForecastLane } from "../../lib/forecast";
import { OpportunityProgressForm } from "./CrmPage";
import styles from "./ForecastPanel.module.css";

function money(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return "¥" + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + fraction.padEnd(2, "0");
}

function Totals({ data }: { data: Forecast }) {
  const { sales } = data;
  if (!sales) return <div className={styles.hint}>当前权限可看商机阶段。确认订单和加权预测需要报价、订单查看权限。</div>;
  return <>
    <div className={styles.metrics}>
      <div><span>未结商机 · {sales.openCount} 条</span><strong>{money(sales.openAmount)}</strong><small>已剔除转为确认订单的商机</small></div>
      <div className={styles.accent}><span>加权预测{sales.pendingCount > 0 && sales.weighted !== null ? " · 部分" : ""}</span>
        <strong>{sales.weighted !== null ? money(sales.weighted) : sales.openCount ? "待估" : "—"}</strong>
        <small>{sales.pendingCount ? `${sales.pendingCount} 条待估 · ${money(sales.pendingAmount)}` : sales.openCount ? "按历史阶段胜率计算" : "暂无未结商机"}</small></div>
      <div><span>关联确认订单 · {sales.orderCount} 单</span><strong>{money(sales.orderAmount)}</strong><small>订单含税原额，未扣退货</small></div>
      <div><span>关联订单净已收</span><strong>{sales.netPaid === undefined ? "无权限" : money(sales.netPaid)}</strong>
        <small>{sales.netPaid === undefined ? "需要财务查看权限" : "有效应收账单，已计退款和冲销"}</small></div>
    </div>
    <details className={styles.legend}>
      <summary>查看计算方式 · 截至 {data.today}</summary>
      <p>按未归档商机的当前负责人和预计成交月筛选。关联订单和收款按这些商机累计，不按订单日或到账月筛选。</p>
      <p>每阶段未结金额乘以历史胜率，按阶段四舍五入到分后求和。取全公司历来进入过该阶段、当前已赢单或失单且未归档的商机，同一条只计一次。少于 {MIN_FORECAST_SAMPLE} 条的阶段单列待估，不参与加权。</p>
      <p>只计经报价转为已确认或已完成的订单。一条商机关联多单，订单逐单计入，商机整条退出未结预测。卡片仍显示原阶段。赢单和预测均不产生收入。</p>
    </details>
  </>;
}

type CardProps = Pick<GrowthProps, "onOpen" | "currentUserId" | "permissions"> & {
  card: ForecastCard; today: string; onProgress: (card: ForecastCard) => void;
};
function Card({ card, today, onOpen, currentUserId, permissions, onProgress }: CardProps) {
  const open = isOpenStage(card.stage);
  const canCorrect = permissions.includes("records.correct");
  const canProgress = card.ownerUserId !== null && permissions.includes("customers.write")
    && (canCorrect || (card.ownerUserId === currentUserId && open));
  const next = card.nextFollowUpDate;
  return <article className={styles.card}>
    <div className={styles.between}>
      <strong>预计 {money(card.expectedAmount)}</strong>
      <small>{open ? "停留" : "结案"} {card.stageDays === null ? "时间未知" : card.stageDays + " 天"}</small>
    </div>
    {onOpen ? <button type="button" className={styles.title} title="查看商机详情" onClick={() => onOpen("opportunity", card.id)}>{card.title}</button> : <b>{card.title}</b>}
    {onOpen && card.customerId
      ? <button type="button" className={styles.customer} onClick={() => onOpen("customer", card.customerId!)}>{card.customerName}</button>
      : <span className={styles.customer}>{card.customerName}</span>}
    <div className={styles.between}><span>{card.ownerName}</span><small>预计 {card.expectedCloseDate || "未定"}</small></div>
    {card.orders && <div className={styles.converted}>
      已转 {card.orders.count} 单 · {money(card.orders.amount)}
      {onOpen && card.orders.count === 1 && <button type="button" onClick={() => onOpen("order", card.orders!.firstId)}>看订单</button>}
      {onOpen && card.orders.count > 1 && <button type="button" onClick={() => onOpen("opportunity", card.id)}>看关联单据</button>}
      {open && <small>已从预测中剔除</small>}
    </div>}
    {!open && <div className={styles.reason}>
      <b>{card.stage === "lost" ? card.lossCategory || "未分类" : "赢单说明"}</b>
      <span>{card.reason || "未记录说明"}</span>
    </div>}
    <div className={styles.actions}>
      {open && <small className={next && next < today ? styles.late : undefined}>{!next ? "待安排跟进" : next === today ? "今天跟进" : (next < today ? "已逾期 " : "跟进 ") + next}</small>}
      {canProgress && <button className={styles.progress} type="button" onClick={() => onProgress(card)}>{open ? "推进" : card.stage === "lost" ? "复盘 / 更正" : "更正阶段"}<ArrowRight size={14} /></button>}
    </div>
  </article>;
}

function Lane({ lane, onPage, ...props }: Omit<CardProps, "card"> & { lane: ForecastLane; onPage: (page: number) => void }) {
  const pages = Math.ceil(lane.count / FORECAST_PAGE_SIZE);
  const name = STAGE_NAMES[lane.stage];
  const { open, history } = lane;
  return <section className={styles.lane} data-stage={lane.stage} aria-label={name}>
    <header>
      <div className={styles.between}><h3>{name}</h3><b>{lane.count} 条</b></div>
      {open ? <span>未结 {open.count} 条 · {money(open.amount)}</span> : <span>预计总额 {money(lane.amount)}</span>}
      {history && <small>胜率 {history.rate ?? "待估"} · {history.won} 胜 / {history.total} 结案</small>}
      {open && <small>加权 {open.count ? open.weighted === null ? "待估" : money(open.weighted) : "—"}</small>}
    </header>
    {!lane.count && <p className={styles.empty}>暂无商机</p>}
    {lane.cards.map(card => <Card key={card.id} card={card} {...props} />)}
    {pages > 1 && <div className={styles.pager}>
      <button type="button" aria-label={name + "上一页"} disabled={lane.page <= 1} onClick={() => onPage(lane.page - 1)}><ChevronLeft size={16} /></button>
      <span>{lane.page} / {pages}</span>
      <button type="button" aria-label={name + "下一页"} disabled={lane.page >= pages} onClick={() => onPage(lane.page + 1)}><ChevronRight size={16} /></button>
    </div>}
  </section>;
}

type Filters = { owner: string; month: string; opportunityId?: number; pages: Partial<Record<CrmStage, number>> };
const emptyFilters: Filters = { owner: "", month: "", pages: {} };

type PanelProps = GrowthProps & { initialPhrase?: string };
function Board({ companyId, currentUserId, permissions, targetId, onOpen, onChanged, initialPhrase }: PanelProps) {
  const [filters, setFilters] = useState<Filters>({ ...emptyFilters, opportunityId: targetId });
  const [view, setView] = useState<"active" | "closed" | null>(!targetId && initialPhrase?.replace(/\s/g, "").includes("失单复盘") ? "closed" : null);
  const [editing, setEditing] = useState<ForecastCard | null>(null);
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; scope: string; data?: Forecast; error?: string }>();
  const params = new URLSearchParams({ companyId: String(companyId) });
  if (filters.owner) params.set("owner", filters.owner);
  if (filters.month) params.set("month", filters.month);
  if (filters.opportunityId) params.set("opportunityId", String(filters.opportunityId));
  const scope = params.toString();
  for (const [stage, page] of Object.entries(filters.pages)) params.set(stage, String(page));
  const query = params.toString();
  const key = query + "#" + refresh;
  const loading = result?.key !== key;
  // Keep the scroll position during pagination. Never reuse cards from a different filter.
  const data = result?.scope === scope ? result.data : undefined;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/growth/forecast?" + query, { signal: controller.signal, cache: "no-store", credentials: "same-origin" });
        if (response.status === 401 && !controller.signal.aborted) window.dispatchEvent(new Event("zhixu-auth-expired"));
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "看板加载失败");
        if (body.companyId !== companyId || !Array.isArray(body.lanes)) throw new Error("看板数据暂不可用");
        if (!controller.signal.aborted) setResult({ key, scope, data: body });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key, scope, error: error instanceof Error ? error.message : "无法获取商机，请稍后刷新" });
      }
    }
    void load();
    return () => controller.abort();
  }, [companyId, key, query, scope]);

  function change(next: Partial<Filters>) {
    setNotice(""); setView(null); setFilters({ ...filters, pages: {}, ...next });
  }
  function saved(stage: CrmStage) {
    setEditing(null);
    setNotice("已保存至「" + STAGE_NAMES[stage] + "」");
    setView(isOpenStage(stage) ? "active" : "closed");
    setFilters(previous => ({ ...previous, pages: {} }));
    setRefresh(v => v + 1);
    void Promise.resolve().then(() => onChanged?.()).catch(() => setNotice("已保存，请刷新其他页面查看最新状态。"));
  }

  const lanes = data?.lanes ?? [];
  const active = lanes.filter(lane => isOpenStage(lane.stage));
  const closed = lanes.filter(lane => !isOpenStage(lane.stage));
  const total = (list: ForecastLane[]) => list.reduce((sum, lane) => sum + lane.count, 0);
  const finished = view === "closed" || (view === null && !total(active) && Boolean(total(closed)));
  const owners = result?.data?.owners ?? [];
  return <div className={styles.board}>
    <div className={styles.filters} data-workspace-filter>
      <label>负责人<select value={filters.owner} onChange={event => change({ owner: event.target.value })}>
        <option value="">全部负责人</option><option value="unclaimed">公海待领取</option>
        {filters.owner && filters.owner !== "unclaimed" && !owners.some(o => String(o.id) === filters.owner) && <option value={filters.owner}>已选负责人</option>}
        {owners.map(owner => <option key={owner.id} value={owner.id}>{owner.name}{owner.id === currentUserId ? "（我）" : ""}</option>)}
      </select></label>
      <label>预计成交月<input type="month" min="1900-01" max="9999-12" value={filters.month === "unknown" ? "" : filters.month} onChange={event => change({ month: event.target.value })} /></label>
      <button type="button" aria-pressed={filters.month === "unknown"} onClick={() => change({ month: filters.month === "unknown" ? "" : "unknown" })}>日期未定</button>
      {filters.opportunityId && <button type="button" onClick={() => change({ opportunityId: undefined })}>仅看商机 #{filters.opportunityId}<X size={14}/></button>}
      <button type="button" onClick={() => change({ ...emptyFilters, opportunityId: undefined })}>重置</button>
      <button className={styles.refresh} type="button" disabled={loading} onClick={() => { setNotice(""); setRefresh(v => v + 1); }}><RefreshCw size={14}/> {loading ? "读取中" : "刷新"}</button>
    </div>
    {notice && <div role="status" className={styles.saved}>{notice}</div>}
    {loading && !data && <div className={styles.empty} role="status">正在读取商机…</div>}
    {!loading && result?.error && <div className={styles.late} role="alert">{result.error}，请刷新重试。</div>}
    {data && <>
      <Totals data={data}/>
      {!total(lanes) ? <div className={styles.empty}>暂无匹配的商机。可重置筛选，或到客户跟进中新建商机。</div> : <>
        <div className={styles.views}>
          <button type="button" aria-pressed={!finished} onClick={() => setView("active")}>在跟商机 · {total(active)}</button>
          <button type="button" aria-pressed={finished} onClick={() => setView("closed")}>结案复盘 · {total(closed)}</button>
        </div>
        {finished && data.losses.length > 0 && <div className={styles.losses}>
          <strong>失单分类</strong>{data.losses.map(item => <span key={item.category}>{item.category} · {item.count} 条 · 预计 {money(item.amount)}</span>)}
        </div>}
        <div className={finished ? styles.closed : styles.lanes} aria-busy={loading} inert={loading}>
          {(finished ? closed : active).map(lane => <Lane key={lane.stage} {...{ lane, onOpen, currentUserId, permissions }}
            today={data.today} onProgress={setEditing}
            onPage={page => setFilters({ ...filters, pages: { ...filters.pages, [lane.stage]: page } })} />)}
        </div>
      </>}
    </>}
    {editing && <OpportunityProgressForm key={editing.id} companyId={companyId} record={editing}
      canCorrect={permissions.includes("records.correct")} onClose={() => setEditing(null)} onSaved={saved} />}
  </div>;
}

export default function ForecastPanel(props: PanelProps) {
  return <Board key={[props.companyId, props.currentUserId, props.targetId, props.initialPhrase, ...props.permissions].join(":")} {...props} />;
}
