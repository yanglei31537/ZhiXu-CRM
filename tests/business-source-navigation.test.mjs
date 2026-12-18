import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { settlementSourceTarget, settlementReturnTarget, validSourceId } from "../lib/business-source-navigation.ts";

test("source links use positive safe ids and never coerce incomplete targets", () => {
  assert.equal(validSourceId(1), true);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null, undefined]) assert.equal(validSourceId(value), false);
});

test("sales receivable opens the original sales order only with order read permission", () => {
  const bill = { sourceType: "sales_order", sourceId: 12, sourceInventoryDocumentId: 55 };
  assert.deepEqual(settlementSourceTarget(bill, ["orders.read"]), { module: "orders", id: 12 });
  assert.equal(settlementSourceTarget(bill, ["reports.read", "inventory.read"]), null);
  assert.equal(settlementSourceTarget({ ...bill, sourceId: 0 }, ["orders.read"]), null);
});

test("payable uses the resolved inventory document and never mistakes receipt id for document id", () => {
  const bill = { sourceType: "purchase_receipt", sourceId: 12, sourceInventoryDocumentId: 55 };
  assert.deepEqual(settlementSourceTarget(bill, ["inventory.read"]), { module: "inventory-documents", id: 55 });
  assert.equal(settlementSourceTarget(bill, ["reports.read", "suppliers.read"]), null);
  for (const sourceInventoryDocumentId of [null, undefined, 0, "55"]) assert.equal(settlementSourceTarget({ ...bill, sourceInventoryDocumentId }, ["inventory.read"]), null);
  assert.equal(settlementSourceTarget({ ...bill, sourceType: "unsupported" }, ["inventory.read", "orders.read"]), null);
});

test("payable opens the independent receipt with its genuine receipt id when both domain permissions allow it", () => {
  const bill = { sourceType: "purchase_receipt", sourceId: 12, sourceInventoryDocumentId: 55 };
  assert.deepEqual(settlementSourceTarget(bill, ["suppliers.read", "inventory.read"]), { module: "purchase-receipts", id: 12 });
  assert.deepEqual(settlementSourceTarget({ ...bill, sourceInventoryDocumentId: null }, ["suppliers.read", "inventory.read"]), { module: "purchase-receipts", id: 12 });
  assert.equal(settlementSourceTarget(bill, ["suppliers.read"]), null);
  assert.deepEqual(settlementSourceTarget({ ...bill, sourceId: 0 }, ["suppliers.read", "inventory.read"]), { module: "inventory-documents", id: 55 });
});

test("return credit navigation respects the actual sales or purchase domain", () => {
  assert.deepEqual(settlementReturnTarget({ kind: "sales_return", returnId: 8 }, ["inventory.read", "orders.read"]), { module: "returns", id: 8 });
  assert.deepEqual(settlementReturnTarget({ kind: "purchase_return", returnId: 9 }, ["inventory.read", "suppliers.read"]), { module: "returns", id: 9 });
  for (const permissions of [[], ["inventory.read"], ["orders.read"], ["inventory.read", "suppliers.read"]]) assert.equal(settlementReturnTarget({ kind: "sales_return", returnId: 8 }, permissions), null);
  assert.equal(settlementReturnTarget({ kind: "other", returnId: 9 }, ["inventory.read", "suppliers.read", "orders.read"]), null);
});

test("receipt resolution is tenant-scoped for both receipt and inventory document", async () => {
  const service = await readFile(new URL("../lib/settlement-service.ts", import.meta.url), "utf8");
  assert.match(service, /d\.id=r\.inventory_document_id AND d\.company_id=r\.company_id\s+WHERE b\.source_type='purchase_receipt' AND r\.id=b\.purchase_receipt_id AND r\.company_id=b\.company_id/);
  assert.match(service, /sourceInventoryDocumentId: row\.source_inventory_document_id == null \? null : Number\(row\.source_inventory_document_id\)/);
});

test("purchase and sales source links dismiss only after accepting a genuine source target", async () => {
  for (const [file, source] of [["PurchasingPage", "receipt"], ["SalesFulfillmentPage", "shipment"]]) {
    const text = await readFile(new URL(`../app/components/${file}.tsx`, import.meta.url), "utf8");
    assert.ok(text.includes('permissions.includes("inventory.read") && onOpenInventoryDocument'));
    assert.ok(text.includes(file === "SalesFulfillmentPage"
      ? `openInventoryDocument(${source}.inventoryDocumentId)`
      : `openReceiptSource(${source}.inventoryDocumentId, onOpenInventoryDocument)`));
    if (file === "PurchasingPage") assert.match(text, /if \(callback\(id\) === false\) return;\s+notifyWorkspaceNavigation\(\); closeModal\(\);/);
    else assert.match(text, /current\.onOpenInventoryDocument\(inventoryDocumentId\) === false[\s\S]+notifyWorkspaceNavigation\(\); closeModal\(\);/);
    assert.ok(text.includes(`Number.isSafeInteger(${source}.inventoryDocumentId)`));
  }
});

test("settlement links cannot discard a mutation form and root routes to existing independent windows", async () => {
  const text = await readFile(new URL("../app/components/SettlementsPage.tsx", import.meta.url), "utf8");
  assert.match(text, /if \(!usable\(\) \|\| busyRef\.current \|\| requestIdentity\.current\?\.uncertain \|\| hasPendingForm\(\)\) return;\s+if \(onOpenSource\(target\) === false\) return;\s+notifyWorkspaceNavigation\(\); closeModal\(\);/);
  assert.match(text, /sourceLink\(detail\.sourceNumber, settlementSourceTarget\(detail, permissions\)\)/);
  const entries = await readFile(new URL("../app/components/SettlementBillEntries.tsx", import.meta.url), "utf8");
  assert.match(entries, /settlementReturnTarget\(row, permissions\)/);
  assert.match(text, /<SettlementBillEntries[^\n]+onOpenSource=\{onOpenSource \? navigateSource : undefined\}/);
  const root = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(root, /<SettlementsPage\b[^\n]+onOpenSource=\{target => openBusinessTarget\(target\)\}/);
  for (const page of ["PurchasingPage", "SalesFulfillmentPage"]) {
    const component = root.match(new RegExp(`<${page}\\b[^\\n]+`))?.[0];
    assert.ok(component?.includes('onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })}'));
  }
});

test("shipment and settlement parent refresh promises remain awaitable after saving", async () => {
  const root = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  for (const page of ["SalesFulfillmentPage", "SettlementsPage"]) {
    const component = root.match(new RegExp(`<${page}\\b[^\\n]+`))?.[0];
    assert.ok(component?.includes("onChanged={() => refreshRequired()}"));
    assert.ok(!component?.includes("void refresh()"));
  }
});
