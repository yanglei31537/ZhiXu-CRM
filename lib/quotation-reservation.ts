import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { mutateWithFields } from "./business-fields";
import { assertOnlyKeys, jsonRecord, plainObject } from "./enterprise-api-security";
import { creditMember } from "./order-credit";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { mutateSalesFulfillment } from "./sales-fulfillment-service";
import { reservationQuantity, reservationUnits } from "./sales-stock-reservation-input";

type Actor = { id: number; displayName: string };
type QuoteItem = { id: number; lineNumber: number; quantity: string };
type Pick = { quotationLineId: number; warehouseId: number; batchNumber: string; quantity: string };
type Plan = { lines: Pick[]; allowPartial: boolean; businessFields: Record<string,unknown> };

function invalid(message: string): never {
  throw new AuthError(message,400,"quotation_reservation_invalid");
}
function identifier(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value<=0 || value>2147483647) invalid("请核对报价行和仓库");
  return value;
}

export function parseQuoteReservation(value: unknown): Plan {
  const plan = plainObject(value,"预占分配");
  assertOnlyKeys(plan,["lines","allowPartial","businessFields"]);
  if (plan.allowPartial !== undefined && typeof plan.allowPartial !== "boolean") invalid("请确认是否接受部分预占");
  if (!Array.isArray(plan.lines) || !plan.lines.length || plan.lines.length>200) invalid("请选择 1 至 200 条现货分配");
  const seen = new Set<string>();
  const lines = plan.lines.map(entry=>{
    const item = plainObject(entry);
    assertOnlyKeys(item,["quotationLineId","warehouseId","batchNumber","quantity"]);
    const quotationLineId = identifier(item.quotationLineId), warehouseId = identifier(item.warehouseId);
    if (typeof item.batchNumber !== "string" || item.batchNumber.length>100 || item.batchNumber.trim()!==item.batchNumber)
      invalid("请明确选择预占批次，普通仓的批次应为空");
    const batchNumber = item.batchNumber;
    const key = JSON.stringify([quotationLineId,warehouseId,batchNumber]);
    if (seen.has(key)) invalid("同一报价行同一仓批不能重复分配");
    seen.add(key);
    return { quotationLineId, warehouseId, batchNumber, quantity: reservationQuantity(item.quantity) };
  });
  return {lines,allowPartial:plan.allowPartial===true,businessFields:jsonRecord(plan.businessFields,"预占字段")};
}

export async function lockQuoteReservation(tx: Db,companyId: number,actorId: number) {
  // Every inventory writer takes this lock before the settlement/source locks.
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
  const member = await creditMember(tx,companyId,actorId,true);
  const needed = ["quotations.read","orders.read","orders.write","inventory.read","inventory.write","inventory.approve"] as const;
  if (!member || needed.some(permission=>!member.permissions.includes(permission)))
    throw new AuthError("一起预占现货需要订单、报价及库存查看、写入和审核权限",403,"quotation_reservation_forbidden");
}

export async function reserveConvertedQuote(tx: Db,companyId: number,actor: Actor,quote: {
  id: number; quoteNumber: string; lines: QuoteItem[];
}, orderId: number,quoteRequest: string,plan: Plan) {
  const rows = await tx.prepare("SELECT id,line_number FROM order_items WHERE company_id=? AND order_id=? ORDER BY line_number")
    .bind(companyId,orderId).all<{id:number;line_number:number}>();
  const items = new Map(rows.results.map(r=>[r.line_number,r.id]));
  const available = new Map(quote.lines.map(line=>[line.id,{itemId:items.get(line.lineNumber),left:reservationUnits(line.quantity)}]));
  type Group = {warehouseId:number;lines:{orderItemId:number;quantity:string;batchNumber:string}[]};
  const groups: Group[] = [];
  for (const pick of plan.lines) {
    const line = available.get(pick.quotationLineId);
    if (!line?.itemId) invalid("预占行不属于当前报价版本，请刷新后重选");
    line.left -= reservationUnits(pick.quantity);
    if (line.left<BigInt(0)) invalid("合计预占不能超过原报价行数量");
    // Existing reservation documents support one warehouse and one batch per source line.
    let group = groups.find(g=>g.warehouseId===pick.warehouseId && g.lines.length<100 && !g.lines.some(l=>l.orderItemId===line.itemId));
    if (!group) { group = {warehouseId:pick.warehouseId,lines:[]}; groups.push(group); }
    group.lines.push({orderItemId:line.itemId,quantity:pick.quantity,batchNumber:pick.batchNumber});
  }
  const partial = [...available.values()].some(line=>line.left>BigInt(0));
  if (partial && !plan.allowPartial) invalid("部分商品尚未锁货，请补充分配或确认接受部分预占");
  let revision = 1;
  const reservationIds: number[] = [];
  for (const [index,group] of groups.entries()) {
    const requestId = "qt_reserve_"+purchaseRequestFingerprint({quoteRequest,orderId,index});
    const result = await mutateWithFields(tx,companyId,"reservation",{
      ...group,companyId,action:"reserve_stock",requestId,id:orderId,revision,
      reason:"报价转单预占 "+quote.quoteNumber,businessFields:plan.businessFields,
    },"reservations",(db,input)=>mutateSalesFulfillment(db,companyId,actor,input)) as {
      order?: {revision:number}; reservations?: {id:number}[]; replayed?:boolean;
    };
    if (result.replayed || result.order?.revision!==revision+1 || result.reservations?.length!==group.lines.length)
      throw new AuthError("预占结果不完整，转单已回滚，请刷新核对",409,"quotation_reservation_conflict");
    revision = result.order.revision;
    reservationIds.push(...result.reservations.map(item=>item.id));
  }
  return {orderId,revision,reservationIds,partial};
}
