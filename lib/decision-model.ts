// Monetary results are signed integer cents on the wire. Quantities, VAT and costs
// use millionths. No floating-point arithmetic in allocation or the daily ledger.
import { qty, units, assessCredit, type CreditPolicy, type Exposure } from "./order-check-model";
import type { DayFlow } from "./growth-simulator";
import { conversionBlockedBy, type ReceiptState } from "./quotation-receipts";

export const decisionGrants = ["reports.read","finance.read","orders.read","customers.read",
  "quotations.read","products.read","inventory.read","suppliers.read"] as const;
export const trackingGrants = [...decisionGrants, "crm.read","customers.write"] as const;
export const canDecide = (p: readonly string[]) => decisionGrants.every(k => p.includes(k));
export const canTrack = (p: readonly string[]) => trackingGrants.every(k => p.includes(k));
export const factors = {
  volume: ["订货量（原单 %）", 1, 500], price: ["售价调整（%）", -80, 100],
  advance: ["当日预收（%）", 0, 100], delivery: ["计划发货（天后）", 0, 90],
  terms: ["发货后账期（天）", 0, 90], delay: ["客户晚付（天）", 0, 90],
  cost: ["补货进价涨跌（%）", -80, 200], supply: ["在途晚到（天）", 0, 90],
} as const;
export type Lever = keyof typeof factors;
export type Plan = Record<Lever, number>;
export type Conditions = { holdOverdue:boolean; opening: string; expense: string; expenseDay: number; marginFloor: number; a: Plan; b: Plan };
export const standard: Plan = {volume:100, price:0, advance:0, delivery:7, terms:30, delay:0, cost:0, supply:0};
export const presets: Record<string, Plan> = {
  "追加五成": {...standard, volume:150, cost:10, supply:7, delay:30},
  "协商预收": {...standard, volume:150, cost:10, supply:7, delay:30, advance:30},
  "现款成交": {...standard, advance:100, terms:0},
  "晚付两月": {...standard, delay:60},
};
export const defaults: Conditions = {holdOverdue:true,opening:"", expense:"0", expenseDay:10, marginFloor:15, a:{...standard}, b:{...presets["追加五成"]}};
export const levers = Object.keys(factors) as Lever[];

const zero = BigInt(0), hundred = BigInt(100), unit = BigInt(1_000_000), bps = BigInt(10_000);
function divide(n: bigint, d: bigint) {
  if (d <= zero) throw new RangeError("计算基数必须为正");
  return n < zero ? -((-n + d / BigInt(2)) / d) : (n + d / BigInt(2)) / d;
}
const min = (a: bigint,b: bigint) => a < b ? a : b;
const max = (a: bigint,b: bigint) => a > b ? a : b;
const cents = (text: string) => {
  if (!/^\d{1,22}(\.\d{1,2})?$/.test(text)) throw new RangeError("金额最多两位小数");
  return units(text) / bps;
};
export function amountText(n: bigint) {
  const s = String(n < zero ? -n : n).padStart(3,"0");
  return (n < zero ? "-" : "") + s.slice(0,-2) + "." + s.slice(-2);
}
function dict(x: unknown, keys: string[]): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).length !== keys.length ||
    !keys.every(k => Object.prototype.hasOwnProperty.call(x,k))) throw new RangeError("请核对方案字段");
  return x as Record<string,unknown>;
}
function integer(v: unknown, label: string, lower: number, upper: number) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lower || v > upper)
    throw new RangeError(label+"需为 "+lower+" 至 "+upper+" 的整数");
  return v;
}
function planOf(value: unknown) {
  const data = dict(value,levers);
  return Object.fromEntries(levers.map(k => [k,integer(data[k],factors[k][0],factors[k][1],factors[k][2])])) as Plan;
}
export function conditionsOf(input: unknown): Conditions {
  const obj = dict(input, ["holdOverdue","opening","expense","expenseDay","marginFloor","a","b"]);
  function money(v: unknown) {
    if (typeof v !== "string" || !/^\d{1,14}(\.\d{1,2})?$/.test(v)) throw new RangeError("请填写非负金额，最多 14 位整数与 2 位小数");
    return amountText(cents(v));
  }
  if(typeof obj.holdOverdue!=="boolean") throw new RangeError("请指定逾期应收的处理方式");
  return {holdOverdue:obj.holdOverdue,opening:obj.opening === "" ? "" : money(obj.opening), expense:money(obj.expense),
    expenseDay:integer(obj.expenseDay,"付款日",0,90), marginFloor:integer(obj.marginFloor,"毛利底线",0,100),
    a:planOf(obj.a), b:planOf(obj.b)};
}
export type SimItem = {
  id:number; name:string; code:string; unit:string; quantity:string; price:string; tax:string;
  reference: null | {price:string; tax:string; date:string};
};
export type SupplyPoint = {productId:number; day:number; quantity:string; cost:string; location:string};
export type DecisionSource = {
  today:string; quoteId:number; quoteNo:string; revision:number; customerId:number; customer:string;
  validUntil:string; status:string; receipt:ReceiptState; items:SimItem[]; lots:SupplyPoint[]; inbound:SupplyPoint[];
  unknownDeliveries:number; cash:(DayFlow&{overdue?:string;overdueSelected?:string})[]; undated:{incoming:string;outgoing:string}; later:number;
  exposure:Exposure; policy:CreditPolicy;
};
export type CashInput = {
  opening:string|null; amount:string; deposit:string; due:number; spend:string; delayed:number;
  flows:{day:number;inflow:string;outflow:string;customer:string}[];
};
export type CashReport = {
  balance:string[]; need:string; gap:string|null; lowestDay:number; firstGap:number|null;
  requiredDeposit:string|null; uncovered:string|null; outside:string; end:string;
};

// At most 91 dated buckets, plus an optional manual outflow. An invoice shifted
// beyond the horizon is still outstanding. Do not move it to the last day.
export function projectCash(s: CashInput): CashReport {
  const daily = Array<bigint>(91).fill(zero);
  const due = BigInt(s.amount), advance = BigInt(s.deposit);
  let outside = zero;
  for (const r of s.flows) {
    const moving = BigInt(r.customer);
    daily[r.day] += BigInt(r.inflow) - BigInt(r.outflow) - moving;
    if (r.day + s.delayed <= 90) daily[r.day+s.delayed] += moving; else outside += moving;
  }
  daily[0] += advance - BigInt(s.spend);
  if (s.due <= 90) daily[s.due] += due - advance; else outside += due - advance;
  const cash = s.opening === null ? null : BigInt(s.opening);
  let low:bigint|null = null, lowestDay=0, net=zero, firstGap:number|null=null;
  let extra=zero, after=zero;
  const balance=daily.map((change,i)=>{
    net+=change;
    if (low===null || net < low) {low=net;lowestDay=i;}
    if (cash!==null && net+cash < zero) {
      if (firstGap===null) firstGap=i;
      if (i<s.due) extra=max(extra,-net-cash); else after=max(after,-net-cash);
    }
    return String(net+(cash??zero));
  });
  const need=max(zero,-(low??zero));
  const uncovered=max(after,extra-(due-advance));
  return {balance,need:String(need),gap:cash===null ? null : String(max(zero,need-cash)),
    lowestDay,firstGap,requiredDeposit:cash===null||uncovered>zero ? null : String(advance+extra),
    uncovered:cash===null?null:String(uncovered),outside:String(outside),end:balance[90]};
}
function cashInput(s:DecisionSource, c:Conditions, p:Plan|null, amount=zero, spend=zero):CashInput {
  const flows=s.cash.map(row=>({day:row.day,inflow:String(cents(row.incoming)),
    outflow:String(cents(row.outgoing)),customer:String(cents(row.selected))}));
  flows.push({day:c.expenseDay, inflow:"0", outflow:String(cents(c.expense)), customer:"0"});
  return {opening:c.opening===""?null:String(cents(c.opening)),amount:String(amount),
    deposit:String(divide(amount*BigInt(p?.advance??0),hundred)), due:p?p.delivery+p.terms+p.delay:0,
    spend:String(spend),delayed:p?.delay??0,flows};
}
export const reasonLabels={
  expired:"报价已到期", unapproved:"报价待审批", receipt:"回签需处理", credit:"触及授信限制",
  stock:"需另找现货", supply:"交付依赖在途采购", missing:"成本待补", margin:"毛利低于底线",
  cash:"预计资金缺口", beyond:"回款移出观察期", changed:"报价版本变化", closed:"报价已结束",
  unavailable:"来源需核实", drift:"经营指标变化",
};
export type Risk=keyof typeof reasonLabels;
type Take = {where:string; quantity:string; day:number};
function scenario(s:DecisionSource,c:Conditions,p:Plan) {
  // Isolated stocks per branch. Within a branch a duplicate SKU uses the remainder.
  const pool = [...s.lots.map(x=>({...x,stock:true})), ...s.inbound.map(x=>({...x,day:x.day+p.supply,stock:false}))]
    .map(x=>({...x,left:units(x.quantity)}));
  let revenue=zero, gross=zero, inventory=zero, reorder=zero, pay=zero;
  let missingCost=false, missingBuy=false, hasShortage=false, reliesOnSupply=false;
  const lines=s.items.map(line=>{
    const quantity=divide(units(line.quantity)*BigInt(p.volume),hundred);
    if(quantity===zero)throw new RangeError("调整后的商品数量过小");
    const price=divide(units(line.price)*BigInt(100+p.price),hundred);
    const incl=divide(quantity*price,unit*bps);
    if(incl===zero)throw new RangeError("调整后单行金额不足一分，请核对数量与售价");
    const excl=divide(incl*unit,unit+units(line.tax));
    gross+=incl;revenue+=excl;
    let hand=zero, coming=zero, usedCost=zero, need=quantity, lineCostKnown=true;
    const used:Take[]=[];
    for(const r of pool){
      if(need===zero) break;
      if(r.productId!==line.id || r.day>p.delivery || r.left<=zero) continue;
      const take=min(need,r.left);
      need-=take;r.left-=take;
      if(r.stock)hand+=take;else {coming+=take;reliesOnSupply=true;}
      if(units(r.cost)===zero)lineCostKnown=false;
      usedCost+=take*units(r.cost);
      used.push({where:r.location,quantity:qty(take),day:r.day});
    }
    const held=divide(usedCost,unit*bps);
    inventory+=held;
    if(!lineCostKnown)missingCost=true;
    let buy:bigint|null=zero, withTax:bigint|null=zero;
    if(need>zero){
      hasShortage=true;
      if(!line.reference||units(line.reference.price)===zero) {
        missingBuy=true;buy=null;withTax=null;
      } else {
        buy=divide(need*units(line.reference.price)*BigInt(100+p.cost),hundred*unit*bps);
        withTax=divide(buy*(unit+units(line.reference.tax)),unit);
        pay+=withTax;reorder+=buy;
      }
    }
    return {id:line.id,name:line.name,code:line.code,unit:line.unit,quantity:qty(quantity),
      price:qty(price),hand:qty(hand),expected:qty(coming),need:qty(need),used,
      revenue:String(excl),purchase:withTax===null?null:String(withTax),reference:line.reference,
      profit:lineCostKnown&&buy!==null?String(excl-held-buy):null};
  });
  const profit=missingCost||missingBuy?null:revenue-inventory-reorder;
  const margin=profit!==null&&revenue>zero?divide(profit*bps,revenue):null;
  const credit=assessCredit(s.policy,s.exposure,amountText(gross));
  const input=missingBuy ? null : cashInput(s,c,p,gross,pay);
  const cash=input?projectCash(input):null;
  const flags:Risk[]=[];
  if(s.validUntil<s.today)flags.push("expired");
  if(s.status!=="approved")flags.push("unapproved");
  if(conversionBlockedBy(s.receipt))flags.push("receipt");
  if(credit.blocked)flags.push("credit");
  if(hasShortage)flags.push("stock");
  if(reliesOnSupply)flags.push("supply");
  if(margin===null)flags.push("missing");
  if(profit!==null && profit*hundred < revenue*BigInt(c.marginFloor))flags.push("margin");
  if(cash?.gap && BigInt(cash.gap)>zero)flags.push("cash");
  if(cash && BigInt(cash.outside)>zero)flags.push("beyond");
  return {input,report:{lines,flags,gross:String(gross),revenue:String(revenue),
    profit:profit===null?null:String(profit),margin:margin===null?null:String(margin),
    spent:missingBuy?null:String(pay),deposit:String(divide(gross*BigInt(p.advance),hundred)),
    due:p.delivery+p.terms+p.delay,credit,cash}};
}
// A counter-offer is an editable hypothesis. Recalculate *all* the cash buckets
// after delaying shipment before deciding whether an advance could cover the gap.
function negotiation(s:DecisionSource,c:Conditions,b:ReturnType<typeof scenario>) {
  let proposal={...c.b};
  if(b.report.flags.includes("stock")) {
    const missing=new Map<number,bigint>();
    for(const line of b.report.lines)missing.set(line.id,(missing.get(line.id)??zero)+units(line.need));
    const arrivals=s.inbound.filter(x=>x.day+c.b.supply>c.b.delivery && x.day+c.b.supply<=90)
      .sort((x,y)=>x.day-y.day);
    for(const r of arrivals) {
      missing.set(r.productId,max(zero,(missing.get(r.productId)??zero)-units(r.quantity)));
      if(Array.from(missing.values()).every(v=>v===zero)) {
        proposal.delivery=r.day+c.b.supply;
        break;
      }
    }
  }
  let alt=proposal.delivery===c.b.delivery?b.report:scenario(s,c,proposal).report;
  const required=alt.cash?.requiredDeposit;
  if(required && BigInt(required)>BigInt(alt.deposit)) {
    const amount=BigInt(alt.gross);
    // The percentage control is integral and the actual deposit rounds to cents.
    for(let n=proposal.advance+1;n<=100;n++) {
      if(divide(amount*BigInt(n),hundred)>=BigInt(required)){proposal={...proposal,advance:n};break;}
    }
    alt=scenario(s,c,proposal).report;
  }
  if(proposal.delivery===c.b.delivery && proposal.advance===c.b.advance)return null;
  return {plan:proposal,spent:alt.spent,profit:alt.profit,deposit:alt.deposit,
    gap:alt.cash?.gap??null,need:alt.cash?.need??null,outside:alt.cash?.outside??null,flags:alt.flags};
}
export function evaluateDecision(raw:DecisionSource,conditions:Conditions) {
  const c=conditionsOf(conditions);
  let overdue=zero;
  const adjusted=raw.cash.map(f=>{
    const late=cents(f.overdue??"0"),lateCustomer=cents(f.overdueSelected??"0");
    const incoming=cents(f.incoming),selected=cents(f.selected);
    if(late>incoming || lateCustomer>late || lateCustomer>selected || selected-lateCustomer>incoming-late ||
      (late>zero&&f.day!==0))throw new RangeError("逾期金额与日汇总不一致，请核对往来。");
    overdue+=late;
    if(!c.holdOverdue)return f;
    return {...f,incoming:amountText(incoming-late),selected:amountText(selected-lateCustomer)};
  });
  const s={...raw,cash:adjusted};
  const base=cashInput(s,c,null);
  const a=scenario(s,c,c.a),b=scenario(s,c,c.b);
  const {items, lots, inbound, exposure, policy, cash, ...header}=s;
  return {inputs:[base,a.input,b.input],report:{...header,sourceRows:items.length,lotCount:lots.length,
    supplyCount:inbound.length,exposure,policy,overdueIncoming:String(overdue),flows:cash,conditions:c,alternative:negotiation(s,c,b),base:projectCash(base),a:a.report,b:b.report}};
}
export type DecisionReport=ReturnType<typeof evaluateDecision>["report"];
export type Outcome=DecisionReport["b"];
export function summaryOf(r: DecisionReport) {
  const tiny=(v:Outcome)=>({gross:v.gross,profit:v.profit,spent:v.spent,margin:v.margin,flags:v.flags,
    shortage:v.lines.filter(l=>l.need!=="0").map(l=>[l.id,l.need]),outside:v.cash?.outside??null,
    need:v.cash?.need??null,gap:v.cash?.gap??null,first:v.cash?.firstGap??null,projected:v.credit.projected});
  return {today:r.today,revision:r.revision,receipt:r.receipt,status:r.status,baseNeed:r.base.need,a:tiny(r.a),b:tiny(r.b)};
}
export type Summary=ReturnType<typeof summaryOf>;
