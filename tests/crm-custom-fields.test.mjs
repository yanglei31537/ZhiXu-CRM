import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { mutateCrm, getCrmDetail } = await import("../lib/crm-service.ts");

test.before(() => { process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); });
const actor = { id: 4, canCorrect: true, displayName: "模拟", canReadOrders: false };
const companyId = 25;

// Keep the database in memory, but use the real field validation, encryption and response projection.
function fixture(entity, table) {
  const state = { record: null, versions: [], receipts: [], audit: [], archived: false };
  async function query(sql, p) {
    sql = sql.replace(/\s+/g, " ");
    const rows = (...results) => ({ rows: results, rowCount: results.length });
    if (sql.includes("FROM companies WHERE id=")) return rows({id:companyId});
    if (sql.includes("FROM crm_mutation_requests")) return rows(...state.receipts.filter(r => r.request_id === p[1]));
    if (sql.includes("FROM company_members cm")) return rows({user_id:actor.id});
    if (sql.startsWith("SELECT id FROM customers")) return rows({id:8});
    if (sql.includes("FROM custom_field_definitions")) {
      assert.deepEqual(p, [companyId, entity]);
      if (state.archived && sql.includes("status='active'")) return rows();
      return rows({field_key:"sample", label:"示例字段", data_type:"text", required:1, options_json:[], validation_json:{}});
    }
    if (sql.startsWith("INSERT INTO " + table + " (")) {
      const columns = sql.match(/\(([^)]+)\) VALUES/)[1].split(",");
      state.record = { ...Object.fromEntries(columns.map((key,i) => [key,p[i]])), id:22, revision:1, status:"active" };
      state.record.custom_values_json = JSON.parse(state.record.custom_values_json);
      return rows(state.record);
    }
    if (sql.startsWith("SELECT *") && sql.includes("FROM " + table + " WHERE id=")) return rows(state.record);
    if (sql.startsWith("UPDATE " + table + " SET ")) {
      const columns = sql.match(/ SET (.+),revision=revision/)[1].split(",").map(f => f.split("=")[0]);
      state.record = { ...state.record, ...Object.fromEntries(columns.map((key,i) => [key,p[i]])), revision:state.record.revision+1 };
      state.record.custom_values_json = JSON.parse(state.record.custom_values_json);
      return rows(state.record);
    }
    if (sql.startsWith("INSERT INTO crm_record_versions")) {
      state.versions.unshift({revision:p[3],action:p[4],reason:p[5],snapshot_json:JSON.parse(p[6])});
      return rows();
    }
    if (sql.startsWith("INSERT INTO audit_logs")) { state.audit.push(p); return rows(); }
    if (sql.startsWith("SELECT r.*")) return sql.includes("FROM " + table + " r ") ? rows(state.record) : rows();
    if (sql.startsWith("SELECT v.revision")) return rows(...state.versions);
    if (sql.startsWith("INSERT INTO crm_mutation_requests")) {
      state.receipts.push({request_id:p[1], request_hash:p[2], actor_user_id:p[3], response_json:JSON.parse(p[8])});
      return rows();
    }
    throw Error("Unexpected SQL " + sql);
  }
  const db = new PostgresDatabase(null,{query},true);
  return { state, save:body=>mutateCrm(db,companyId,actor,body), read:()=>getCrmDetail(db,companyId,entity,22) };
}

for (const [entity,table,fields] of [
  ["contact","crm_contacts",{name:"模拟联系人"}],
  ["opportunity","crm_opportunities",{title:"模拟商机"}],
  ["activity","crm_activities",{subject:"模拟跟进"}],
]) test(entity + " validates fields, protects history and receipts, and retains archived values", async () => {
  const { state, save, read } = fixture(entity,table);
  const create = { companyId, entity, action:"create", requestId:"test-crm-create", customerId:8, ...fields };
  await assert.rejects(save(create), /示例字段/);
  await assert.rejects(save({...create,customValues:{sample:"测试",foreign:"错误字段"}}), /未定义/);
  assert.equal(state.record,null);
  const payload = {...create,customValues:{sample:"模拟私密数据一"}};
  const saved = await save(payload);
  assert.deepEqual(saved.record.customValues,payload.customValues);
  assert.deepEqual(saved.record.customLabels,{sample:"示例字段"});
  const retry = await save(payload);
  assert.equal(retry.replayed,true);
  assert.deepEqual(retry.record.customValues,payload.customValues);
  assert.equal(state.versions.length,1);
  const update = {companyId, entity, action:"update", requestId:"test-crm-update", reason:"更正资料", id:22, revision:1,
    customValues:{sample:"模拟私密数据二"}};
  await save(update);
  state.archived = true;
  await save({...update,customValues:{},revision:2,requestId:"test-crm-archived"});
  const detail = await read();
  assert.deepEqual(detail.record.customValues,update.customValues);
  assert.deepEqual(detail.versions[2].snapshot.customValues,payload.customValues);
  assert.equal("custom_values_json" in detail.versions[2].snapshot,false);
  assert.doesNotMatch(JSON.stringify(state), /模拟私密数据/);
  assert.equal(state.audit.length,3);
});
