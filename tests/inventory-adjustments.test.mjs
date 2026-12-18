import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import "../scripts/validation-typescript-loader.mjs";
const { parseInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const input = extra => ({ companyId: 1, action: "adjust", requestId: "adjustment-test-0001", warehouseId: 2, productId: 3, quantityDelta: "1", unitCost: "0", businessDate: "2026-01-01", reason: "库存核对调整", ...extra });

test("inventory adjustment parses fixed decimals without silently rounding signed quantities", () => {
  assert.equal(parseInventoryAdjustment(input({ quantityDelta: "-999999999999.000001" })).lines[0].quantityDelta, "-999999999999.000001");
  assert.equal(parseInventoryAdjustment(input({ quantityDelta: "0002.500000" })).lines[0].quantityDelta, "2.5");
  for (const quantityDelta of ["0", "-0", "0.0000001", "-1.0000001", "1e2", "-Infinity"]) assert.throws(() => parseInventoryAdjustment(input({ quantityDelta })), e => Boolean(e.fieldErrors?.quantityDelta));
  assert.throws(() => parseInventoryAdjustment(input({ businessDate: "2026-02-30" })), e => Boolean(e.fieldErrors?.businessDate));
  assert.throws(() => parseInventoryAdjustment(input({ requestId: undefined })), e => Boolean(e.fieldErrors?.requestId));
  assert.throws(() => parseInventoryAdjustment(input({ lines: [{ productId: 3, quantityDelta: "1" }, { productId: 3, quantityDelta: "1" }] })), e => e.code === "duplicate_adjustment_line");
});

test("adjustment mutations are company-scoped, atomic, idempotent and protect stock cost history", async () => {
  const [service, migration, route] = await Promise.all([source("lib/inventory-adjustment-service.ts"), source("drizzle-postgres/0041_inventory_adjustment_idempotency.sql"), source("app/api/inventory/route.ts")]);
  assert.match(service, /zhixu-inventory-adjust-v1/);
  assert.match(service, /WHERE company_id=\? AND request_id=\?/);
  assert.match(service, /prior\.request_hash !== fingerprint/);
  assert.match(service, /Number\(prior\.actor_user_id\) !== actor\.id/);
  assert.ok(service.indexOf("if (prior)") < service.indexOf("INSERT INTO inventory_documents"));
  assert.match(service, /outgoing \? existing!\.cost : line\.unitCost/);
  assert.match(service, /outgoing && check\.reserved_violation/);
  assert.match(service, /check\.negative && !allowNegative/);
  assert.match(service, /businessDate < last\.day/);
  assert.match(migration, /UNIQUE INDEX inventory_adjustment_requests_scope_uidx/);
  assert.match(migration, /BEFORE UPDATE OR DELETE/);
  assert.match(route, /return await postAdjustment/);
  assert.match(route, /fieldErrors: error\.fieldErrors/);
  assert.doesNotMatch(route, /decimalText|Number\(row\.quantity_on_hand\)/);
});

test("adjustment modal retains failed request IDs and surfaces field errors where values are entered", async () => {
  const all = await source("app/components/EnterpriseModulePages.tsx");
  const ui = all.slice(all.indexOf("export function InventoryPage"), all.indexOf("export function MigrationsPage"));
  assert.match(ui, /const requestId = useRef\(""\)/);
  assert.match(ui, /requestId: requestId\.current/);
  assert.match(ui, /if \(submitting\.current \|\| !active\.current/);
  assert.match(ui, /submittedRequest\.current\?\.uncertain\) payload = submittedRequest\.current\.payload/);
  assert.match(ui, /checkedInventoryAdjustmentResponse\(raw, payload\)/);
  const failed = ui.slice(ui.lastIndexOf("} catch (reason) {", ui.indexOf('return <div className="page-stack">', ui.indexOf("async function submit"))), ui.indexOf('return <div className="page-stack">', ui.indexOf("async function submit")));
  assert.doesNotMatch(failed, /requestId\.current\s*=/);
  for (const field of ["quantityDelta", "unitCost", "businessDate", "reason", "warehouseId", "productId", "batchNumber"]) assert.ok(ui.includes(`fieldError("${field}")`));
  assert.match(ui, /自动采用当前移动平均成本/);
  assert.match(ui, /disabled=\{outgoing\}/);
  assert.ok(ui.includes('/^-?\\d{1,12}(?:\\.\\d{1,6})?$/.test(rawQuantity)'), "quantity validation must match digits, not literal backslash characters");
});
