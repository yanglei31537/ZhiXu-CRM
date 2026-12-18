import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../app/components/PurchasingPage.tsx", import.meta.url), "utf8");

test("purchasing exposes real lifecycle actions with permission gates", () => {
  for (const action of ["approve", "receive", "cancel"]) assert.ok(source.includes(`submitAction("${action}"`));
  assert.match(source, /const action = mode === "update_draft" \? "update_draft" : mode === "copy" \? "copy" : "create"/);
  assert.match(source, /void submitAction\(action,/);
  assert.match(source, /permissions\.includes\("suppliers\.read"\) && permissions\.includes\("inventory\.approve"\)/);
  assert.match(source, /permissions\.includes\("suppliers\.read"\) && permissions\.includes\("inventory\.write"\)/);
  assert.match(source, /permissions\.includes\("suppliers\.write"\)/);
  assert.match(source, /revision: detail\.revision/);
});

test("receiving validates partial quantities, warehouse batches and business dates in modal", () => {
  assert.match(source, /scaled\(value\.quantity\.trim\(\)\) > scaled\(line\.remainingQuantity\)/);
  assert.match(source, /receiptBatchManaged && !value\.batchNumber\.trim\(\)/);
  assert.match(source, /businessDate < detail\.orderDate \|\| businessDate > today/);
  assert.match(source, /至少填写一行大于0的本次收货数量/);
  assert.match(source, /input readOnly value=\{`\$\{detail\.warehouseName\}/);
  assert.match(source, /<FieldError message=\{errors\[`\$\{line\.id\}\.quantity`\]\}/);
});

test("mutation retries retain idempotency keys and errors are visible inside dialog", () => {
  assert.match(source, /requestIdentity\.current\?\.signature !== signature/);
  assert.match(source, /JSON\.stringify\(\{ \.\.\.request\.payload, requestId: request\.key \}\)/);
  assert.match(source, /if \(busyRef\.current \|\| !active\.current/);
  const dialog = source.slice(source.indexOf("{mode && <Modal"));
  assert.match(dialog, /modalError && <div className=\{styles\.error\} role="alert"/);
  assert.match(source, /<PurchasingWorkspace key=\{props\.companyId\}/);
});

test("purchase lists have server pagination, filters, source lines and receipt history", () => {
  assert.match(source, /pageSize: String\(pageSize\), q: query, status/);
  assert.match(source, /aria-label="跳转页码"/);
  assert.match(source, /detail\.receipts\.map\(receipt/);
  assert.match(source, /receipt\.inventoryDocumentId/);
  assert.match(source, /productQuery: productQuery\.trim\(\)/);
  assert.match(source, /lines\.length >= 100/);
});
