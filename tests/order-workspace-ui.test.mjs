import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
const orders = page.slice(page.indexOf("function OrdersPage"), page.indexOf("type InvoiceDeliveryRow"));
const customers = page.slice(page.indexOf("function CustomersPage"), page.indexOf("function OrdersTable"));

test("order workspace fetches one server-filtered page and discards stale responses", () => {
  assert.match(orders, /page: String\(orderPage\), pageSize: String\(orderPageSize\), status: statusFilter, q: appliedOrderQuery/);
  for (const filter of ["customerId", "dateFrom", "dateTo"]) assert.ok(orders.includes(`params.set("${filter}"`));
  assert.match(orders, /orderListAbort\.current\?\.abort\(\)/);
  assert.match(orders, /signal: controller\.signal/);
  assert.match(orders, /if \(controller\.signal\.aborted\) return/);
  assert.match(orders, /setOrderTotal\(payload\.total \?\? 0\)/);
  assert.match(orders, /<OrderListPager page=\{orderPage\}/);
  assert.doesNotMatch(orders, /allOrders\.filter\(/, "filtering only the visible page must not masquerade as complete history");
});

test("order export uses the same filters but never limits itself to the displayed page", () => {
  const exportAction = orders.slice(orders.indexOf("async function exportFilteredOrders"), orders.indexOf("function openCreateOrder"));
  assert.match(exportAction, /"\/api\/orders\/export"/);
  for (const filter of ["status: statusFilter", "q: appliedOrderQuery", "dateFrom: orderDateFrom", "dateTo: orderDateTo", "customerId: customerFilter"]) assert.ok(exportAction.includes(filter));
  assert.doesNotMatch(exportAction, /page:|pageSize:|allOrders/);
  assert.match(exportAction, /await saveCsvResponse/);
});

test("record windows protect unsaved edits and never reuse a previous order's uncontrolled inputs", () => {
  assert.match(orders, /GuardedModalLayer key=\{`\$\{orderDetail\.id\}:\$\{orderDetail\.revision\}`\} busy=\{saving\}/);
  assert.match(orders, /if \(guard && !confirmWorkspaceNavigation\("orders"\)\) return/);
  assert.match(orders, /orderDetailAbort\.current\?\.abort\(\)/);
  assert.match(orders, /<fieldset disabled=\{saving \|\| !canCorrect/);
  assert.ok((orders.match(/data-dialog-dismiss/g) || []).length >= 4);
});

test("customer ownership history uses server totals and its own paginated filter state", () => {
  assert.match(customers, /setGroupOrderTotal\(payload\.total \?\? 0\)/);
  assert.match(customers, /page: String\(options\.page/);
  assert.match(customers, /pageSize: String\(options\.pageSize/);
  assert.match(customers, /<OrderListPager page=\{groupOrderPage\}/);
  assert.doesNotMatch(customers, /const filteredGroupOrders =/);
});

test("inventory history has its own module and receives the exact production or transfer document target", () => {
  assert.match(page, /id: "inventory-documents", label: "库存单据与流水"/);
  assert.match(page, /if \(section === "inventory-documents"\) return canAny\("inventory\.read", "warehouse\.read"\)/);
  assert.match(page, /section === "inventory-documents" && can\("inventory\.read"\) && <InventoryDocumentsPage/);
  assert.match(page, /can\("warehouse\.read"\) && !can\("inventory\.read"\) && \[[^\]]*"inventory-documents"[^\]]*\]\.includes\(section\) && <WarehouseOperationsPage/);
  assert.match(page, /<InventoryDocumentsPage[^\n]+targetId=\{businessTargets\["inventory-documents"\]\?\.id\}/);
  for (const name of ["ProductionPage", "InventoryTransfersPage"]) assert.match(page, new RegExp(`<${name}[^\\n]+onOpenInventoryDocument=\\{id => openBusinessTarget\\(\\{ module: "inventory-documents", id \\}\\)\\}`));
});
