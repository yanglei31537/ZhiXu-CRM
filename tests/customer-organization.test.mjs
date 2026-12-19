import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseDemoOptions, seedOrganization } from "../scripts/seed-customer-organization-examples.mjs";

import { buildOrgUnitPaths, optionalPositiveInteger } from "../lib/customer-organization.ts";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("customer groups, purchasing entities and department trees have database-enforced scope", async () => {
  const [schema, migration, snapshot] = await Promise.all([
    source("db/schema.ts"),
    source("drizzle-postgres/0023_legal_diamondback.sql"),
    source("drizzle-postgres/meta/0023_snapshot.json"),
  ]);

  assert.match(schema, /export const customerGroups = pgTable\("customer_groups"/);
  assert.match(schema, /export const customerOrgUnits = pgTable\("customer_org_units"/);
  assert.match(schema, /customerId: integer\("customer_id"\)\.notNull\(\)\.references\(\(\) => customers\.id\)/);
  assert.match(schema, /customer_org_units_parent_scope_fk/);
  assert.match(schema, /orders_customer_group_entity_company_fk/);
  assert.match(schema, /orders_org_unit_scope_fk/);
  assert.match(schema, /\.on\([\s\S]{0,120}table\.companyId,[\s\S]{0,120}table\.customerId,[\s\S]{0,120}table\.customerOrderNumber,[\s\S]{0,180}coalesce\(\$\{table\.orgUnitId\}, 0\)[\s\S]{0,120}table\.orderDate,[\s\S]{0,120}table\.taxRate/);
  assert.match(schema, /customers_one_primary_group_uidx[\s\S]{0,180}status\} <> 'archived'/);
  assert.match(schema, /reverse composite FK to order_items is intentionally installed by 0023_legal_diamondback\.sql/);

  assert.match(migration, /INSERT INTO "customer_groups" \("id","company_id","code","name"/);
  assert.match(migration, /UPDATE "customers" SET "customer_group_id"="id","is_primary"=1/);
  assert.match(migration, /UPDATE "orders" AS o SET "customer_group_id"=c\."customer_group_id"/);
  assert.ok(migration.indexOf('UPDATE "customers" SET "customer_group_id"') < migration.indexOf('ALTER TABLE "customers" ALTER COLUMN "customer_group_id" SET NOT NULL'));
  assert.ok(migration.indexOf('UPDATE "orders" AS o SET "customer_group_id"') < migration.indexOf('ALTER TABLE "orders" ALTER COLUMN "customer_group_id" SET NOT NULL'));
  assert.ok(migration.indexOf('customer_org_units_identity_scope_uidx') < migration.indexOf('customer_org_units_parent_scope_fk'));
  assert.ok(migration.indexOf('order_items_identity_order_company_uidx') < migration.indexOf('document_extraction_rows_posted_item_scope_fk'));
  assert.match(migration, /ADD CONSTRAINT "document_extraction_rows_posted_item_scope_fk" FOREIGN KEY \("posted_order_item_id","posted_order_id","company_id"\) REFERENCES "public"\."order_items"\("id","order_id","company_id"\)/);
  assert.match(migration, /document_extraction_rows_customer_scope_check/);
  assert.match(migration, /document_extraction_rows_org_unit_scope_check/);
  assert.match(migration, /order_items_source_row_check/);
  assert.doesNotMatch(migration, /CREATE TABLE "maintenance_action_plans"/);

  assert.match(snapshot, /customers_one_primary_group_uidx[\s\S]{0,800}status\\" <> 'archived'/);
  for (const check of [
    "document_extraction_rows_customer_scope_check",
    "document_extraction_rows_org_unit_scope_check",
    "order_items_source_row_check",
    "order_items_extraction_source_check",
  ]) assert.match(snapshot, new RegExp(check));
});

test("organization paths remain inside the selected purchasing entity", () => {
  const paths = buildOrgUnitPaths([
    { id: 1, parent_id: null, name: "华东事业部", customer_id: 101, customer_name: "甲采购主体" },
    { id: 2, parent_id: 1, name: "A部门", customer_id: 101, customer_name: "甲采购主体" },
    { id: 3, parent_id: null, name: "A部门", customer_id: 202, customer_name: "乙采购主体" },
  ], true);
  assert.equal(paths.get(2), "甲采购主体 / 华东事业部 / A部门");
  assert.equal(paths.get(3), "乙采购主体 / A部门");
  assert.equal(optionalPositiveInteger(""), null);
  assert.equal(optionalPositiveInteger("2"), 2);
  assert.equal(optionalPositiveInteger("bad"), false);
});

test("example seed requires an explicit demo company and local development database", () => {
  const args = ["--confirm-seed-examples", "--company-id=7"];
  const env = { APP_ENV: "development", DEMO_MODE: "true", DATABASE_URL: "postgres://127.0.0.1/isolated" };
  assert.equal(parseDemoOptions(args, env).companyId, 7);
  for (const invalid of [[], args.slice(0, 1), args.slice(1), [...args, "--company-id=8"]]) {
    assert.throws(() => parseDemoOptions(invalid, env));
  }
  for (const override of [
    { APP_ENV: "production" }, { NODE_ENV: "production" }, { DEMO_MODE: "false" },
    { DATABASE_URL: "postgres://db.example.com/production" },
    { DATABASE_URL: "postgres://localhost/isolated?host=remote.example.com" },
  ]) assert.throws(() => parseDemoOptions(args, { ...env, ...override }));
});

function demoClient({ existing = false, authorized = true, fail = false } = {}) {
  const operations = [];
  let nextId = 20;
  return {
    operations,
    async query(sql, values) {
      const entry = { sql, values };
      operations.push(entry);
      if (sql.startsWith("SELECT b.id")) {
        assert.deepEqual(values, [7]);
        assert.match(sql, /a.company_id=c.id[\s\S]+public-demo-v1/);
        assert.match(sql, /FOR UPDATE/);
        return { rowCount: authorized ? 1 : 0, rows: [{ buyer_id: 3, group_id: 4 }] };
      }
      if (sql.startsWith("SELECT 1 FROM audit_logs")) return { rowCount: Number(existing) };
      if (fail && sql.includes("INSERT INTO order_items")) throw new Error("simulated rejection");
      if (sql.startsWith("INSERT INTO ")) {
        assert.equal(values[0], 7);
        entry.id = ++nextId;
        return { rowCount: 1, rows: [{ id: entry.id }] };
      }
      assert.ok(["BEGIN", "COMMIT", "ROLLBACK"].includes(sql));
    },
  };
}

test("the two synthetic departments own separate orders whose quantities and totals agree", async () => {
  const client = demoClient();
  assert.deepEqual(await seedOrganization(client, 7), { status: "created", departments: 2, orders: 2 });
  const inserts = table => client.operations.filter(entry => entry.sql.startsWith("INSERT INTO " + table));
  const units = inserts("customer_org_units"), orders = inserts("orders"), items = inserts("order_items");
  assert.equal(units.length, 2);
  assert.equal(orders.length, 2);
  assert.equal(items.length, 2);
  for (const [index, order] of orders.entries()) {
    assert.deepEqual(order.values.slice(0, 4), [7, 4, 3, units[index].id]);
    assert.equal(items[index].values[1], order.id);
    assert.equal(items[index].values[4], ["件", "套"][index]);
    assert.deepEqual(items[index].values.slice(5), order.values.slice(5));
    assert.equal(order.values[5] + order.values[6], order.values[7]);
    assert.equal(items[index].values[3] * 113, order.values[7]);
  }
  assert.equal(orders.reduce((sum, order) => sum + order.values[7], 0), 339);
  assert.equal(inserts("audit_logs").length, 1);
  assert.equal(client.operations.at(-1).sql, "COMMIT");
});

test("the demo script refuses other companies and rolls back duplicates or rejected lines", async () => {
  const wrongCompany = demoClient({ authorized: false });
  await assert.rejects(seedOrganization(wrongCompany, 7), /演示公司/);
  const duplicate = demoClient({ existing: true });
  assert.deepEqual(await seedOrganization(duplicate, 7), { status: "already_exists" });
  for (const client of [wrongCompany, duplicate]) {
    assert.ok(!client.operations.some(entry => entry.sql.startsWith("INSERT")));
    assert.equal(client.operations.at(-1).sql, "ROLLBACK");
  }
  const failed = demoClient({ fail: true });
  await assert.rejects(seedOrganization(failed, 7), /simulated rejection/);
  assert.equal(failed.operations.at(-1).sql, "ROLLBACK");
});

test("document extraction and organization statuses retain database constraints", async () => {
  const migration = await source("drizzle-postgres/0023_legal_diamondback.sql");
  assert.match(migration, /document_extraction_rows_type_check[\s\S]{0,180}'detail','subtotal','grand_total'/);
  assert.match(migration, /document_extraction_rows_status_check[\s\S]{0,180}'pending','reviewed','posted','rejected'/);
  assert.match(migration, /customer_org_units_type_check[\s\S]{0,180}'division','department','team','cost_center'/);
  assert.match(migration, /customer_org_units_status_check[\s\S]{0,120}'active','archived'/);
});

test("organization APIs enforce permissions, exact subject scope and traceable corrections", async () => {
  const [groups, groupDetail, unitCreate, unitItem] = await Promise.all([
    source("app/api/customer-groups/route.ts"),
    source("app/api/customer-groups/[id]/route.ts"),
    source("app/api/customer-groups/[id]/org-units/route.ts"),
    source("app/api/customer-org-units/[id]/route.ts"),
  ]);

  assert.match(groups, /requireCompanyPermission\(request, companyId, "customers\.read"\)/);
  assert.match(groups, /primaryCustomerId/);
  assert.match(groups, /fullPath/);
  assert.match(groupDetail, /customer_tax_profiles/);
  assert.match(groupDetail, /bankAccountForResponse/);
  assert.match(groupDetail, /export async function DELETE/);
  assert.match(groupDetail, /export async function PATCH/);
  assert.match(groupDetail, /请先归档该客户公司下的全部采购主体/);
  assert.match(groupDetail, /存在未完成或待开票订单/);
  assert.match(groupDetail, /action, "customer_group"/);
  assert.match(unitCreate, /requireCompanyPermission\(request, companyId, "customers\.write"\)/);
  assert.match(unitCreate, /WHERE id=\? AND company_id=\? AND customer_group_id=\? AND customer_id=\? FOR UPDATE/);
  assert.match(unitCreate, /部门层级最多支持 8 层/);
  assert.match(unitItem, /requireCompanyPermission\(request, companyId, "records\.correct"\)/);
  assert.match(unitItem, /不能跨采购主体移动/);
  assert.match(unitItem, /WITH RECURSIVE descendants/);
  assert.match(unitItem, /JSON\.stringify\(\{ reason, changedFields, before, after/);
});

test("orders derive the group from the purchasing entity and return full provenance", async () => {
  const [orders, orderDetail, orderList] = await Promise.all([
    source("lib/order-create.ts"),
    source("app/api/orders/[id]/route.ts"),
    source("lib/order-list-service.ts"),
  ]);

  assert.match(orders, /const customerId = Number\(payload\.customerId\)/);
  assert.doesNotMatch(orders, /const customerGroupId = Number\(payload\.customerGroupId\)/);
  assert.match(orders, /SELECT c\.id,c\.customer_group_id,g\.name AS group_name/);
  assert.match(orders, /WHERE id=\? AND company_id=\? AND customer_group_id=\? AND customer_id=\? AND status!='archived' FOR UPDATE/);
  assert.match(orders, /WHERE company_id=\? AND customer_id=\? AND customer_order_number=\?[\s\S]{0,180}org_unit_id IS NOT DISTINCT FROM \? AND order_date=\? AND tax_rate=\?/);
  for (const filter of ["customerGroupId", "customerId", "orgUnitId", "dateFrom", "dateTo"]) assert.match(orderList, new RegExp(filter));
  assert.match(orderList, /FROM order_items i\s+LEFT JOIN migration_order_sources ms ON ms\.order_item_id=i\.id AND ms\.order_id=i\.order_id AND ms\.company_id=i\.company_id\s+LEFT JOIN LATERAL/);
  assert.match(orderList, /COALESCE\(ms\.source_row_number,provenance\.source_row_number,i\.source_row_number\)/);
  assert.match(orderList, /WHERE i\.company_id=\? AND i\.order_id IN/);
  assert.match(orderList, /org_unit_path/);
  assert.match(orders, /parseSalesOrderLines\(payload\.items, taxRate\)/);
  assert.match(orders, /item\.productId/);
  assert.match(orders, /商品明细含税合计/);
  assert.match(orders, /INSERT INTO order_items/);
  assert.match(orders, /itemCount: createdItems\.length/);

  assert.match(orderDetail, /FROM order_items WHERE order_id=\? AND company_id=\?/);
  assert.match(orderDetail, /sourceRow/);
  assert.match(orderDetail, /buyerProfile/);
  assert.match(orderDetail, /groupName/);
  assert.match(orderDetail, /orgUnitPath/);
  assert.match(orderDetail, /bankAccountForResponse/);
  assert.match(orderDetail, /parseOrderItemCorrections/);
  assert.match(orderDetail, /UPDATE order_items SET product_id=\?,product_code=\?,product_name=\?/);
  assert.match(orderDetail, /summarizeOrderItems/);
  assert.match(orderDetail, /beforeItems, afterItems/);
  assert.match(orderDetail, /sourceDocumentId:String\(order\.source_document_id/);
  assert.match(orderDetail, /WHERE company_id=\? AND customer_id=\? AND customer_order_number=\?[\s\S]{0,180}org_unit_id IS NOT DISTINCT FROM \? AND order_date=\? AND tax_rate=\? AND id<>\?/);
});

test("summary-table split orders preserve raw source numbers and use the stable composite identity", async () => {
  const approval = await source("app/api/reviews/[id]/approve/route.ts");
  const orderNumbers = await source("lib/order-number.ts");
  assert.match(approval, /const legacySplitCustomerOrderNumber = buildSplitCustomerOrderNumber\([\s\S]{0,180}group\.customerOrderNumber, group\.orgUnitId, group\.taxRate, group\.orderDate/);
  assert.match(approval, /customer_order_number IN \(\?,\?\)[\s\S]{0,180}org_unit_id IS NOT DISTINCT FROM \? AND order_date=\? AND tax_rate=\?/);
  assert.match(approval, /group\.customerOrderNumber \|\| null, group\.orderDate, amountExcludingTax/);
  assert.match(approval, /storedCustomerOrderNumber: group\.customerOrderNumber/);
  assert.doesNotMatch(approval, /group\.storedCustomerOrderNumber/);
  assert.match(approval, /UPDATE document_extraction_rows SET row_type=\?,customer_group_id=\?,customer_id=\?,org_unit_id=\?[\s\S]{0,900}row\.extraction\.customerOrderNumber \|\| null/);
  assert.match(approval, /customerOrderNumberMappings/);
  assert.match(orderNumbers, /sourceNumber\.slice\(0, Math\.max\(0, 120 - suffix\.length\)\)/);
});
