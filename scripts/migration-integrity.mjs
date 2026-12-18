// Known deployed source drift is preserved, never erased by rewriting migration history.
export const LEGACY_MIGRATION_REPAIRS = Object.freeze([
  { tag: "0032_purchase_order_receiving", appliedHash: "dc83dab70c9b2c83b800f6e7b2693b64bc2ff45babfd37a29d8d3aba6b9eb0e9", sourceHash: "7444cbc08e0be49c5716762b9eadf2a853c10df975b31cbd04b0b37251432bba", repairTag: "0054_legacy_purchase_receipt_compatibility", repairHash: "e84e7dc33f39460c8925bb31cf4ce9386ba74ed8059524cddec890160626d64b" },
  { tag: "0039_production_material_flow", appliedHash: "75f0d0b714ae9f95ab3c75f55b974d759a8d2e36f7abe3fdfde366b904dbaf2f", sourceHash: "1b54d2440e6ae8b15147e87d3a51f86cd90d145da27e19a3b6bd72c360434a56", repairTag: "0053_production_draft_revisions", repairHash: "faf4a73d8b8485aa0ec305f39afbbb32fe934b621337b4c2e4f6401f1f42ff78" },
]);

/** Source hashes verify history, not actual DDL. Use the independent schema comparison too. */
export function inspectMigrationIntegrity(entries, applied, sourceHashes) {
  const byTime = new Map();
  const failures = [];
  for (const row of applied) {
    const time = String(row.created_at);
    if (byTime.has(time)) failures.push({ kind: "duplicate_applied_time", time });
    byTime.set(time, row);
  }
  const timestamps = new Set(entries.map(entry => String(entry.when)));
  for (const row of applied) if (!timestamps.has(String(row.created_at))) failures.push({ kind: "unknown_applied_migration", time: String(row.created_at) });
  const sourceHashMismatches = [];
  for (const entry of entries) {
    const row = byTime.get(String(entry.when)), sourceHash = sourceHashes.get(entry.tag);
    if (!row || !sourceHash) { failures.push({ kind: "missing_migration", tag: entry.tag }); continue; }
    if (row.hash === sourceHash) continue;
    const legacy = LEGACY_MIGRATION_REPAIRS.find(known => known.tag === entry.tag && known.appliedHash === row.hash && known.sourceHash === sourceHash);
    const repair = legacy && entries.find(candidate => candidate.tag === legacy.repairTag);
    const repaired = Boolean(repair && sourceHashes.get(repair.tag) === legacy.repairHash && byTime.get(String(repair.when))?.hash === legacy.repairHash);
    sourceHashMismatches.push({ tag: entry.tag, appliedHash: row.hash, sourceHash, repairApplied: repaired, repairTag: repaired ? repair.tag : null });
    if (!repaired) failures.push({ kind: "unreconciled_hash_mismatch", tag: entry.tag });
  }
  return { allSourceHashesMatch: sourceHashMismatches.length === 0, sourceHashMismatches, failures, valid: failures.length === 0 };
}
