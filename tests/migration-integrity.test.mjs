import test from "node:test";
import assert from "node:assert/strict";
import { inspectMigrationIntegrity, LEGACY_MIGRATION_REPAIRS } from "../scripts/migration-integrity.mjs";

function fixture(known = LEGACY_MIGRATION_REPAIRS[0]) {
  return { entries: [{ tag: known.tag, when: 1 }, { tag: known.repairTag, when: 2 }], applied: [{ created_at: "1", hash: known.appliedHash }, { created_at: "2", hash: known.repairHash }], hashes: new Map([[known.tag, known.sourceHash], [known.repairTag, known.repairHash]]) };
}
const inspect = f => inspectMigrationIntegrity(f.entries, f.applied, f.hashes);
test("fresh history matches every source, independent of database row order", () => {
  const f = fixture(); f.applied[0].hash = f.hashes.get(f.entries[0].tag); f.applied.reverse();
  assert.deepEqual(inspect(f), { allSourceHashesMatch: true, sourceHashMismatches: [], failures: [], valid: true });
});
for (const known of LEGACY_MIGRATION_REPAIRS) test(`${known.tag} retains its genuine old hash with exact applied additive repair`, () => {
  const result = inspect(fixture(known));
  assert.equal(result.valid, true); assert.equal(result.allSourceHashesMatch, false);
  assert.equal(result.sourceHashMismatches[0].repairTag, known.repairTag);
});
test("a repair file on disk is not proof of its application", () => {
  const f = fixture(); f.applied.pop(); assert.equal(inspect(f).valid, false);
});
test("unknown history or modified repair is not accepted as known legacy drift", () => {
  for (const mutate of [f => f.applied[0].hash = "unknown", f => f.hashes.set(f.entries[0].tag, "changed source"), f => f.applied[1].hash = "changed repair", f => f.hashes.set(f.entries[1].tag, "changed repair source")]) {
    const f = fixture(); mutate(f); assert.equal(inspect(f).valid, false);
  }
});
test("duplicate timestamps, missing sources and extra applied migrations fail closed", () => {
  for (const mutate of [f => f.applied.push({ ...f.applied[0] }), f => f.hashes.delete(f.entries[0].tag), f => f.applied.push({ created_at: 99, hash: "extra" })]) {
    const f = fixture(); mutate(f); assert.equal(inspect(f).valid, false);
  }
});
