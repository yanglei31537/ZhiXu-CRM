import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { prepareProductEntry, postProductEntry } = await import("../lib/ai-product-tools.ts");
const { normalizedCode, normalizedProductCode, updateMasterRecord } = await import("../lib/product-mutations.ts");

const actor = {id: 19, displayName: "测试员工"};
const permissions = ["company.read", "products.read", "products.write"];
const create = {capability: "products.create", code: "p-02", fields: {name: "新商品", unit: "件"}};
const update = {capability: "products.update", code: "P_01", fields: {name: "新名称", unit: "件", taxRate: 0.09}, reason: "核对商品资料"};

function harness() {
  const calls = [], grants = [];
  const scope = {companyId: 7, userId: actor.id, permissions: [...permissions], authorize: async p => { grants.push(p); }};
  const state = {row: {id: 83, code: "P_01", status: "active", revision: 3, name: "旧名称", unit: "件", tax_rate: "0.130000"},
    used: false, duplicate: false, required: false};
  const db = new PostgresDatabase({async query(source, values) {
    const sql = source.replace(/\s+/g, " ");
    calls.push({sql, values});
    if (sql.startsWith("SELECT id FROM products")) return {rows: state.duplicate ? [{id: 5}] : []};
    if (sql.includes("FROM custom_field_definitions")) return {rows: state.required ? [{id: 5, field_key: "color", required: 1, label: "颜色"}] : []};
    if (sql.startsWith("SELECT id,revision")) {
      assert.match(sql, /FROM products WHERE company_id=\$1 AND code=\$2 AND status='active'/);
      return {rows: values[0] === 7 && values[1] === state.row.code ? [state.row] : []};
    }
    if (sql.startsWith("SELECT 1 AS used")) return {rows: state.used ? [{used: 1}] : []};
    if (sql.startsWith("SELECT id FROM companies")) return {rows: [{id: 7}]};
    if (sql.startsWith("SELECT * FROM products")) {
      assert.match(sql, /WHERE id=\$1 AND company_id=\$2 FOR UPDATE/);
      assert.deepEqual(values, [83, 7]);
      return {rows: [state.row]};
    }
    if (sql.startsWith("INSERT INTO products")) return {rows: [{id: 84, revision: 1}]};
    if (sql.startsWith("UPDATE products")) return {rows: [{revision: 4}]};
    if (sql.startsWith("INSERT INTO audit_logs")) return {rows: []};
    throw Error("Unexpected SQL " + sql);
  }});
  const prepare = raw => prepareProductEntry(db, scope, raw);
  const post = (data, user = actor) => postProductEntry(db, scope, user, data, "request-1");
  const writes = () => calls.filter(c => /^(INSERT|UPDATE|DELETE)/.test(c.sql));
  return {db, calls, grants, state, scope, prepare, post, writes};
}

test("preview resolves an exact company code, excludes unchanged fields and commits an audited revision", async () => {
  const h = harness();
  const {data, required, summary} = await h.prepare(update);
  assert.deepEqual(required, permissions);
  assert.deepEqual(data.fields, {name: "新名称", taxRate: 0.09});
  assert.match(summary, /名称 "旧名称" → "新名称".*税率 13% → 9%.*核对商品资料/);
  assert.deepEqual(h.writes(), []);
  assert.match(await h.post(data), /P_01.*名称、税率/);
  assert.deepEqual(h.grants, [...permissions, ...permissions]);
  const [change, audit] = h.writes();
  assert.match(change.sql, /^UPDATE products SET name=\$1,tax_rate=\$2,revision=revision\+1,.*WHERE id=\$3 AND company_id=\$4 AND revision=\$5/);
  assert.deepEqual(change.values, ["新名称", 0.09, 83, 7, 3]);
  assert.deepEqual(audit.values.slice(0, 6), [7, actor.id, actor.displayName, "update", "product", "83"]);
  const detail = JSON.parse(audit.values.at(-1));
  assert.equal(detail.requestId, "request-1");
  assert.equal(detail.reason, update.reason);
  assert.equal(detail.previousRevision, 3);
  assert.equal(detail.nextRevision, 4);
  assert.deepEqual(detail.changedFields, ["name", "tax_rate"]);
});

test("creation shows and persists the manual tax default, logs employee and request, and respects required custom fields", async () => {
  const h = harness();
  const {data, summary} = await h.prepare(create);
  assert.match(summary, /税率 13%（默认）/);
  assert.equal(data.code, "P-02");
  assert.deepEqual(h.writes(), []);
  h.state.required = true;
  await assert.rejects(h.post(data), {code: "required_custom_field_missing"});
  await assert.rejects(h.prepare(create), {code: "required_custom_field_missing"});
  assert.deepEqual(h.writes(), []);
  h.state.required = false;
  assert.match(await h.post(data), /P-02.*名称、单位、税率/);
  const [insert, audit] = h.writes();
  assert.deepEqual(insert.values, [7, null, null, null, "P-02", "新商品", null, null, null, "件", 0.13, "active", "{}"]);
  assert.deepEqual(audit.values.slice(0, 5), [7, actor.id, actor.displayName, "product", "84"]);
  assert.equal(JSON.parse(audit.values.at(-1)).requestId, "request-1");
  h.state.duplicate = true;
  await assert.rejects(h.prepare(create), {code: "duplicate_product_code"});
});

test("both phases reject elevated fields, forged targeting and unsafe values", async () => {
  const h = harness();
  const {data} = await h.prepare(update);
  for (const key of ["code", "categoryId", "brandId", "supplierId", "primarySupplierId", "customValues", "externalCodes", "status", "companyId", "revision"]) {
    const fields = {name: "改名", [key]: 9};
    await assert.rejects(h.prepare({...update, fields}), {code: "unexpected_fields"});
    await assert.rejects(h.post({...data, fields}), {code: "unexpected_fields"});
  }
  for (const raw of [
    {...create, fields: {}}, {...update, reason: " "}, {...update, id: 3}, {...update, revision: 3},
    {...update, companyId: 2}, {...update, code: "%"}, {...update, fields: {name: "旧名称", taxRate: 0.13}},
    ...[13, -1, 0.1212123, null, true, "0.13"].map(taxRate => ({...update, fields: {taxRate}})),
  ]) await assert.rejects(h.prepare(raw));
  await assert.rejects(h.post({...data, revision: undefined}), {code: "invalid_identifier"});
  assert.deepEqual(h.writes(), []);
});

test("confirmation rechecks actor and grants, company record version, exact code and active status", async () => {
  for (const p of permissions) {
    const h = harness();
    const {data} = await h.prepare(update);
    await assert.rejects(h.post(data, {...actor, id: 20}), {status: 403});
    h.scope.permissions = permissions.filter(key => key !== p);
    await assert.rejects(h.prepare(create), {status: 403});
    await assert.rejects(h.post(data), {status: 403});
    assert.deepEqual(h.writes(), []);
  }
  for (const changed of [{code: "P-02"}, {revision: 4}, {status: "archived"}]) {
    const h = harness();
    const {data} = await h.prepare(update);
    Object.assign(h.state.row, changed);
    await assert.rejects(h.post(data), {status: 409});
    assert.deepEqual(h.writes(), []);
  }
});

test("new references to the unit between preview and confirmation block the change", async () => {
  const h = harness();
  const raw = {...update, fields: {unit: "箱"}};
  const {data} = await h.prepare(raw);
  h.state.used = true;
  await assert.rejects(h.prepare(raw), {code: "product_unit_in_use"});
  await assert.rejects(h.post(data), {code: "product_unit_in_use"});
  assert.deepEqual(h.writes(), []);
});

test("mixed Chinese codes use the same canonical key in preview, duplicate checks, inserts and edits", async () => {
  const h = harness();
  const raw = {...create, code:"  零件a-001.细/红_b  "};
  const key = "零件A-001.细/红_B";
  const {data, label} = await h.prepare(raw);
  assert.equal(data.code, key);
  assert.ok(label.includes(key));
  assert.deepEqual(h.calls[0].values, [7, key]);
  await h.post(data);
  assert.equal(h.writes()[0].values[4], key);
  assert.equal(JSON.parse(h.writes()[1].values.at(-1)).code, key);
  h.state.duplicate = true;
  await assert.rejects(h.prepare({...create,code:key}), {code:"duplicate_product_code"});
  const edit = harness();
  await updateMasterRecord(edit.db, {
    companyId: 7, actor, entity: "product", id: 83, revision: 3, reason: "修正编码", payload: {code: raw.code},
  });
  assert.equal(edit.writes()[0].values[0], key);
  const current = harness();
  current.state.row.code = key;
  const action = await current.prepare({...update,code:key});
  await current.post(action.data);
  assert.equal(action.data.code,key);
});

test("product code validation preserves leading zeroes and rejects invisible characters, formulas and case folding collisions", async () => {
  assert.equal(normalizedProductCode("001.𠀀x/〇"), "001.𠀀X/〇");
  assert.equal(normalizedProductCode("中".repeat(100)), "中".repeat(100));
  assert.throws(() => normalizedProductCode("中".repeat(101)), {code:"invalid_text"});
  assert.throws(() => normalizedCode("中文", "供应商编码"), {code:"invalid_code"});
  const h = harness();
  for (const code of ["=1+1","+01","-01","@A1","中\t文","\n号","品\r","货\0号","货\u200b号","\uFEFF货","A\u202eB","A B","A%","Ａ１","ß"]) {
    assert.throws(() => normalizedProductCode(code), {code:"invalid_code"});
    await assert.rejects(h.prepare({...create,code}), {code:"invalid_code"});
    await assert.rejects(h.post({...create,code}), {code:"invalid_code"});
  }
  assert.deepEqual(h.calls,[]);
});
