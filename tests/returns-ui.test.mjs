import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../app/components/ReturnsPage.tsx", import.meta.url), "utf8");

test("returns post only original source quantities and explicit approval permissions", () => {
  assert.match(source, /permissions\.includes\("records\.correct"\) && permissions\.includes\("inventory\.approve"\) && permissions\.includes\("inventory\.write"\)/);
  assert.match(source, /action: "post", sourceType: source\.sourceType, sourceId: source\.id/);
  assert.match(source, /lines\.push\(\{ sourceLineId: line\.id, quantity \}\)/);
  assert.match(source, /input readOnly value=\{source\.warehouseName\}/);
  assert.doesNotMatch(source, /setWarehouseId|setBatchNumber/);
});

test("returns validate remaining quantity, date, reason and row count", () => {
  assert.match(source, /scaled\(quantity\) > scaled\(line\.remainingQuantity\)/);
  assert.match(source, /businessDate < source\.businessDate/);
  assert.match(source, /reason\.trim\(\)\.length < 4/);
  assert.match(source, /!lines\.length \|\| lines\.length > 100/);
  assert.match(source, /if \(!confirmed\)/);
});

test("inventory returns never claim financial settlement or permit duplicate fulfillment", () => {
  assert.match(source, /value === "pending_financial_processing"/);
  assert.match(source, /不得据此认定已退款、已抵减应收应付或已结清/);
  assert.match(source, /信用额度不等于实际退款/);
  assert.match(source, /退货不自动恢复原订单可发货或可收货数量/);
  assert.match(source, /不等于已确认的会计损益/);
  assert.doesNotMatch(source, /method: "DELETE"/);
});

test("return retries are idempotent and validation remains inside the dialog", () => {
  assert.match(source, /<ReturnsWorkspace key=\{props\.companyId\}/);
  assert.match(source, /requestIdentity\.current\?\.signature !== signature/);
  assert.match(source, /JSON\.stringify\(\{ \.\.\.pending\.payload, requestId: pending\.key \}\)/);
  assert.match(source, /if \(busyRef\.current \|\| committed\.current/);
  assert.match(source, /requestIdentity\.current\?\.uncertain/);
  const modal = source.slice(source.indexOf("{mode && <Modal"));
  assert.match(modal, /modalError && <div className=\{styles\.error\} role="alert"/);
  assert.match(source, /aria-label="跳转页码"/);
});

test("return finance summary distinguishes source credit from related bill refund dues", () => {
  assert.match(source, /financial\?: ReturnFinancial \| null/);
  for (const field of ["creditNumber", "appliedAmount", "unallocatedAmount", "refundDueAmount"]) assert.ok(source.includes(`detail.financial.${field}`));
  assert.match(source, /关联账单合计待退款/);
  assert.match(source, /不是此退货单独可退的额度/);
  assert.match(source, /此信用记录不是红字发票/);
});
