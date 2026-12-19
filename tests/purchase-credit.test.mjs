import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";
const { purchaseCreditPreview } = await import("../lib/purchase-credit.ts");
const { mutatePurchasing } = await import("../lib/purchasing-service.ts");

const actor = { id: 12, displayName: "收货测试" };
const receive = {
  companyId: 7, action: "receive", requestId: "credit-receipt-0001", id: 14, revision: 1,
  businessDate: "2025-01-05", notes: "", lines: [{ purchaseOrderLineId: 15, quantity: "2", batchNumber: "" }],
};
const credit = { ...receive, creditDueDate: "2025-02-05" };

// Simulate only storage, leaving the actual receipt, permission, ledger and replay code in place.
function fixture({ gross = "22.60", rejectBill = false } = {}) {
  const state = { receiptCount: 0, bills: [], writes: [], requests: {} };
  const db = {
    async transaction(fn) {
      const local = structuredClone(state);
      function first(sql, args) {
        if (sql.includes("FROM purchase_requests")) return local.requests[args[1]] ?? null;
        if (sql.includes("FROM companies") || sql.includes("FROM purchase_order_versions")) return { id: 7 };
        if (sql.includes("FROM purchase_orders")) return {
          id: 14, revision: 1 + local.receiptCount, status: local.receiptCount ? "partial_received" : "approved",
          supplier_id: 20, warehouse_id: 17, approved_by_user_id: 13, approved_at: "2025-01-01",
          order_date: "2025-01-01", amount_including_tax: "113.00",
        };
        if (sql.includes("FROM warehouses") || sql.includes("FROM products") || sql.includes("FROM suppliers")) return { unit: "件" };
        if (sql.includes("FROM purchase_order_lines")) return { id: 15, unit: "件", product_id: 22, price_text: "10.00", rate_text: "0.13", quantity_before: "0" };
        if (sql.startsWith("UPDATE purchase_order_lines") || sql.startsWith("INSERT INTO inventory_")) return { id: 25 };
        if (sql.startsWith("INSERT INTO purchase_receipts")) return { id: 30 + ++local.receiptCount };
        if (sql.startsWith("SELECT SUM(amount_including_tax)::text")) {
          assert.deepEqual(args, [30 + local.receiptCount, 7]);
          return { amount: gross };
        }
        if (sql.includes("FROM purchase_receipts r") && sql.includes("FOR UPDATE OF r,d")) return {
          id: args[0], document_number: "PR-TEST", document_status: "posted", party_name: "测试供应商",
          source_amount: gross, business_date: receive.businessDate,
        };
        if (sql.includes("FROM settlement_return_credits")) return { amount: "0.00" };
        if (sql.includes("AS allowed")) return { allowed: !rejectBill };
        if (sql.startsWith("INSERT INTO settlement_bills")) {
          const [company, number, direction, sourceType, orderId, receiptId, , , businessDate, dueDate, amount] = args;
          assert.deepEqual([company, direction, sourceType, orderId, receiptId, businessDate, dueDate, amount],
            [7, "payable", "purchase_receipt", null, 30 + local.receiptCount, receive.businessDate, credit.creditDueDate, gross]);
          const bill = { id: 50 + local.receiptCount, bill_number: number, amount, due_date: dueDate, direction, source_type: sourceType, purchase_receipt_id: receiptId };
          local.bills.push(bill);
          return bill;
        }
        if (sql.includes("FROM settlement_bills b JOIN users")) return local.bills.at(-1);
        return null;
      }
      const tx = {
        transaction: nested => nested(tx),
        prepare(sql) {
          const query = (...args) => ({
            first: () => first(sql, args), all: () => ({ results: [] }),
            run() {
              local.writes.push(sql);
              if (sql.startsWith("INSERT INTO purchase_requests")) {
                local.requests[args[1]] = { actor_user_id: args[4], request_hash: args[2], response_json: args[6] };
              }
            },
          });
          return { bind: query, ...query() };
        },
      };
      const response = await fn(tx);
      Object.assign(state, local);
      return response;
    },
  };
  return { db, state };
}

test("batch preview uses cumulative tax and net rounding and rejects excessive quantities", () => {
  const line = { id: 2, unitPrice: "0.335", taxRate: "0.13", receivedQuantity: "1", remainingQuantity: "1" };
  const quantity = { 2: { quantity: "1" } };
  assert.equal(purchaseCreditPreview([{ ...line, receivedQuantity: "0" }], quantity), "0.38");
  assert.equal(purchaseCreditPreview([line], quantity), "0.38"); // 0.67 + 0.09 minus 0.34 + 0.04
  assert.equal(purchaseCreditPreview([{ ...line, taxRate: "0" }], quantity), "0.33");
  assert.equal(purchaseCreditPreview([line], { 2: { quantity: "1.000001" } }), null);
  assert.equal(purchaseCreditPreview([line], { 2: { quantity: "NaN" } }), null);
});

test("credit receipt creates one payable per batch, never a payment; retries require the same actor, permission and content", async () => {
  const { db, state } = fixture();
  const saved = await mutatePurchasing(db, 7, actor, credit, true);
  assert.equal(saved.receipt.payable.amount, "22.60");
  assert.equal(saved.receipt.payable.dueDate, credit.creditDueDate);
  assert.equal((await mutatePurchasing(db, 7, actor, credit, true)).replayed, true);
  assert.equal(state.receiptCount, 1);
  assert.equal(state.bills.length, 1);
  await assert.rejects(mutatePurchasing(db, 7, actor, credit), { status: 403 });
  await assert.rejects(mutatePurchasing(db, 7, { ...actor, id: 13 }, credit, true), { code: "idempotency_conflict" });
  await assert.rejects(mutatePurchasing(db, 7, actor, receive, true), { code: "idempotency_conflict" });
  await mutatePurchasing(db, 7, actor, { ...credit, requestId: "credit-receipt-0002", revision: 2 }, true);
  assert.deepEqual(state.bills.map(row => row.purchase_receipt_id), [31, 32]);
  assert.equal(state.writes.filter(sql => sql.includes("INSERT INTO settlement_requests")).length, 2);
  assert.equal(state.writes.some(sql => sql.includes("INSERT INTO settlement_payments")), false);
});

test("plain receipt is unchanged and does not require payment access", async () => {
  const { db, state } = fixture();
  const saved = await mutatePurchasing(db, 7, actor, receive);
  assert.ok(!("payable" in saved.receipt));
  assert.equal(state.receiptCount, 1);
  assert.equal(state.bills.length, 0);
  assert.equal(state.writes.some(sql => sql.includes("zhixu-settlement-ledger-v1")), false);
});

test("missing permission, invalid due date, tampered amount or rejected posting leave no receipt or ledger changes", async () => {
  for (const [payload, allowed, options, status] of [
    [credit, false, {}, 403], [{ ...credit, creditDueDate: null }, true, {}, 400],
    [{ ...credit, creditDueDate: "2025-01-04" }, true, {}, 400], [{ ...credit, amount: "9.00" }, true, {}, 400],
    [credit, true, { gross: "0.00" }, 400], [credit, true, { rejectBill: true }, 409],
  ]) {
    const { db, state } = fixture(options);
    await assert.rejects(mutatePurchasing(db, 7, actor, payload, allowed), { status });
    assert.equal(state.receiptCount, 0);
    assert.equal(state.writes.length, 0);
    assert.equal(state.bills.length, 0);
  }
});

test("only the authenticated purchasing route enables credit and the receive form sends no payable amount", async () => {
  const route = await readFile(new URL("../app/api/purchasing/route.ts", import.meta.url), "utf8");
  const ui = await readFile(new URL("../app/components/PurchasingPage.tsx", import.meta.url), "utf8");
  assert.match(route, /auth\.permissions\.includes\("payments\.write"\)/);
  assert.match(ui, /canReceive && permissions\.includes\("payments\.write"\)/);
  assert.match(ui, /onCredit \? \{ creditDueDate \} : \{\}/);
  assert.match(ui, /确认入库并挂应付/);
});
