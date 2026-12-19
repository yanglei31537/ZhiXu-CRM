import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";
import ExcelJS from "exceljs";

const audit = await import("../lib/audit-calendar.ts");
const workbook = await import("../lib/audit-calendar-workbook.ts");
const { presentAuditLog } = await import("../lib/audit-log.ts");
const { AuthError } = await import("../lib/auth.ts");
const bounded = await import("../lib/bounded-json-request.ts");
const security = await import("../lib/enterprise-api-security.ts");

const scope = { companyId: 3, dateFrom:"2024-02-01", dateTo:"2024-02-29", format:"xlsx", entityFilter: "all", query: "" };
const signal = new AbortController().signal;
const at = "2024-01-31 16:00:00.123456+00";
const row = (id, updates = {}) => ({
  id, company_id: 3, actor_user_id: 17, company_name: "演示公司", actor: "甲", actor_username: "Tester",
  action: "create", entity_type: "order", entity_id: String(id), created_at: at,
  detail_json: JSON.stringify({ orderNumber: "DEMO", token: "should-not-appear", internal: "secret-detail" }),
  ...updates,
});

// This adapter returns synthetic pages only. No pool or server is started.
function fakeDb(pages) {
  const state = { selects: [], inserts: [], setup: [] };
  return {
    state,
    async transaction(fn) { return fn(this); },
    prepare(sql) {
      if (sql.startsWith("SET ")) return { async run() { state.setup.push(sql); } };
      if (sql.startsWith("INSERT ")) return { bind(...args) {
        return { async run() { state.inserts.push(args); return { meta: { changes: 1 } }; } };
      } };
      assert.match(sql, /FROM audit_logs/);
      assert.match(sql, /a\.company_id=\?/);
      assert.match(sql, /created_at >= .*Asia\/Shanghai/);
      assert.match(sql, /created_at < .*interval '1 day'.*Asia\/Shanghai/);
      assert.match(sql, /ORDER BY a\.created_at, a\.id LIMIT/);
      return { bind(...args) {
        state.selects.push({ sql, args });
        return { async all() { return { results: pages.shift() ?? [] }; } };
      } };
    },
  };
}

test("validates calendar month, scope and filters, never accepts supplied actor or record details", () => {
  assert.deepEqual(audit.parseAuditExport({ companyId: 3, month: "2024-02", query: "  " }), scope);
  assert.deepEqual(audit.parseAuditExport({...scope,format:"txt"}),{...scope,format:"txt"});
  assert.throws(()=>audit.parseAuditExport({companyId:3,month:"2024-13"}),{status:400});
  for (const updates of [{dateFrom:"2024-03-01"},{dateTo:"2024-02-30"},{dateTo:"2024-02-29T12:00:00"},
    {dateFrom:null},{dateTo:undefined},{month:"2024-02"},{format:"csv"},{format:null},{ month: "2024-00" }, { month: "2024-13" }, { month: "2024-2" }, { month: "2024-02-29" },
    { month: "2024-02' OR true" }, { companyId: -1 }, { companyId: true }, { userId: 9 },
    { entityFilter: "order OR true" }, { query: "a".repeat(101) }, { detail_json: "{}" }]) {
    assert.throws(() => audit.parseAuditExport({ ...scope, ...updates }), { status: 400 });
  }
});

test("reads beyond UI pagination with precise timestamp cursors and only searches safe, visible text", async () => {
  const page = Array.from({ length: 500 }, (_, i) => row(i + 1));
  const db = fakeDb([page, [row(501, { actor_username: "Alice" }), row(502, { actor: "ALICE" })]]);
  const results = await audit.readAuditRange(db, { ...scope, query: "alice", entityFilter: "order" }, signal);
  assert.deepEqual(results.map(x => x.id), [501, 502]);
  assert.match(db.state.setup[0], /REPEATABLE READ/);
  assert.deepEqual(db.state.selects[1].args, [3, "2024-02-01", "2024-02-29", "order", at, 500, 500]);
  assert.match(db.state.selects[1].sql, /a\.entity_type=\?/);
  assert.match(db.state.selects[1].sql, /\(a\.created_at,a\.id\) >/);
  assert.doesNotMatch(JSON.stringify(results), /should-not-appear|secret-detail|detail_json/);
  await assert.rejects(audit.readAuditRange(fakeDb([[row(4)]]), { ...scope, query: "secret-detail" }, signal), { status: 422 });
});

test("rejects empty, out-of-scope, aborted, and over-limit exports instead of returning a partial calendar", async () => {
  await assert.rejects(audit.readAuditRange(fakeDb([]), scope, signal), { code: "empty_audit_range" });
  await assert.rejects(audit.readAuditRange(fakeDb([[row(1, { company_id: 7 })]]), scope, signal), /audit_scope_mismatch/);
  await assert.rejects(audit.readAuditRange(fakeDb([[row(1)]]), { ...scope, entityFilter: "customer" }, signal), /audit_scope_mismatch/);
  await assert.rejects(audit.readAuditRange(fakeDb([]), scope, AbortSignal.abort()), { name: "AbortError" });
  const count = audit.AUDIT_LIMITS.rows + 1;
  const batches = Array.from({ length: Math.ceil(count / 500) }, (_, page) =>
    Array.from({ length: Math.min(500, count - page * 500) }, (_, i) => row(1 + page * 500 + i)));
  await assert.rejects(audit.readAuditRange(fakeDb(batches), scope, signal), { code: "audit_row_limit", status: 413 });
});

async function openWorkbook(bytes) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes);
  assert.deepEqual(book.worksheets.map(s => s.name), ["操作月历", "操作明细"]);
  return book.worksheets;
}

test("Excel round trip keeps A4, repeating headers, leap day, Beijing boundaries, explicit nonformula text and no secret details", async () => {
  const items = [
    row(1, { actor: "=1+2", entity_id: "@demo" }),
    row(2, { action: "import_failed" }),
    row(3, { created_at: "2024-02-29 15:59:59.999999+00" }),
  ].map(presentAuditLog);
  const bytes = await workbook.auditCalendarWorkbook(scope, items, new Date(at));
  const [month, rows] = await openWorkbook(bytes);
  assert.equal(month.pageSetup.paperSize, 9);
  assert.equal(month.pageSetup.fitToHeight, 1);
  assert.equal(month.pageSetup.fitToWidth, 1);
  assert.equal(month.pageSetup.printArea, "A1:G12");
  assert.match(month.getCell("A12").text, /审核人/);
  assert.match(month.getCell("A5").text, /3 条.*未成功 1 条/);
  assert.equal(month.getCell("D7").text, "1日 2条(1)");
  assert.equal(month.getCell("D11").text, "29日 1条");
  assert.equal(month.getRow(7).height,18);
  assert.ok(rows.getRow(5).height<=16);
  for(const sheet of [month,rows]) sheet.eachRow(r=>r.eachCell(c=>{
    if (!c.isMerged || c.master===c) {
      assert.equal(c.font.color.argb,"FF000000");
      assert.equal(c.fill.fgColor.argb,"FFFFFFFF");
    }
  }));
  assert.equal(rows.pageSetup.printTitlesRow, "1:4");
  assert.equal(rows.pageSetup.fitToHeight, 0);
  assert.equal(rows.pageSetup.printArea, "A1:H7");
  assert.equal(rows.getCell("B5").text, "2024-02-01 00:00:00");
  assert.equal(rows.getCell("B7").text, "2024-02-29 23:59:59");
  assert.equal(rows.getCell("C5").type, ExcelJS.ValueType.String);
  assert.equal(rows.getCell("C5").text, "=1+2");
  assert.equal(rows.getCell("F5").text, "@demo");
  rows.eachRow(r => r.eachCell(c => {
    assert.equal(c.formula, undefined);
    assert.doesNotMatch(c.text, /should-not-appear|secret-detail|detail_json|Tester/);
  }));
  await assert.rejects(workbook.auditCalendarWorkbook(scope, [{ ...items[0], createdAt: "2024-02-29 16:00:00+00" }], new Date(at)),
    /audit_period_mismatch/);
});

test("six-week month aligns Sunday opening day and last day on one printable page", async () => {
  const input = { ...scope,dateFrom:"2024-09-01",dateTo:"2024-09-30" };
  const [sheet] = await openWorkbook(await workbook.auditCalendarWorkbook(input,
    [presentAuditLog(row(8, { created_at: "2024-09-30T00:00:00+08:00" }))], new Date(at)));
  assert.equal(sheet.getCell("G7").text, "1日");
  assert.equal(sheet.getCell("A12").text, "30日 1条");
  assert.equal(sheet.pageSetup.printArea, "A1:G13");
});

const routeSource = ts.transpileModule(readFileSync(new URL("../app/api/audit-logs/export/route.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture() {
  const db = fakeDb([[row(17)]]);
  const f = { checks: 0, permissions: ["audit.read", "reports.export"], origin: true, db };
  const deps = {
    "db/runtime": {
      ensureDatabase: async () => db,
      jsonError: e => Response.json({ code: e.code }, { status: e.status ?? 500 }),
    },
    "lib/auth": {
      AuthError,
      requireMutationOrigin() { if (!f.origin) throw new AuthError("origin", 403, "origin"); },
      async requireCompanyPermission(_req, id, permission) {
        f.checks++;
        assert.equal(id, scope.companyId);
        assert.equal(permission, "audit.read");
        if (!f.permissions.includes(permission) || (f.revoke && f.checks > 1)) throw new AuthError("audit", 403, "audit");
        return { user: { id: 17, displayName: "测试用户" }, permissions: f.permissions };
      },
    },
    "lib/enterprise-api-security": security,
    "lib/bounded-json-request": bounded,
    "lib/audit-calendar": audit,
    "lib/audit-calendar-workbook": workbook,
  };
  const exports = {};
  vm.runInNewContext(routeSource, { Response, exports, require: name => deps[name.replace(/^(\.\.\/)+/, "")] });
  f.download = (user = "17",opts={}) => exports.POST(new Request("https://crm.invalid/api/audit-logs/export", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhixu-Account": user },
    body: JSON.stringify({ ...scope, query: "Tester",...opts }),
  }));
  return f;
}

test("endpoint requires origin, company audit access, export permission and current account, and rechecks before delivery", async () => {
  for (const changes of [{ origin: false }, { permissions: ["reports.export"] }, { permissions: ["audit.read"] },
    { user: "18" }, { revoke: true }]) {
    const f = Object.assign(fixture(), changes);
    const response = await f.download(f.user);
    assert.equal(response.status, 403);
    assert.equal(f.db.state.inserts.length, 0);
    if (!f.revoke) assert.equal(f.db.state.selects.length, 0);
  }
});

test("download records one minimal audit event, sends an actual workbook with count and no caching", async () => {
  const f = fixture();
  const response = await f.download();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Export-Row-Count"), "1");
  assert.match(response.headers.get("Content-Disposition"), /^attachment; .*\.xlsx$/);
  const [, rows] = await openWorkbook(await response.arrayBuffer());
  assert.equal(rows.rowCount, 5);
  assert.equal(f.db.state.inserts.length, 1);
  const values = f.db.state.inserts[0];
  assert.deepEqual(values.slice(0, 6), [3, 17, "测试用户", "export", "report", "audit-2024-02-01_至_2024-02-29"]);
  assert.equal(JSON.parse(values[6]).rowCount, 1);
  assert.doesNotMatch(values[6], /Tester|should-not-appear|secret-detail/);
});

test("a single file spans Jan 12–Mar 24, omits out-of-range days and preserves every last microsecond", async()=>{
  const input=audit.parseAuditExport({...scope,dateFrom:"2024-01-12",dateTo:"2024-03-24"});
  const db=fakeDb([[
    row(11,{created_at:"2024-01-11T16:00:00Z"}),
    row(12,{created_at:"2024-02-29T10:00:00Z"}),
    row(13,{created_at:"2024-03-24T15:59:59.999999Z"})
  ]]);
  const items=await audit.readAuditRange(db,input,signal);
  assert.deepEqual(db.state.selects[0].args,[3,"2024-01-12","2024-03-24",500]);
  const [cal,detail]=await openWorkbook(await workbook.auditCalendarWorkbook(input,items,new Date(at)));
  assert.equal(detail.rowCount,7);
  assert.equal(cal.getCell("D7").text,"");
  assert.equal(cal.getCell("E7").text,"12日 1条");
  const labels=cal.getColumn(1).values.filter(v=>typeof v==="string");
  for(const month of ["01","02","03"]) assert.ok(labels.some(v=>v.startsWith("2024-"+month+" · 1 条")));
  assert.equal(detail.getCell("B7").text,"2024-03-24 23:59:59");
  const txt=new TextDecoder().decode(workbook.auditPlainText(input,items,new Date(at)));
  assert.match(txt,/2024-01-12 周五/);
  assert.match(txt,/2024-03-24 周日/);
  assert.equal(txt.match(/日志 #/g).length,3);
  assert.throws(()=>workbook.auditPlainText(input,[{...items[2],createdAt:"2024-03-24T16:00:00Z"}],new Date(at)),/audit_period_mismatch/);
});

test("single-day and year-spanning TXT is UTF-8 with CRLF and cannot inject rows via actor or summary",async()=>{
  const input=audit.parseAuditExport({...scope,dateFrom:"2024-12-31",dateTo:"2025-01-01",format:"txt"});
  const items=["2024-12-31T15:59:59Z","2024-12-31T16:00:00Z"].map((created_at,i)=>({
    ...presentAuditLog(row(i+7,{created_at})),actor:"同事\n伪造|员工",summary:"备注\r\n新增\u202e操作"
  }));
  const bytes=workbook.auditPlainText(input,items,new Date(at));
  assert.deepEqual(Array.from(bytes.slice(0,3)),[239,187,191]);
  const txt=new TextDecoder().decode(bytes);
  assert.match(txt,/2024-12-31 周二.*\r\n23:59:59/);
  assert.match(txt,/2025-01-01 周三.*\r\n00:00:00/);
  assert.doesNotMatch(txt,/\n伪造|\n新增|\u202e|should-not-appear|secret-detail/);
  assert.equal(txt.split("\r\n").filter(s=>s.includes("日志 #")).length,2);
  const f=fixture();
  const response=await f.download("17",{format:"txt",dateTo:"2024-02-01"});
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Content-Type"),"text/plain; charset=utf-8");
  assert.match(response.headers.get("Content-Disposition"),/2024-02-01\.txt$/);
  assert.equal(JSON.parse(f.db.state.inserts[0][6]).format,"txt");
  assert.doesNotMatch(await response.text(),/should-not-appear|secret-detail|detail_json/);
  const denied=Object.assign(fixture(),{revoke:true});
  assert.equal((await denied.download("17",{format:"txt"})).status,403);
  assert.equal(denied.db.state.inserts.length,0);
});
