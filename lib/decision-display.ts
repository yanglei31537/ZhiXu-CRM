import { factors, standard, type Lever, type Plan } from "./decision-model";

export const stateNames = {saved:"已保存",watching:"跟进中",attention:"待复核",paused:"已暂停",closed:"已结束"};
export const quoteNames: Record<string,string>={draft:"草稿",submitted:"待审批",approved:"已批准",cancelled:"已作废",converted:"已转单"};
export const actionNames: Record<string,string>={
  decision_saved:"保存方案",decision_watch:"开启跟进",decision_pause:"暂停跟进",decision_check:"复核方案",
  decision_attention:"需要关注",decision_noted:"待办已完成，继续跟进",decision_closed:"结束跟进",
};
export const present=(v:string|null|undefined)=>v!=null && BigInt(v)>BigInt(0);
export function decimal(v:string|null|undefined) {
  if(v==null)return "待核";
  const n=BigInt(v);
  const raw=(n<BigInt(0)?-n:n).toString().padStart(3,"0");
  return (n<BigInt(0)?"−":"")+raw.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,",")+"."+raw.slice(-2);
}
export const money=(v:string|null|undefined)=>v==null?"待核":(v.startsWith("-")?"−¥"+decimal(v.slice(1)):"¥"+decimal(v));
export const rate=(v:string|null|undefined)=>v==null?"待核":decimal(v)+"%";
export function datePlus(today:string,day:number) {
  return new Date(Date.parse(today+"T00:00:00Z")+day*86400000).toISOString().slice(0,10);
}
export function when(iso:string){
  return new Date(iso).toLocaleString("zh-CN",{hour12:false,month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
}
export function planLabel(p:Plan) {
  const delta=(v:number)=>v>0?"+"+v+"%":v+"%";
  return ["原量 "+p.volume+"%",p.price?"售价 "+delta(p.price):"",p.supply?"到货晚 "+p.supply+" 天":"",
    p.cost?"补货价 "+delta(p.cost):"",p.advance?"预收 "+p.advance+"%":"不预收",
    p.delivery?p.delivery+" 天后发货":"当日发货",p.terms?"账期 "+p.terms+" 天":"无账期",p.delay?"晚付 "+p.delay+" 天":""].filter(Boolean).join(" · ");
}

// Match explicit, signed assumptions only. A phrase never chooses a customer,
// overwrites a saved plan or applies silently to the first available quotation.
export function offerFromPhrase(input="") {
  const phrase=input.slice(0,256).normalize("NFKC").replace(/\s/g,"");
  const draft={...standard};
  const changes=new Set<Lever>();
  let ambiguous=false;
  const rules: [Lever,RegExp,number?][]=[
    ["volume",/(?:订货量|数量|订单量|订量|采购量)(?:增加|加|涨|上调|提高|减少|下降|降|下调)(\d{1,3})%/g,100],
    ["price",/(?:售价|销售价|报价)(?:上涨|涨|上调|提高|下降|降|下调|降低)(\d{1,3})%/g],
    ["cost",/(?:原材料?|进价|采购价|补货价)(?:上涨|涨价?|上调|提高|下降|降价?|下调|下跌|降低)(\d{1,3})%/g],
    ["advance",/(?:预收款?|预付|定金)(\d{1,3})%/g],
    ["delivery",/(?<![\d.])(\d{1,3})天后(?:发货|交货|交付)/g],
    ["terms",/账期(?:为)?(\d{1,3})天/g],
    ["delay",/(?:客户(?:推迟付款|延期付款|晚付|延迟回款)|回款(?:推迟|延后|延迟|晚)|晚付)(\d{1,3})天/g],
    ["supply",/(?:在途|到货|供应商)(?:推迟|延迟|晚到|晚)(\d{1,3})天/g],
  ];
  for(const [key,pattern,base=0] of rules)for(const match of phrase.matchAll(pattern)) {
    const n=base+Number(match[1])*(/下降|降价?|下调|减少|跌/.test(match[0])?-1:1);
    if(n<factors[key][1]||n>factors[key][2]||changes.has(key))ambiguous=true;
    else {changes.add(key);draft[key]=n;}
  }
  if(!changes.size&&!ambiguous)return null;
  const count=(phrase.match(/\d+(?:\.\d+)?(?:%|天)/g)??[]).length;
  if(ambiguous || count!==changes.size || /不要|不再|不是|取消|或者|还是|[~至]/.test(phrase))
    return {draft:null,message:"条件有歧义或超出范围，请在下方逐项核对。"};
  return {draft,message:"从提问中识别 "+changes.size+" 项条件，其余沿用标准值。请确认报价再套用。"};
}
