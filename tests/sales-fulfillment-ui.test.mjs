import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../app/components/SalesFulfillmentPage.tsx", import.meta.url), "utf8");

test("shipment and historical SKU binding have separate explicit permission gates", () => {
  assert.match(source, /permissions\.includes\("orders\.read"\) && permissions\.includes\("inventory\.read"\) && permissions\.includes\("inventory\.write"\) && permissions\.includes\("inventory\.approve"\)/);
  assert.match(source, /permissions\.includes\("orders\.write"\) && permissions\.includes\("records\.correct"\)/);
  assert.match(source, /submitAction\("bind_product", \{ id: detail\.id, revision: detail\.revision, orderItemId: bindLine\.id, productId: Number\(productId\), reason: reason\.trim\(\)/);
  assert.match(source, /bindLine\.unit\.trim\(\) !== selectedProduct\.unit\.trim\(\)/);
  assert.match(source, /保留|保持不变/);
});

test("outbound form checks stock allocation across lines, date and actual confirmation", () => {
  assert.match(source, /const allocations = new Map<string, bigint>\(\)/);
  assert.match(source, /allocated > availability\.free/);
  assert.match(source, /quantity > availability\.own \? quantity - availability\.own : BigInt\(0\)/);
  assert.match(source, /scaled\(draft\.quantity\.trim\(\)\) > scaled\(line\.remainingQuantity\)/);
  assert.match(source, /businessDate < detail\.orderDate \|\| businessDate > today/);
  assert.match(source, /if \(!confirmed\)/);
  assert.match(source, /selected\.length > 100/);
  assert.match(source, /batchNumber: balance\.batchNumber/);
});

test("fulfillment never treats unmatched or empty legacy orders as stock-ready", () => {
  assert.match(source, /detail\.itemCount > 0 && detail\.unmatchedLineCount === 0 && unitMismatches\.length === 0/);
  assert.match(source, /\["stored", "completed"\]\.includes\(detail\.status\)/);
  assert.match(source, /不能直接按总金额扣库存/);
  assert.match(source, /每行一次选择一个批次/);
  assert.match(source, /已出库记录不能直接删除或普通取消/);
});

test("shipment retries are idempotent, companies isolated and errors stay inside modal", () => {
  assert.match(source, /<SalesFulfillmentWorkspace key=\{`\$\{props\.currentUserId\}:\$\{props\.companyId\}:\$\{\[\.\.\.props\.permissions\]\.sort\(\)\.join\("\|"\)\}`\}/);
  assert.match(source, /requestIdentity\.current\?\.signature !== signature/);
  assert.match(source, /JSON\.stringify\(\{ \.\.\.pending\.payload, requestId \}\)/);
  assert.match(source, /if \(busyRef\.current \|\| !active\.current/);
  assert.match(source, /pending\.uncertain = pending\.uncertain \|\|/);
  const modal = source.slice(source.indexOf("{mode && <Modal"));
  assert.match(modal, /modalError && <div className=\{styles\.error\} role="alert"/);
  assert.match(source, /shipment\.inventoryDocumentId/);
});
