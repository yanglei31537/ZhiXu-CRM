import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-historical-order-migration-validation")) throw new Error("Explicit isolated validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 allowed");
const name = `zhixu_validation_history_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_history_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }); let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 10 });
  pool.on("error", error => console.error(`Isolated validation pool error ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  if (!(await pool.query("SELECT to_regclass('migration_order_groups') AS t")).rows[0].t) await pool.query(await readFile(new URL("../drizzle-postgres/0050_historical_order_migration.sql", import.meta.url), "utf8"));
  if (process.argv.includes("--candidate-0051") && !(await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='migration_order_groups' AND column_name='creation_transaction_id'")).rowCount) await pool.query(await readFile(new URL("../drizzle-postgres/0051_historical_order_group_validation.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { encryptSecret, decryptSecret } = await import("../lib/secrets.ts");
  const { getHistoricalOrderMigration: get, commitHistoricalOrderMigration: commit } = await import("../lib/historical-order-migration-service.ts");
  const { mutateOrderOpening } = await import("../lib/order-history-service.ts");
  const { getOrderMigrationProvenance } = await import("../lib/order-migration-provenance.ts");
  const { getOrderList } = await import("../lib/order-list-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const count = async table => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('历史归档验证公司','TESTCOMPANY0000001')"), foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-owner','历史核对管理员',0)"), displayName: "历史核对管理员" };
  const other = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-admin','其他管理员',0)"), displayName: "其他管理员" };
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-operator','历史操作员',0)");
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('history-bootstrap','启动检查','platform_admin',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'admin','active'),($1,$4,'operator','active')", [companyId, actor.id, other.id, operator]);
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','集团')", [companyId]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C1','主体一')", [companyId, group]);
  const customer2 = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C2','主体二')", [companyId, group]);
  const dept = await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'D1','采购部')", [companyId, group, customer]);
  await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'D2','其他主体部门')", [companyId, group, customer2]);
  const foreignGroup = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'FG','隔离集团')", [foreign]);
  await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'FC','隔离客户')", [foreign, foreignGroup]);
  const params = extra => new URLSearchParams({ companyId: String(companyId), currency: "CNY", priceBasis: "tax_inclusive", ...extra });
  const project = async (provider = `provider-${randomUUID()}`) => { const id = `MIG-${randomUUID()}`; await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,'历史完整来源',$3,'ready',$4)", [id, companyId, provider, actor.id]); return id; };
  const stage = async (projectId, entity, normalized, opt = {}) => {
    const file = `FILE-${randomUUID()}`, document = `DOC-${randomUUID()}`, sheet = opt.sheet ?? "销售明细", row = opt.row ?? 7;
    await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'isolated-only','十年历史表.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',100)", [document, companyId]);
    await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,'orders','xlsx',$5,'ready')", [file, companyId, projectId, document, createHash('sha256').update(file).digest('hex')]);
    const proposed = { fieldMapping: Object.fromEntries(Object.keys(normalized).map(k => [k,k])), fieldMappingDirection: "source_to_target", workspace: { initialized: true, decision: opt.decision ?? "create" } };
    const id = await insert("INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,normalized_json,custom_values_json,proposed_json,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'blocked')", [companyId, projectId, file, sheet, row, entity, await encryptSecret(JSON.stringify({ values: normalized, source: { sourceDocumentId: document, sheetName: sheet, rowNumber: row, excelDateSystem: opt.excelDateSystem ?? "1900" } })), JSON.stringify(normalized), JSON.stringify(opt.customValues ?? {}), JSON.stringify(proposed)]);
    return { id, file, document, normalized };
  };
  const line = (key, extra = {}) => ({ externalOrderKey: key, orderNumber: `SO-${key}`, externalLineKey: "1", customerCode: "C1", departmentCode: "D1", orderDate: "2016-02-29", status: "completed", invoiceStatus: "issued", paymentStatus: "partial", productCode: "旧商品001", productName: "历史纸张", specification: "A4", quantity: "1", unit: "箱", unitPrice: "113", amountExcludingTax: "100", taxAmount: "13", amountIncludingTax: "113", taxRate: "0.13", ...extra });
  const input = async (id, keys) => { const p = await get(db, companyId, id, params()); return { companyId, projectRevision: p.projectRevision, requestId: randomUUID(), mode: "archive_only", reason: "已核对完整原单及分拆归属", currency: "CNY", priceBasis: "tax_inclusive", groups: p.groups.filter(g => !keys || keys.includes(g.externalOrderKey)).map(g => ({ externalOrderKey: g.externalOrderKey, groupFingerprint: g.groupFingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" })) }; };
  const ctx = id => ({ params: Promise.resolve({ id }) });
  const sessions = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '30 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await sessions(actor.id), operatorCookie = await sessions(operator);
  const getRoute = await import("../app/api/migrations/projects/[id]/orders/route.ts"), postRoute = await import("../app/api/migrations/projects/[id]/orders/commit/route.ts");
  const orderDetailRoute = await import("../app/api/orders/[id]/route.ts");
  const request = (id, body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(`http://127.0.0.1:3001/api/migrations/projects/${id}/orders${body ? '/commit' : `?${params()}`}`, { method: body ? "POST" : "GET", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const post = async (id, body, cookie, origin) => { const res = await postRoute.POST(request(id, body, cookie, origin), ctx(id)); return { status: res.status, body: await res.json() }; };

  const provider = "原服务商/账套A", p1 = await project(provider), key = "original/UUID/2016";
  const header = await stage(p1, "order", { externalOrderKey: key, orderNumber: `SO-${key}`, orderDate: "2016-02-29", sourceLineCount: 3, amountExcludingTax: "300", taxAmount: "32", amountIncludingTax: "332" }, { sheet: "总表", row: 4 });
  const one = await stage(p1, "order_item", line(key), { sheet: "A部门", row: 7 });
  const two = await stage(p1, "order_item", line(key, { externalLineKey: "2", quantity: "2", unitPrice: "53", taxRate: "0.06", taxAmount: "6", amountIncludingTax: "106" }), { sheet: "B部门", row: 7 });
  await stage(p1, "order_item", line(key, { externalLineKey: "3", customerCode: "C2", departmentCode: "D2" }), { sheet: "主体二", row: 7 });
  let preview = await get(db, companyId, p1, params({ externalOrderKey: key }));
  assert.equal(preview.groups[0].state, "ready", JSON.stringify(preview.groups[0].issues)); assert.equal(preview.groups[0].partitions.length, 3);
  assert.equal(preview.groups[0].amountIncludingTax, "332.00"); assert.equal(preview.groups[0].lines.length, 3); assert.equal(preview.groups[0].sourceRecords[0].fileName, "十年历史表.xlsx");
  assert.equal((await get(db, companyId, p1, params())).groups[0].lines.length, 0);
  pass("preview groups all files and sheets, exact historical date, three legal subject/department/tax partitions and exact source amounts");
  const initial = await input(p1), beforeUsers = await count("users"), first = await post(p1, initial);
  assert.equal(first.status, 201, JSON.stringify(first.body)); assert.equal(first.body.replayed, false); assert.equal(first.body.results[0].orders.length, 3);
  if (process.argv.includes("--candidate-0051-upgrade-existing") && !(await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='migration_order_groups' AND column_name='creation_transaction_id'")).rowCount) {
    const beforeUpgrade = (await pool.query("SELECT id,source_snapshot_encrypted,group_fingerprint,amount_including_tax::text FROM migration_order_groups ORDER BY id")).rows;
    await pool.query(await readFile(new URL("../drizzle-postgres/0051_historical_order_group_validation.sql", import.meta.url), "utf8"));
    assert.deepEqual((await pool.query("SELECT id,source_snapshot_encrypted,group_fingerprint,amount_including_tax::text FROM migration_order_groups ORDER BY id")).rows, beforeUpgrade);
    assert.ok((await pool.query("SELECT creation_transaction_id>0 AND creation_transaction_id<>txid_current() AS prior FROM migration_order_groups")).rows.every(r => r.prior));
    pass("0051 upgrade backfills prior groups without changing snapshots or amounts, and committed creation IDs cannot match later transactions");
  }
  assert.equal(await count("orders"), 3); assert.equal(await count("order_items"), 3); assert.equal(await count("migration_order_sources"), 4);
  assert.equal(await count("migration_results"), 4); assert.equal(await count("migration_record_versions"), 4);
  const originals = (await pool.query("SELECT order_date::text,migration_mode,amount_including_tax::text,invoice_status,payment_status FROM orders")).rows;
  assert.ok(originals.every(o => o.order_date === "2016-02-29" && o.migration_mode === "archive_only" && o.invoice_status === "issued" && o.payment_status === "partial"));
  for (const table of ["inventory_movements", "inventory_balances", "sales_shipments", "settlement_bills", "settlement_payments", "invoice_requests"]) assert.equal(await count(table), 0, table);
  assert.equal(await count("users"), beforeUsers);
  assert.equal((await pool.query("SELECT status FROM migration_projects WHERE id=$1", [p1])).rows[0].status, "committed");
  assert.ok((await pool.query("SELECT status FROM migration_files WHERE project_id=$1", [p1])).rows.every(f => f.status === "committed"));
  pass("real HTTP first commit creates archived orders and source snapshots, synchronizes project/file state, and never replays stock/cash/invoice/accounts");
  const repeated = await Promise.all(Array.from({ length: 5 }, () => post(p1, initial)));
  assert.ok(repeated.every(x => x.status === 200 && x.body.replayed)); assert.equal(await count("orders"), 3);
  await assert.rejects(commit(db, companyId, p1, other, initial), e => e.status === 409 && e.code === "idempotency_conflict");
  assert.equal((await post(p1, { ...initial, reason: "更改本次核对说明" })).status, 409);
  assert.equal((await get(db, companyId, p1, params())).groups[0].state, "committed");
  assert.equal((await get(db, companyId, p1, params())).groups[0].partitions.length, 3);
  for (const order of first.body.results[0].orders) {
    const trace = await getOrderMigrationProvenance(db, companyId, order.id);
    assert.equal(trace.originalAmountIncludingTax, "332.00"); assert.equal(trace.relatedOrders.length, 3); assert.equal(trace.sourceRows.length, 2);
    assert.equal(trace.sourceRows.filter(r => r.entityType === "order").length, 1);
    assert.ok(trace.sourceRows.every(r => r.fileName === "十年历史表.xlsx"));
    assert.doesNotMatch(JSON.stringify(trace), /source_snapshot_encrypted|rawEncrypted|normalized_json/);
  }
  assert.equal(await getOrderMigrationProvenance(db, foreign, first.body.results[0].orders[0].id), null);
  pass("durable actor/content-bound replay survives concurrent duplicate requests without another order or source receipt");

  const source = (await pool.query("SELECT * FROM migration_order_sources WHERE record_id=$1", [one.id])).rows[0];
  assert.equal(source.source_row_number, 7); assert.equal(source.source_sheet, "A部门"); assert.equal(source.source_document_id, one.document);
  const item = (await pool.query("SELECT * FROM order_items WHERE id=$1", [source.order_item_id])).rows[0]; assert.equal(item.product_id, null); assert.equal(item.unit, "箱"); assert.equal(item.source_row_number, null);
  const snapshot = JSON.parse(await decryptSecret(source.source_snapshot_encrypted)); assert.equal(snapshot.normalized.productCode, "旧商品001");
  for (const table of ["migration_order_groups", "migration_order_outputs", "migration_order_sources"]) await assert.rejects(pool.query(`DELETE FROM ${table}`), /immutable/);
  await assert.rejects(pool.query("UPDATE migration_order_sources SET source_sheet='篡改'"), /immutable/);
  await assert.rejects(pool.query("INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,external_line_key,order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted) SELECT company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,'extra',order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted FROM migration_order_sources WHERE record_id=$1", [one.id]));
  pass("source coordinates preserve same row numbers on separate sheets, unbound SKU text, encrypted immutable snapshots and one-to-one item provenance");

  for (const output of first.body.results[0].orders) {
    const response = await orderDetailRoute.GET(new Request(`http://127.0.0.1:3001/api/orders/${output.id}`, { headers: { Cookie: ownerCookie } }), ctx(String(output.id)));
    assert.equal(response.status, 200, await response.clone().text()); const detail = (await response.json()).order;
    assert.equal(detail.migrationMode, "archive_only"); assert.equal(detail.orderDate, "2016-02-29");
    assert.equal(detail.migrationProvenance.originalAmountIncludingTax, "332.00"); assert.equal(detail.migrationProvenance.relatedOrders.length, 3);
    const expected = (await pool.query("SELECT s.source_document_id,s.source_sheet,s.source_row_number,i.quantity::text,i.unit_price::text,i.amount_including_tax::text FROM migration_order_sources s JOIN order_items i ON i.id=s.order_item_id AND i.company_id=s.company_id WHERE s.order_id=$1 AND s.company_id=$2", [output.id, companyId])).rows;
    assert.equal(detail.items.length, expected.length);
    for (let i=0; i<expected.length; i++) {
      assert.equal(detail.items[i].sourceDocumentId, expected[i].source_document_id); assert.equal(detail.items[i].sourceSheet, expected[i].source_sheet); assert.equal(detail.items[i].sourceRow, expected[i].source_row_number);
      assert.equal(detail.items[i].quantity, expected[i].quantity); assert.equal(detail.items[i].unitPrice, expected[i].unit_price); assert.equal(detail.items[i].amountIncludingTax, expected[i].amount_including_tax);
      assert.equal(typeof detail.items[i].quantity, "string"); assert.equal(typeof detail.items[i].taxRate, "string");
    }
  }
  const initialList = await getOrderList(db, companyId, new URLSearchParams({ page: "1", pageSize: "200" }));
  assert.equal(initialList.total, 3); assert.deepEqual(initialList.orders.map(o => Number(o.id)), first.body.results[0].orders.map(o => o.id).sort((a,b) => b-a));
  for (const o of initialList.orders) for (const i of o.items) {
    const s = (await pool.query("SELECT source_document_id,source_sheet,source_row_number FROM migration_order_sources WHERE order_item_id=$1 AND company_id=$2", [i.id, companyId])).rows[0];
    assert.equal(i.sourceDocumentId, s.source_document_id); assert.equal(i.sourceSheet, s.source_sheet); assert.equal(i.sourceRow, s.source_row_number);
  }
  pass("real orders detail GET keeps decimal strings and original sheet coordinates; list source joins return each item once with stable same-day ID ordering");

  const p2 = await project(provider); await stage(p2, "order_item", line(key));
  preview = await get(db, companyId, p2, params()); assert.ok(preview.groups[0].issues.some(i => i.code === "historical_source_already_archived"));
  assert.equal((await post(p2, await input(p2))).status, 409);
  await assert.rejects(get(db, foreign, p1, params()), e => e.status === 404);
  const p3 = await project(); await stage(p3, "order_item", line("foreign", { customerCode: "FC", departmentCode: "" }));
  await stage(p3, "order_item", line("dept-mismatch", { departmentCode: "D2" }));
  preview = await get(db, companyId, p3, params()); assert.ok(preview.groups.every(g => g.state === "blocked"));
  assert.ok(preview.groups.flatMap(g => g.issues).some(i => i.code === "historical_customer_unresolved")); assert.ok(preview.groups.flatMap(g => g.issues).some(i => i.code === "historical_department_unresolved"));
  pass("stable provider/source identity prevents cross-project reimport; tenant/customer/department boundaries reject foreign or wrong-subject matches");

  const p4 = await project(), skip = await stage(p4, "order_item", line("skip"), { decision: "skip" });
  preview = await get(db, companyId, p4, params()); assert.ok(preview.groups[0].issues.some(i => i.code === "historical_order_incomplete"));
  assert.equal((await post(p4, { ...await input(p4), recordIds: [skip.id] })).status, 400);
  const p5 = await project(), mutable = await stage(p5, "order_item", line("change")); let payload = await input(p5);
  await pool.query("UPDATE migration_records SET revision=revision+1 WHERE id=$1", [mutable.id]);
  assert.equal((await post(p5, payload)).body.code, "historical_preview_changed");
  payload = await input(p5); await pool.query("UPDATE migration_projects SET revision=revision+1 WHERE id=$1", [p5]);
  assert.equal((await post(p5, payload)).body.code, "historical_project_revision_conflict");
  pass("skip lines and record subsets cannot masquerade as complete originals; stale source fingerprints and project revisions fail closed");

  const p6 = await project(); await stage(p6, "order_item", line("atomic-A")); await stage(p6, "order_item", line("atomic-B"));
  const atomicInput = await input(p6), beforeOrders = await count("orders"), beforeSources = await count("migration_order_sources"), beforeResults = await count("migration_results");
  await pool.query("ALTER TABLE migration_order_groups ADD CONSTRAINT isolated_reject_second_group CHECK(external_order_key<>'atomic-B')");
  await assert.rejects(commit(db, companyId, p6, actor, atomicInput));
  assert.equal(await count("orders"), beforeOrders); assert.equal(await count("migration_order_sources"), beforeSources); assert.equal(await count("migration_results"), beforeResults);
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM migration_workspace_requests WHERE request_id=$1", [atomicInput.requestId])).rows[0].n), 0);
  assert.ok((await pool.query("SELECT status,revision FROM migration_records WHERE project_id=$1", [p6])).rows.every(r => r.status === "blocked" && r.revision === 1));
  await pool.query("ALTER TABLE migration_order_groups DROP CONSTRAINT isolated_reject_second_group");
  assert.equal((await commit(db, companyId, p6, actor, atomicInput)).results.length, 2);
  pass("a late second-group SQL failure rolls back first-group orders, traces, revisions and request receipt; same request retries successfully");

  const p7 = await project(); await stage(p7, "order_item", line("custom")); const customInput = await input(p7);
  const def = await insert("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type,required) VALUES ($1,'order_item','source_type','来源分类','text',1)", [companyId]);
  const blocked = await post(p7, customInput); assert.equal(blocked.status, 409); assert.ok(blocked.body.detail.issues.some(i => i.code === "historical_custom_invalid"));
  await pool.query("UPDATE custom_field_definitions SET required=0 WHERE id=$1", [def]);
  assert.equal((await post(p7, customInput)).body.code, "historical_preview_changed");
  await commit(db, companyId, p7, actor, await input(p7));
  pass("commit rechecks current typed custom-field requirements and definition fingerprints rather than trusting an old preview");

  const archiveId = first.body.results[0].orders[0].id;
  const amountBefore = (await pool.query("SELECT amount_including_tax::text AS amount FROM migration_order_groups WHERE id=$1", [first.body.results[0].sourceGroupId])).rows[0].amount;
  const opening = await mutateOrderOpening(db, companyId, archiveId, actor, { companyId, action: "initialize", requestId: randomUUID(), revision: 1, reason: "截止日尚有未结余额", cutoffDate: "2026-01-01", outstandingAmount: "10.00", sourceReference: "客户书面对账确认" });
  assert.equal(opening.migrationMode, "opening_outstanding"); assert.equal(await count("settlement_bills"), 1); assert.equal(await count("settlement_payments"), 0);
  assert.equal((await pool.query("SELECT amount_including_tax::text AS amount FROM migration_order_groups WHERE id=$1", [first.body.results[0].sourceGroupId])).rows[0].amount, amountBefore);
  await db.transaction(async tx => { await tx.prepare("UPDATE orders SET amount_excluding_tax=amount_excluding_tax+1,amount_including_tax=amount_including_tax+1,revision=revision+1 WHERE id=?").bind(archiveId).run(); await tx.prepare("UPDATE order_items SET amount_excluding_tax=amount_excluding_tax+1,amount_including_tax=amount_including_tax+1 WHERE order_id=?").bind(archiveId).run(); });
  assert.equal((await pool.query("SELECT amount_including_tax::text AS amount FROM migration_order_groups WHERE id=$1", [first.body.results[0].sourceGroupId])).rows[0].amount, amountBefore);
  pass("source evidence remains immutable while legal later opening-outstanding and current-order correction do not rewrite original archived totals");

  const p8 = await project(); await stage(p8, "order_item", line("auth")); const authInput = await input(p8);
  assert.equal((await post(p8, authInput, operatorCookie)).status, 403);
  assert.equal((await post(p8, authInput, ownerCookie, "https://hostile.example")).status, 403);
  assert.equal((await post(p8, { ...authInput, companyId: foreign })).status, 403);
  const badGet = new Request(`http://127.0.0.1:3001/api/migrations/projects/${p8}/orders?${params()}&page=1&page=2`, { headers: { Cookie: ownerCookie } });
  assert.equal((await getRoute.GET(badGet, ctx(p8))).status, 400);
  const deniedGet = new Request(`http://127.0.0.1:3001/api/migrations/projects/${p8}/orders?companyId=${foreign}`, { headers: { Cookie: ownerCookie } });
  assert.equal((await getRoute.GET(deniedGet, ctx(p8))).status, 403);
  assert.equal((await getRoute.GET(request(p8), ctx(p8))).status, 200);
  pass("real authenticated HTTP handlers enforce explicit commit/correct permissions, origin, tenant and parameter validation");

  const p9 = await project(); await stage(p9, "order_item", line("same-po-A", { customerOrderNumber: "PO-REPEAT" })); await stage(p9, "order_item", line("same-po-B", { customerOrderNumber: "PO-REPEAT" }));
  const duplicateBatch = await post(p9, await input(p9)); assert.equal(duplicateBatch.status, 409); assert.equal(duplicateBatch.body.code, "historical_business_duplicate");
  const p10 = await project(); await stage(p10, "order_item", line("shape", { arbitraryRole: "owner" }));
  preview = await get(db, companyId, p10, params()); assert.ok(preview.groups[0].issues.some(i => ["historical_unknown_field", "migration_mapping_direction_review"].includes(i.code)));
  assert.equal((await post(p10, await input(p10))).status, 409);
  pass("duplicate business identities within a batch and unknown/mis-mapped fields cannot silently create another order or account mutation");

  const p11 = await project(), sqlBefore = await count("migration_order_groups");
  await assert.rejects(pool.query("INSERT INTO migration_order_groups(company_id,project_id,source_provider,external_order_key,group_fingerprint,source_order_number,business_date,currency,price_basis,line_count,header_count,output_count,amount_excluding_tax,tax_amount,amount_including_tax,source_snapshot_encrypted,reason,created_by_user_id) VALUES ($1,$2,'direct','incomplete',$3,'incomplete','2016-01-01','CNY','tax_inclusive',1,0,1,100,13,113,'not-used','不完整直接写入',$4)", [companyId, p11, 'a'.repeat(64), actor.id]), /complete group/);
  assert.equal(await count("migration_order_groups"), sqlBefore);
  assert.equal((await pool.query("SELECT customer_id,org_unit_id FROM orders WHERE id=$1", [source.order_id])).rows[0].customer_id, customer);
  assert.equal((await pool.query("SELECT source_row_number FROM migration_order_sources WHERE record_id=$1", [two.id])).rows[0].source_row_number, 7);
  assert.ok(header.id > 0 && dept > 0);
  pass("deferred database completeness constraint rejects raw SQL partial original groups without making historical sources mutable");

  const sortProject = await project();
  await stage(sortProject, "order_item", line("newer-source", { orderDate: "2020-01-01" }));
  await stage(sortProject, "order_item", line("older-source", { orderDate: "2010-01-01" }));
  const sortedResult = await commit(db, companyId, sortProject, actor, await input(sortProject));
  const olderId = sortedResult.results.find(r => r.externalOrderKey === "older-source").orders[0].id;
  const newerId = sortedResult.results.find(r => r.externalOrderKey === "newer-source").orders[0].id;
  assert.ok(olderId > newerId, "fixture creates older business date later so creation order cannot pass as date order");
  const all = await getOrderList(db, companyId, new URLSearchParams({ page: "1", pageSize: "200" }));
  assert.equal(Number(all.orders[0].id), newerId); assert.equal(Number(all.orders.at(-1).id), olderId);
  const dateQuery = { dateFrom: "2016-02-29", dateTo: "2016-02-29", pageSize: "200", page: "1" };
  const sameDate = await getOrderList(db, companyId, new URLSearchParams(dateQuery));
  const expectedIds = sameDate.orders.map(o => Number(o.id)).sort((a,b) => b-a);
  assert.deepEqual(sameDate.orders.map(o => Number(o.id)), expectedIds);
  for (let page=1; page<=Math.min(3, sameDate.total); page++) {
    const single = await getOrderList(db, companyId, new URLSearchParams({ ...dateQuery, page: String(page), pageSize: "1" }));
    assert.equal(Number(single.orders[0].id), expectedIds[page-1]); assert.equal(single.total, sameDate.total);
  }
  assert.equal((await getOrderList(db, foreign, new URLSearchParams({ page: "1" }))).total, 0);
  pass("ten-year history sorts by original business date, not import time, with stable ID tie-breaks across pages and tenant isolation");

  const candidate51 = Boolean((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='migration_order_groups' AND column_name='creation_transaction_id'")).rowCount);
  if (candidate51) {
    await assert.rejects(pool.query("INSERT INTO migration_order_outputs(company_id,group_id,order_id,partition_key,source_snapshot_encrypted) SELECT company_id,group_id,order_id,'later-transaction','not-used' FROM migration_order_outputs LIMIT 1"), /original transaction/);
    await assert.rejects(pool.query("INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,external_line_key,order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted) SELECT company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,'later-transaction',order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted FROM migration_order_sources WHERE order_item_id IS NOT NULL LIMIT 1"), /original transaction/);
    pass("0051 creation transaction affinity forbids adding output or source members to previously committed groups");
    const sealedProject = await project(), selectedRow = await stage(sealedProject, "order_item", line("constraint-seal")), spare = await stage(sealedProject, "order_item", line("spare-original"));
    const sealInput = await input(sealedProject, ["constraint-seal"]); let intercepted = false;
    const verifyAfterImmediate = async tx => {
      await tx.prepare("SET CONSTRAINTS ALL IMMEDIATE").run();
      await tx.prepare("SET CONSTRAINTS ALL DEFERRED").run();
      const saved = await tx.prepare("SELECT * FROM migration_order_sources WHERE company_id=? AND record_id=?").bind(companyId, selectedRow.id).first();
      const tryAfterValidation = async (sql, values, pattern) => {
        await tx.prepare("SAVEPOINT historical_count_attack").run();
        await assert.rejects(tx.prepare(sql).bind(...values).run(), pattern);
        await tx.prepare("ROLLBACK TO SAVEPOINT historical_count_attack").run();
        await tx.prepare("RELEASE SAVEPOINT historical_count_attack").run();
      };
      await tryAfterValidation("INSERT INTO migration_order_outputs(company_id,group_id,order_id,partition_key,source_snapshot_encrypted) VALUES (?,?,?,'extra-output','not-used')", [companyId, saved.group_id, saved.order_id], /output count exceeds declared/);
      await tryAfterValidation("INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted) VALUES (?,?,?,?,1,?,'order',?,?,'销售明细',7,'not-used')", [companyId, saved.group_id, sealedProject, spare.id, 'b'.repeat(64), spare.document, spare.file], /source count exceeds declared/);
      await tryAfterValidation("INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,external_line_key,order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted) VALUES (?,?,?,?,1,?,'order_item','extra-line',?,?,?,?,'销售明细',7,'not-used')", [companyId, saved.group_id, sealedProject, spare.id, 'b'.repeat(64), saved.order_id, saved.order_item_id, spare.document, spare.file], /source count exceeds declared/);
      // Repeated immediate/deferred toggles cannot undo the hard member-count bounds.
      await tx.prepare("SET CONSTRAINTS ALL IMMEDIATE").run(); await tx.prepare("SET CONSTRAINTS ALL DEFERRED").run();
      intercepted = true;
    };
    const interceptedDb = { transaction: callback => db.transaction(tx => callback(new Proxy(tx, {
      get(object, property) {
        if (property === "prepare") return sql => {
          if (!sql.startsWith("INSERT INTO migration_workspace_requests")) return tx.prepare(sql);
          return { bind: (...values) => ({ run: async () => { await verifyAfterImmediate(tx); return tx.prepare(sql).bind(...values).run(); } }) };
        };
        const value = Reflect.get(object, property); return typeof value === "function" ? value.bind(object) : value;
      },
    }))) };
    const sealed = await commit(interceptedDb, companyId, sealedProject, actor, sealInput);
    assert.ok(intercepted); assert.equal(sealed.results.length, 1);
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM migration_order_sources WHERE group_id=$1", [sealed.results[0].sourceGroupId])).rows[0].n), 1);
    assert.equal((await pool.query("SELECT status FROM migration_records WHERE id=$1", [spare.id])).rows[0].status, "blocked");
    pass("0051 remains safe after early SET CONSTRAINTS IMMEDIATE/DEFERRED: extra header, line and output writes are rejected before the final commit");
    const bulkProject = await project(), bulkA = await stage(bulkProject, "order_item", line("bulk-source-a")), bulkB = await stage(bulkProject, "order_item", line("bulk-source-b"));
    const insertBulkGroup = async tx => Number((await tx.prepare("INSERT INTO migration_order_groups(company_id,project_id,source_provider,external_order_key,group_fingerprint,source_order_number,business_date,currency,price_basis,line_count,header_count,output_count,amount_excluding_tax,tax_amount,amount_including_tax,source_snapshot_encrypted,reason,created_by_user_id) VALUES (?,?,'bulk-validation','original',?,'bulk','2016-02-29','CNY','tax_inclusive',1,0,1,100,13,113,'not-used','多行写入计数验证',?) RETURNING id").bind(companyId, bulkProject, 'f'.repeat(64), actor.id).first()).id);
    const insertBulkOrder = async (tx, number) => Number((await tx.prepare("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status,migration_mode) VALUES (?,?,?,?,'2016-02-29',100,13,113,0.13,'completed','pending','unpaid','archive_only') RETURNING id").bind(companyId, number, group, customer).first()).id);
    await assert.rejects(db.transaction(async tx => {
      const gid = await insertBulkGroup(tx), a = await insertBulkOrder(tx, `BULK-A-${randomUUID()}`), b = await insertBulkOrder(tx, `BULK-B-${randomUUID()}`);
      await assert.rejects(tx.prepare("INSERT INTO migration_order_outputs(company_id,group_id,order_id,partition_key,source_snapshot_encrypted) VALUES (?,?,?,'a','not-used'),(?,?,?,'b','not-used')").bind(companyId,gid,a,companyId,gid,b).run(), /output count exceeds declared/);
      throw new Error("rollback bulk output validation");
    }), /rollback bulk output validation/);
    await assert.rejects(db.transaction(async tx => {
      const gid = await insertBulkGroup(tx), orderId = await insertBulkOrder(tx, `BULK-S-${randomUUID()}`);
      await tx.prepare("INSERT INTO migration_order_outputs(company_id,group_id,order_id,partition_key,source_snapshot_encrypted) VALUES (?,?,?,'a','not-used')").bind(companyId,gid,orderId).run();
      const items = (await tx.prepare("INSERT INTO order_items(company_id,order_id,line_number,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) SELECT ?,?,n,'测试商品',1,'件',113,100,13,113,0.13 FROM generate_series(1,2) n RETURNING id").bind(companyId,orderId).all()).results;
      await assert.rejects(tx.prepare(`INSERT INTO migration_order_sources(company_id,group_id,project_id,record_id,record_revision,source_hash,entity_type,external_line_key,order_id,order_item_id,source_document_id,file_id,source_sheet,source_row_number,source_snapshot_encrypted)
        SELECT r.company_id,?,r.project_id,r.id,r.revision,?,'order_item',r.id::text,?,x.item_id,f.source_document_id,r.file_id,r.source_sheet,r.source_row_number,'not-used'
        FROM (VALUES (?::int,?::int),(?::int,?::int)) AS x(record_id,item_id) JOIN migration_records r ON r.id=x.record_id JOIN migration_files f ON f.id=r.file_id AND f.company_id=r.company_id`)
        .bind(gid,'d'.repeat(64),orderId,bulkA.id,items[0].id,bulkB.id,items[1].id).run(), /source count exceeds declared/);
      throw new Error("rollback bulk source validation");
    }), /rollback bulk source validation/);
    pass("0051 row-level BEFORE counts see earlier rows of the same bulk INSERT and reject extra outputs or source lines atomically");
  }
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed exact isolated historical migration database"); }
  await admin.end();
}
