import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { currentReceipt } from "./quotation-receipt-service";
import { customerCreditPolicy, customerCreditRisk } from "./order-credit";
import { cashSource } from "./growth-simulator-source";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { evaluateDecision, type Conditions, type SimItem, type SupplyPoint, type DecisionSource } from "./decision-model";

export const sourceConflict = (message="来源或方案已更新，请刷新后重新核对。") =>
  new AuthError(message,409,"decision_source_changed");
export async function decisionSource(tx:Db, companyId:number, userId:number, quoteId:number):Promise<DecisionSource> {
  const today=businessToday();
  const header=await tx.prepare(`SELECT q.id AS "quoteId",q.quote_number AS "quoteNo",q.revision,
      q.customer_id AS "customerId",c.name AS customer,q.valid_until::text AS "validUntil",q.status
    FROM sales_quotations q JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id
    WHERE q.company_id=? AND q.id=?`).bind(companyId,quoteId)
    .first<Pick<DecisionSource,"quoteId"|"quoteNo"|"revision"|"customerId"|"customer"|"validUntil"|"status">>();
  if(!header) throw new AuthError("当前公司找不到这张报价",404,"decision_missing");
  if(header.status==="converted" || header.status==="cancelled")throw sourceConflict("报价已转单或作废，不再纳入新增订单。");
  const {customerId,revision}=header;
  const items=(await tx.prepare(`SELECT l.product_id id,l.product_name AS name,l.product_code AS code,l.unit,
      l.quantity::text AS quantity,l.unit_price::text AS price,l.tax_rate::text AS tax,
      (p.status='active' AND p.unit=l.unit AND l.unit<>'') AS usable,
      CASE WHEN last_price.price IS NOT NULL THEN jsonb_build_object('price',last_price.price,
        'tax',last_price.tax,'date',last_price.at) END AS reference
    FROM sales_quotation_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id
    LEFT JOIN LATERAL (
      SELECT r.business_date::text AS at,rl.unit_price::text AS price,rl.tax_rate::text AS tax
      FROM purchase_receipt_lines rl
      JOIN purchase_receipts r ON r.id=rl.receipt_id AND r.company_id=rl.company_id
      JOIN purchase_order_lines pl ON pl.id=rl.purchase_order_line_id AND pl.company_id=rl.company_id AND pl.product_id=rl.product_id
      WHERE rl.company_id=l.company_id AND rl.product_id=l.product_id AND pl.unit=l.unit AND r.business_date<=?::date
      ORDER BY r.business_date DESC,r.id DESC,rl.id DESC LIMIT 1
    ) last_price ON TRUE
    WHERE l.company_id=? AND l.quotation_id=? ORDER BY l.line_number LIMIT 201`)
    .bind(today,companyId,quoteId).all<SimItem&{usable:boolean}>()).results;
  if(!items.length||items.length>200)throw sourceConflict("请选择含 1 至 200 行商品的报价。");
  if(items.some(x=>!x.usable))throw sourceConflict("存在停用商品或单位变化，请先核对原报价。");
  const productIds="{"+[...new Set(items.map(i=>i.id))].join(",")+"}";
  // Ignore non-shipping, inactive or unposted opening stock. No access to lots outside the chosen quote.
  const shipping=`w.status='active' AND w.shipping_warehouse=1 AND w.warehouse_type IN ('shipping','general')
    AND NOT EXISTS(SELECT 1 FROM inventory_openings op WHERE op.company_id=w.company_id AND op.warehouse_id=w.id
      AND op.status IN ('approved','reversed') AND op.cutoff_date>=?::date)`;
  const lots=(await tx.prepare(`SELECT b.product_id AS "productId",0 AS day,
      (b.quantity_on_hand-b.quantity_reserved)::text AS quantity,COALESCE(b.average_cost,0)::text AS cost,
      LEFT(w.name||CASE WHEN b.batch_number='' THEN '' ELSE ' / '||b.batch_number END,160) AS location
    FROM inventory_balances b JOIN warehouses w ON w.company_id=b.company_id AND w.id=b.warehouse_id
    WHERE b.company_id=? AND b.product_id=ANY(?::int[]) AND b.quantity_on_hand>b.quantity_reserved
      AND ((w.batch_managed=1)=(b.batch_number<>'')) AND ${shipping}
    ORDER BY b.product_id,b.warehouse_id,b.batch_number LIMIT 5001`)
    .bind(companyId,productIds,today).all<SupplyPoint>()).results;
  const all=(await tx.prepare(`SELECT l.product_id AS "productId",(o.expected_date-?::date)::integer AS day,
      (l.quantity-l.received_quantity-l.closed_quantity)::text AS quantity,l.unit_price::text AS cost,
      LEFT(w.name,110)||' / 采购 #'||o.id::text AS location
    FROM purchase_order_lines l JOIN purchase_orders o ON o.id=l.purchase_order_id AND o.company_id=l.company_id
    JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
    JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id AND p.unit=l.unit AND p.unit<>''
    WHERE l.company_id=? AND l.product_id=ANY(?::int[]) AND o.status IN ('approved','partial_received')
      AND o.approved_at IS NOT NULL AND l.quantity>l.received_quantity+l.closed_quantity AND ${shipping}
    ORDER BY o.expected_date,l.product_id,o.id,l.id LIMIT 5001`)
    .bind(today,companyId,productIds,today).all<SupplyPoint>()).results;
  if(lots.length>5000||all.length>5000)throw sourceConflict("相关仓批或到货行超过 5,000 条，未按截断数据估算。");
  const inbound=all.filter(x=>x.day!=null&&x.day>=0&&x.day<=90);
  const policy=await customerCreditPolicy(tx,companyId,customerId,"read");
  const {receivable,commitment,overdue,overdueDays,legacyPartial}=await customerCreditRisk(tx,
    {companyId,customerId,actorId:userId,channel:"quotation",amount:"0.00",quotationId:quoteId,quotationRevision:revision},policy);
  const {days,undated,later}=await cashSource(tx,{companyId,targetId:customerId,q:"",kind:"cash"},today,true);
  const receipt=(await currentReceipt(tx,{companyId,id:quoteId,revision})).state;
  if(today!==businessToday())throw sourceConflict("业务日期刚刚变化，请重新核对。");
  return {...header,today,items,lots,inbound,unknownDeliveries:all.length-inbound.length,
    receipt,cash:days,undated:{incoming:undated.incoming,outgoing:undated.outgoing},later,
    policy,exposure:{receivable,commitment,overdue,overdueDays,legacyPartial}};
}

export async function project(tx:Db,companyId:number,userId:number,quoteId:number,c:Conditions) {
  const source=await decisionSource(tx,companyId,userId,quoteId);
  const result=evaluateDecision(source,c);
  return {...result,stamp:purchaseRequestFingerprint({companyId,userId,source,conditions:result.report.conditions})};
}
