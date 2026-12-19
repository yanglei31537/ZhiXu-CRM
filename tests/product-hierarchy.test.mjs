import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { productHierarchy } from "../lib/product-hierarchy.mjs";
const { reviewMigrationProductHierarchy } = await import("../lib/product-hierarchy-review.ts");

test("tree candidates use full segments, case folding, and the complete collection", () => {
  const codes = [" 硅胶 ", "硅胶.Blue.100", "P", "P-1", "P_1", "p.1", "P2", "p.1.中文", "P2A.7"];
  const index = productHierarchy(codes);
  assert.deepEqual([...index.keys()].sort(), ["P", "P.1", "硅胶"].sort());
  assert.equal(index.get("硅胶"), "硅胶.BLUE.100");
  assert.equal(index.get("P"), "P.1");
  assert.deepEqual([...productHierarchy(codes.reverse()).keys()].sort(), [...index.keys()].sort());
});

test("duplicates, other separators and incomplete segments do not create a tree", () => {
  const codes = ["", "A", "a", "A.", ".A", "A..1", "A-", "A/1", "A1", "A-2", "A．细", "AB.1"];
  assert.equal(productHierarchy(codes).size, 0);
});

test("150000 synthetic codes, with parents in separate chunks from their descendants", () => {
  function* source() {
    for (let i = 0; i < 120; i++) yield "类" + i;
    for (let i = 0; i < 149880; i++) yield "类" + i % 120 + "." + i;
  }
  const index = productHierarchy(source());
  assert.equal(index.size, 120);
  assert.equal(Array.from(source()).filter(code => !index.has(code)).length, 149880);
});

const prepared = (code, entity = "product", decision = "create", status = "ready") => ({
  row: { status }, entity, normalized: { code }, decision, issues: [],
});

test("partial selections require category review even when descendants are already committed", () => {
  const parent = prepared(" yz "), child = prepared("YZ.2", "product", "create", "committed");
  const leaf = prepared("YZ.1"), other = prepared("Y"), separate = prepared("Y.2", "product_category");
  const project = [parent, leaf, child, other, separate];
  reviewMigrationProductHierarchy([parent], [parent, child]);
  reviewMigrationProductHierarchy(project, project);
  assert.equal(parent.issues.length, 1);
  assert.equal(parent.issues[0].code, "migration_product_category_review");
  assert.equal(parent.issues[0].severity, "blocking");
  assert.equal(parent.entity, "product");
  assert.equal(parent.decision, "create");
  for (const p of [leaf, child, other, separate]) assert.deepEqual(p.issues, []);
});

test("skip and explicit reuse remain available without treating other entities as products", () => {
  const project = [
    prepared("X", "product", "skip"), prepared("X.1"),
    prepared("T", "product", "reuse"), prepared("T.1"),
    prepared("S"), prepared("S.1", "product", "skip"),
    prepared("Z", "product_category"), prepared("Z.1"),
    prepared("R"), prepared("R.2", "supplier"),
  ];
  reviewMigrationProductHierarchy(project, project);
  assert.ok(project.every(p => p.issues.length === 0));
});
