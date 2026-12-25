import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

const { csvHeaders, csvPacketForm, splitLocalCsv } = await import("../lib/growth-migration-csv.ts");
const { readPackage, parsePackage, verifyCsvSegment, draftMapping, checkMapping, planBatches } = await import("../lib/growth-migration-input.ts");
const signal = new AbortController().signal;
const master = { entity: "product", identity: "商品编码", grossField: "" };
const order = { entity: "order_item", identity: "原单号", grossField: "含税金额" };
async function parse(form) {
  const file = form.get("file"), metadata = JSON.parse(form.get("segment"));
  const result = await parsePackage(await readPackage({name: file.name, bytes: Buffer.from(await file.arrayBuffer())}));
  verifyCsvSegment(metadata, result.manifest, result.data);
  return result;
}

test("large CSV preserves embedded newlines, UTF-8, escaping, source lines and template across pieces", async () => {
  const text = '\ufeff商品编码;商品名称;单位\r\nP1;"样""品\r\n第二行";件\r\n' + Array.from({ length: 12450 }, (_,i) => "P" + (i + 2) + ";本地样例;件").join("\r\n");
  const file = new File([text], "样例.csv");
  assert.deepEqual(await csvHeaders(file, signal), ["商品编码","商品名称","单位"]);
  const plan = await splitLocalCsv(file, master, signal);
  assert.equal(plan.total, 12451);
  const result = await parse(await csvPacketForm(plan, 0, "本地测试", "v1"));
  const { config } = draftMapping(result.manifest);
  const batches = planBatches(result.data, result.manifest, checkMapping(config, result.manifest));
  assert.equal(batches[0].records[0].values.商品名称, '样"品\n第二行');
  assert.equal(batches[0].records[1].row, 4);
  assert.equal(batches.length, 25);
  assert.equal(batches.at(-1).records.length, 451);
  const first = { ...config, rules: [config.rules[0]] };
  assert.ok(draftMapping(result.manifest, first).changes.every(c => !c.length));
});

test("unsorted source orders crossing 20,000-row packet and 2,000-row sheet boundaries stay complete", async () => {
  const rows = Array.from({ length: 20001 }, (_,i) => [i===20000 ? 0 : i, i, "13.01"].join(","));
  const file = new File([["原单号,行号,含税金额", ...rows].join("\n")], "明细.csv");
  const plan = await splitLocalCsv(file, order, signal);
  assert.deepEqual([plan.total,plan.groups,plan.gross], [20001,20000,"260213.01"]);
  assert.equal(plan.packets.length, 2);
  const result = await parse(await csvPacketForm(plan, 0, "本地测试", "v1"));
  assert.deepEqual(result.data[0].rows.slice(0,2).map(row => row.values.行号), ["0","20000"]);
  const remains = await parse(await csvPacketForm(plan, 1, "本地测试", "v1"));
  assert.equal(remains.data[0].rows[0].values.原单号, "19999");
  assert.throws(() => verifyCsvSegment({ ...remains.manifest.segment, gross: "0.00" }, remains.manifest, remains.data), /金额/);
});

test("large CSV rejects duplicate codes, malformed records, unsafe fields, missing keys and oversized groups", async () => {
  const file = body => new File([body], "large.csv");
  await assert.rejects(splitLocalCsv(file("商品编码,名称\nP,甲\np,乙"), master, signal), /重复/);
  await assert.rejects(splitLocalCsv(file('商品编码,名称\nP,"甲'), master, signal), /未闭合/);
  await assert.rejects(splitLocalCsv(file("商品编码,constructor\nP,x"), master, signal), /保留字段/);
  await assert.rejects(splitLocalCsv(file("原单号,含税金额\n,1"), order, signal), /编码/);
  await assert.rejects(splitLocalCsv(file("原单号,含税金额\n" + "a,1\n".repeat(5001)), order, signal), /5000/);
  await assert.rejects(splitLocalCsv(file("商品编码,名称\na,甲"), master, AbortSignal.abort()), /abort/i);
});

test("opt-in local PostgreSQL route registers 100k and 500k synthetic CSV rows as draft packages only", {
  skip: process.env.ZHIXU_TEST_LARGE_CSV !== "1", timeout: 240000,
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost","127.0.0.1"].includes(url.hostname) && /^\/(zx_migration2|test_repeat_migration)$/.test(url.pathname));
  assert.ok(process.env.STORAGE_DRIVER === "local" && process.env.LOCAL_STORAGE_PATH && process.env.MIGRATIONS_PATH && process.env.MIGRATION_TEST_PASSWORD);
  const runtime = await import("../db/runtime.ts"), db = await runtime.ensureDatabase();
  t.after(() => runtime.getPostgresPool().end());
  const login = await import("../app/api/auth/login/route.ts"), api = await import("../app/api/growth/migration/route.ts");
  const username = process.env.INITIAL_ADMIN_USERNAME, password = process.env.MIGRATION_TEST_PASSWORD, origin = "http://localhost";
  const auth = await login.POST(new Request(origin + "/api/auth/login", {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({username,password}),
  }));
  assert.equal(auth.status, 200);
  const { company_id } = await db.prepare("SELECT m.company_id FROM company_members m JOIN users u ON u.id=m.user_id WHERE u.username=? AND m.role='owner' LIMIT 1").bind(username).first();
  const headers = { origin, cookie: auth.headers.get("set-cookie").split(";")[0] };
  const endpoint = origin + "/api/growth/migration?companyId=" + company_id;
  const written = async () => (await db.prepare("SELECT count(*)::int AS n FROM products WHERE company_id=?").bind(company_id).first()).n;
  for (const size of [100000,500000]) {
    const before = await written(), provider = "csv-" + randomUUID().slice(0,12);
    const chunks = ["商品编码,商品名称,单位\r\n"];
    for (let start = 0; start < size; start += 1000) chunks.push(Array.from({length:1000},(_,n) => "P" + (start+n) + ",合成样例" + (start+n) + ",件\r\n").join(""));
    const file = new File(chunks, "合成商品.csv");
    const start = performance.now(), plan = await splitLocalCsv(file, master, signal);
    const splitMs = Math.round(performance.now()-start);
    let formMs = 0, registerMs = 0;
    assert.deepEqual([plan.total, plan.groups,plan.packets.length], [size,size,size/20000]);
    for (const [i] of plan.packets.entries()) {
      const packaging = performance.now(), form = await csvPacketForm(plan, i, provider, "v1");
      formMs += performance.now() - packaging;
      const registering = performance.now();
      const response = await api.POST(new Request(endpoint,{ method:"POST", headers, body:form }));
      registerMs += performance.now()-registering;
      const result = await response.json();
      assert.equal(response.status, 201, result.error || "register");
      if (i === 0) {
        const retry = await api.POST(new Request(endpoint,{ method:"POST", headers, body:form }));
        assert.deepEqual(await retry.json(), {id:result.id,existing:true});
        const detail = await (await api.GET(new Request(endpoint + "&id=" + result.id, {headers}))).json();
        assert.equal(detail.state, "mapping");
        assert.equal(detail.config.rules.length, 10);
        assert.equal(detail.config.rules[0].entity, "product");
      }
    }
    const summary = await db.prepare(`SELECT sum((manifest->>'count')::int)::int AS total, count(*)::int AS packets
      FROM migration_repeat_jobs WHERE company_id=? AND provider=? AND state='mapping'`).bind(company_id,provider).first();
    assert.deepEqual(summary, { total:size, packets:plan.packets.length });
    assert.equal(await written(), before);
    t.diagnostic(JSON.stringify({ size, bytes:file.size, splitMs, formMs:Math.round(formMs), registerMs:Math.round(registerMs), packets:summary.packets, draftRows:summary.total, businessRowsWritten:0 }));
  }
  // A separate tiny fixture exercises the approval boundary without treating
  // the large input timing as a business-write benchmark.
  const prefix = "CSV-" + randomUUID().slice(0, 12);
  const small = async suffix => {
    const file = new File(["商品编码,商品名称,单位\n" + prefix + suffix + ",合成示例,件"], "小样.csv");
    const plan = await splitLocalCsv(file, master, signal);
    const body = await csvPacketForm(plan, 0, prefix, "v1");
    const response = await api.POST(new Request(endpoint,{ method:"POST", headers, body }));
    assert.equal(response.status, 201);
    const {id} = await response.json();
    return (await api.GET(new Request(endpoint + "&id=" + id,{headers}))).json();
  };
  const sample = await small("-1");
  const change = async (action, expected, extra = {}) => {
    const response = await api.POST(new Request(endpoint, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({id:sample.id, revision:sample.revision, action, ...extra}),
    }));
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.state, expected);
    sample.revision = result.revision;
  };
  const before = await written();
  await change("confirm","validating",{ confirmed:true, config:sample.config, templateRevision:0 });
  await change("validate","review");
  await change("approve","approved",{ confirmed:true, reason:"单独小样已核对" });
  assert.equal(await written(),before);
  await change("commit","complete");
  assert.equal(await written(),before + 1);
  const next = await small("-2");
  assert.equal(next.previousRevision, 1);
  assert.ok(next.changes.every(c => c.length===0));
  t.diagnostic("Separate one-row CSV fixture: 1 product committed, next file reused template.");
});
