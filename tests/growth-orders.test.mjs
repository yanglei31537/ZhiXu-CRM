import assert from "node:assert/strict";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";
const { assessCredit,forecastOrder } = await import("../lib/order-check-model.ts");
const today = "2026-01-15";
const products = [{id:1,name:"测试商品",unit:"件"}];
const line = (quantity,patch={}) => ({productId:1,quantity,unit:"件",warehouseId:null,batch:"",...patch});
const lot = {productId:1,warehouseId:1,warehouse:"一仓",batch:"A",onHand:"9.000001",reserved:"3"};
const supply = {productId:1,warehouseId:1,warehouse:"一仓",remaining:"4",expected:"2026-01-17"};

test("repeated SKU consumes free stock then dated supply once, to six decimals", () => {
  const report = forecastOrder([line("5"),line("4"),line("2")],products,[lot],
    [supply,{...supply,remaining:"1",expected:"2026-01-16"}],today);
  assert.deepEqual(report.lines.map(l=>[l.available,l.shortage,l.ready]),[
    ["5","0",today],["1.000001","2.999999","2026-01-17"],["0","2","2026-01-17"],
  ]);
  assert.equal(report.lines[1].receipts[0].date,"2026-01-16");
  assert.equal(report.ready,"2026-01-17");
  assert.equal(lot.onHand,"9.000001");
});
test("warehouse, batch and unit restrictions never invent supply or a date", () => {
  const report = forecastOrder([line("2",{warehouseId:2}),line("3",{batch:"B"}),line("2",{unit:"箱"}),
    line("1",{productId:null}),line("8"),line("1")],products,[lot],
    [{...supply,expected:null},{...supply,expected:"2026-01-14"}],today);
  assert.ok(report.lines.every(l=>l.ready===null));
  assert.equal(report.lines[4].available,"6.000001");
  assert.equal(report.lines[4].unfilled,"1.999999");
  assert.equal(report.ready,null);
  assert.equal(forecastOrder([line("7",{batch:"A"})],products,[lot],[supply],today).ready,null);
});
test("policy defaults off, exact credit edge, overdue grace and zero limit", () => {
  const policy = {enabled:false,limit:"9007199254740993.03",revision:1,graceDays:3};
  const balances = {receivable:"9007199254740993.00",commitment:"0.02",overdue:"1.00",overdueDays:3,legacyPartial:0};
  assert.equal(assessCredit(policy,balances,"1.00").blocked,false);
  const enabled = {...policy,enabled:true};
  assert.equal(assessCredit(enabled,balances,"0.01").blocked,false);
  assert.equal(assessCredit(enabled,balances,"0.02").remaining,"-0.01");
  assert.ok(assessCredit({...enabled,limit:"0.00"},balances,"0.01").overLimit);
  assert.ok(assessCredit({...enabled,limit:null},{...balances,overdueDays:4},"0.01").pastDue);
  assert.equal(assessCredit({...enabled,limit:null,graceDays:null},balances,"1000.00").blocked,false);
});
