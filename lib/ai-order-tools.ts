import type { PostgresDatabase } from "../db/postgres-compat";
import { aiCapability } from "./ai-assistant-registry";
import type { AiScope } from "./ai-assistant-service";
import { AuthError, type CompanyPermission } from "./auth";
import { businessToday, isStrictCalendarDate, normalizeHistoricalOrderDate } from "./business-date";
import { assertOnlyKeys, plainObject, requiredText } from "./enterprise-api-security";
import { createSalesOrder } from "./order-create";
import { parseSalesOrderLines, sumSalesOrderLines } from "./sales-order-lines";
import { fieldVersion } from "./sales-field-rules";

type Row = Record<string, unknown>;
type Customer = { id:number; code:string; name:string; customer_group_id:number };
type Product = { id:number; code:string; name:string; unit:string|null; specification:string|null; revision:number };
type IdentifiedLine = { productId:number; productCode:string; productName:string; unit:string; specification:string;
  quantity:string; unitPrice:string; revision:number };
type PreparedOrder = {
  customer:Customer; orderDate:string; customerOrderNumber:string; taxRate:string;
  amountIncludingTax:string; items:IdentifiedLine[]; orderFieldVersion:string; itemFieldVersion:string; creditDueDate?:string;
};

function decimal(value:unknown,label:string) {
  if (typeof value!=="number" && typeof value!=="string") throw new RangeError("请填写"+label);
  const text=String(value).trim();
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(text)) throw new RangeError(label+"格式不正确");
  return text;
}

function mentionsDate(input:string, date:string) {
  if (input.includes(date)) return true;
  const canonical=input.replace(/(\d{4})[年/. -](\d{1,2})[月/. -](\d{1,2})日?/g,
    (_,y,m,d)=>y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0"));
  if (canonical.includes(date)) return true;
  const today=businessToday();
  return ["今天","今日","昨天","昨日","前天"].some((word,i)=>input.includes(word) &&
    new Date(Date.parse(today)-Math.floor(i/2)*86400000).toISOString().slice(0,10)===date);
}

// A model is allowed to propose a plan, never to supply a tenant, actor, price basis or master id.
export function checkOrderEvidence(original:string, orderDate:string, taxRate:string, ref:string, due:string) {
  if (/(?:不(?:要|用|可|能)|别|暂缓|取消|禁止|无需)\s*(?:帮我|帮忙|给我|再|直接|立即|实际|真的|正式|进行|创建|生成|新建|录入|提交)*\s*(?:销售订单|订单|开单|下单|开销售单)/.test(original))
    throw new RangeError("原文有取消或暂缓开单的要求，请重新确认。");
  if (!original.trim() || !/含税|价税合计|税后单价/.test(original) ||
      /未税|不含税|含税[？?]|是否含税|不清楚|含不含税|未说明|税前价/.test(original))
    throw new RangeError("请明确每件商品的含税单价，未税价或口径不明时不能直接开单。");
  if (!mentionsDate(original,orderDate)) throw new RangeError("请明确订单日期，例如今天或年-月-日。");
  if (!/(税率|增值税|税点|税\s*\d)/.test(original)) throw new RangeError("请明确订单税率。");
  const rates=[...original.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)];
  if (!rates.some(m=>Math.abs(Number(m[1])/100-Number(taxRate))<1e-9) &&
      ![...original.matchAll(/(?:税率|税点|增值税|税)\s*(?:为|是|[:：])?\s*(0(?:\.\d+)?|1(?:\.0+)?)(?![\d.%％])/g)].some(m=>Number(m[1])===Number(taxRate)))
    throw new RangeError("税率与原文不符，请写明百分比。");
  if ((ref && !original.includes(ref)) || (!ref && /客户订单号|客户单号|客户采购单号/.test(original)))
    throw new RangeError("请核对客户订单号。");
  const credit=/赊销|赊账|赊购|挂账|登记应收|确认应收/.test(original);
  if (due && (!credit || !mentionsDate(original,due) || /不(?:要|用|做|走)?(?:赊|挂账|登记应收|确认应收)/.test(original)))
    throw new RangeError("请明确是否一并登记应收及应收到期日。");
  if (!due && credit) throw new RangeError("请明确结算方式。赊销需同时填写应收到期日。");
}

async function resolveParty(db:PostgresDatabase,companyId:number,query:string) {
  const matches=await db.prepare(`SELECT c.id,c.name,c.code,c.customer_group_id
    FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.company_id=? AND c.status='active' AND g.status!='archived'
      AND (upper(btrim(c.code))=upper(?) OR c.name=?) LIMIT 2`)
    .bind(companyId,query,query).all<Customer>();
  if (matches.results.length!==1) throw new RangeError("找不到唯一的在用客户，请提供客户编码。");
  return matches.results[0];
}
async function resolveProduct(db:PostgresDatabase,companyId:number,query:string) {
  const matches=await db.prepare(`SELECT id,name,code,unit,specification,revision FROM products
    WHERE company_id=? AND status='active' AND (upper(btrim(code))=upper(?) OR name=?) LIMIT 2`)
    .bind(companyId,query,query).all<Product>();
  if (matches.results.length!==1) throw new RangeError("找不到唯一的在用商品，请提供商品编码。");
  return matches.results[0];
}

// Model output and line arithmetic can agree even when both contradict the employee.
function checkStatedTotal(original:string, proposed:unknown, calculated:number, orderCount:number) {
  const text=original.normalize("NFKC");
  const labels=[...text.matchAll(/含税总金额|含税总额|含税合计(?:金额)?|价税合计(?:金额)?|订单总金额|订单总额|合计金额|总金额|总额|(?:合计|总计)(?!数量)/g)]
    .filter(m=>!(/^(?:合计|总计)$/.test(m[0]) && /^\s*\d+(?:\.\d+)?\s*(件|个|箱|瓶|吨|公斤|千克|台|笔|行|项)/.test(text.slice(m.index+m[0].length))));
  if (!labels.length) return;
  if (labels.length!==1 || orderCount!==1)
    throw new RangeError("原文中的总额无法对应唯一订单，请按订单分别提交。");
  const label=labels[0];
  const rest=text.slice(label.index+label[0].length);
  const amount=/^\s*(?:为|是|:)?\s*(?:人民币\s*)?¥?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,12})(?:\.\d{1,2})?)(?!\d|[,.]\s*\d)(?:\s*[元圆](?=\s|[,。;、!?.)]|$)|(?=\s*(?:[,。;、!?.)]|$)))/.exec(rest);
  if (!amount || proposed===undefined)
    throw new RangeError("请核对原文中的订单总额，用数字写明含税合计（元）。");
  if (Number(amount[1].replaceAll(",",""))!==calculated)
    throw new RangeError("原文中的含税总额与商品明细不符，请核对。");
}

export async function prepareOrderEntry(db:PostgresDatabase,scope:AiScope,raw:Row,original:string,sheet:boolean,orderCount=1) {
  assertOnlyKeys(raw,["capability","query","fields"]);
  const f=plainObject(raw.fields,"销售订单字段");
  assertOnlyKeys(f,["businessDate","customerOrderNumber","taxRate","lines","amountIncludingTax","creditDueDate"]);
  const required:CompanyPermission[]=["company.read",...aiCapability("orders.create")!.permissions];
  if (f.creditDueDate!==undefined) required.push("payments.write");
  for(const grant of required) {
    if (!scope.permissions.includes(grant)) throw new AuthError("当前岗位不能办理该订单或登记应收。",403,"permission_denied");
    await scope.authorize(grant);
  }
  const query=requiredText(raw.query,"客户编码或全名",120);
  const orderDate=f.businessDate==="今天"||f.businessDate==="today"?businessToday():f.businessDate;
  if (!isStrictCalendarDate(orderDate) || normalizeHistoricalOrderDate(orderDate).issue)
    throw new RangeError("请给出有效且不晚于今天的订单日期。");
  const customerOrderNumber=f.customerOrderNumber===undefined?"":requiredText(f.customerOrderNumber,"客户订单号",120);
  const taxRate=decimal(f.taxRate,"税率");
  if (!/^(0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(taxRate)) throw new RangeError("税率须在 0 到 1 之间。");
  const due=f.creditDueDate===undefined?"":requiredText(f.creditDueDate,"应收到期日",10);
  if (due && (!isStrictCalendarDate(due)||due<orderDate)) throw new RangeError("应收到期日不能早于订单日期。");
  if (!sheet) checkOrderEvidence(original,orderDate,taxRate,customerOrderNumber,due);
  if (!Array.isArray(f.lines)||!f.lines.length||f.lines.length>100) throw new RangeError("每单需要 1 至 100 行商品明细。");
  const customer=await resolveParty(db,scope.companyId,query);
  const defs=(await db.prepare(`SELECT entity_type,field_key,revision,required FROM custom_field_definitions
    WHERE company_id=? AND entity_type IN ('order','order_item') AND status='active'`)
    .bind(scope.companyId).all<{entity_type:string;field_key:string;revision:number;required:number}>()).results;
  if (defs.some(d=>Number(d.required)===1)) throw new RangeError("本公司有必填的销售自定义字段，请在销售开单页补齐。");
  const version=(type:string)=>fieldVersion(defs.filter(d=>d.entity_type===type).map(d=>({fieldKey:d.field_key,revision:d.revision})));
  const items:IdentifiedLine[]=[];
  const numbers=sheet?[]:(original.match(/\d+(?:\.\d+)?/g)??[]).map(Number);
  for (const item of f.lines) {
    const l=plainObject(item,"商品明细");
    assertOnlyKeys(l,["product","quantity","unitPrice"]);
    const product=requiredText(l.product,"商品编码或名称",120);
    const quantity=decimal(l.quantity,"数量"), unitPrice=decimal(l.unitPrice,"含税单价");
    if (!sheet && (!numbers.includes(Number(quantity)) || !numbers.includes(Number(unitPrice))))
      throw new RangeError("数量或含税单价与员工原文不符，请用数字写明。");
    const p=await resolveProduct(db,scope.companyId,product);
    items.push({productId:p.id,productCode:p.code,productName:p.name,specification:p.specification??"",unit:p.unit??"",
      quantity,unitPrice,revision:p.revision});
  }
  const parsed=parseSalesOrderLines(items,taxRate);
  const total=sumSalesOrderLines(parsed);
  if (f.amountIncludingTax!==undefined && (!/^\d{1,12}(?:\.\d{1,2})?$/.test(decimal(f.amountIncludingTax,"含税总额"))
      || Number(f.amountIncludingTax)!==total.amountIncludingTax))
    throw new RangeError("含税总额与商品明细不符，请核对。");
  if (!sheet) checkStatedTotal(original,f.amountIncludingTax,total.amountIncludingTax,orderCount);
  const data:PreparedOrder={customer,orderDate,customerOrderNumber,taxRate,items,amountIncludingTax:total.amountIncludingTax.toFixed(2),
    orderFieldVersion:version("order"),itemFieldVersion:version("order_item"),...(due?{creditDueDate:due}:{})};
  const summary=[orderDate,customerOrderNumber?"客户订单号 "+customerOrderNumber:"",...parsed.map(p=>
    p.productCode+" "+p.productName+" × "+p.quantity+p.unit+"，含税单价 "+p.unitPrice+"，小计 "+p.amountIncludingTax.toFixed(2)+" 元"),
    "税率 "+Number((Number(taxRate)*100).toFixed(4))+"%，税额 "+total.taxAmount.toFixed(2)+" 元",
    "含税合计 "+data.amountIncludingTax+" 元",due?"同时登记应收，到期日 "+due:"仅开单，不登记收款或应收"].filter(Boolean).join(" · ");
  return {required,data,label:"新建销售订单 · "+customer.name+"（"+customer.code+"）",summary};
}

export async function postOrderEntry(tx:PostgresDatabase,scope:AiScope,actor:{id:number;displayName:string},data:Row,requestId:string) {
  if (scope.userId!==actor.id) throw new AuthError("操作人已变化，请重新确认。",403,"permission_denied");
  const order=data as PreparedOrder;
  const {customer,items,...rest}=order;
  const valid=await tx.prepare(`SELECT id FROM customers WHERE company_id=? AND id=? AND code=? AND name=?
    AND customer_group_id=? AND status='active' FOR SHARE`)
    .bind(scope.companyId,customer.id,customer.code,customer.name,customer.customer_group_id).first();
  if (!valid) throw new AuthError("客户已变更，请重新预览。",409,"customer_changed");
  for(const line of items) {
    const found=await tx.prepare("SELECT id FROM products WHERE company_id=? AND id=? AND revision=? AND status='active' FOR SHARE")
      .bind(scope.companyId,line.productId,line.revision).first();
    if (!found) throw new AuthError("商品已变更，请重新预览。",409,"order_product_changed");
  }
  const saved=await createSalesOrder(tx,scope.companyId,actor,{...rest,items,customerId:customer.id,requestId},"ai_assistant");
  return {reference:"销售订单 "+saved.order.orderNumber,receipt:"已创建销售订单 "+saved.order.orderNumber+
    "，含税 "+saved.order.amountIncludingTax.toFixed(2)+" 元"+(saved.receivable?"，应收单 "+saved.receivable.billNumber:"")};
}
