import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-opening-output-validation")) throw new Error("Explicit isolated opening output validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(original.hostname) && original.port === "55432", "Only local PostgreSQL 55432 is accepted");
const name = `zhixu_validation_open_output_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_open_output_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }), savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External network forbidden in isolated validation"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateInventoryOpening, getInventoryOpenings } = await import("../lib/inventory-opening-service.ts");
  const { generateOpeningOutput, parseOpeningOutput } = await import("../lib/inventory-opening-output.ts");
  const { encryptSecret } = await import("../lib/secrets.ts");
  const { GET } = await import("../app/api/inventory/opening/output/route.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('输出隔离测试公司','TESTCOMPANY0000001')"), foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其它公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('opening-output-owner','输出所有者','platform_admin',0)");
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-output-viewer','无导出权限',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'operator'),($4,$2,'owner')", [companyId, owner, viewer, foreign]);
  const actor = { id: owner, displayName: "输出所有者" };
  const warehouse = async (company = companyId) => insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,$2,'原始仓库快照')", [company, randomUUID()]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'00123',$2,'件')", [companyId, '<script>bad()</script>原商品']);
  const product2 = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'PRECISION','大数商品','件')", [companyId]);
  const warehouseId = await warehouse();
  const lines = [{ productId, unit: "件", quantity: "3", unitCost: "1.234567", sourceAmount: "3.70" }, { productId: product2, unit: "件", quantity: "99999999999999.999999", unitCost: "0.000001", sourceAmount: "100000000.00" }];
  const call = body => mutateInventoryOpening(db, companyId, actor, { companyId, requestId: randomUUID(), reason: "输出验证原账核对", ...body });
  const create = async extra => (await call({ action: "create", warehouseId, cutoffDate: "2026-01-01", costBasis: "book_cost", lines, ...extra })).opening;
  const act = async (opening, action, extra = {}) => (await call({ action, id: opening.id, revision: opening.revision, ...extra })).opening;
  const detailInput = (o, format = "csv", company = companyId) => parseOpeningOutput(new URLSearchParams({ companyId: String(company), id: String(o.id), revision: String(o.revision), format }));
  const listInput = extra => parseOpeningOutput(new URLSearchParams({ companyId: String(companyId), format: "csv", ...extra }));
  const exportDetail = (o, format = "csv") => generateOpeningOutput(db, detailInput(o, format), actor);
  const draft = await create({ reason: ' \t=HYPERLINK("evil.invalid")' });
  const csv = await exportDetail(draft), html = await exportDetail(draft, "html");
  assert.equal(csv.rowCount, 2); assert.ok(csv.body.includes("99999999999999.999999")); assert.ok(csv.body.includes("99999999.999999999999")); assert.ok(csv.body.includes("100000003.703700999999")); assert.ok(csv.body.includes("-0.003700999999"));
  assert.ok(csv.body.includes("' \t=HYPERLINK") || csv.body.includes("'=HYPERLINK")); assert.equal(csv.body.charCodeAt(0), 0xfeff);
  assert.ok(html.body.includes("&lt;script&gt;")); assert.ok(!html.body.includes("<script>")); assert.ok(html.body.includes("2026-01-01")); assert.ok(html.body.includes("不是售价"));
  assert.equal(csv.snapshotHash, html.snapshotHash);
  pass("real SQL retains full decimal precision, source-rounding differences, BOM/formula protection and safe print HTML");

  const approved = await act(draft, "approve"), reversed = await act(approved, "reverse", { businessDate: "2026-01-02" });
  const correction = await create({ correctsOpeningId: reversed.id });
  const trace = await exportDetail(reversed), corrected = await exportDetail(correction);
  assert.ok(trace.body.includes(`"${approved.documentId}"`)); assert.ok(trace.body.includes(`"${reversed.reversalDocumentId}"`)); assert.ok(trace.body.includes(`${correction.id}/${correction.openingNumber}/draft`));
  assert.ok(corrected.body.includes(`"${reversed.id}"`)); assert.ok(corrected.body.includes(`"${reversed.openingNumber}"`)); assert.ok(trace.body.includes("2026-01-02"));
  await assert.rejects(exportDetail(draft), e => e.code === "opening_output_revision_conflict" && e.status === 409);
  await assert.rejects(generateOpeningOutput(db, detailInput(reversed, "csv", foreign), actor), e => e.code === "opening_output_not_found");
  pass("current revision mismatch rejects stale export while reversal and correction source/document links remain exact");

  const another = await create({ warehouseId: await warehouse(), reason: "其它仓库筛选样本" });
  for (const filters of [{ status: "reversed" }, { warehouseId: String(warehouseId) }, { q: "原始仓库%" }, { q: "其它仓库筛选样本", status: "draft" }, { q: "never-existing" }]) {
    const expected = await getInventoryOpenings(db, companyId, new URLSearchParams({ pageSize: "100", ...filters }));
    const output = await generateOpeningOutput(db, listInput(filters), actor); assert.equal(output.rowCount, expected.total);
    for (const opening of expected.openings) assert.ok(output.body.includes(opening.openingNumber));
  }
  await pool.query("UPDATE warehouses SET name='当前新仓库名' WHERE id=$1", [warehouseId]);
  const preserved = await exportDetail(reversed); assert.ok(preserved.body.includes("原始仓库快照")); assert.ok(!preserved.body.includes("当前新仓库名"));
  pass("summary export matches real list filters including wildcard behavior and keeps warehouse identity snapshots");

  const projectId = `MIG-${randomUUID()}`, sourceId = `D-${randomUUID()}`, fileId = `F-${randomUUID()}`, sourceWarehouse = await warehouse();
  const code = (await pool.query("SELECT code FROM warehouses WHERE id=$1", [sourceWarehouse])).rows[0].code;
  await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,'来源项目','SOURCE-A','ready',$3)", [projectId, companyId, owner]);
  await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'isolated-only','opening.csv','text/csv',100)", [sourceId, companyId]);
  await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,'inventory_opening','csv',$5,'ready')", [fileId, companyId, projectId, sourceId, createHash("sha256").update(fileId).digest("hex")]);
  const normalized = { warehouseCode: code, productCode: "00123", unit: "件", quantity: "3", unitCost: "1.234567", sourceAmount: "3.70", costBasis: "book_cost", occurredAt: "2026-01-01" };
  const recordId = await insert("INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,normalized_json,proposed_json,status) VALUES ($1,$2,$3,'Sheet1',1,'inventory_opening',$4,$5,'{}','pending')", [companyId, projectId, fileId, await encryptSecret(JSON.stringify({ values: normalized })), JSON.stringify(normalized)]);
  const migration = (await call({ action: "create_from_migration", projectId, projectRevision: 1, warehouseId: sourceWarehouse, cutoffDate: "2026-01-01", costBasis: "book_cost" })).opening;
  const sourced = await exportDetail(migration); assert.ok(sourced.body.includes(projectId)); assert.ok(sourced.body.includes(`"${recordId}"`)); assert.ok(sourced.body.includes("来源记录版本"));
  pass("migration project, original row and saved source revisions survive in the generated detail");

  const held = {}; held.started = new Promise(resolve => { held.start = resolve; }); held.release = new Promise(resolve => { held.allow = resolve; });
  const paused = { transaction: callback => db.transaction(tx => callback({ prepare(sql) { const statement = tx.prepare(sql); if (!sql.startsWith("SELECT o.id,o.opening_number")) return statement; return { bind(...values) { const bound = statement.bind(...values); return { async all() { const result = await bound.all(); held.start(); await held.release; return result; } }; } }; } })) };
  const pending = generateOpeningOutput(paused, detailInput(another), actor); await held.started;
  let cancelled; try { cancelled = await act(another, "cancel"); } finally { held.allow(); }
  const before = await pending, after = await exportDetail(cancelled); assert.ok(before.body.includes('"待审核"')); assert.ok(!before.body.includes('"已取消"')); assert.ok(after.body.includes('"已取消"')); assert.notEqual(before.snapshotHash, after.snapshotHash);
  pass("concurrent status change cannot mix header/detail/audit snapshots during generation");

  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(owner), viewerCookie = await session(viewer);
  const request = (input, cookie = ownerCookie) => new Request(`http://127.0.0.1:3001/api/inventory/opening/output?${new URLSearchParams(Object.entries(input).filter(([,v]) => v !== null && v !== undefined).map(([k,v]) => [k,String(v)]))}`, { headers: cookie ? { Cookie: cookie } : {} });
  const routeInput = (o, format = "csv") => ({ companyId, id: o.id, revision: o.revision, format });
  const rejected = async (req, status) => { const previous = console.error; try { console.error = () => {}; const result = await GET(req); assert.equal(result.status, status, await result.text()); } finally { console.error = previous; } };
  await rejected(request(routeInput(reversed), ""), 401); await rejected(request(routeInput(reversed), viewerCookie), 403);
  await rejected(request({ ...routeInput(reversed), companyId: foreign }, viewerCookie), 403);
  await rejected(request({ ...routeInput(reversed), companyId: foreign }), 404);
  await rejected(request(routeInput(draft)), 409);
  const response = await GET(request(routeInput(reversed, "html"))); assert.equal(response.status, 200, await response.clone().text()); assert.ok(response.headers.get("cache-control").includes("no-store")); assert.ok(response.headers.get("content-security-policy").includes("sandbox allow-modals")); assert.equal(response.headers.get("x-opening-revision"), String(reversed.revision));
  const download = await GET(request(routeInput(reversed))); assert.equal(download.status, 200); assert.ok(download.headers.get("content-disposition").startsWith("attachment")); assert.deepEqual(Array.from(new Uint8Array(await download.arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  pass("real cookie API rejects anonymous/non-export/cross-company/stale requests and returns hardened exact-scope download headers");

  const business = async () => (await pool.query("SELECT jsonb_build_object('openings',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM inventory_openings o),'lines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM inventory_opening_lines l),'movements',(SELECT count(*) FROM inventory_movements),'payments',(SELECT count(*) FROM settlement_payments),'invoices',(SELECT count(*) FROM invoice_requests)) AS value")).rows[0].value;
  const unchanged = await business(); await exportDetail(reversed); await generateOpeningOutput(db, listInput({}), actor); assert.deepEqual(await business(), unchanged);
  const audit = (await pool.query("SELECT detail_json FROM audit_logs WHERE action='export' AND entity_type='inventory_opening' ORDER BY id DESC LIMIT 1")).rows[0].detail_json;
  const detail = typeof audit === "string" ? JSON.parse(audit) : audit; assert.equal(detail.actualPrintingConfirmed, false); assert.equal(detail.generalLedgerPosted, false); assert.match(detail.snapshotHash, /^[a-f0-9]{64}$/);
  pass("generation audit is truthful and output never changes business, stock, payments or invoices");

  const bulk = async (count, prefix, warehouseName = "边界仓库") => pool.query("INSERT INTO inventory_openings(company_id,opening_number,warehouse_id,warehouse_code,warehouse_name,batch_managed,cutoff_date,cost_basis,reason,created_by_user_id) SELECT $1,$2||n::text,$3,'BOUND',$4,0,'2026-01-01','book_cost','边界输出验证',$5 FROM generate_series(1,$6) n", [companyId, prefix, warehouseId, warehouseName, owner, count]);
  await bulk(5001, "BOUNDS-"); await assert.rejects(generateOpeningOutput(db, listInput({ q: "BOUNDS-" }), actor), e => e.code === "opening_output_size_limit" && e.status === 413);
  await bulk(40, "BYTES-", "汉".repeat(70000)); await assert.rejects(generateOpeningOutput(db, listInput({ q: "BYTES-" }), actor), e => e.code === "opening_output_size_limit" && e.status === 413);
  pass("document and UTF-8 byte limits reject whole output rather than silently truncating");

  const previous = Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE action='export'")).rows[0].n);
  await pool.query("CREATE FUNCTION test_open_output_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='export' THEN RAISE EXCEPTION 'isolated audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END; $$; CREATE TRIGGER test_open_output_fail BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_open_output_fail()");
  await assert.rejects(exportDetail(reversed), e => e.code === "23514"); assert.equal(Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE action='export'")).rows[0].n), previous);
  pass("failed generation audit aborts output and cannot produce a success response");
  console.log(`Inventory opening output isolated validation passed: ${checks} groups`);
} catch (error) { console.error(`Opening output validation failed: ${error.code || error.name}: ${error.message}`); process.exitCode = 1; }
finally { globalThis.fetch = savedFetch; if (globalThis.__systemManagementPool && globalThis.__systemManagementPool !== pool) await globalThis.__systemManagementPool.end().catch(() => {}); if (pool) await pool.end(); if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end(); if (created) console.log("Removed isolated opening output validation database"); }
