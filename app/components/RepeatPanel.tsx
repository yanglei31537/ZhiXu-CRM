"use client";

import { useEffect, useRef, useState } from "react";
import type { GrowthProps } from "../../lib/growth-types";
import { cleanDecimal, parseRepeatPhrase, previewRepeat, REPEAT_READ, validRule, type RepeatAction,
  type RepeatReceipt, type RepeatResult, type RepeatRule, type RepeatSuggestion } from "../../lib/growth-repeat";
import styles from "./RepeatPanel.module.css";

type Props = GrowthProps & { initialPhrase?: string };
const endpoint = "/api/growth/repeat";
const stateName = { confirmed: "已确认", pending: "待审核", approved: "已批准" };
const operation = { alias: "确认别名", propose: "申请换算", revoke: "撤销", approve: "批准", reject: "驳回", quote: "生成报价草稿" };
const valueOf = (s: string | null) => s ? cleanDecimal(s) : "未确定";
const message = (e: unknown) => e instanceof Error ? e.message : "请求失败，请重试";

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" });
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "请刷新后重试");
  return result;
}

export default function RepeatPanel(props: Props) {
  if (REPEAT_READ.some(p => !props.permissions.includes(p))) return <p>查看复购需要客户、商品、订单、库存和报价的查看权限。</p>;
  return <RepeatWorkspace key={JSON.stringify([props.companyId,props.currentUserId,props.targetId,props.initialPhrase])} {...props} />;
}

function RepeatWorkspace(props: Props) {
  const { companyId, targetId, initialPhrase, onOpen } = props;
  const [customerId, setCustomerId] = useState(targetId || 0);
  const [selected, setSelected] = useState(0);
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState(parseRepeatPhrase(initialPhrase ?? "")?.term ?? "");
  const [pending, setPending] = useState(false);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; quoteId?: number } | null>(null);
  const query = new URLSearchParams({ companyId: String(companyId), search, product, pending: pending ? "1" : "0", page: String(page) });
  if (customerId) query.set("customerId", String(customerId));
  const key = query.toString() + "#" + refresh;
  const [view, setView] = useState<{ key: string; data?: RepeatResult; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      request<RepeatResult>(endpoint + "?" + key.split("#")[0], { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setView({ key, data }); })
        .catch(e => { if (!controller.signal.aborted) setView({ key, error: message(e) }); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [key]);
  const data = view?.key === key ? view.data : null;
  const active = data?.products.find(p => p.id === selected);
  const reset = () => { setPage(1); setSelected(0); setNotice(null); };
  const customerLabel = (c: RepeatResult["customers"][number]) => c.name + " · " + c.code;
  const changed = (receipt: RepeatReceipt, action: RepeatAction) => {
    setNotice({ text: receipt.quotationId
      ? (receipt.replayed ? "已有相同报价，已复用 " : "已生成报价草稿 ") + receipt.quoteNumber + " · 含税 ¥" + receipt.amount
      : operation[action] + "成功", quoteId: receipt.quotationId });
    if (!receipt.quotationId) setRefresh(n => n + 1);
    void Promise.resolve(props.onChanged?.()).catch(() => setNotice(n => n && ({ ...n, text: n.text + "。请刷新其他页面同步" })));
  };
  return <div className={styles.root}>
    <div className={styles.toolbar}>
      <label>查找客户<input disabled={busy} placeholder="编码或名称" maxLength={100} value={search} onChange={e => {
        setSearch(e.target.value); setCustomerId(0); reset();
      }} /></label>
      <label>客户<select aria-label="选择复购客户" disabled={busy || !data} value={customerId} onChange={e => {
        setCustomerId(Number(e.target.value)); reset(); setProduct(parseRepeatPhrase(initialPhrase ?? "")?.term ?? "");
      }}>
        <option value={0}>请选择客户</option>
        {data?.customer && !data.customers.some(c => c.id === data.customer!.id) &&
          <option value={data.customer.id}>{customerLabel(data.customer)}</option>}
        {data?.customers.map(c => <option key={c.id} value={c.id}>{customerLabel(c)}</option>)}
      </select></label>
      <label className={styles.check}><input type="checkbox" checked={pending} disabled={busy} onChange={e => {
        setPending(e.target.checked); setCustomerId(0); setSearch(""); setProduct(""); reset();
      }} />待审包装</label>
      <button disabled={busy} onClick={() => { setRefresh(n => n + 1); setNotice(null); }}>刷新</button>
    </div>
    {notice && <div role="status" className={styles.notice}>{notice.text} {notice.quoteId && onOpen &&
      <button onClick={() => onOpen("quotation", notice.quoteId!)}>查看报价</button>}</div>}
    {view?.key !== key ? <p role="status">正在核对最近订单和退货…</p>
      : view.error ? <p role="alert">{view.error}</p>
      : !data?.customer ? <>
        <p>{!data?.customers.length ? pending ? "未找到待审核包装的客户。" : "未找到符合条件的客户。"
          : "请按客户编码选定客户。列表最多显示 50 个客户，可输入编码或名称缩小范围。"}</p>
        {data && !pending && !!data.customers.length && <>
          <div className={styles.row}><strong>建议联系</strong><span>至少 3 个有效购买日，按预计补货日从近到远排列。</span></div>
          {data.due.length ? <div className={styles.queue}>{data.due.map(item => <button
            key={item.customerId + "-" + item.productId} onClick={() => {
              reset(); setCustomerId(item.customerId); setSelected(item.productId); setProduct(item.code);
            }}>
            <strong>{item.customerName} · {item.customerCode}</strong>
            <span>{item.name} · {item.code}</span>
            <span>预计 {item.due} · 约 {item.interval} 天一次{item.returns ? " · 有退货" : ""}</span>
          </button>)}</div> : <p>暂无已到预计补货日的客户。可选定客户查看其他常购商品。</p>}
          {(page > 1 || data.hasMore) && <div className={styles.row}>
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
            第 {page} 页
            <button disabled={!data.hasMore} onClick={() => setPage(page + 1)}>下一页</button>
          </div>}
        </>}
      </>
      : <>
        <div className={styles.row}>
          <strong>{customerLabel(data.customer)}</strong>
          {onOpen && <button onClick={() => onOpen("customer", customerId)}>客户档案</button>}
          <span>按商品最近 12 张已入库或已完成的业务订单计算，不含历史迁移单。</span>
        </div>
        <div className={styles.workspace}>
          <div className={styles.list}>
            <label>商品筛选<input disabled={busy} maxLength={100} value={product} placeholder="编码、名称或已确认别名"
              onChange={e => { setProduct(e.target.value); reset(); }} /></label>
            {!data.products.length && <p>没有匹配的复购记录。仅统计已关联商品档案的订单行。</p>}
            {data.products.map(p => <button disabled={busy} key={p.id} aria-pressed={selected === p.id}
              onClick={() => { setSelected(p.id); setNotice(null); }}>
              <strong>{p.name} · {p.code}</strong>
              <span>{p.spec || "无规格"} · 上次 {p.history[0].date}</span>
              <span>{p.cadence.blocked ? "需核对" : p.cadence.due ? (p.cadence.due <= data.today ? "建议联系 " : "预计 ") + p.cadence.due : "周期样本不足"}
                {" · "}{p.cadence.confidence}置信度{p.rules.some(r => r.state === "pending") && " · 待审"}</span>
            </button>)}
            {(page > 1 || data.hasMore) && <div className={styles.row}>
              <button disabled={busy || page <= 1} onClick={() => { setSelected(0); setPage(page - 1); }}>上一页</button>
              第 {page} 页
              <button disabled={busy || !data.hasMore} onClick={() => { setSelected(0); setPage(page + 1); }}>下一页</button>
            </div>}
          </div>
          {active ? <Review key={active.snapshot} {...props} p={active} customerId={customerId} today={data.today}
            busy={busy} setBusy={setBusy} changed={changed} pending={pending} /> :
            <p>{initialPhrase && <>原话「{initialPhrase}」<br /></>}请点选要核对的商品。若有多个同名商品，请先确认编码和规格。</p>}
        </div>
      </>}
  </div>;
}

type ReviewProps = Props & { p: RepeatSuggestion; customerId: number; today: string; busy: boolean; pending: boolean;
  setBusy: (value: boolean) => void; changed: (receipt: RepeatReceipt, action: RepeatAction) => void };

function Review({ p, today, customerId, companyId, initialPhrase, currentUserId, permissions, onOpen, busy, setBusy, changed, pending }: ReviewProps) {
  const { history, cadence } = p;
  const [rulesTab, setRulesTab] = useState(pending || cadence.blocked);
  const [error, setError] = useState("");
  const [alias, setAlias] = useState("");
  const [pack, setPack] = useState("");
  const [factor, setFactor] = useState("");
  const [armed, setArmed] = useState("");
  const [done, setDone] = useState("");
  const retry = useRef({ key: "", id: "" }), saving = useRef(false), current = useRef(true);
  useEffect(() => { current.current = true; return () => { current.current = false; }; }, []);
  const [form, setForm] = useState({ phrase: initialPhrase && !/^(?:复购建议|该补货的客户)$/.test(initialPhrase) ? initialPhrase : "",
    quantity: "", unit: p.unit, unitPrice: "", taxRate: "", validUntil: "" });
  const parsed = parseRepeatPhrase(form.phrase);
  const canEdit = permissions.includes("customers.write"), canReview = canEdit && permissions.includes("records.correct");
  const canQuote = permissions.includes("orders.write");
  const patch = (key: string, value: string) => { setForm(v => ({ ...v, [key]: value })); setArmed(""); setError(""); };
  const submit = async (action: RepeatAction, input: Record<string, unknown>) => {
    if (busy || saving.current) return;
    const body = { companyId, customerId, productId: p.id, snapshot: p.snapshot, action, confirmed: true, ...input };
    const key = JSON.stringify(body);
    if (retry.current.key !== key) retry.current = { key, id: crypto.randomUUID() };
    saving.current = true; setBusy(true); setError("");
    try {
      const result = await request<RepeatReceipt>(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, requestId: retry.current.id }) });
      if (!current.current) return;
      if (action === "quote") setDone(JSON.stringify(form));
      setArmed(""); changed(result, action);
    } catch (e) { if (current.current) setError(message(e)); }
    finally { saving.current = false; if (current.current) setBusy(false); }
  };
  const ruleAction = (r: RepeatRule, action: "approve" | "reject" | "revoke") => {
    const key = action + r.id;
    return <button disabled={busy} onClick={() => armed === key
      ? void submit(action, { ruleId: r.id, revision: r.revision }) : setArmed(key)}>{armed === key && "确认"}{operation[action]}</button>;
  };
  let preview, warning = "";
  try { preview = previewRepeat(p, form); } catch (e) { warning = message(e); }
  const latest = history[0], valid = !!preview && form.validUntil >= today && !busy && done !== JSON.stringify(form);
  const changeTab = (rules: boolean) => { setRulesTab(rules); setArmed(""); setError(""); };
  return <div className={styles.detail}>
    <div className={styles.row}><strong>{p.name} · {p.code}</strong>{p.spec || "无规格"} · {p.unit || "单位待补"}
      <span>档案税率 {valueOf(p.taxRate)}</span></div>
    <div className={styles.metrics}>
      <div>上单净量<strong>{latest.consistent ? valueOf(latest.net) + latest.unit : "需核对"}</strong></div>
      <div>{cadence.days} 个有效购买日<strong>{cadence.interval ? "约 " + cadence.interval + " 天一次" : "样本不足"}</strong></div>
      <div>预计下次 · {cadence.confidence}置信度<strong>{cadence.due || "暂不预测"}</strong></div>
    </div>
    {cadence.warnings.length > 0 && <ul className={styles.warning}>{cadence.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
    <details>
      <summary>核对原单与计算依据 · {history.length} 单</summary>
      <p>同日合并，剔除全退和规格单位不符的记录。以相邻购买日间隔的中位数估算，至少 3 个购买日。
        {cadence.gaps.length > 0 && <>间隔为 {cadence.gaps.join("、")} 天。</>}
        {cadence.unstable && "间隔波动超过 35%，已降低置信度。"}</p>
      <div className={styles.scroll}><table>
        <thead><tr>{["订单","日期","历史规格","原数量","退货","净量","含税单价","税率"].map(v => <th key={v}>{v}</th>)}</tr></thead>
        <tbody>{history.map(r => <tr key={r.orderId}>
          <td>{onOpen ? <button onClick={() => onOpen("order", r.orderId)}>{r.orderNumber}</button> : r.orderNumber}</td>
          <td>{r.date}</td><td>{r.consistent ? r.spec || "—" : "不一致"}</td><td>{valueOf(r.quantity)}{r.unit}</td>
          <td>{r.returnId && onOpen ? <button title="打开最近一张退货单" onClick={() => onOpen("return", r.returnId!)}>{valueOf(r.returned)}</button> : valueOf(r.returned)}</td>
          <td>{valueOf(r.net)}</td><td>{valueOf(r.unitPrice)}</td><td>{valueOf(r.taxRate)}</td>
        </tr>)}</tbody>
      </table></div>
    </details>
    <div className={styles.row}>
      <button disabled={busy} aria-pressed={!rulesTab} onClick={() => changeTab(false)}>核对报价</button>
      <button disabled={busy} aria-pressed={rulesTab} onClick={() => changeTab(true)}>客户叫法与包装 · {p.rules.length}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {rulesTab ? <>
      <p>规则仅对当前客户和商品生效。商品档案变更后需重新确认。</p>
      {!p.rules.length && <p>还没有确认过别名或包装。</p>}
      {p.rules.map(r => <div key={r.id} className={styles.row}>
        <strong>{r.kind === "alias" ? "别名 · " + r.label : "1 " + r.label + " = " + valueOf(r.factor) + " " + r.baseUnit}</strong>
        {validRule(p, r) ? stateName[r.state] : "需重设"}
        {r.state === "pending" && canReview && r.createdBy !== currentUserId &&
          <>{validRule(p, r) && ruleAction(r, "approve")}{ruleAction(r, "reject")}</>}
        {(canReview || (canEdit && r.createdBy === currentUserId && r.state !== "approved")) && ruleAction(r, "revoke")}
      </div>)}
      {canEdit && p.active && p.unit && <>
        <div className={styles.row}>
          <label>客户叫法<input value={alias} maxLength={80} disabled={busy} placeholder="例如 红袋" onChange={e => setAlias(e.target.value)} /></label>
          <button disabled={busy || !alias.trim()} onClick={() => void submit("alias", { label: alias })}>确认此商品别名</button>
        </div>
        <div className={styles.row}>
          <label>包装单位<input value={pack} maxLength={16} disabled={busy} placeholder="例如 托" onChange={e => setPack(e.target.value)} /></label>
          <label>每{pack || "包装"}含多少{p.unit}<input value={factor} maxLength={13} disabled={busy} inputMode="decimal" onChange={e => setFactor(e.target.value)} /></label>
          <button disabled={busy || !pack || !factor} onClick={() => void submit("propose", { label: pack, factor })}>申请换算</button>
        </div>
        <p>需由另一名有审核权限的成员批准后，才能使用换算。</p>
      </>}
    </> : cadence.blocked ? <p>当前商品暂不能按上单复购。</p> : <>
      <p>上次含税单价 ¥{valueOf(latest.unitPrice)} / {latest.unit} · 税率 {valueOf(latest.taxRate)}。仅供核价参考。</p>
      <label>客户原话（可选）<input value={form.phrase} maxLength={120} disabled={busy} placeholder="按上次两托，或 红袋按上次两托" onChange={e => patch("phrase", e.target.value)} /></label>
      <div className={styles.inputs}>
        <label>本次数量<input inputMode="decimal" maxLength={20} disabled={busy || !!form.phrase} value={parsed?.quantity ?? (form.phrase ? "" : form.quantity)} onChange={e => patch("quantity", e.target.value)} /></label>
        <label>单位{form.phrase ? <input disabled value={parsed?.unit ?? ""} /> :
          <select value={form.unit} disabled={busy} onChange={e => patch("unit", e.target.value)}>
            <option>{p.unit}</option>{p.rules.filter(r => r.state === "approved" && validRule(p,r)).map(r => <option key={r.id}>{r.label}</option>)}
          </select>}</label>
        <label>含税单价（元/{p.unit}）<input inputMode="decimal" maxLength={20} value={form.unitPrice} disabled={busy} onChange={e => patch("unitPrice", e.target.value)} /></label>
        <label>税率（13% 填 0.13）<input inputMode="decimal" maxLength={10} disabled={busy} value={form.taxRate} onChange={e => patch("taxRate", e.target.value)} /></label>
        <label>报价有效至<input type="date" min={today} disabled={busy} value={form.validUntil} onChange={e => patch("validUntil", e.target.value)} /></label>
      </div>
      {!form.phrase && (/^\d{1,12}(?:\.\d{1,4})?$/.test(cleanDecimal(latest.net))
        ? <div><button disabled={busy} onClick={() => { patch("quantity", cleanDecimal(latest.net)); patch("unit", p.unit); }}>采用上次净量</button></div>
        : <p>上单净量超出报价数量精度，请手工核对后填写。</p>)}
      {preview ? <div className={styles.notice}>
        {preview.quantity}{preview.unit} × {preview.factor} = {valueOf(preview.line.quantity)}{p.unit}
        {" · "}含税 ¥{preview.line.amountIncludingTax} · 未税 ¥{preview.line.amountExcludingTax} · 税额 ¥{preview.line.taxAmount}
        {((p.taxRate && p.taxRate !== preview.line.taxRate) || (latest.taxRate && latest.taxRate !== preview.line.taxRate)) && <p>本次税率与档案或上单不同，请再次核实。</p>}
        {latest.unitPrice && latest.unitPrice !== preview.line.unitPrice && <p>本次价格与上单不同，请再次核实。</p>}
      </div> : <p>{!form.quantity && !form.phrase ? "可填写数量或输入客户原话，价格和税率需人工核实。" : warning}</p>}
      {canQuote ? <div className={styles.row}>
        <label className={styles.check}><input type="checkbox" disabled={!valid} checked={armed === "quote"}
          onChange={e => setArmed(e.target.checked ? "quote" : "")} />已核对商品、包装、退货及税价</label>
        <button className={styles.primary} disabled={!valid || armed !== "quote"} onClick={() => void submit("quote", form)}>生成报价草稿</button>
      </div> : <p>仅可预览，生成报价草稿需要订单写入权限。</p>}
    </>}
  </div>;
}
