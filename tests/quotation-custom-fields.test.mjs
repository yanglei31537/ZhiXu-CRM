import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { getQuotation, getQuotations, mutateQuotation } = await import("../lib/quotation-service.ts");
const { businessToday } = await import("../lib/business-date.ts");

const actor = { id: 4, displayName: "测试", canApprove: false };
const companyId = 25;
const field = (entity_type, field_key, label, data_type, required = 0) => ({ entity_type, field_key, label, data_type, required, options_json: [], validation_json: {} });
const draft = () => ({
  companyId, action: "create", requestId: "test-quotation-0001", customerId: 8,
  quoteDate: businessToday(), validUntil: businessToday(), taxRate: "0.13",
  customValues: { material: "模拟内务信息", inspected: false },
  lines: [1,2].map(i => ({ productId: 9, unit: "件", quantity: "1", unitPrice: "11.30", customValues: { batch: "模拟批次"+i, extra: i } })),
});

// Test through the actual mutation and read services with a transaction-scoped in-memory executor.
function fixture() {
  const rows = { quote: null, lines: [], receipts: [], versions: [], audit: [], catalog: [
    field("quotation", "material", "材料", "text", 1),
    field("quotation", "inspected", "已验", "boolean", 1),
    field("quotation_item", "batch", "批次", "text", 1),
    field("quotation_item", "extra", "额外件数", "number"),
  ] };
  async function query(sql, args) {
    sql = sql.replace(/\s+/g," ");
    const done = (...result) => ({ rows: result, rowCount: result.length });
    if (sql.includes("FROM companies WHERE id=")) return done({id:companyId});
    if (sql.includes("FROM sales_quotation_requests")) return done(...rows.receipts.filter(r => r.request_id === args[1]));
    if (sql.includes("FROM sales_quotation_versions")) return done(...rows.versions);
    if (sql.includes("FROM custom_field_definitions")) {
      assert.equal(args[0],companyId);
      return done(...rows.catalog.filter(f => !sql.includes("status='active'") || !f.archived));
    }
    if (sql.startsWith("SELECT c.customer_group_id")) return done({customer_group_id:7});
    if (sql.startsWith("SELECT c.id,c.code,c.name")) return done();
    if (sql.includes("FROM products WHERE company_id=") && !sql.includes("FOR SHARE")) return done();
    if (sql.includes("FROM products WHERE company_id=")) return done({id:9, code:"Q", name:"件", specification:"", unit:"件"});
    if (sql.startsWith("INSERT INTO sales_quotations(")) {
      rows.quote = { id:17, company_id:companyId, quote_number:args[1], customer_group_id:7, customer_id:8, created_by_user_id:actor.id,
        quote_date:args[6], valid_until:args[7], tax_rate:args[8], notes:args[9], revision:1, status:"draft", custom_values_json:JSON.parse(args[11]) };
      return done({id:17});
    }
    if (sql.startsWith("INSERT INTO sales_quotation_lines(")) {
      rows.lines.push({id:100*rows.quote.revision+args[2], line_number:args[2], product_id:args[3], unit:args[7], quantity:args[8], custom_values_json:JSON.parse(args[15])});
      return done();
    }
    if (sql.startsWith("SELECT COUNT(*)::integer AS total FROM sales_quotations")) return done({total:1});
    if (sql.startsWith("SELECT q.*") || sql.startsWith("SELECT *,tax_rate::text")) return done(rows.quote);
    if (sql.startsWith("SELECT") && sql.includes("FROM sales_quotation_lines WHERE")) {
      assert.deepEqual(args,[companyId,17]);
      return done(...rows.lines);
    }
    if (sql.startsWith("DELETE FROM sales_quotation_lines")) { rows.lines=[]; return done(); }
    if (sql.startsWith("UPDATE sales_quotations SET customer_group_id=")) {
      rows.quote.revision++;
      rows.quote.custom_values_json=JSON.parse(args[8]);
      return done();
    }
    if (sql.startsWith("INSERT INTO sales_quotation_versions(")) {
      rows.versions.push({revision:args[2],snapshot_json:JSON.parse(args[5])});
      return done();
    }
    if (sql.startsWith("INSERT INTO sales_quotation_requests(")) {
      rows.receipts.push({request_id:args[1],request_hash:args[2],actor_user_id:args[3],response_json:JSON.parse(args[4])});
      return done();
    }
    if (sql.startsWith("INSERT INTO audit_logs")) { rows.audit.push(args); return done(); }
    throw Error("Unexpected quotation SQL "+sql.slice(0,100));
  }
  const db = new PostgresDatabase(null,{query},true);
  return {db,rows,save:body=>mutateQuotation(db,companyId,actor,body)};
}

test.before(()=>{process.env.DATA_ENCRYPTION_KEY=randomBytes(32).toString("hex");});

test("new quote and line fields survive save, reload, replay, reordering and archived definitions", async () => {
  const {db,rows,save} = fixture();
  const payload = draft(), first = await save(payload), repeat = await save(payload);
  assert.equal(repeat.replayed,true);
  assert.deepEqual(repeat.quotation,first.quotation);
  assert.equal(rows.versions.length,1);
  assert.deepEqual(first.quotation.customValues,payload.customValues);
  assert.deepEqual(first.quotation.lines[0].customValues,payload.lines[0].customValues);
  assert.doesNotMatch(JSON.stringify([rows.quote,rows.lines,rows.receipts,rows.versions,rows.audit]),/模拟内务信息|模拟批次/);
  const list = await getQuotations(db,companyId,new URLSearchParams());
  assert.deepEqual(list.quotations[0].customValues,payload.customValues);
  rows.catalog[0].label="材质";
  rows.catalog[1].archived=true;
  rows.catalog[2].archived=true;
  const edit = {...payload,action:"edit",requestId:"test-quotation-0002",reason:"模拟编辑",id:17,revision:1,customValues:{material:"塑料"},
    lines:payload.lines.map((l,i)=>({...l,id:101+i,customValues:{extra:9}})).reverse()};
  await save(edit);
  const detail = await getQuotation(db,companyId,17,true);
  assert.deepEqual(detail.customValues,{material:"塑料",inspected:false});
  assert.deepEqual(detail.lines.map(l=>l.customValues.batch),["模拟批次2","模拟批次1"]);
  assert.equal(detail.versions[0].snapshot.customLabels.material,"材料");
  assert.equal(detail.versions[0].snapshot.lines[0].customValues.batch,"模拟批次1");
  assert.equal(detail.customLabels.material,"材质");
  assert.doesNotMatch(JSON.stringify(rows),/模拟内务信息|模拟批次|塑料/);
});

test("missing required, unknown, misplaced, duplicate and cross-quote fields are rejected before rewriting", async () => {
  const {save,rows} = fixture();
  await assert.rejects(save({...draft(), customValues:{}}), /材料/);
  await assert.rejects(save({...draft(), customValues:{...draft().customValues, batch:"错误层级"}}), /未定义/);
  const payload = draft();
  payload.lines[1].customValues={};
  await assert.rejects(save(payload), /第 2 行.*批次/);
  payload.lines[1].customValues={batch:"模拟批次2",extra:"非数字"};
  await assert.rejects(save(payload), /第 2 行.*额外件数/);
  assert.equal(rows.quote,null);
  await save(draft());
  const edit = {...draft(),action:"edit",requestId:"test-quotation-0002",reason:"模拟编辑",id:17,revision:1};
  for (const id of [101,9999]) {
    edit.lines[0].id=101;edit.lines[1].id=id;
    await assert.rejects(save(edit), /不属于该报价或已重复使用/);
  }
  assert.equal(rows.lines.length,2);
  assert.equal(rows.versions.length,1);
});
