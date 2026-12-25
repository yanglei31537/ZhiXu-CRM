"use client";

import { useEffect, useState } from "react";
import type { GrowthProps } from "../../lib/growth-types";
import type { orderCheckOptions, previewOrderCheck } from "../../lib/order-check-service";
import { channelNames, creditChannels, type CreditChannel } from "../../lib/order-check-model";
import styles from "./OrderCheckPanel.module.css";
export { QuoteStockReservation, ConvertedStockStatus } from "./QuoteStockReservation";

type Options = Awaited<ReturnType<typeof orderCheckOptions>>;
type Check = Awaited<ReturnType<typeof previewOrderCheck>>;
type RecordItem = Options["records"][number];
type Item = {
  productId?: number | string | null; quantity: string | number; unit?: string | null;
  productName?: string; unitPrice?: number | string; batch?: string; warehouseId?: number | string | null;
};
type PreviewProps = {
  companyId: number; permissions: readonly string[]; customerId: number; amountIncludingTax: number | string;
  quotationId?: number; quotationRevision?: number; items?: readonly Item[]; channel?: CreditChannel;
  onUpdated?: () => void; standalone?: boolean;
};
const status: Record<string,string> = { pending:"待审核", approved:"已批准", used:"已核销", expired:"已失效", rejected:"已驳回", revoked:"已撤销" };
const time = (date: string) => new Date(date).toLocaleString("zh-CN",{ timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"short" });
const endpoint = "/api/growth/orders";
const message = (error: unknown) => error instanceof Error ? error.message : "请求失败，请重试";
async function load<T>(params: URLSearchParams | Record<string,unknown>, signal?: AbortSignal): Promise<T> {
  const result = params instanceof URLSearchParams
    ? await fetch(endpoint+"?"+params,{cache:"no-store",signal})
    : await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(params),signal});
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || "请求失败，请刷新后重试");
  return data as T;
}
const money = (value?: string | null) => value === null || value === undefined ? "不限" : "¥"+value;
const quantity = (value: string) => value.replace(/(\.\d*?)0+$/,"$1").replace(/\.$/,"");

function Exposure({ risk }: { risk: NonNullable<Check["risk"]> }) {
  return <div className={styles.stack}>
    <div className={styles.metrics}>
      <span>净应收<b>{money(risk.receivable)}</b></span>
      <span>未确认应收的订单余额<b>{money(risk.commitment)}</b></span>
      <span>逾期应收 · 最长 {risk.overdueDays} 天<b>{money(risk.overdue)}</b></span>
      <span>接单后占用<b>{money(risk.projected)}</b></span>
      {risk.policy.enabled && <span>接单后剩余额度<b>{money(risk.remaining)}</b></span>}
    </div>
    <small>{risk.policy.enabled ? `额度 ${money(risk.policy.limit)} · ${risk.policy.graceDays == null ? "不限制逾期" : "逾期宽限 "+risk.policy.graceDays+" 天"}` : "未启用客户授信限制"}
      {risk.overLimit && " · 超出额度"}{risk.pastDue && " · 已超过宽限期"}
      {risk.legacyPartial > 0 && ` · ${risk.legacyPartial} 笔旧单部分收款未建账，按全额占用，请核对期初`}
    </small>
  </div>;
}

function Stock({ check }: { check: Check }) {
  const stock = check.stock;
  if (!stock) return null;
  return <div className={styles.stack}>
    <strong>{stock.ready ? stock.lines.every(l => l.shortage === "0") ? "现货可齐发" : "预计齐货 "+stock.ready : "齐货日期待确认"}</strong>
    <div className={styles.scroll}>
      <table><thead><tr><th>商品 / 单位</th><th>需求</th><th>可发</th><th>缺口</th><th>到货后仍缺</th><th>齐货时间与依据</th></tr></thead>
        <tbody>{stock.lines.map(line => <tr key={line.line}>
          <td>{line.line}. {line.name} / {line.unit || "—"}</td><td>{line.quantity}</td><td>{line.available}</td>
          <td>{line.shortage}</td><td>{line.unfilled}</td><td>
            {line.ready ? line.shortage === "0" ? "现货" : "预计 "+line.ready : line.note}
            {line.picks.map((p,i) => <small key={i}>{p.warehouse} {p.batch} · 可发 {p.quantity}</small>)}
            {line.receipts.map((p,i) => <small key={i}>{p.warehouse} · {p.date} 预计到货 {p.quantity}</small>)}
          </td></tr>)}</tbody></table>
    </div>
    {(stock.lots.length > 0 || stock.incoming.length > 0) && <details>
      <summary>查看仓批库存与已批准采购</summary>
      <div className={styles.scroll}><table><thead><tr><th>商品编号</th><th>仓库 / 批次</th><th>在手</th><th>预占</th><th>在途</th><th>预计到货</th></tr></thead>
        <tbody>{stock.lots.map((l,i) => <tr key={i}><td>#{l.productId}</td><td>{l.warehouse} {l.batch}</td>
          <td>{quantity(l.onHand)}</td><td>{quantity(l.reserved)}</td><td>—</td><td>—</td></tr>)}
        {stock.incoming.map((l,i) => <tr key={"i"+i}><td>#{l.productId}</td><td>{l.warehouse}</td><td>—</td><td>—</td>
          <td>{quantity(l.remaining)}</td><td>{l.expected && l.expected >= check.asOf ? l.expected : "待确认"}</td></tr>)}</tbody></table></div>
    </details>}
    <small>按行依次分配现货和预计到货。试算不预占库存，采购日期不代表发货承诺。</small>
  </div>;
}

export function OrderCheckPreview(props: PreviewProps) {
  if (!props.permissions.includes("orders.read") || !props.permissions.includes("customers.read") || !props.customerId) return null;
  const items = props.items?.map(({productId,quantity,unit,warehouseId,batch}) => ({productId,quantity,unit,warehouseId,batch})) ?? [];
  return <Preview key={JSON.stringify([props.companyId,props.permissions,props.customerId,props.amountIncludingTax,
    props.channel,props.quotationId,props.quotationRevision,items])} {...props} items={items} />;
}

function Preview({ companyId, customerId, amountIncludingTax, quotationId, quotationRevision, items, channel, onUpdated, standalone }: PreviewProps) {
  const [check,setCheck] = useState<Check>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [reason,setReason] = useState("");
  const [confirmed,setConfirmed] = useState("");
  const scope = { companyId,customerId,amountIncludingTax:amountIncludingTax || "0",quotationId,quotationRevision,
    channel:quotationId ? "quotation" : channel || "manual" };
  async function run(apply = false) {
    if (busy) return;
    setBusy(true); setError(""); setConfirmed("");
    try {
      if (apply) {
        await load({...scope,action:"apply",reason,requestId:crypto.randomUUID()});
        setConfirmed("已提交特批申请"); setReason(""); onUpdated?.();
      }
      setCheck(await load<Check>({...scope,action:"preview",items}));
    } catch (e) { setError(message(e)); setCheck(undefined); }
    finally { setBusy(false); }
  }
  return <div className={styles.preview}>
    <div className={styles.wrap}>
      <button type="button" className={standalone ? styles.primary : ""} disabled={busy} onClick={() => run()}>
        {busy ? "正在核对…" : check ? "重新试算" : "接单试算"}</button>
      {check && Number(amountIncludingTax)>0 && <b className={check.allowed ? styles.good : styles.bad}>
        {check.allowed ? check.request?.status === "approved" ? "特批可放行" : "授信可放行" : "暂不放行"}
      </b>}
      {check?.request && <small>特批 #{check.request.id} · {status[check.request.status]} · {time(check.request.expires)} 前有效</small>}
      {!check && <small>试算不会创建订单或预占库存</small>}
    </div>
    {confirmed && <small role="status">{confirmed}</small>}
    {error && <div className={styles.bad} role="alert">{error}</div>}
    {check?.risk && <Exposure risk={check.risk}/>}
    {check && <Stock check={check}/>}
    {check?.mayApply && <div className={styles.wrap}>
      <label className={styles.grow}>申请一次特批 · 限本人、当前客户、来源和含税金额
        <input maxLength={300} value={reason} onChange={e => setReason(e.target.value)} placeholder="填写特批原因"/></label>
      <button type="button" onClick={() => run(true)} disabled={busy || reason.trim().length<2}>提交申请</button>
    </div>}
    {check && <small>截至 {check.asOf} 北京时间。提交时重新核对，特批最多有效 24 小时。</small>}
  </div>;
}

type Save = (change: Record<string,unknown>) => Promise<boolean>;
function Policy({ customerId, versions, save, busy }: { customerId:number; versions:Options["versions"]; save:Save; busy:boolean }) {
  const previous = versions[0];
  const [enabled,setEnabled] = useState(previous?.enabled ?? false);
  const [limit,setLimit] = useState(previous?.limit ?? "");
  const [days,setDays] = useState(String(previous?.graceDays ?? ""));
  const [reason,setReason] = useState("");
  return <details className={styles.box}>
    <summary>客户授信政策 · {previous?.enabled ? `额度 ${money(previous.limit)}，${previous.graceDays == null ? "不限制逾期" : "宽限 "+previous.graceDays+" 天"}` : "未启用"}</summary>
    <div className={styles.wrap}>
      <label>授信控制<select value={String(enabled)} onChange={e => setEnabled(e.target.value==="true")}>
        <option value="false">停用</option><option value="true">启用</option></select></label>
      <label>含税额度（元）<input inputMode="decimal" value={limit} maxLength={21} placeholder="留空不限" onChange={e => setLimit(e.target.value)}/></label>
      <label>逾期宽限（天）<input type="number" value={days} min={0} max={3650} placeholder="留空不限" onChange={e => setDays(e.target.value)}/></label>
      <label className={styles.grow}>变更原因<input maxLength={300} value={reason} onChange={e => setReason(e.target.value)}/></label>
      <button type="button" disabled={busy || reason.trim().length<2} onClick={() => save({action:"policy",customerId,revision:previous?.revision ?? 0,
        enabled,limit,graceDays:days==="" ? null : Number(days),reason})}>保存政策</button>
    </div>
    <small>零额度会限制所有正金额接单。宽限 0 天表示一旦逾期就拦截。变更政策后未核销的申请全部失效。特批须他人审核，单人公司可停用此政策。</small>
    {versions.map(v => <small key={v.revision}>第 {v.revision} 版 · {time(v.updated)} · {v.actor} · {v.enabled ? `${money(v.limit)} / ${v.graceDays ?? "不限"} 天` : "停用"} · {v.reason}</small>)}
  </details>;
}

function Review({ companyId, item, save, busy }: { companyId:number; item:RecordItem; save:Save; busy:boolean }) {
  const [check,setCheck] = useState<Check>();
  const [error,setError] = useState("");
  const [reason,setReason] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    load<Check>({companyId,action:"preview",customerId:item.customerId,amountIncludingTax:item.amount},controller.signal)
      .then(setCheck).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  },[companyId,item.customerId,item.amount]);
  const submit = (action: string) => save({action,id:item.id,signature:check?.signature,reason});
  return <div className={styles.preview}>
    <b>#{item.id} · {item.customer} · {item.applicant} · {channelNames[item.channel]} · {money(item.amount)}</b>
    <span>{item.reason}</span>
    {error && <span role="alert" className={styles.bad}>{error}</span>}
    {!check && !error && <small>正在核对当前占用…</small>}
    {check?.risk && <Exposure risk={check.risk}/>}
    {check?.risk && !check.risk.blocked && <small>当前可正常放行，无需批准。</small>}
    {item.mine && item.status === "pending" && <small className={styles.bad}>不能批准本人申请。请另一位有财务更正权限的成员审核，单人公司可在客户授信政策中停用限制。</small>}
    <small>仅限申请人、客户、来源、含税金额及指定报价版本。批准后 24 小时内单次有效，风险上升需重审。</small>
    <div className={styles.wrap}>
      <label className={styles.grow}>处理意见<input maxLength={300} value={reason} onChange={e => setReason(e.target.value)}/></label>
      {item.status === "pending" && <button className={styles.primary} type="button"
        disabled={busy || item.mine || !check?.risk?.blocked || reason.trim().length<2} onClick={() => submit("approve")}>批准一次</button>}
      <button type="button" disabled={busy || reason.trim().length<2} onClick={() => submit(item.status === "pending" ? "reject" : "revoke")}>
        {item.status==="pending" ? "驳回申请" : "撤销特批"}</button>
    </div>
  </div>;
}

export default function OrderCheckPanel(props: GrowthProps) {
  return <OrderWorkspace key={[props.companyId,props.currentUserId,props.targetId,props.permissions.join()].join("-")} {...props}/>;
}

function OrderWorkspace({ companyId, permissions, targetId, onOpen }: GrowthProps) {
  const [customerId,setCustomerId] = useState(targetId ?? 0);
  const [customer,setCustomer] = useState("");
  const [product,setProduct] = useState("");
  const [amount,setAmount] = useState("");
  const [channel,setChannel] = useState<CreditChannel>("manual");
  const [rows,setRows] = useState<Item[]>([]);
  const [selected,setSelected] = useState(0);
  const [review,setReview] = useState(0);
  const [options,setOptions] = useState<Options>();
  const [query,setQuery] = useState({customer:"",product:"",before:0});
  const [revision,setRevision] = useState(0);
  const [error,setError] = useState("");
  const [info,setInfo] = useState("");
  const [busy,setBusy] = useState(false);
  const stock = permissions.includes("inventory.read") && permissions.includes("products.read");
  const finance = permissions.includes("finance.read");
  const manage = finance && permissions.includes("finance.correct");
  const refresh = () => { setOptions(undefined); setReview(0); setRevision(v => v+1); };
  function search(before=0) {
    setError(""); setInfo(""); setQuery({customer,product,before}); refresh();
  }
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({companyId:String(companyId),customer:query.customer,product:query.product});
    if (customerId) params.set("customerId",String(customerId));
    if (query.before) params.set("before",String(query.before));
    load<Options>(params,controller.signal).then(data => {
      if (!controller.signal.aborted) { setOptions(data); setError(""); }
    }).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  },[companyId,customerId,query,revision]);

  const save: Save = async data => {
    if (busy) return false;
    setBusy(true); setError(""); setInfo("");
    try {
      await load({companyId,...data,requestId:crypto.randomUUID()});
      setInfo(data.action==="policy" ? "已保存客户授信政策" : "已记录处理结果"); refresh();
      return true;
    } catch (e) { setError(message(e)); return false; }
    finally { setBusy(false); }
  };
  const current = options?.customers.find(c => c.id===customerId);
  const chosen = options?.products.find(p => p.id===selected);
  const pending = options?.records.find(r => r.id===review);
  const update = (i: number, change: Partial<Item>) => setRows(rows.map((r,index) => i===index ? {...r,...change} : r));
  return <div className={styles.panel}>
    <div className={styles.wrap}>
      <label className={styles.grow}>客户名称或编码<input value={customer} maxLength={80} onChange={e => setCustomer(e.target.value)}
        onKeyDown={e => { if (e.key==="Enter") { e.preventDefault(); search(); }}} placeholder="输入后点查询"/></label>
      <button type="button" disabled={busy} onClick={() => search()}>查询 / 刷新</button>
      <label className={styles.grow}>选择客户<select value={customerId} disabled={busy || !options} onChange={e => {
        setCustomerId(Number(e.target.value)); setRows([]); setAmount(""); setInfo(""); refresh();
      }}>
        <option value={0}>{!options ? "加载中…" : !options.customers.length ? "没有匹配的客户" : "请选择客户"}</option>
        {options?.customers.map(c => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
      </select></label>
      {current && onOpen && <button type="button" onClick={() => onOpen("customer",customerId)}>客户详情</button>}
    </div>
    {options?.moreCustomers && <small>仅显示前 50 位，请缩小客户搜索范围。</small>}
    {error && <div role="alert" className={styles.bad}>{error}</div>}
    {info && <div role="status" className={styles.good}>{info}</div>}
    {!options && !error && <small>正在加载客户与特批记录…</small>}
    {options && !current && <small>选择客户，核对可发量和授信放行结果。报价转单请在报价详情试算。</small>}
    {options && current && <>
      <div className={styles.wrap}>
        <label>开单来源<select value={channel} onChange={e => setChannel(e.target.value as CreditChannel)}>
          {creditChannels.filter(v => v!=="quotation").map(v => <option key={v} value={v}>{channelNames[v]}</option>)}
        </select></label>
        <label>{channel==="review" ? "本批该客户合计" : channel==="correction" ? "新增占用" : "本单"}含税金额（元）<input value={amount} inputMode="decimal" maxLength={21} onChange={e => setAmount(e.target.value)} placeholder="只看库存可不填"/></label>
      </div>
      {channel==="correction" && <small>同一客户调高金额时填写差额。恢复订单或改换客户时填写整单金额。</small>}
      {channel==="review" && <small>同一审核任务按客户合计，包含拆分后的全部订单。</small>}
      {stock && <div className={styles.stack}>
        <div className={styles.wrap}>
          <label className={styles.grow}>商品名称或编码<input value={product} maxLength={80} onChange={e => setProduct(e.target.value)}
            onKeyDown={e => { if (e.key==="Enter") {e.preventDefault(); search();} }}/></label>
          <button type="button" onClick={() => search()}>搜索商品</button>
          <label className={styles.grow}>库存商品<select value={chosen ? selected : 0} onChange={e => setSelected(Number(e.target.value))}>
            <option value={0}>{options.products.length ? "请选择商品" : "没有匹配的商品"}</option>
            {options.products.map(p => <option key={p.id} value={p.id}>{p.code} · {p.name} / {p.unit || "未设单位"}</option>)}
          </select></label>
          <button type="button" disabled={!chosen || rows.length>=200} onClick={() => {
            if (chosen) setRows([...rows,{productId:chosen.id,productName:chosen.name,quantity:"1",unit:chosen.unit}]);
          }}>添加一行</button>
        </div>
        {options.moreProducts && <small>当前显示前 50 个匹配商品，可按编码搜索。</small>}
        {rows.map((r,i) => <div className={styles.wrap} key={i}>
          <strong className={styles.grow}>{i+1}. {r.productName} · #{r.productId}</strong>
          <label>数量 / {r.unit || "—"}<input value={r.quantity} inputMode="decimal" maxLength={21} onChange={e => update(i,{quantity:e.target.value})}/></label>
          <label>仓库<select value={r.warehouseId ?? ""} onChange={e => update(i,{warehouseId:e.target.value})}>
            <option value="">全部仓库</option>{options.warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select></label>
          <label>批次<input placeholder="留空不限" maxLength={120} value={r.batch ?? ""} onChange={e => update(i,{batch:e.target.value})}/></label>
          <button type="button" onClick={() => setRows(rows.filter((_,index) => index!==i))}>移除</button>
        </div>)}
      </div>}
      <OrderCheckPreview companyId={companyId} permissions={permissions} customerId={customerId} amountIncludingTax={amount}
        items={rows} channel={channel} standalone onUpdated={() => { setInfo("已提交特批，请等待审核"); refresh(); }}/>
      {manage && <Policy key={customerId} customerId={customerId} versions={options.versions} save={save} busy={busy}/>}
    </>}
    {options && <div className={styles.box}>
      <div className={styles.wrap}>
        <strong className={styles.grow}>{finance ? "公司接单特批" : "我的特批申请"}</strong>
        {!!query.before && <button type="button" onClick={() => search()}>最新记录</button>}
        {options.moreRecords && <button type="button" onClick={() => search(options.records.at(-1)!.id)}>更早记录</button>}
      </div>
      {pending && manage && <Review key={pending.id} companyId={companyId} item={pending} save={save} busy={busy}/>}
      {!options.records.length ? <small>暂无申请记录。</small> : <div className={styles.scroll}>
        <table><thead><tr><th>申请 / 客户</th><th>申请人 / 来源</th><th>含税金额</th><th>状态 / 北京时间</th><th>处理</th></tr></thead>
          <tbody>{options.records.map(r => <tr key={r.id}>
            <td>#{r.id} · {r.customer}<small>{time(r.created)}</small></td>
            <td>{r.applicant} · {channelNames[r.channel]} {r.quoteNumber}<small>{r.reason}</small></td><td>{money(r.amount)}</td>
            <td>{status[r.status]} {r.reviewer}<small>{r.reviewReason}</small>
              {r.revoked && <small>{r.revoked.actor} · {time(r.revoked.at)} 撤销 · {r.revoked.reason}</small>}
              {r.usedAt ? <small>{time(r.usedAt)} 核销</small> : ["pending","approved"].includes(r.status) && <small>{time(r.expires)} 到期</small>}
            </td>
            <td>{manage && ["pending","approved"].includes(r.status) && <button type="button" disabled={busy}
              onClick={() => setReview(review===r.id ? 0 : r.id)}>{review===r.id ? "收起" : r.status==="pending" ? "审核" : "查看特批"}</button>}
              {r.orderId && onOpen && <button type="button" onClick={() => onOpen("order",r.orderId!)}>查看订单</button>}</td>
          </tr>)}</tbody></table>
      </div>}
    </div>}
  </div>;
}
