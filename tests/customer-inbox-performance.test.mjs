import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { countIncomingUnread, listIncoming } = await import("../lib/customer-inbox-store.ts");
const bin = process.env.VALIDATION_POSTGRES_BIN;
const benchmark = process.env.ZHIXU_INBOX_BENCHMARK === "1";

// No application connection strings, existing servers, saved credentials or live mail.
async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(path.join(parent, "zhixu-inbox-"));
  const data = path.join(root, "pgdata");
  const password = randomBytes(32).toString("hex");
  const pwfile = path.join(root, "init");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG|DATABASE_URL/i.test(name)));
  const run = (name, args) => execFileSync(path.join(bin, name + (process.platform === "win32" ? ".exe" : "")),
    args, { cwd: root, env, timeout: 60000, windowsHide: true, stdio: "ignore" });
  let pool, started = false;
  t.after(async () => {
    await pool?.end();
    if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    const real = await realpath(root);
    assert.equal(path.dirname(real), parent);
    assert.match(path.basename(real), /^zhixu-inbox-[A-Za-z0-9]+$/);
    await rm(real, { recursive: true, maxRetries: 4 });
  });
  const host = "127.0.0.1";
  const port = await new Promise((resolve, reject) => {
    const srv = createServer().once("error", reject);
    srv.listen(0, host, () => {
      const selected = srv.address().port;
      srv.close(() => resolve(selected));
    });
  });
  await writeFile(pwfile, password, { mode: 0o600, flag: "wx" });
  run("initdb", ["-D", data, "-U", "inbox_test", "-A", "scram-sha-256", "--pwfile", pwfile, "--encoding=UTF8", "--locale=C"]);
  await rm(pwfile);
  run("pg_ctl", ["-D", data, "-l", path.join(root, "test.log"), "-o", `-F -h ${host} -p ${port}`, "-w", "start"]);
  started = true;
  pool = new Pool({ host, port, database: "postgres", user: "inbox_test", password, ssl: false, max: 5 });
  const info = (await pool.query(`SELECT current_setting('data_directory') AS dir,
    current_setting('listen_addresses') AS host,current_setting('server_version') AS version`)).rows[0];
  assert.equal(await realpath(info.dir), await realpath(data));
  assert.equal(info.host, host);
  t.diagnostic("temporary PostgreSQL " + info.version);
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  return pool;
}

async function seed(pool, n) {
  await pool.query(`INSERT INTO users (id,username,display_name) VALUES
    (1,'inbox_owner','owner'),(2,'inbox_operator','operator'),(3,'inbox_admin','admin');
    INSERT INTO companies(id,name,tax_number) VALUES (1,'A','TESTPUBLIC00000005'),(2,'B','TESTPUBLIC00000006');
    INSERT INTO company_members(company_id,user_id,role) VALUES (1,1,'owner'),(1,2,'operator'),(1,3,'admin'),(2,1,'owner');
    INSERT INTO customer_groups(id,company_id,code,name) VALUES (1,1,'G','A'),(2,2,'H','B');
    INSERT INTO customers(id,company_id,customer_group_id,code,name,status)
      SELECT k,co,co,'C-'||k,'Customer '||k,CASE WHEN k%97=0 THEN 'archived' ELSE 'active' END
      FROM (SELECT k,CASE WHEN k<=5000 THEN 1 ELSE 2 END co FROM generate_series(1,5050) k) s;
    INSERT INTO crm_contacts(id,company_id,customer_id,name,owner_user_id,created_by_user_id,status)
      SELECT n,c.company_id,c.id,'Contact '||n,CASE WHEN c.company_id=1 AND n%3=0 THEN 2 ELSE 1 END,
        1,CASE WHEN n%53=0 THEN 'archived' ELSE 'active' END
      FROM generate_series(1,10100) n JOIN customers c ON c.id=(n+1)/2;`);
  await pool.query(`WITH input AS (
    SELECT i,CASE WHEN i<=$1 THEN 1+(i-1)%10000 ELSE 10001+(i-1)%100 END AS contact
    FROM generate_series(1,$1::int+100) i
  ) INSERT INTO crm_activities(id,company_id,customer_id,contact_id,owner_user_id,created_by_user_id,kind,subject,completed_at,occurred_date)
      SELECT i,ct.company_id,ct.customer_id,ct.id,ct.owner_user_id,1,'email','收到客户来信',now(),current_date
      FROM input JOIN crm_contacts ct ON ct.id=input.contact`, [n]);
  await pool.query(`INSERT INTO customer_inbox_messages(company_id,customer_id,contact_id,activity_id,mailbox_hash,uid_validity,uid,
    from_email,subject,body_text,received_at,read_at,read_by_user_id)
    SELECT company_id,customer_id,contact_id,id,repeat('a',64),'1',id,'fixture@example.invalid',
      CASE WHEN id%157=0 THEN '报价%_' ELSE '采购' END,repeat('X',300),now()-id*interval '1 second',
      CASE WHEN id%5<>0 THEN now() END,CASE WHEN id%5<>0 THEN 1 END
    FROM crm_activities ORDER BY id`);
  for (const table of ["customers", "crm_contacts", "customer_inbox_messages"]) await pool.query("VACUUM ANALYZE " + table);
}

async function compare(t, label, before, after) {
  const samples = [[], []];
  const measure = async i => {
    const start = performance.now();
    const result = await (i ? after() : before());
    samples[i].push(performance.now() - start);
    return result;
  };
  // Warm both statements and alternate which one starts each pair.
  const rounds = benchmark ? 21 : 1;
  for (let i = 0; i < rounds + 2; i++) {
    const a = await measure(i % 2);
    const b = await measure(1 - i % 2);
    assert.deepEqual(a, b);
  }
  const stats = values => {
    const ms = values.slice(2).sort((a, b) => a - b);
    return { median: +ms[Math.floor(rounds / 2)].toFixed(2), p95: +ms[Math.ceil(rounds * .95) - 1].toFixed(2) };
  };
  t.diagnostic(JSON.stringify({ label, rounds, unit: "ms", before: stats(samples[0]), after: stats(samples[1]) }));
}

test("inbox counters and lists remain identical across roles, archives, search and revocation", { skip: !bin }, async t => {
  const pool = await fixture(t);
  const n = benchmark ? 100000 : 1000;
  await seed(pool, n);
  const db = new PostgresDatabase(pool);
  const owner = { companyId: 1, userId: 1, admin: true };
  const agent = { companyId: 1, userId: 2, admin: false };
  const admin = { companyId: 1, userId: 3, admin: true };
  const all = { page: 1, q: "", unread: false };
  const unread = { ...all, unread: true };
  const query = { ...unread, q: "%_" };
  // Restore only the two joins removed from the original unsearched counts.
  // Everything else (page SQL, authorization, pool, adapter and data) is shared.
  const before = { prepare(sql) {
    if (sql.startsWith("SELECT count(*)") && !sql.includes("JOIN crm_contacts")) {
      assert.match(sql, /cm\.role IN/);
      sql = sql.replace("FROM customer_inbox_messages m", `FROM customer_inbox_messages m
        JOIN crm_contacts ct ON ct.company_id=m.company_id AND ct.id=m.contact_id AND ct.customer_id=m.customer_id
        JOIN customers c ON c.company_id=m.company_id AND c.id=m.customer_id`);
    }
    return db.prepare(sql);
  } };
  const after = db;
  t.diagnostic(`${n} messages, ${n / 5} unread, 100 in another company`);
  await compare(t, "admin unread badge", () => countIncomingUnread(before, admin), () => countIncomingUnread(after, admin));
  await compare(t, "admin default page", () => listIncoming(before, admin, all), () => listIncoming(after, admin, all));
  await compare(t, "admin unread page", () => listIncoming(before, admin, unread), () => listIncoming(after, admin, unread));
  assert.equal((await listIncoming(after, owner, all)).total, n);
  assert.equal(await countIncomingUnread(after, owner), n / 5);
  assert.equal(await countIncomingUnread(after, { ...owner, companyId: 2 }), 20);
  assert.equal(await countIncomingUnread(after, { ...agent, admin: true }), 0);
  for (const who of [agent, owner]) {
    for (const filter of [query, { ...unread, page: 2 }, { ...all, q: "c-5" }]) {
      assert.deepEqual(await listIncoming(after, who, filter), await listIncoming(before, who, filter));
    }
  }
  const expected = Array.from({ length: n / 5 }, (_, i) => (5 * (i + 1) - 1) % 10000 + 1)
    .filter(ct => ct % 3 === 0 && ct % 53 !== 0 && Math.ceil(ct / 2) % 97 !== 0);
  assert.equal(await countIncomingUnread(after, agent), expected.length);
  await pool.query("UPDATE company_members SET role='operator' WHERE company_id=1 AND user_id=3");
  assert.equal(await countIncomingUnread(after, admin), 0);
  assert.equal((await listIncoming(after, admin, all)).total, 0);
  await pool.query("UPDATE users SET status='inactive' WHERE id=1");
  assert.equal(await countIncomingUnread(after, owner), 0);
});
