import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { parseAgendaQuery } = await import("../lib/crm-agenda.ts");
const { businessToday } = await import("../lib/business-date.ts");
test("agenda validates its closed list of filters and cannot be redirected to another owner", () => {
  const parse = query => parseAgendaQuery(new URLSearchParams(query));
  assert.deepEqual(parse("companyId=5"), { companyId: 5, bucket: "all", q: "", page: 1 });
  for (const filter of ["ownerUserId=9", "companyId=2", "page=0", "page=1000001", "q=x&q=y", "bucket=closed", "q=%00", "q=" + "a".repeat(121)]) {
    assert.throws(() => parse("companyId=5&" + filter), error => error.status === 400);
  }
  assert.equal(businessToday(new Date("2026-12-31T16:00:00Z")), "2027-01-01");
});

// Opt in by setting VALIDATION_POSTGRES_BIN to a PostgreSQL bin folder. Never connect to an existing database.
const binaries = process.env.VALIDATION_POSTGRES_BIN;
test("personal CRM agenda with real route handlers and an isolated PostgreSQL cluster", { skip: !binaries }, async t => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  await mkdir(path.join(root, "work"), { recursive: true });
  const work = await realpath(path.join(root, "work"));
  const temp = await mkdtemp(path.join(work, "agenda-test-"));
  const data = path.join(temp, "data");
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
    assert.match(path.basename(temp), /^agenda-test-[A-Za-z0-9]+$/);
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
    DATA_ENCRYPTION_KEY: randomBytes(32).toString("hex"), INITIAL_ADMIN_USERNAME: "agenda_test",
    INITIAL_ADMIN_PASSWORD: `Aa!4-${randomBytes(24).toString("hex").match(/../g).join("-")}`,
  });
  const { getPostgresPool, ensureDatabase } = await import("../db/runtime.ts");
  pool = getPostgresPool();
  const db = await ensureDatabase();
  const { createSession, getSessionCookieName } = await import("../lib/auth.ts");
  const agenda = await import("../app/api/crm/agenda/route.ts");
  const crm = await import("../app/api/crm/route.ts");
  const idFor = async (sql, params = []) => (await pool.query(sql + " RETURNING id", params)).rows[0].id;
  const companyId = await idFor("INSERT INTO companies(name,tax_number) VALUES('跟进验证','TESTPUBLIC00000005')");
  const other = await idFor("INSERT INTO companies(name,tax_number) VALUES('跟进隔离','TESTPUBLIC00000006')");
  const account = async (username, role) => {
    const id = await idFor("INSERT INTO users(username,display_name,must_change_password) VALUES($1,$1,0)", [username]);
    await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,$3)", [companyId, id, role]);
    const session = await createSession(db, new Request("http://127.0.0.1/"), id, false);
    return { id, cookie: getSessionCookieName() + "=" + session.token };
  };
  const me = await account("agenda_operator", "operator");
  const peer = await account("agenda_peer", "owner");
  const finance = await account("agenda_finance", "finance");
  const origin = "http://localhost:3147";
  const read = async (filter = "", who = me, status = 200) => {
    const response = await agenda.GET(new Request(`${origin}/api/crm/agenda?companyId=${companyId}${filter}`, { headers: { cookie: who.cookie } }));
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    if (status === 200) assert.equal(response.headers.get("cache-control"), "no-store");
    return body;
  };
  const mutate = async body => {
    const method = body.action === "create" ? "POST" : "PATCH";
    const response = await crm[method](new Request(origin + "/api/crm", {
      method, headers: { origin, cookie: me.cookie, "content-type": "application/json" },
      body: JSON.stringify({ companyId, requestId: randomUUID(), ...body }),
    }));
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result)); return result.record;
  };
  const today = businessToday();
  const date = days => new Date(Date.parse(today) + 86400000 * days).toISOString().slice(0, 10);
  const opportunity = await mutate({ entity: "opportunity", action: "create", title: "核对 10%_!", prospectName: "北方分部", nextFollowUpDate: date(-2) });
  const task = await mutate({ entity: "activity", kind: "task", action: "create", opportunityId: opportunity.id, subject: "询价确认", dueDate: today });
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'operator')", [other, me.id]);
  await pool.query(`INSERT INTO crm_opportunities(company_id,owner_user_id,created_by_user_id,title,prospect_name,next_follow_up_date,stage,status,closed_at) VALUES
    ($1,$2,$2,'待安排','潜客',NULL,'new','active',NULL),
    ($1,$2,$2,'明天','潜客',$5::date+1,'contacted','active',NULL), ($1,$2,$2,'第七天','潜客',$5::date+7,'proposal','active',NULL),
    ($1,$2,$2,'第八天','潜客',$5::date+8,'new','active',NULL), ($1,$2,$2,'已归档','潜客',$5::date,'new','archived',NULL),
    ($1,$2,$2,'已赢','潜客',NULL,'won','active',now()), ($1,$2,$2,'已失','潜客',NULL,'lost','active',now()),
    ($1,$3,$3,'同事记录','潜客',$5::date,'new','active',NULL), ($4,$2,$2,'另一家公司','潜客',$5::date,'new','active',NULL)`,
    [companyId, me.id, peer.id, other, today]);
  await t.test("owner, company, read permissions and cache boundaries", async () => {
    await read("", { cookie: "" }, 401);
    await read("", finance, 403);
    await read("&ownerUserId=" + peer.id, me, 400);
    assert.deepEqual((await read("", peer)).rows.map(row => row.title), ["同事记录"]);
    const data = await read();
    assert.equal(data.ownerUserId, me.id);
    assert.deepEqual(data.counts, { all: 6, overdue: 1, today: 1, week: 2, later: 1, unscheduled: 1 });
    assert.deepEqual(data.rows.map(row => row.title), ["核对 10%_!", "询价确认", "明天", "第七天", "第八天", "待安排"]);
    assert.deepEqual(Object.keys(data.rows[0]).sort(), ["bucket", "customer", "dueDate", "entity", "id", "title"]);
  });
  await t.test("literal search, associated prospect, date bounds and empty pages", async () => {
    assert.equal((await read("&q=" + encodeURIComponent("%_!"))).counts.all, 1);
    assert.equal((await read("&q=北方")).counts.all, 2);
    assert.deepEqual((await read("&bucket=week")).rows.map(row => row.title), ["明天", "第七天"]);
    assert.equal((await read("&bucket=today")).rows[0].id, task.id);
    assert.equal((await read("&bucket=unscheduled")).rows[0].dueDate, null);
    assert.equal((await read("&bucket=today&q=潜客")).rows.length, 0);
    assert.equal((await read("&q=不存在")).counts.all, 0);
  });
  await t.test("real task completion, notes and scheduling refresh the agenda", async () => {
    await mutate({ entity: "activity", action: "complete", id: task.id, revision: task.revision, reason: "验证", completionNote: "已处理" });
    await mutate({ entity: "activity", action: "create", opportunityId: opportunity.id, kind: "note", subject: "记录沟通" });
    await mutate({ entity: "opportunity", id: opportunity.id, revision: opportunity.revision, action: "progress",
      stage: "contacted", reason: "已联系", nextFollowUpDate: date(3) });
    assert.deepEqual((await read()).counts, { all: 5, overdue: 0, today: 0, week: 3, later: 1, unscheduled: 1 });
  });
  await t.test("server pagination returns each record once, even on a shared due date", async () => {
    await pool.query(`INSERT INTO crm_opportunities(company_id,owner_user_id,created_by_user_id,title,prospect_name,next_follow_up_date)
      SELECT $1,$2,$2,'批次'||n,'新客户',$3::date FROM generate_series(1,25) n`, [companyId, me.id, today]);
    const first = await read("&bucket=today"), last = await read("&bucket=today&page=2");
    assert.equal(first.rows.length, 20); assert.equal(last.rows.length, 5); assert.equal(last.counts.today, 25);
    assert.equal(new Set([...first.rows, ...last.rows].map(row => row.id)).size, 25);
  });
});
