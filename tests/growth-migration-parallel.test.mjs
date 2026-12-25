import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// Only for the initialized disposable database. This test signs in as the test
// owner and creates a temporary company admin through the real membership API.
test("independent administrators can validate and commit different jobs in the same company", {
  skip: process.env.ZHIXU_TEST_MIGRATION_PARALLEL !== "1", timeout: 60000,
}, async () => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && /^\/(zx_migration2|test_repeat_migration)$/.test(url.pathname));
  assert.ok(process.env.STORAGE_DRIVER === "local" && process.env.LOCAL_STORAGE_PATH && process.env.MIGRATIONS_PATH && process.env.MIGRATION_TEST_PASSWORD);
  const runtime = await import("../db/runtime.ts");
  const login = await import("../app/api/auth/login/route.ts");
  const change = await import("../app/api/auth/change-password/route.ts");
  const members = await import("../app/api/members/route.ts");
  const member = await import("../app/api/members/[id]/route.ts");
  const migration = await import("../app/api/growth/migration/route.ts");
  const db = await runtime.ensureDatabase(), pool = runtime.getPostgresPool();
  const origin = "http://localhost";
  function request(path, cookie, body, method = body ? "POST" : "GET") {
    const headers = { origin, cookie };
    if (body && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    return new Request(origin + path, { headers, method, body });
  }
  async function session(handler, path, body, cookie = "") {
    const response = await handler.POST(request(path, cookie, body));
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie").split(";")[0];
  }

  let owner, created, companyId;
  try {
    const username = process.env.INITIAL_ADMIN_USERNAME;
    const account = await db.prepare(`SELECT u.id, m.company_id FROM users u JOIN company_members m ON u.id=m.user_id
      WHERE u.username=? AND m.role='owner' AND u.must_change_password=0 LIMIT 1`).bind(username).first();
    assert.ok(account, "Run the isolated login fixture first");
    companyId = account.company_id;
    owner = await session(login, "/api/auth/login", { username, password: process.env.MIGRATION_TEST_PASSWORD });
    const admin = "migration-" + randomUUID().slice(0, 12), password = randomUUID() + "1$Aa";
    const response = await members.POST(request("/api/members", owner, {
      companyId, role: "admin", username: admin, temporaryPassword: password, displayName: "并发演练",
    }));
    assert.equal(response.status, 201);
    created = (await response.json()).member;
    const initial = await session(login, "/api/auth/login", { username: admin, password });
    const other = await session(change, "/api/auth/change-password", { currentPassword: password, newPassword: randomUUID() + "1$Aa" }, initial);
    const path = "/api/growth/migration?companyId=" + companyId;
    const call = async (cookie, body, suffix = "", status = 200) => {
      const result = await (body ? migration.POST : migration.GET)(request(path + suffix, cookie, body));
      assert.equal(result.status, status);
      return result.json();
    };
    const setup = async (cookie, user) => {
      const provider = "parallel-" + randomUUID().slice(0, 8);
      const lines = Array.from({ length: 60 }, (_, n) => [provider + n, "合成商品" + n, "件"].join(","));
      const form = new FormData();
      form.set("provider", provider);
      form.set("version", "v1");
      form.set("file", new File([["商品编码,商品名称,单位", ...lines].join("\n")], "商品.csv"));
      const { id } = await call(cookie, form, "", 201);
      const detail = await call(cookie, null, "&id=" + id);
      const result = await call(cookie, { id, action: "confirm", revision: detail.revision, templateRevision: 0, config: detail.config, confirmed: true });
      return { ...result, user, cookie, provider };
    };
    const jobs = [await setup(owner, account.id), await setup(other, created.userId)];
    const run = async (job, action, extra = {}) => {
      const result = await call(job.cookie, { id: job.id, revision: job.revision, action, ...extra });
      job.revision = result.revision;
      return result.state;
    };
    // Hold only the existing migration advisory lock, then release when both
    // transactions queue. Waiting jobs must not hold company FK locks yet.
    const together = async action => {
      const gate = await pool.connect();
      let waiting = 0, results;
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock(hashtext('zhixu-migration-workspace-v1'),$1)", [companyId]);
        results = Promise.allSettled(jobs.map(job => run(job, action)));
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          const { rows } = await gate.query(`SELECT count(*)::int AS n FROM pg_locks holder
            JOIN pg_locks waiter USING(database,locktype,classid,objid,objsubid)
            WHERE holder.pid=pg_backend_pid() AND holder.locktype='advisory' AND holder.granted AND NOT waiter.granted`);
          waiting = rows[0].n;
          if (waiting === jobs.length) break;
          await delay(10);
        }
        // Even a conflicting company row lock must be available while these
        // two jobs wait. Release it together with the test gate below.
        const row = await gate.query("SELECT id FROM companies WHERE id=$1 FOR UPDATE NOWAIT", [companyId]);
        assert.equal(row.rowCount, 1);
      } finally {
        try { await gate.query("ROLLBACK"); } finally { gate.release(); }
      }
      const states = (await results).map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      assert.equal(waiting, jobs.length);
      return states;
    };
    const count = async job => (await db.prepare(`SELECT count(*)::int AS n FROM product_external_codes a
      JOIN products p ON p.company_id=a.company_id AND p.id=a.product_id
      WHERE a.company_id=? AND a.source_system=?`).bind(companyId, job.provider).first()).n;
    assert.deepEqual(await together("validate"), ["review", "review"]);
    for (const job of jobs) {
      assert.equal(await count(job), 0);
      assert.equal(await run(job, "approve", { confirmed: true, reason: "并发测试核对完成" }), "approved");
    }
    await call(other, { id: jobs[0].id, revision: jobs[0].revision, action: "commit" }, "", 403);
    assert.deepEqual(await together("commit"), ["complete", "complete"]);
    for (const job of jobs) {
      assert.equal(await count(job), 60);
      const batch = await db.prepare(`SELECT approved_by FROM migration_repeat_batches
        WHERE company_id=? AND job_id=? AND state='committed'`).bind(companyId, job.id).first();
      assert.equal(batch.approved_by, job.user);
    }
  } finally {
    try {
      if (created) {
        const disabled = await member.DELETE(request("/api/members/" + created.id + "?companyId=" + companyId, owner, undefined, "DELETE"),
          { params: Promise.resolve({ id: String(created.id) }) });
        assert.equal(disabled.status, 200);
      }
    } finally { await pool.end(); }
  }
});
