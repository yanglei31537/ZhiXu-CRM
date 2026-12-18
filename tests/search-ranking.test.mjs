import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const { rankSearch, searchTerms, selectSearchResults } = await import("../lib/search-ranking.ts");
const binary = new URL("../native/bin/" + (process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data"), import.meta.url);

test("global search treats punctuation literally and caps generated predicates", () => {
  assert.deepEqual(searchTerms("华东   %_  华东\tA-33"), ["华东", "%_", "A-33"]);
  assert.deepEqual(searchTerms("一 二 三 四 五 六 七"), ["一 二 三 四 五 六 七"]);
});

const labels = [
  { kind: 3, fields: ["123-45", "", "华东", "采购"] },
  { kind: 2, fields: ["采购一部", "PD", "华东"] },
  { kind: 1, fields: ["华东 采购", "C-01"] },
  { kind: 0, fields: ["华东 采购（归属）", "G-01"] },
];

test("prioritizes direct phrases, then prefixes, keeping a result per authorized type", async () => {
  const { order } = await rankSearch(["华东", "采购"], labels, "js");
  assert.deepEqual(order, [2, 3, 1, 0]);
  const full = Array.from({length:30}, (_, i) => ({ kind: i < 6 ? 0 : i < 14 ? 1 : i < 22 ? 2 : 3 }));
  const selected = selectSearchResults(full, full.map((_,i)=>i));
  assert.equal(selected.length,20);
  assert.equal(selected.at(-1),22);
  assert.equal(new Set(selected.map(i=>full[i].kind)).size,4);
  assert.equal((await rankSearch(["华东"], labels, "auto")).engine, "js");
  assert.equal((await rankSearch(["华东", "采购"], labels, "auto")).engine, "js");
});

test("native global search and its in-process fallback agree", { skip: !existsSync(binary) }, async () => {
  for (const terms of [["华东","采购"],["%_", "A-33"],["C-01"],["采购","华东"],["🚩","💡"]]) {
    const rows = [...labels,...labels,...labels, {kind:3,fields:["a-33","%_","🚩💡"]}];
    const native = await rankSearch(terms, rows, "rust");
    assert.equal(native.engine,"rust");
    assert.deepEqual(native.order,(await rankSearch(terms,rows,"js")).order);
  }
  const large = Array.from({ length: 30 }, (_, i) => ({
    kind: i % 4, fields: [`华东 采购${i}`, `A-${i}`, "备".repeat(600), "注".repeat(600)],
  }));
  const ranked = await rankSearch(["华东", "采购"], large, "auto");
  assert.equal(ranked.engine, "rust");
  assert.deepEqual(ranked.order, (await rankSearch(["华东", "采购"], large, "js")).order);
});

// Opt in by setting VALIDATION_POSTGRES_BIN to a PostgreSQL bin folder. Never connect to an existing database.
const binaries = process.env.VALIDATION_POSTGRES_BIN;
test("global CRM search with real authorization and a temporary PostgreSQL database", { skip: !binaries }, async t => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  await mkdir(path.join(root, "work"), { recursive: true });
  const work = await realpath(path.join(root, "work"));
  assert.equal(work, path.join(await realpath(root), "work"));
  const temp = await mkdtemp(path.join(work, "search-test-"));
  const data = path.join(temp, "data");
  for (const key of Object.keys(process.env)) if (/^PG[A-Z_]+$/i.test(key)) delete process.env[key];
  const run = (program, args) => execFileSync(path.join(binaries, program + (process.platform === "win32" ? ".exe" : "")),
    // The PostgreSQL process can inherit pg_ctl's pipes on Windows and hold execFileSync open.
    args, { windowsHide: true, stdio: ["ignore", "ignore", "inherit"], timeout: 60000 });
  const port = await new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const selected = server.address().port;
      server.close(() => resolve(selected));
    });
  });
  const password = randomBytes(32).toString("hex");
  const pwfile = path.join(temp, "pw");
  let started = false, pool;
  t.after(async () => {
    await pool?.end();
    if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    assert.equal(path.dirname(await realpath(temp)), work);
    assert.match(path.basename(temp), /^search-test-[A-Za-z0-9]+$/);
    await rm(temp, { recursive: true, maxRetries: 3 });
  });
  await writeFile(pwfile, password, { mode: 0o600 });
  run("initdb", ["-D", data, "-U", "postgres", "-A", "scram-sha-256", "--pwfile", pwfile, "--encoding=UTF8", "--locale=C"]);
  await rm(pwfile);
  run("pg_ctl", ["-D", data, "-l", path.join(temp, "pg.log"), "-o", `-F -h 127.0.0.1 -p ${port}`, "-w", "start"]);
  started = true;
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`, APP_ENV: "development",
    DB_SSL_MODE: "disable", DEMO_MODE: "false", MIGRATIONS_PATH: path.join(root, "drizzle-postgres"),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString("hex"), INITIAL_ADMIN_USERNAME: "search_test",
    INITIAL_ADMIN_PASSWORD: `Aa!4-${randomBytes(24).toString("hex").match(/../g).join("-")}`,
  });
  const { getPostgresPool, ensureDatabase } = await import("../db/runtime.ts");
  pool = getPostgresPool();
  const isolated = (await pool.query("SELECT current_setting('data_directory') AS dir, current_setting('listen_addresses') AS host")).rows[0];
  assert.equal(await realpath(isolated.dir), await realpath(data));
  assert.equal(isolated.host, "127.0.0.1");
  const db = await ensureDatabase();
  const { createSession, getSessionCookieName } = await import("../lib/auth.ts");
  const search = await import("../app/api/search/route.ts");
  const idFor = async (sql, params = []) => (await pool.query(sql + " RETURNING id", params)).rows[0].id;
  const account = async (username, role, permission) => {
    const id = await idFor("INSERT INTO users(username,display_name,must_change_password) VALUES($1,$1,0)", [username]);
    const policy = permission ? { template:"custom",customRoleId:1,permissions:["company.read",permission] } : null;
    await pool.query("INSERT INTO company_members(company_id,user_id,role,access_policy) VALUES ($1,$2,$3,$4)", [companyId,id,role,policy]);
    const session = await createSession(db, new Request("http://127.0.0.1/"), id, false);
    return getSessionCookieName() + "=" + session.token;
  };
  const insertScope = async (name, tax, key, count) => {
    const company = await idFor("INSERT INTO companies(name,tax_number) VALUES($1,$2)",[name,tax]);
    const group = await idFor("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'GROUP',$2)",[company,name+"华东集团"]);
    const customer = await idFor("INSERT INTO customers(company_id,customer_group_id,code,name,contact_name,contact_phone) VALUES ($1,$2,'CK-01',$3,'联系人','13900000100')",[company,group,name+"华东采购主体%_"]);
    const unit = await idFor("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'TEAM',$4)",[company,group,customer,name+"华东项目部"]);
    await pool.query(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,org_unit_id,order_date,status,amount_including_tax,amount_excluding_tax,tax_amount,tax_rate)
      SELECT $1,$5::text||'-'||n,$2,$3,$4,'2025-12-01','stored',100,100,0,0 FROM generate_series(1,$6::integer) n`,
      [company,group,customer,unit,key,count]);
    return company;
  };
  const bench = process.env.ZHIXU_SEARCH_BENCHMARK === "1";
  const companyId = await insertScope("测试","TESTPUBLIC00000012","HERE",25);
  const other = await insertScope("隔离","TESTPUBLIC00000013","FOREIGN",10);
  const owner = await account("search_owner","owner");
  const customer = await account("search_customer","viewer","customers.read");
  const order = await account("search_order","viewer","orders.read");
  const warehouse = await account("search_warehouse","warehouse");
  const request = (query,cookie=owner,id=companyId) => new Request(`http://127.0.0.1/api/search?companyId=${id}&q=${encodeURIComponent(query)}`, {headers:{cookie}});
  const read = async (query,cookie,id) => {
    const res=await search.GET(request(query,cookie,id));
    assert.equal(res.status,200);
    assert.equal(res.headers.get("cache-control"),"private, no-store, max-age=0");
    const {results}=await res.json();
    assert.ok(results.length<=20);
    assert.doesNotMatch(JSON.stringify(results),/隔离|FOREIGN|13900000100|联系人/);
    return results;
  };
  await t.test("does not cross company or individual permission boundaries", async () => {
    assert.equal((await search.GET(request("华东",owner,other))).status,403);
    assert.deepEqual(await read("华东",warehouse),[]);
    const customers = await read("华东",customer);
    assert.ok(customers.length && customers.every(r=>r.type!=="order"));
    const orders = await read("华东",order);
    assert.ok(orders.length && orders.every(r=>r.type==="order"));
    assert.equal((await read("13900000100",customer))[0].type,"customer_entity");
    assert.equal((await search.GET(request("abc\0def"))).status,400);
  });
  await t.test("matches multiple terms across order, department and customer fields",async ()=>{
    const exact = await read("here-1");
    assert.equal(exact.length,8);
    assert.equal(exact[0].title,"HERE-1");
    const results=await read("here- 项目部 采购");
    assert.equal(results.length,8);
    assert.ok(results.every(r=>r.title.startsWith("HERE-")));
    assert.deepEqual(await read("这里没有 采购"),[]);
    assert.equal((await read("%_")).some(r=>r.type==="customer_group"),false);
    assert.equal((await read("%_")).some(r=>r.type==="customer_entity"),true);
    if(existsSync(binary)){
      process.env.ZHIXU_SEARCH_ENGINE="rust";
      const native=await search.GET(request("here- 项目部 采购"));
      assert.equal(native.headers.get("X-ZhiXu-Search"),"rust");
      process.env.ZHIXU_SEARCH_ENGINE="js";
      assert.deepEqual((await native.json()).results,await read("here- 项目部 采购"));
      delete process.env.ZHIXU_SEARCH_ENGINE;
    }
  });
  // The original rows must survive the SQL cut-offs even if all newer
  // identifiers start with the same characters. Simulate a mixed-case partner PO.
  await pool.query("UPDATE customer_org_units SET sort_order=100 WHERE company_id=$1", [companyId]);
  await pool.query("UPDATE orders SET customer_order_number=replace(order_number,'HERE','ExT') WHERE company_id=$1", [companyId]);
  const extra = bench ? 2000 : 20;
  await pool.query(`INSERT INTO customer_groups(company_id,code,name)
    SELECT $1,'GROUP-'||n,'区域华东集团'||n FROM generate_series(1,$2::int) n`, [companyId, extra]);
  await pool.query(`INSERT INTO customers(company_id,customer_group_id,code,name)
    SELECT $1,g.id,'CK-01-'||g.id,'华东采购主体'||g.id FROM customer_groups g
    WHERE g.company_id=$1 AND g.code<>'GROUP'`, [companyId]);
  await pool.query(`INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name)
    SELECT $1,c.customer_group_id,c.id,'TEAM-'||c.id,'项目部'||c.id FROM customers c
    WHERE c.company_id=$1 AND c.code<>'CK-01'`, [companyId]);
  await t.test("older codes and partner order numbers win before per-kind limits without dropping fuzzy hits", async () => {
    for (const [q, kind, title] of [["gRoUp", "customer_group", "测试华东集团"], ["ck-01", "customer_entity", "测试华东采购主体%_"],
      ["TEAM", "org_unit", "测试华东项目部"], ["eXt-1", "order", "HERE-1"], ["ExT-1 项目部", "order", "HERE-1"],
      ["采购 CK-01", "customer_entity", "测试华东采购主体%_"]]) {
      const rows = await read(q);
      assert.equal(rows[0]?.type, kind, q);
      assert.equal(rows[0]?.title, title, q);
      assert.ok(rows.filter(r => r.type === kind).length > 1, q);
    }
    assert.match((await read("ext-1",order))[0].subtitle,/ExT-1/);
    assert.equal((await read("ext-1  ext-1",order))[0].title,"HERE-1");
    assert.deepEqual(await read("ext-1", customer), []);
    assert.deepEqual(await read("ext-1", warehouse), []);
    assert.deepEqual(await read("ExT-1 不存在"), []);
  });
  if(bench){
    await pool.query(`WITH assigned AS (
      SELECT customer_group_id,customer_id,id,ROW_NUMBER() OVER (ORDER BY id) AS seq
      FROM customer_org_units WHERE company_id=$1 AND code<>'TEAM'
    ) INSERT INTO orders(company_id,order_number,customer_order_number,customer_group_id,customer_id,org_unit_id,
        order_date,status,amount_including_tax,amount_excluding_tax,tax_amount,tax_rate)
      SELECT $1,'HERE-'||n,'ExT-'||n,a.customer_group_id,a.customer_id,a.id,
        DATE '2025-12-02'+(n%180),'stored',100,100,0,0
      FROM generate_series(26,100000) n JOIN assigned a ON a.seq=(n%$2)+1`,[companyId,extra]);
    const counts = (await pool.query("SELECT count(*) AS orders,count(DISTINCT customer_id) AS customers FROM orders WHERE company_id=$1", [companyId])).rows[0];
    assert.equal(Number(counts.orders), 100000);
    assert.equal(Number(counts.customers), extra+1);
    assert.equal((await read("ExT-1",order))[0]?.title,"HERE-1");
    assert.deepEqual(await read("ExT-1",customer),[]);
    assert.deepEqual(await read("CK-01",warehouse),[]);
    assert.deepEqual(await read("FOREIGN-1",owner),[]);
    const baseline = process.env.ZHIXU_SEARCH_BASELINE ?? path.join(root,"work","rust-baseline-148");
    const old=await import(pathToFileURL(path.join(baseline,"app/api/search/route.ts")).href);
    const oldRuntime=await import(pathToFileURL(path.join(baseline,"db/runtime.ts")).href);
    const priorPool=oldRuntime.getPostgresPool();
    assert.equal(priorPool, pool);
    const measure = async (route,q) => {
      const req=request(q), from=performance.now();
      const res=await route.GET(req);
      assert.equal(res.status,200);
      const rows=(await res.json()).results;
      return { ms:performance.now()-from, rows, engine:res.headers.get("X-ZhiXu-Search") };
    };
    try {
      await pool.query("ANALYZE");
      const rounds = Number(process.env.ZHIXU_SEARCH_ROUNDS || 21);
      assert.ok(Number.isInteger(rounds) && rounds>=3 && rounds<=100);
      for (const query of ["HERE-12345","NO-SUCH-ORDER","华东","项目部 采购","ext-1","CK-01","ext-1 项目部"]) {
        const oldStats=[],newStats=[];
        let before,after;
        for(let i=0;i<=rounds;i++){
          const [a,b]=i%2===0
            ? [await measure(old,query),await measure(search,query)]
            : [await measure(search,query),await measure(old,query)].reverse();
          const ids = r=>r.rows.map(x=>x.type+"-"+x.id);
          if(query==="ext-1" || query==="ext-1 项目部") assert.equal(b.rows[0].title,"HERE-1");
          else if(query==="CK-01") assert.equal(b.rows[0].title,"测试华东采购主体%_");
          else assert.deepEqual(ids(a),ids(b));
          assert.ok(b.rows.length<=20);
          assert.doesNotMatch(JSON.stringify(b.rows),/隔离|FOREIGN|13900000100|联系人/);
          before=a;after=b;
          if (i) { oldStats.push(a.ms);newStats.push(b.ms); }
        }
        const percentile=(xs,p)=>xs.sort((a,b)=>a-b)[Math.ceil(xs.length*p)-1].toFixed(2);
        const stats = (xs,sample) => ({ p50:percentile(xs,.50),p95:percentile(xs,.95),engine:sample.engine,
          first:sample.rows[0]?.title ?? "-", count:sample.rows.length });
        console.log(JSON.stringify({counts,query,rounds,old:stats(oldStats,before),updated:stats(newStats,after)}));
      }
    }finally{if(priorPool!==pool)await priorPool.end();}
  }
});

test("missing native binary falls back without dropping or reordering authorized hits", async () => {
  const original = process.cwd();
  try {
    process.chdir(fileURLToPath(new URL(".", import.meta.url)));
    const terms = ["华东", "采购"];
    const fallback = await rankSearch(terms, labels, "rust");
    assert.deepEqual(fallback, await rankSearch(terms, labels, "js"));
  } finally {
    process.chdir(original);
  }
});
