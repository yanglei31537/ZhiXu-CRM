"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, CalendarDays } from "lucide-react";
import type { DecisionReport, Outcome, Plan, Risk } from "../../lib/decision-model";
import { reasonLabels } from "../../lib/decision-model";
import { datePlus, money, planLabel, present, rate } from "../../lib/decision-display";
import { receiptStates } from "../../lib/quotation-receipts";
import css from "./DecisionPanel.module.css";

const labels={base:"不接单",a:"方案 A",b:"方案 B"};
const colors={base:"#7b817f",a:"#17695e",b:"#bd4628"};
const keys=["base","a","b"] as const;
const date=(r:DecisionReport,d:number)=>datePlus(r.today,d).slice(5).replace("-","/");
const showDay=(r:DecisionReport,d:number)=>d?date(r,d)+"（第 "+d+" 天）":"今天";
const compared=(v:string|null,w:string|null)=>{
  if(v===null||w===null)return "待核";
  const d=BigInt(v)-BigInt(w);
  return d===BigInt(0)?"相同":(d>BigInt(0)?"多 ":"少 ")+money((d<BigInt(0)?-d:d).toString());
};
const gaps=(v:string|null|undefined)=>v==="0"?"无缺口":money(v);
function yText(n:number){
  const value=n/100,a=Math.abs(value);
  return (a>=100000000?(value/1e8).toFixed(1)+"亿":a>=10000?(value/1e4).toFixed(2).replace(/\.?0+$/,"")+"万":
    a<10?value.toFixed(2):String(Math.round(value))).replace(/^-0\.00$/,"0.00");
}

export function CashTimeline({report:r}:{report:DecisionReport}) {
  const [day,setDay]=useState(r.b.cash?.firstGap??r.b.cash?.lowestDay??r.base.lowestDay);
  const [width,setWidth]=useState(600);
  const container=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const box=container.current;
    if(!box)return;
    const observer=new ResizeObserver(([e])=>setWidth(Math.max(200,Math.floor(e.contentRect.width))));
    observer.observe(box);
    return ()=>observer.disconnect();
  },[]);
  const lines={base:r.base,a:r.a.cash,b:r.b.cash};
  const values=keys.flatMap(k=>lines[k]?.balance.map(Number)??[]);
  const high=Math.max(0,...values),low=Math.min(0,...values);
  const span=high-low||100;
  const left=width<360?53:68,right=10,top=13,bottom=167;
  const x=(d:number)=>left+(width-left-right)*d/90;
  const y=(n:number)=>top+(bottom-top)*(high-n)/span;
  const ticks=[...new Set([low,high,0,...(span>=4?[low+span/2]:[])])].filter(n=>n===0||
    (Math.abs(y(n)-y(0))>17&&(![low,high].includes(n)||high!==low)));
  const compact=width<420;
  const opening=r.conditions.opening!=="";
  const cuts=compact?[0,30,60,90]:[0,15,30,45,60,75,90];
  const move=(clientX:number,box:DOMRect)=>setDay(Math.max(0,Math.min(90,Math.round(((clientX-box.left)*width/box.width-left)/(width-left-right)*90))));
  return <section className={css.timeline} aria-label="90 天资金曲线">
    <div className={css.titleRow}>
      <h3>{opening?"90 天预计日末余额":"90 天累计净流入"}<small>元</small></h3>
      <span><CalendarDays size={14}/>{datePlus(r.today,day)} · {day?"第 "+day+" 天":"今天"}</span>
    </div>
    <div className={css.legend} aria-live="polite">
      {keys.map(k=><span key={k}><i style={{background:colors[k]}}/>{labels[k]} <strong>{money(lines[k]?.balance[day])}</strong></span>)}
    </div>
    <div ref={container} className={css.graph}>
      <svg viewBox={`0 0 ${width} 195`} width="100%" height="195" role="img"
        aria-label="对比不接单、A、B 逐日资金。移动指针或用下方滑块查看每天数值。"
        onPointerMove={e=>{if(e.pointerType==="mouse"||e.buttons)move(e.clientX,e.currentTarget.getBoundingClientRect());}}
        onPointerDown={e=>move(e.clientX,e.currentTarget.getBoundingClientRect())}>
        {low<0&&<rect x={left} width={width-left-right} y={y(0)} height={Math.max(0,bottom-y(0))} fill="#fff5f1"/>}
        {ticks.map(n=><g key={n}>
          <line x1={left} x2={width-right} y1={y(n)} y2={y(n)} stroke={n===0?"#adb4ac":"#e6e9e4"}/>
          <text x={left-8} y={y(n)+4} textAnchor="end">{yText(n)}</text>
        </g>)}
        {cuts.map(d=><text key={d} x={x(d)} y={188} textAnchor={d===0?"start":d===90?"end":"middle"}>{d===0?"今天":date(r,d)}</text>)}
        {[...keys].reverse().map(k=>lines[k]&&<path key={k} fill="none" stroke={colors[k]} strokeWidth={k==="base"?1.6:2.3}
          strokeLinejoin="round" strokeDasharray={k==="base"?"4 4":k==="a"?"9 3":undefined}
          d={lines[k].balance.map((v,i)=>(i?"H"+x(i)+" V":"M"+x(i)+" ")+y(Number(v))).join(" ")}/>)}
        <line x1={x(day)} x2={x(day)} y1={top-3} y2={bottom+3} stroke="#505f58" strokeDasharray="3 3"/>
        {keys.map(k=>lines[k]&&<circle key={k} r={4} cx={x(day)} cy={y(Number(lines[k].balance[day]))} stroke="white" fill={colors[k]}/>)}
      </svg>
      <input type="range" min={0} max={90} value={day} aria-label="查看指定日期的资金" aria-valuetext={showDay(r,day)}
        style={{marginLeft:left-7,width:Math.max(1,width-left-right+14)}} onChange={e=>setDay(Number(e.target.value))}/>
    </div>
    <div className={css.inline}>
      <button type="button" onClick={()=>setDay(0)}>今天</button>
      {(["a","b"] as const).map(k=>lines[k]&&<button type="button" key={k} onClick={()=>setDay(lines[k]!.lowestDay)}>
        {k.toUpperCase()} 最低点 · {date(r,lines[k].lowestDay)}</button>)}
      <button type="button" onClick={()=>setDay(90)}>期末</button>
    </div>
    <p className={css.note}>{opening?"浅红区域表示预计日末资金不足。":"未填期初余额，负值表示需准备的资金，不等于实际缺口。"}
      {present(r.overdueIncoming)&&<> 逾期应收 {money(r.overdueIncoming)} {r.conditions.holdOverdue?"已排除":"计入今天，再应用晚付条件"}。</>}
      {!r.a.cash||!r.b.cash?" 缺补货参考价的方案不画曲线。":""} 相同走势会重叠。拖动滑块可以逐日核对。</p>
  </section>;
}

export function FlagList({flags}:{flags:Risk[]}) {
  return <span className={css.flags}>{flags.length?flags.map(f=><span key={f}>{reasonLabels[f]}</span>):"未触发所列规则"}</span>;
}
function paymentNote(v:Outcome,r:DecisionReport) {
  const c=v.cash;
  if(!c)return "补货价不全，暂不能推算缺口。";
  if(c.gap===null)return "期初资金未知，先核对可用余额。";
  if(!present(c.gap))return "按当前假设，每日日末均可覆盖。";
  return showDay(r,c.firstGap!)+"首次不足。"+(present(c.uncovered)
    ?"全额预收仍差 "+money(c.uncovered)+"。":"当日预收合计需达到 "+money(c.requiredDeposit)+"。");
}
function CompareRow({label,values,emphasis=false}:{label:string;values:ReactNode[];emphasis?:boolean}) {
  return <tr className={emphasis?css.emphasis:undefined}><th scope="row">{label}</th>{values.map((v,i)=><td key={i}>{v}</td>)}</tr>;
}
export function Comparison({report:r}:{report:DecisionReport}) {
  const {a,b,base}=r;
  const cash=[base,a.cash,b.cash],opening=r.conditions.opening!=="";
  const due=(v:Outcome)=>v.gross===v.deposit?"全额预收":v.due>90?"第 "+v.due+" 天 · 期外":showDay(r,v.due);
  const head=<tr><th scope="col">对比项目</th><th scope="col">不接单</th><th scope="col" className={css.green}>方案 A</th><th scope="col" className={css.red}>方案 B</th></tr>;
  const row=(label:string,fn:(v:Outcome)=>ReactNode,empty:ReactNode="—",emphasis=false)=>
    <CompareRow label={label} values={[empty,fn(a),fn(b)]} emphasis={emphasis}/>;
  return <section className={css.comparison}>
    <div className={css.titleRow}><h3>如果接下这笔订单</h3><span>{r.today} 起 · 人民币</span></div>
    <table aria-label="三种接单决策对比">
      <thead>{head}</thead>
      <tbody>
        {row("含税销售额",v=>money(v.gross),"¥0.00")}
        {row("预计毛利",v=>money(v.profit),"¥0.00",true)}
        {row("毛利率",v=><span className={v.flags.includes("margin")?css.red:""}>{rate(v.margin)}</span>)}
        {row("另购现货付款",v=>money(v.spent),"¥0.00")}
        {row("今日预收",v=>money(v.deposit),"¥0.00")}
        <CompareRow label="最低期初资金" values={cash.map(c=>money(c?.need))} emphasis={!opening}/>
        {opening&&<CompareRow label="最大缺口" emphasis values={cash.map((c,i)=><span key={keys[i]} className={c==null?"":present(c.gap)?css.red:css.green}>{gaps(c?.gap)}</span>)}/>}
        {row("尾款到账",due)}
        <CompareRow label={opening?"第 90 天余额":"90 天净流入"} values={cash.map(c=>money(c?.end))}/>
      </tbody>
    </table>
    <div className={css.delta}><strong>B 相比 A</strong>
      <span>毛利{compared(b.profit,a.profit)}</span><span>补货付款{compared(b.spent,a.spent)}</span>
      <span>期初资金需求{compared(b.cash?.need??null,a.cash?.need??null)}</span>
    </div>
  </section>;
}
export function Negotiation({report:r,apply,disabled}:{report:DecisionReport;apply:(plan:Plan)=>void;disabled:boolean}) {
  const alt=r.alternative;
  const b=r.conditions.b;
  const delayed=alt&&alt.plan.delivery>b.delivery;
  const upfront=alt&&alt.plan.advance>b.advance;
  const missing=r.b.lines.filter(l=>l.need!=="0");
  return <section className={css.negotiation} aria-label="接单条件建议">
    <h3>{alt?"可协商的条件":missing.length?"先确认货源":"接单前核对"}</h3>
    {missing.length>0&&<p>按 B 的交期，{missing.slice(0,2).map(l=>l.name+" 还缺 "+l.need+" "+l.unit).join("，")}
      {missing.length>2?"等 "+missing.length+" 项":""}。{!delayed?"观察期内已知到货不足，请先确认现货及价格。":""}</p>}
    {alt&&<><p>{delayed&&<>若对方接受 <b>{showDay(r,alt.plan.delivery)}</b> 发货，按在途计划可备齐{r.b.spent!==null?"，预计少付 "+money(r.b.spent)+" 现货款":""}。</>}
      {upfront&&<>当日预收调到 <b>{alt.plan.advance}%</b>（{money(alt.deposit)}）。</>}
      新条件下预计毛利 {money(alt.profit)}，{alt.gap===null?"需准备 "+money(alt.need):"最大资金缺口 "+money(alt.gap)}。
      {present(alt.outside)&&<>仍有 {money(alt.outside)} 回款移到第 90 天之后。</>}</p>
      <button type="button" disabled={disabled} onClick={()=>apply(alt.plan)}>用此条件重算 B <ArrowRight size={14}/></button>
    </>}
    {(["a","b"] as const).map(k=><div key={k} className={css.risk}>
      <strong className={k==="a"?css.green:css.red}>{k.toUpperCase()}</strong>
      <div><FlagList flags={r[k].flags}/><p>{paymentNote(r[k],r)} {present(r[k].cash?.outside)?"移至观察期外的回款 "+money(r[k].cash?.outside)+"。":""}</p></div>
    </div>)}
    {(r.a.credit.blocked||r.b.credit.blocked)&&<p>授信限制仍需按原流程处理。假设预收不会抵减系统授信占用。</p>}
    {r.conditions.opening===""&&<p className={css.note}>补上期初可用资金后，可判断是否有缺口、需要预收多少。</p>}
  </section>;
}

export function Evidence({report:r}:{report:DecisionReport}) {
  const [view,select]=useState<"a"|"b">("b");
  const v=r[view],p=r.conditions[view];
  return <section className={css.evidence}>
    <div className={css.titleRow}><h3>逐项核对货源</h3>
      <div className={css.switcher} role="group" aria-label="查看方案货源">{(["a","b"] as const).map(k=>
        <button type="button" key={k} aria-pressed={view===k} onClick={()=>select(k)}>方案 {k.toUpperCase()}</button>)}</div>
    </div>
    <p className={css.note}>{planLabel(p)}</p>
    {v.lines.map((line,i)=><details key={i} className={css.item}>
      <summary><span><b>{line.name}</b> <em>{line.code}</em></span>
        <span>{line.quantity} {line.unit}</span><span>现货 {line.hand}</span><span>在途 {line.expected}</span>
        <strong className={line.need==="0"?css.green:css.red}>{line.need==="0"?"可备齐":"需补 "+line.need+" "+line.unit}</strong>
      </summary>
      <div className={css.explain}>
        <p>含税单价 ¥{line.price} · 不含税销售额 {money(line.revenue)} · 预计毛利 {money(line.profit)} · 另购付款 {money(line.purchase)}</p>
        {line.used.map((u,j)=><p key={j}>{u.where}　{u.quantity} {line.unit} · {u.day===0?"今日可用":datePlus(r.today,u.day)+" 预计可用"}</p>)}
        {line.need!=="0"&&<p>{line.reference&&Number(line.reference.price)>0?
          "同单位最近入库 "+line.reference.date+"，未税价 ¥"+line.reference.price+"，税率 "+Number((Number(line.reference.tax)*100).toFixed(4))+"%。"
          :"缺少有效的同单位入库价，未估算补货成本。"}</p>}
      </div>
    </details>)}
    <details className={css.method}>
      <summary>计算依据与未计入项目</summary>
      <p>报价第 {r.revision} 版 · 回签{receiptStates[r.receipt]} · {r.sourceRows} 行商品 · {r.lotCount} 条可用仓批 · {r.supplyCount} 条预计在途。
        未纳入 {r.unknownDeliveries} 条日期不明、已过期或在 90 天外的采购行。</p>
      <p>先用当前可发库存扣除预留，再按到货顺序分配已批准的在途采购。实际到货、批次和现货供应仍要核实。
        紧急补货按最近一次同单位入库未税价调整，假定今日含税付款并可按时买到。现有在途不重复计作新增采购。</p>
      <p>毛利按不含税销售额减去已分配库存成本、采购成本及补货成本。运费、工资等额外费用未计入毛利。零成本视为待核。</p>
      <p>授信{r.policy.enabled?"已启用":"未启用"}，应收 ¥{r.exposure.receivable}，未结订单占用 ¥{r.exposure.commitment}，
        其中逾期应收 ¥{r.exposure.overdue}。本方案按整笔含税额加入，预计占用 ¥{v.credit.projected}。
        {r.policy.limit!==null&&r.policy.enabled?"额度 ¥"+r.policy.limit+"。":""}</p>
      <p>日末曲线仅纳入已登记且有到期日的未结应收应付、额外付款和本次假设。到期应付与今天到期的应收计入今天。逾期应收{r.conditions.holdOverdue?"暂不计入":"按今天收回估计"}。
        晚付会同时推迟该客户已排期的应收与新单尾款。“不接单”按原账期，三种情况均含额外付款。</p>
      <p>尚未排期或待核的流入 ¥{r.undated.incoming}、流出 ¥{r.undated.outgoing}，以及原本在第 90 天后的 {r.later} 条往来未纳入。
        预收测算按日末净额，不覆盖日内先付款后收款的时间差。</p>
    </details>
    <details className={css.method}><summary>按日期查看现有往来（{r.flows.length} 天）</summary>
      {r.flows.length?r.flows.map(f=><p key={f.day}>{datePlus(r.today,f.day)}　流入 ¥{f.incoming}（该客户 ¥{f.selected}）　流出 ¥{f.outgoing}</p>):<p>没有已排期的未结往来。</p>}
    </details>
  </section>;
}
