import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, after } from "node:test";
const { updateCustomerFields } = await import("../lib/customer-custom-values.ts");
const { createCustomerRecord } = await import("../lib/customer-create-service.ts");
const { protectJsonRecord, jsonRecordForResponse } = await import("../lib/enterprise-api-security.ts");

process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
after(() => { delete process.env.DATA_ENCRYPTION_KEY; });

function fixture() {
  const calls = [];
  const db = {
    prepare(sql) {
      return { bind(...params) {
        calls.push({sql,params});
        return {
          async first() {
            if (sql.includes("next_code FROM customers")) return {next_code:10042};
            if (sql.includes("INSERT INTO customer_groups")) return {id:21,name:"模拟公司"};
            if (sql.includes("INSERT INTO customers")) return {id:42};
            if (sql.startsWith("SELECT id,name,status FROM customer_groups")) return {id:21,name:"模拟公司",status:"active"};
            return null;
          },
          async all() {
            assert.match(sql, /custom_field_definitions.*company_id=\? AND entity_type=\?.*status='active'.*FOR SHARE/s);
            assert.equal(params[0], 7);
            return {results:[{field_key:params[1]+"_note", label:"说明", data_type:"text", required:1}]};
          },
          async run() {},
        };
      }};
    },
    async transaction(cb) { return cb(db); },
    async batch() {},
  };
  return { db, calls };
}

test("customer creation uses separate encrypted fields for group and purchasing entity", async () => {
  const {db,calls} = fixture();
  const who = {id:1,displayName:"演示"};
  const fields = {companyId:7, name:"模拟公司", groupCustomValues:{customer_group_note:"集团备注"},customValues:{customer_note:"单独备注"}};
  const response = await createCustomerRecord(db,who,fields);
  assert.equal(response.status,201);
  const group = calls.find(c=>c.sql.includes("INSERT INTO customer_groups"));
  const entity = calls.find(c=>c.sql.includes("INSERT INTO customers"));
  assert.deepEqual(await jsonRecordForResponse(group.params.at(-1)), fields.groupCustomValues);
  assert.deepEqual(await jsonRecordForResponse(entity.params.at(-1)), fields.customValues);
  assert.doesNotMatch(JSON.stringify(calls),/集团备注|单独备注/);
  await assert.rejects(createCustomerRecord(db,who,{...fields,groupCustomValues:{}}),/不能为空/);
  await assert.rejects(createCustomerRecord(db,who,{...fields,customValues:{}}),/不能为空/);
  const child = fixture();
  assert.equal((await createCustomerRecord(child.db,who,{...fields,customerGroupId:21,groupCustomValues:undefined})).status,201);
  assert.ok(!child.calls.some(c=>c.sql.includes("INSERT INTO customer_groups")));
});

for (const entity of ["customer_group","customer","customer_org_unit"]) {
  test(entity+" supports a standalone change, retaining archived fields without leaking values in audit", async () => {
    const {db} = fixture();
    const key = entity + "_note";
    const saved = await protectJsonRecord({ retired:12, [key]:"原说明" });
    const changed = [];
    const encoded = await updateCustomerFields(db,7,entity,saved,{[key]:"新说明"}, changed);
    assert.doesNotMatch(encoded,/新说明/);
    assert.deepEqual(changed, ["customValues"]);
    assert.deepEqual(await jsonRecordForResponse(encoded), {retired:12,[key]:"新说明"});
    await assert.rejects(updateCustomerFields(db,7,entity,saved,{[key]:"原说明"},[]),/没有发生变化/);
    await assert.rejects(updateCustomerFields(db,7,entity,saved,{[key]:null},[]),/不能为空/);
    await assert.rejects(updateCustomerFields(db,7,entity,saved,{retired:55},[]),/未定义|已归档/);
  });
}
