import assert from "node:assert/strict";
import pg from "pg";

// Only reads an explicitly named synthetic UI database; never migrates or cleans it up.
const args = process.argv.slice(2);
const allowed = ["--database=", "--prefix=", "--warehouse=", "--location="];
assert.equal(args.length, allowed.length);
assert.ok(allowed.every(key => args.filter(arg => arg.startsWith(key)).length === 1));
const argument = key => args.find(arg => arg.startsWith(key)).slice(key.length);
const database = argument("--database="), prefix = argument("--prefix=");
const warehouseId = Number(argument("--warehouse=")), locationId = Number(argument("--location="));
assert.match(database, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
assert.match(prefix, /^LOCATION-[A-F0-9]{8}$/);
assert.ok([warehouseId, locationId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647));
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${database}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only, "on");
  const warehouses = (await client.query("SELECT id,company_id,code,name FROM warehouses WHERE id=$1 AND code=$2", [warehouseId, `${prefix}-WH`])).rows;
  assert.equal(warehouses.length, 1); const warehouse = warehouses[0], companyId = warehouse.company_id;
  const company = (await client.query("SELECT name FROM companies WHERE id=$1", [companyId])).rows[0];
  assert.equal(company?.name, "仅生产隔离验收·虚构企业");
  const locations = (await client.query("SELECT * FROM warehouse_locations WHERE company_id=$1 AND warehouse_id=$2 ORDER BY id", [companyId, warehouseId])).rows;
  assert.equal(locations.length, 31);
  const location = locations.find(row => row.id === locationId), zone = locations.find(row => row.code === `${prefix}-Z1`);
  assert.ok(location); assert.ok(zone);
  assert.equal(location.code, "UI-RACK-01"); assert.equal(location.name, "页面验收货架已修改（虚构）");
  assert.equal(location.kind, "rack"); assert.equal(location.parent_id, zone.id); assert.equal(location.status, "active"); assert.equal(location.revision, 4);
  assert.equal(zone.kind, "zone"); assert.equal(zone.status, "active"); assert.equal(zone.revision, 1);
  const zoneChildren = locations.filter(row => row.parent_id === zone.id);
  assert.equal(zoneChildren.length, 2); assert.ok(zoneChildren.every(row => row.kind === "rack" && row.status === "active"));
  const versions = (await client.query("SELECT * FROM warehouse_location_versions WHERE company_id=$1 AND location_id=$2 ORDER BY revision", [companyId, locationId])).rows;
  assert.deepEqual(versions.map(row => [row.revision, row.action]), [[1, "create"], [2, "update"], [3, "archive"], [4, "restore"]]);
  assert.deepEqual(versions.map(row => row.reason), ["仅隔离浏览器验收新增流程", "仅隔离浏览器验收编辑留痕", "仅隔离浏览器验收停用留痕", "仅隔离浏览器验收恢复留痕"]);
  assert.ok(versions.every(row => row.actor_user_id === location.created_by_user_id && row.actor_user_id === location.updated_by_user_id));
  const requests = (await client.query("SELECT * FROM warehouse_location_requests WHERE company_id=$1 AND location_id=$2 ORDER BY revision", [companyId, locationId])).rows;
  assert.equal(requests.length, 4);
  const audits = (await client.query("SELECT action,actor_user_id,detail_json FROM audit_logs WHERE company_id=$1 AND entity_type='warehouse_location' AND entity_id=$2 ORDER BY id", [companyId, String(locationId)])).rows;
  assert.equal(audits.length, 4);
  for (let i = 0; i < versions.length; i++) {
    const version = versions[i], snapshot = version.snapshot_json, receipt = requests[i], audit = audits[i];
    assert.equal(snapshot.id, locationId); assert.equal(snapshot.companyId, companyId); assert.equal(snapshot.warehouseId, warehouseId);
    assert.equal(snapshot.revision, version.revision); assert.equal(snapshot.parentId, zone.id); assert.equal(snapshot.kind, "rack");
    assert.equal(snapshot.code, "UI-RACK-01"); assert.equal(snapshot.status, i === 2 ? "archived" : "active");
    assert.equal(snapshot.name, i === 0 ? "页面验收货架（虚构）" : location.name);
    assert.deepEqual(snapshot.path.map(row => row.id), [zone.id, locationId]);
    assert.equal(snapshot.directChildCount, 0); assert.equal(snapshot.hasChildren, false);
    assert.equal(receipt.actor_user_id, version.actor_user_id); assert.equal(receipt.request_id, version.request_id);
    assert.equal(receipt.action, version.action); assert.equal(receipt.revision, version.revision);
    assert.match(receipt.request_hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(receipt.response_json, { companyId, action: version.action, requestId: version.request_id, actorUserId: version.actor_user_id, location: snapshot, replayed: false });
    assert.equal(audit.action, version.action); assert.equal(audit.actor_user_id, version.actor_user_id);
    const detail = typeof audit.detail_json === "string" ? JSON.parse(audit.detail_json) : audit.detail_json;
    assert.equal(detail.reason, version.reason); assert.equal(detail.revision, version.revision);
    assert.ok(typeof snapshot.customValues.__zhixuProtectedV1 === "string" && snapshot.customValues.__zhixuProtectedV1.startsWith("v1:"));
  }
  for (const version of versions.slice(1)) assert.deepEqual(version.snapshot_json.customValues, location.custom_values);
  const fieldKey = `preview_location_note_${prefix.slice("LOCATION-".length).toLowerCase()}`;
  const definition = (await client.query("SELECT field_key,data_type,status FROM custom_field_definitions WHERE company_id=$1 AND entity_type='warehouse_location' AND field_key=$2", [companyId, fieldKey])).rows;
  assert.deepEqual(definition, [{ field_key: fieldKey, data_type: "text", status: "active" }]);
  const counts = (await client.query(`SELECT
    (SELECT COUNT(*)::integer FROM warehouse_location_versions v JOIN warehouse_locations n ON n.id=v.location_id AND n.company_id=v.company_id WHERE n.company_id=$1 AND n.warehouse_id=$2) AS versions,
    (SELECT COUNT(*)::integer FROM warehouse_location_requests r JOIN warehouse_locations n ON n.id=r.location_id AND n.company_id=r.company_id WHERE n.company_id=$1 AND n.warehouse_id=$2) AS requests`, [companyId, warehouseId])).rows[0];
  assert.deepEqual(counts, { versions: 60, requests: 60 });
  const unchangedZoneVersion = (await client.query("SELECT snapshot_json FROM warehouse_location_versions WHERE company_id=$1 AND location_id=$2 AND revision=1", [companyId, zone.id])).rows;
  assert.equal(unchangedZoneVersion.length, 1); assert.equal(unchangedZoneVersion[0].snapshot_json.directChildCount, 0);
  const business = {};
  for (const table of ["inventory_balances", "inventory_movements", "sales_stock_reservations"]) {
    business[table] = (await client.query(`SELECT COUNT(*)::integer AS n FROM ${table} WHERE company_id=$1 AND warehouse_id=$2`, [companyId, warehouseId])).rows[0].n;
  }
  business.purchase_receipts = (await client.query("SELECT COUNT(*)::integer AS n FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id WHERE r.company_id=$1 AND d.warehouse_id=$2", [companyId, warehouseId])).rows[0].n;
  business.inventory_documents = (await client.query("SELECT COUNT(*)::integer AS n FROM inventory_documents WHERE company_id=$1 AND (warehouse_id=$2 OR target_warehouse_id=$2)", [companyId, warehouseId])).rows[0].n;
  business.purchase_receipt_settlement_bills = (await client.query(`SELECT COUNT(*)::integer AS n FROM settlement_bills b JOIN purchase_receipts r ON r.id=b.purchase_receipt_id AND r.company_id=b.company_id JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id WHERE b.company_id=$1 AND d.warehouse_id=$2`, [companyId, warehouseId])).rows[0].n;
  business.purchase_receipt_settlement_payments = (await client.query(`SELECT COUNT(*)::integer AS n FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id JOIN purchase_receipts r ON r.id=b.purchase_receipt_id AND r.company_id=b.company_id JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id WHERE p.company_id=$1 AND d.warehouse_id=$2`, [companyId, warehouseId])).rows[0].n;
  assert.ok(Object.values(business).every(value => value === 0));
  console.log(JSON.stringify({ verifiedAt: new Date().toISOString(), readOnly: true, transaction: "repeatable_read_read_only", fixture: { prefix, companyId, warehouseId, locationId },
    counts: { locations: locations.length, ...counts }, location: { id: locationId, code: location.code, name: location.name, kind: location.kind, status: location.status, revision: location.revision, parentId: zone.id },
    history: versions.map(row => ({ revision: row.revision, action: row.action, reason: row.reason, actorUserId: row.actor_user_id, status: row.snapshot_json.status, name: row.snapshot_json.name })),
    exactSuccessReceipts: requests.length, exactAuditRecords: audits.length, responseSnapshotsMatchVersions: true,
    parent: { id: zone.id, status: zone.status, revision: zone.revision, currentDirectChildren: zoneChildren.length, retainedV1DirectChildren: 0 },
    customField: { key: fieldKey, encryptedAtRest: true, currentAndRevisions2To4CiphertextIdentical: true, plaintextDecryptedByThisScript: false, note: "No temporary encryption key is read. Plaintext must be independently checked in the authorized browser." },
    warehouseBusinessCounts: business, scopeNote: "Only this location warehouse is asserted empty; unrelated production and sales fixtures may change concurrently. Cash has no native warehouse dimension; only actual receipt-linked settlement records are checked.",
    customerDatabaseTouched: false, databaseWrites: false, databaseDeleted: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
