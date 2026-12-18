import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdtemp, rmdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
const { migrationIndex } = await import("../lib/migration-data-engine.ts");
const { orderMigrationRows } = await import("../lib/migration-dependencies.ts");
const { key, dependencyMatches, normalize } = await import("../lib/migration-workspace-model.ts");

const native = existsSync(path.join("native/bin", process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data"));
function record(id, entity, normalized, externalKey) {
  const p = { row: {}, id, entity, normalized: { name: "测试", ...normalized }, externalKey, issues: [],
    decision: "create", dependencies: [], resolved: {}, customValues: {} };
  normalize(p);
  return p;
}
function fixture() {
  return [
    record(1, "customer", { code: "AC", groupCode: "beta", taxNumber: "X".repeat(16) }, "a"),
    record(2, "customer", { code: "BC", groupCode: "missing", taxNumber: "x".repeat(16) }, "b"),
    record(3, "customer_org_unit", { code: "Team", customerCode: "ac" }, "a/Team"),
    record(4, "customer_org_unit", { code: "TEAM", customerCode: "bc" }, "b/Team"),
    record(5, "customer_org_unit", { code: "区域", customerCode: "bc", parentCode: "Team" }, "B/区"),
    record(6, "customer_group", { code: "Beta" }, "beta"),
    record(7, "customer_group", { code: "C1" }, "  BeTa "),
    record(8, "warehouse", { code: "C1", managerEmployeeCode: "E1" }, "w"),
    record(9, "employee", { employeeCode: "e1" }, "E1"),
    record(10, "employee", { employeeCode: "E1" }, "E2"),
    record(11, "customer_org_unit", { code: "team", customerCode: "ac" }, "ac/team"),
    ...Array.from({ length: 510 }, (_, i) => record(100+i, "product_brand", { code: "牌号/" + (i % 300) }, "源|" + (i % 210))),
  ];
}

function reference(rows) {
  const code = p => key(p.normalized[p.entity === "employee" ? "employeeCode" : "code"]);
  return new Map(rows.map(p => {
    const same = rows.filter(o => o.entity === p.entity && o.id !== p.id);
    const source = same.some(o => key(o.externalKey) === key(p.externalKey));
    const target = same.some(o => code(o) === code(p) && (p.entity !== "customer_org_unit" || key(o.normalized.customerCode) === key(p.normalized.customerCode)));
    const tax = !!p.normalized.taxNumber && same.some(o => key(o.normalized.taxNumber) === key(p.normalized.taxNumber));
    return [p.id, [Number(source) + 2*Number(target) + 4*Number(tax), p.dependencies.map(dep => {
      const found = rows.filter(o => dependencyMatches(o, dep));
      return (found.length > 1 ? -1 : 1) * (rows.indexOf(found[0]) + 1);
    })]];
  }));
}

test("in-process index matches original rules even with ambiguous, duplicate and scoped codes", async () => {
  const rows = fixture();
  assert.deepEqual((await migrationIndex(rows, rows.length, "js")).byId, reference(rows));
  assert.equal((await migrationIndex(rows, 1, "auto")).engine, "js");
});
test("automatic Rust path matches every flag and dependency in a mixed batch", { skip: !native }, async () => {
  const rows = fixture();
  assert.equal((await migrationIndex(rows, rows.length, "auto")).engine, "js");
  while (rows.length < 2000) rows.push(record(10000 + rows.length, "product", { code: "SP-" + rows.length, unit: "件" }, "P-" + rows.length));
  assert.equal((await migrationIndex(rows, 1999, "auto")).engine, "js");
  const actual = await migrationIndex(rows, rows.length, "auto");
  assert.equal(actual.engine, "rust");
  assert.deepEqual(actual.byId, reference(rows));
});
test("missing native executable falls back to the same decisions", async () => {
  const rows = fixture(), cwd = process.cwd(), temp = await mkdtemp(path.join(tmpdir(), "zhixu-nobin-"));
  try {
    process.chdir(temp);
    const actual = await migrationIndex(rows, rows.length, "rust");
    assert.equal(actual.engine, "js");
    assert.deepEqual(actual.byId, reference(rows));
  } finally { process.chdir(cwd); await rmdir(temp); }
});
test("5,000 deep reverse-ordered dependencies stay iterative and errors propagate through a cycle", () => {
  const rows = Array.from({length: 5000}, (_, i) => ({ id: i+1, issues: [] }));
  const byId = new Map(rows.map(p => [p.id, p]));
  const edges = new Map(rows.slice(0, -1).map(p => [p.id, [p.id+1]]));
  const ordered = orderMigrationRows(rows, byId, edges);
  assert.deepEqual(ordered.map(p => p.id), rows.map(p => p.id).reverse());
  edges.set(5000, [4999]);
  orderMigrationRows(rows, byId, edges);
  assert.ok(rows[4998].issues.some(i => i.code === "migration_dependency_cycle"));
  assert.ok(rows.every(p => p.issues.some(i => i.code === "migration_dependency_blocked")));
});
test("unselected parents can block, but are never submitted with selected children", () => {
  const parent = { id: 1, issues: [{ severity: "blocking" }] }, child = { id: 2, issues: [] };
  const ordered = orderMigrationRows([child], new Map([[1,parent],[2,child]]), new Map([[2,[1]]]));
  assert.deepEqual(ordered, [child]);
  assert.equal(child.issues[0].code, "migration_dependency_blocked");
});
