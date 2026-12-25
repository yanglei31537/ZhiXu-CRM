import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import JSZip from "jszip";
import ExcelJS from "exceljs";

const input = await import("../lib/growth-migration-input.ts");
const { requireMigrationAccess } = await import("../lib/growth-migration-service.ts");
const { plainRepeatProducts } = await import("../lib/growth-migration-products.ts");
const zip = async files => {
  const archive = new JSZip();
  for (const [name, body] of Object.entries(files)) archive.file(name, body);
  return archive.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
};

test("local package accepts multiple sheets, rejects unexpected ZIP members and invalid paths", async () => {
  for (const name of ["../data.csv", "dir/file.zip", "dir/other.xlsm", "/orders.csv", "C:/data.csv"]) {
    const bytes = await zip({ [name]: "A\n1" });
    await assert.rejects(input.readPackage({ name: "import.zip", bytes }));
  }
  const book = new ExcelJS.Workbook();
  for (const name of ["客户组","商品"]) book.addWorksheet(name).addRows([["编码","名称"],["xx","数据"]]);
  const files = await input.readPackage({ name: "数据.zip", bytes: await zip({ "线下/原始.xlsx": await book.xlsx.writeBuffer() }) });
  const { manifest } = await input.parsePackage(files);
  assert.equal(manifest.count, 2);
  assert.deepEqual(input.draftMapping(manifest).config.rules.map(r => r.entity), ["customer_group","product"]);
  assert.throws(() => requireMigrationAccess({ permissions: ["migrations.read"] }, "migrations.commit"), /权限/);
});

test("ambiguous dates, unidentified fields and source layout changes require confirmation", async () => {
  const { manifest, data } = await input.parsePackage([{name: "明细.csv", bytes: Buffer.from("原单号,行号,订单日期,商品名称,单位,数量,含税单价,未税金额,税额,含税金额,税率,不明列\nA,1,05/06/2022,样例,件,1,1,1,0,1,0,N")}]);
  const { config } = input.draftMapping(manifest);
  assert.throws(() => input.checkMapping(config, manifest), /未映射/);
  config.rules[0].mapping.不明列 = "-";
  assert.throws(() => input.checkMapping(config, manifest), /日期/);
  config.rules[0].date = "dmy";
  assert.throws(() => input.checkMapping(config, manifest), /关联/);
  config.relation = "flat";
  assert.throws(() => input.checkMapping(config, manifest), /含税/);
  config.currency = "CNY"; config.priceBasis = "tax_inclusive";
  const rule = input.checkMapping(config, manifest);
  const source = input.planBatches(data, manifest, rule)[0].records[0];
  assert.equal(input.mappedRecord(source, manifest, rule).normalized.orderDate, "2022-06-05");
  rule.rules[0].date = "mdy";
  assert.equal(input.mappedRecord(source, manifest, rule).normalized.orderDate, "2022-05-06");
  rule.rules[0].date = "ymd";
  assert.throws(() => input.mappedRecord(source, manifest, rule), /日期/);
  assert.deepEqual(input.draftMapping(manifest, config).changes, [[]]);
  const renamed = structuredClone(manifest);
  renamed.sheets[0].key = "new";
  const renamedDraft = input.draftMapping(renamed, config);
  assert.equal(renamedDraft.config.rules[0].mapping.不明列, "-");
  assert.match(renamedDraft.changes[0][0], /更名/);
  renamed.sheets.push({ ...renamed.sheets[0], key: "another" });
  assert.equal(input.draftMapping(renamed, config).config.rules[0].mapping.不明列, "");
  manifest.sheets[0].headers[0] = "编号";
  const changed = input.draftMapping(manifest, config);
  assert.deepEqual(changed.changes[0], ["新增 编号", "缺少 原单号"]);
  assert.equal(changed.config.rules[0].mapping.编号, "");
});

test("complete orders stay together and duplicate master keys are caught across batch boundaries", async () => {
  const rows = Array.from({ length: 21 }, (_, n) => [n,1,"测试","件",1,1,1,0,1,0].join(","));
  const { manifest, data } = await input.parsePackage([{ name: "明细.csv", bytes: Buffer.from(["原单号,行号,商品名称,单位,数量,含税单价,未税金额,税额,含税金额,税率", ...rows, "0,2,测试,件,1,1,1,0,1,0"].join("\n")) }]);
  const chunks = input.planBatches(data, manifest, input.draftMapping(manifest).config);
  assert.deepEqual(chunks.map(c => c.records.length), [21,1]);
  const customers = await input.parsePackage([{ name: "客户组.csv", bytes: Buffer.from("编码,名称\n" + Array.from({ length: 501 }, (_, n) => "G" + (n % 500) + ",组").join("\n")) }]);
  assert.throws(() => input.planBatches(customers.data, customers.manifest, input.draftMapping(customers.manifest).config), /重复/);
});

test("batch product persistence only accepts unchanged, independent creates in a repeat project", () => {
  const project = {summary_json:{repeatJob:"RPT-test"}};
  const records = Array.from({length:50}, (_,i) => ({
    entity:"product", decision:"create", row:{status:"pending",revision:1}, dependencies:[], issues:[], customValues:{},
    normalized:{code:"P"+i,name:"测试",unit:"件",status:"active"}, externalKey:"P"+i,
  }));
  assert.equal(plainRepeatProducts(project,records,false),true);
  assert.equal(plainRepeatProducts({},records,false),false);
  assert.equal(plainRepeatProducts(project,records,true),false);
  for (const override of [{decision:"reuse"}, {dependencies:[{field:"supplierCode"}]}, {customValues:{group:"test"}},
    {issues:[{severity:"blocking"}]}, {mappingNeedsReview:true}, {normalized:{...records[0].normalized,barcode:"B"}}]) {
    assert.equal(plainRepeatProducts(project,[{...records[0],...override},...records.slice(1)],false),false);
  }
});

// Explicitly opt in only for the disposable PostgreSQL test fixture. Never
// contact the configured application database during ordinary unit tests.
test("isolated login, ZIP mapping, resume, approval, exact reconciliation and repeat protection", {
  skip: process.env.ZHIXU_TEST_MIGRATION !== "1", timeout: 120000,
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["127.0.0.1","localhost"].includes(url.hostname) && /^\/(zx_migration2|test_repeat_migration)$/.test(url.pathname));
  assert.ok(process.env.STORAGE_DRIVER === "local" && process.env.LOCAL_STORAGE_PATH && process.env.MIGRATION_TEST_PASSWORD && process.env.MIGRATIONS_PATH);
  const runtime = await import("../db/runtime.ts");
  const auth = await import("../app/api/auth/login/route.ts");
  const change = await import("../app/api/auth/change-password/route.ts");
  const api = await import("../app/api/growth/migration/route.ts");
  const db = await runtime.ensureDatabase();
  t.after(() => runtime.getPostgresPool().end());
  const admin = process.env.INITIAL_ADMIN_USERNAME;
  const account = await db.prepare("SELECT u.must_change_password,m.company_id FROM users u JOIN company_members m ON u.id=m.user_id WHERE username=? AND m.role='owner' LIMIT 1").bind(admin).first();
  const companyId = account.company_id, origin = "http://localhost";
  let cookie = "";
  const req = (path, body) => {
    const headers = { origin, cookie };
    if (body && !(body instanceof FormData)) { headers["content-type"] = "application/json"; body = JSON.stringify(body); }
    return new Request(origin + path, { method: body ? "POST" : "GET", headers, body });
  };
  const logIn = async () => {
    const password = account.must_change_password ? process.env.INITIAL_ADMIN_PASSWORD : process.env.MIGRATION_TEST_PASSWORD;
    let response = await auth.POST(req("/api/auth/login", { username: admin, password }));
    assert.equal(response.status, 200);
    cookie = response.headers.get("set-cookie").split(";")[0];
    if (account.must_change_password) {
      response = await change.POST(req("/api/auth/change-password", { currentPassword: password, newPassword: process.env.MIGRATION_TEST_PASSWORD }));
      assert.equal(response.status, 200);
      cookie = response.headers.get("set-cookie").split(";")[0];
      account.must_change_password = 0;
    }
  };
  await logIn();
  const path = "/api/growth/migration?companyId=" + companyId;
  const call = async (body, suffix = "", expected = 200) => {
    const response = await (body ? api.POST : api.GET)(req(path + suffix, body));
    const result = await response.json();
    assert.equal(response.status, expected, result.error || "migration status");
    return result;
  };
  const token = randomUUID().slice(0, 8), provider = "suite-" + token;
  const file = async (ref, total = 113, version = "v1") => {
    const rows = Array.from({ length: 501 }, (_, n) => ["P" + token + n,"测试商品" + n,"件"].join(","));
    const bytes = await zip({
      "主档/客户组.csv": "编码,名称\nG" + token + ",迁移客户组" + token,
      "主档/客户.csv": "客户编码,客户名称,客户组编码\nC" + token + ",测试主体" + token + ",G" + token,
      "商品.csv": "商品编码,商品名称,单位\n" + rows.join("\n"),
      "单据.json": JSON.stringify({ sheets: [
        { name: "订单头", rows: [{ 原单号: ref, 客户编码: "C" + token, 订单日期: "01/02/2024", 状态: "已结单", 回款状态: "paid", 开票状态: "issued", 明细行数: 1, 未税金额: 100, 税额: 13, 含税金额: total }] },
        { name: "订单明细", rows: [{ 原单号: ref, 行号: "1", 商品名称: "测试商品", 单位: "件", 数量: 1, 含税单价: 113, 未税金额: 100, 税额: 13, 含税金额: 113, 税率: "0.13" }] },
      ] }),
    });
    const form = new FormData();
    form.set("provider", provider); form.set("version", version); form.set("file", new File([bytes], "演练.zip"));
    return form;
  };
  const form = await file("SO-" + token);
  const { id } = await call(form, "", 201);
  assert.equal((await call(form)).existing, true);
  const read = jobId => call(null, "&id=" + jobId);
  let job = await read(id);
  assert.equal(job.count, 505);
  assert.equal(job.previousRevision, 0);
  const advance = async (action, extra = {}) => {
    const result = await call({ id: job.id, revision: job.revision, action, ...extra });
    job = await read(job.id);
    assert.equal(job.state, result.state);
    assert.notEqual(job.state, "blocked", JSON.stringify(job.batches.find(b => b.state === "blocked")?.report.issues));
  };
  const config = job.config;
  config.statuses.push({ field: "status", source: "已结单", target: "completed" });
  config.rules.find(r => r.entity === "order").date = "dmy";
  Object.assign(config, { currency: "CNY", priceBasis: "tax_inclusive", relation: "joined", reuseLinked: true });
  await advance("confirm", { config, templateRevision: 0, confirmed: true });
  assert.deepEqual(job.batches.map(b => b.rowCount), [1,1,500,1,2]);
  const count = async () => (await db.prepare("SELECT COUNT(*)::int AS n FROM migration_projects WHERE company_id=? AND source_provider=?").bind(companyId,provider).first()).n;
  await advance("validate");
  assert.equal(await count(), 0);
  await call({ id, revision: job.revision, action: "commit" }, "", 409);
  await logIn();
  assert.equal((await read(id)).state, "review");
  const approve = () => advance("approve", { confirmed: true, reason: "独立库数据核对通过" });
  let resumed = false, rollbackChecked = false;
  for (let n = 0; n < 25 && job.state !== "complete"; n++) {
    if (job.state === "review") await approve();
    else if (job.state === "validating") await advance("validate");
    else {
      if (!rollbackChecked && job.phase === "product") {
        // Exercise the same service in a transaction with a one-shot failure
        // after PostgreSQL has inserted the last set of per-record results.
        const { PostgresDatabase } = await import("../db/postgres-compat.ts");
        const { requireCompanyPermission } = await import("../lib/auth.ts");
        const { changeMigration } = await import("../lib/growth-migration-service.ts");
        const ctx = await requireCompanyPermission(req(path),companyId,"migrations.commit");
        const pool = runtime.getPostgresPool(), client = await pool.connect();
        let interrupted = false;
        try {
          await client.query("BEGIN");
          const wrapped = new PostgresDatabase(pool,{ query: async (sql, values) => {
            const result = await client.query(sql, values);
            if (sql.startsWith("INSERT INTO migration_results") && result.rowCount === 500) {
              interrupted = true;
              throw new Error("test-only interruption");
            }
            return result;
          } }, true);
          const result = await changeMigration(wrapped,{ companyId, user:ctx.user, permissions:ctx.permissions },{ id, revision:job.revision, action:"commit" });
          assert.equal(interrupted, true);
          assert.equal(result.state, "blocked");
          for (const [sql,value] of [
            ["SELECT count(*)::int AS n FROM products WHERE company_id=? AND code LIKE ?", "P"+token.toUpperCase()+"%"],
            ["SELECT count(*)::int AS n FROM product_external_codes WHERE company_id=? AND source_system=?", provider],
            ["SELECT count(*)::int AS n FROM migration_entity_links WHERE company_id=? AND entity_type='product' AND source_provider=?",provider],
          ]) assert.equal((await wrapped.prepare(sql).bind(companyId,value).first()).n, 0);
          rollbackChecked = true;
        } finally { await client.query("ROLLBACK"); client.release(); }
      }
      const before = job.revision;
      await advance("commit");
      await call({ id, revision: before, action: "commit" }, "", 409);
      if (job.phase === "product" && job.state === "approved") {
        await logIn(); resumed = true;
        assert.equal((await read(id)).batches.filter(b => b.state === "committed").length, 3);
      }
    }
  }
  assert.equal(job.state, "complete");
  assert.equal(resumed, true);
  assert.equal(rollbackChecked, true);
  assert.equal(await count(), 5);
  const bulkId = job.batches.find(b => b.rowCount===500).projectId;
  const evidence = await db.prepare(`SELECT count(DISTINCT r.id)::int AS records,count(DISTINCT v.id)::int AS versions,
    count(DISTINCT p.id)::int AS products,count(DISTINCT a.id)::int AS aliases,count(DISTINCT l.id)::int AS links
    FROM migration_records r
    JOIN migration_record_versions v ON v.company_id=r.company_id AND v.record_id=r.id AND v.revision IN (1,2) AND v.snapshot_encrypted LIKE 'v1:%'
    JOIN migration_results m ON m.company_id=r.company_id AND m.record_id=r.id AND m.action='create'
    JOIN products p ON p.company_id=m.company_id AND p.id=m.local_entity_id::int
    JOIN migration_entity_links l ON l.company_id=r.company_id AND l.record_id=r.id AND l.local_entity_id=p.id
    JOIN product_external_codes a ON a.company_id=p.company_id AND a.product_id=p.id AND a.external_code=l.external_key
    WHERE r.company_id=? AND r.project_id=? AND r.status='committed' AND r.revision=3`).bind(companyId,bulkId).first();
  assert.deepEqual(evidence,{records:500,versions:1000,products:500,aliases:500,links:500});
  const order = job.batches.at(-1).report;
  assert.deepEqual([order.orders, order.lines, order.outputs, order.amountIncludingTax, order.amountExcludingTax, order.taxAmount], [1,1,1,"113.00","100.00","13.00"]);
  const saved = await db.prepare("SELECT order_date,amount_including_tax::text AS total,migration_mode FROM orders WHERE company_id=? AND id=?").bind(companyId, order.ids[0]).first();
  assert.deepEqual(saved, { order_date: "2024-02-01", total: "113.00", migration_mode: "archive_only" });
  const reused = await call(await file("SO-" + token + "B", 112), "", 201);
  job = await read(reused.id);
  assert.equal(job.previousRevision, 1);
  assert.ok(job.changes.every(changes => !changes.length));
  assert.deepEqual(job.config, config);
  await advance("confirm", { config, templateRevision: 1, confirmed: true });
  await advance("validate");
  assert.equal(job.batches[0].report.reused, 1);
  await approve(); await advance("commit");
  assert.equal(job.batches[0].report.reused, 1);
  for (let n = 0; n < 10 && job.phase !== "orders"; n++) {
    if (job.state === "review") await approve();
    else await advance(job.state === "validating" ? "validate" : "commit");
  }
  assert.equal(job.phase, "orders");
  assert.equal(job.batches.filter(b => b.state === "committed").reduce((s,b) => s + b.report.reused, 0), 503);
  const blocked = await call({ action: "validate", id: job.id, revision: job.revision });
  assert.equal(blocked.state, "blocked");
  job = await read(job.id);
  assert.match(job.batches.at(-1).report.issues.join(" "), /明细合计/);
  assert.equal((await db.prepare("SELECT count(*)::int AS n FROM migration_order_groups WHERE company_id=? AND source_provider=?").bind(companyId, provider).first()).n, 1);
  await call({ id: job.id, revision: job.revision, action: "approve", confirmed: true, reason: "禁止越过校验" }, "", 409);
  assert.equal((await read((await call(await file("SO-" + token, 113, "v2"), "", 201)).id)).previousRevision, 0);
  const denied = await api.GET(req(path.replace("=" + companyId, "=2147483000") + "&id=" + id));
  assert.equal(denied.status, 403);
});
