import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { moduleCatalog, writableModuleCatalog, prepareModuleEntry, postModuleEntry, queryModuleSummary, canReadModuleHistory } =
  await import("../lib/ai-module-tools.ts");

const definition = {
  name: "质检费用", description: "不能传给模型的内部说明", group: "production", access: "team", mode: "payable",
  fields: [
    {key:"qty",label:"数量",type:"number",required:true},
    {key:"price",label:"单价",type:"number",required:true},
    {key:"done",label:"已检",type:"boolean",required:true},
    {key:"grade",label:"级别",type:"select",required:false,options:["内部一档","内部二档"]},
  ],
  calculation: {op:"multiply",left:"qty",right:"price"},
};
const item = {id: 8, revision: 3, status:"active", definition};
const actor = {id:11, displayName:"经办员工"};
const request = {
  capability:"modules.add", moduleId:8, businessDate:"2024-02-29", dueDate:"2024-03-31",
  partyName:"往来单位", values:{qty:"2.5",price:"1.002",done:false},
};
const read = ["company.read","inventory.read","products.read"];
const write = [...read, "inventory.write"];
function scope(permissions = write) {
  const checks = [];
  return {companyId:17, userId:actor.id, permissions, checks,
    authorize:async p => { assert.ok(permissions.includes(p)); checks.push(p); }};
}

function mock(modules = [item], summary = []) {
  const calls = [];
  let saved;
  const pool = {
    connect:async () => pool, release:() => {},
    query:async (sql, args = []) => {
      calls.push({sql,args});
      let rows;
      if (/^(SET |BEGIN|COMMIT|ROLLBACK)/.test(sql)) rows = [];
      else if (sql.includes("FROM custom_modules ")) {
        assert.match(sql,/WHERE company_id=\$1/);
        assert.equal(args[0],17);
        if (args.length > 1) assert.match(sql,/AND id=\$2/);
        rows = modules.filter(m => args.length === 1 || args[1] === m.id);
      } else if (sql.includes("INSERT INTO custom_module_records")) {
        assert.match(sql,/ON CONFLICT\(company_id,module_id,request_id\) DO NOTHING/);
        rows = saved ? [] : [{id:21}];
        saved ??= {id:21,values_json:args[4]};
      } else if (sql.includes("SELECT id,values_json")) {
        assert.match(sql,/AND created_by_user_id=/);
        rows = saved ? [saved] : [];
      } else if (sql.includes("INSERT INTO audit_logs")) rows = [];
      else if (sql.includes("FROM custom_module_records")) {
        assert.match(sql,/status IN \('recorded','posted'\)/);
        assert.doesNotMatch(sql,/values_json|party_name/);
        assert.deepEqual(args,[17,8,"2024-02-01","2024-02-29"]);
        rows = summary;
      } else assert.fail("Unexpected statement " + sql);
      return {rows,rowCount:rows.length};
    },
  };
  return {db:new PostgresDatabase(pool), calls};
}

test("dynamic catalogs exclude protected, archived, and unauthorized schemas, and bound model metadata", async () => {
  const hidden = {...item,id:9,definition:{...definition,fields:[{key:"token",label:"授权码"}]}};
  const manager = {...item,id:10,definition:{...definition,access:"managers"}};
  const {db,calls} = mock([item,hidden,manager,{...item,id:11,status:"archived"}]);
  assert.equal(await moduleCatalog(db,17,[]),"[]");
  assert.equal(calls.length,0);
  assert.equal(await moduleCatalog(db,17,["company.read","inventory.read"]),"[]");
  const text = await moduleCatalog(db,17,read);
  assert.doesNotMatch(text,/内部|授权码|description|options|calculation/);
  assert.deepEqual(JSON.parse(text).map(m => [m.moduleId,m.canWrite]),[[8,false]]);
  assert.deepEqual(await writableModuleCatalog(db,17,read),[]);
  const paste = await writableModuleCatalog(db,17,["company.read","custom_fields.manage"]);
  assert.deepEqual(paste.map(m => m.moduleId),[8,10]);
  assert.deepEqual(paste[0].fields[3].options,definition.fields[3].options);
  assert.ok(calls.every(c => c.sql.includes("FROM custom_modules ")));
  await assert.rejects(prepareModuleEntry(db,scope(),{...request,moduleId:9}),{status:403});
  const many = mock(Array.from({length:100}, (_, i) => ({...item,id:i+1})));
  const bounded = await moduleCatalog(many.db,17,write);
  assert.ok(bounded.length <= 12000 && JSON.parse(bounded).length <= 20);
});

test("preview validates the active schema, exact amount and date, and cannot contain a model-supplied approval", async () => {
  const {db,calls} = mock(), current = scope();
  const draft = await prepareModuleEntry(db,current,request);
  assert.equal(draft.label,"新增质检费用");
  assert.match(draft.summary,/数量.*已检 否.*应付 2\.51.*待审核/);
  assert.equal(draft.data.revision,3);
  assert.deepEqual(draft.required,write);
  assert.deepEqual(current.checks,write);
  for (const change of [
    {revision:2}, {moduleId:true}, {capability:"modules.approve"}, {status:"posted"}, {companyId:18},
    {values:{...request.values,extra:"1"}}, {values:{...request.values,grade:"未知"}}, {values:{qty:"1"}},
    {businessDate:"2024-02-31"}, {dueDate:"2024-02-28"}, {partyName:""}, {businessDate:"9999-01-01"},
  ]) await assert.rejects(prepareModuleEntry(db,scope(),{...request,...change}));
  assert.ok(calls.every(c => !/INSERT|UPDATE/.test(c.sql)));
});

test("post rechecks company, role, actor, activation and revision under lock", async () => {
  const modules = [item];
  const {db,calls} = mock(modules);
  const {data} = await prepareModuleEntry(db,scope(),request);
  const post = (s, user = actor) => postModuleEntry(db,s,user,data,randomUUID());
  await assert.rejects(post(scope(read)),{status:403});
  await assert.rejects(post(scope([])),{status:403});
  await assert.rejects(post(scope(),{...actor,id:99}),{status:403});
  await assert.rejects(post({...scope(), authorize: async p => {if (p === "inventory.write") throw new Error("权限已撤销");}}),/权限已撤销/);
  modules[0] = {...item,revision:4};
  await assert.rejects(post(scope()),{status:409});
  modules[0] = {...item,status:"archived"};
  await assert.rejects(post(scope(["company.read","custom_fields.manage"])),{status:403});
  assert.ok(calls.some(c => c.sql.includes("FOR UPDATE")));
  assert.ok(calls.every(c => !/INSERT/.test(c.sql)));
});

test("financial entries stay pending with encrypted fields, one employee audit and no duplicate on retry", async t => {
  const savedKey = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = randomUUID();
  t.after(() => {
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
  });
  const {db,calls} = mock(), id = randomUUID(), current = scope([...write,"payments.write","finance.read"]);
  const {data} = await prepareModuleEntry(db,current,request);
  assert.match(await postModuleEntry(db,current,actor,data,id),/CM-8-21 待审核，未入账/);
  assert.match(await postModuleEntry(db,current,actor,data,id),/未重复写入/);
  await assert.rejects(postModuleEntry(db,current,actor,{...data,values:{...data.values,qty:"4"}},id),{status:409});
  const {args} = calls.find(c => c.sql.includes("INSERT INTO custom_module_records"));
  assert.deepEqual(args.slice(0,3),[17,8,3]);
  const envelope = JSON.parse(args[4]);
  assert.deepEqual(Object.keys(envelope),["__zhixuProtectedV1"]);
  assert.match(envelope.__zhixuProtectedV1,/^v1:/);
  assert.deepEqual(args.slice(5),[id,"payable","2024-02-29","2024-03-31","往来单位","2.51","pending",11]);
  const audits = calls.filter(c => c.sql.includes("INSERT INTO audit_logs"));
  assert.equal(audits.length,1);
  assert.deepEqual(audits[0].args.slice(0,6),[17,11,"经办员工","create","custom_module_record","21"]);
  assert.deepEqual(JSON.parse(audits[0].args[6]),{moduleId:8,revision:3,mode:"payable",source:"ai_assistant",requestId:id});
});

test("simple records use the same posting path without posting an amount or inventing a counterparty", async () => {
  const record = {...item,definition:{...definition,mode:"record",fields:[{key:"note",label:"备注",type:"text",required:false}]}};
  const {db,calls} = mock([record]);
  const raw = {capability:"modules.add",moduleId:8,businessDate:"2024-02-29",values:{}};
  await assert.rejects(prepareModuleEntry(db,scope(),{...raw,partyName:"误填"}),/仅应收/);
  const {data} = await prepareModuleEntry(db,scope(),raw);
  assert.match(await postModuleEntry(db,scope(),actor,data,randomUUID()),/CM-8-21 已登记/);
  const {args} = calls.find(c => c.sql.includes("INSERT INTO custom_module_records"));
  assert.deepEqual(args.slice(6),["record","2024-02-29",null,"",null,"recorded",11]);
});

test("summary separates revisions, excludes pending and void, and history fails closed after a design change", async () => {
  const modules = [item];
  const {db} = mock(modules, [
    {moduleId:8,revision:3,mode:"payable",count:2,amount:"98765432109876.9800"},
    {moduleId:8,revision:1,mode:"record",count:1,amount:"0"},
  ]);
  const spec = {dataset:"modules",moduleId:8,from:"2024-02-01",to:"2024-02-29"};
  const current = scope(read);
  const {card,required} = await queryModuleSummary(db,current,spec);
  assert.deepEqual(required,read);
  assert.deepEqual(card.rows.map(row => row.sum_amount),["98765432109876.9800",""]);
  assert.deepEqual(card.moduleRef,{moduleId:8,revision:3});
  await assert.rejects(queryModuleSummary(db,current,{...spec,to:"2024-01-31"}));
  await assert.rejects(queryModuleSummary(db,current,{...spec,sql:"SELECT *"}));
  assert.ok(await canReadModuleHistory(db,current,[card.moduleRef]));
  assert.equal(await canReadModuleHistory(db,scope(["company.read"]),[card.moduleRef]),false);
  modules[0] = {...item,revision:4};
  assert.equal(await canReadModuleHistory(db,current,[card.moduleRef]),false);
  modules[0] = {...item,definition:{...definition,access:"managers"}};
  assert.equal(await canReadModuleHistory(db,current,[card.moduleRef]),false);
  const manager = scope(["company.read","custom_fields.manage"]);
  assert.deepEqual((await queryModuleSummary(db,manager,spec)).required,manager.permissions);
});
