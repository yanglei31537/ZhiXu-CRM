import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

function tableBlock(schema, exportName) {
  const start = schema.indexOf(`export const ${exportName} = pgTable`);
  assert.notEqual(start, -1, `${exportName} must exist`);
  const end = schema.indexOf("\nexport const ", start + 1);
  return schema.slice(start, end === -1 ? schema.length : end);
}

test("enterprise master data is company-scoped and preserves custom values", async () => {
  const schema = await source("db/schema.ts");
  for (const table of [
    "customFieldDefinitions", "productCategories", "productBrands", "suppliers", "products",
    "productExternalCodes", "companyDepartments", "employees", "employeePermissionProposals", "warehouses",
  ]) {
    const block = tableBlock(schema, table);
    assert.match(block, /companyId: integer\("company_id"\)\.notNull\(\)/, `${table} must be tenant scoped`);
  }

  for (const table of ["customerGroups", "customers", "customerOrgUnits", "orders", "orderItems"]) {
    assert.match(tableBlock(schema, table), /customValues: jsonb\("custom_values"\)\.notNull\(\)\.default\(sql`'\{\}'::jsonb`\)/);
  }

  assert.match(schema, /product_categories_parent_company_fk/);
  assert.match(schema, /products_category_company_fk/);
  assert.match(schema, /products_brand_company_fk/);
  assert.match(schema, /products_supplier_company_fk/);
  assert.match(schema, /product_external_codes_product_company_fk/);
  assert.match(schema, /company_departments_parent_company_fk/);
  assert.match(schema, /employees_department_company_fk/);
  assert.match(schema, /employees_manager_company_fk/);
  assert.match(schema, /employees_membership_company_fk/);
});

test("historical order item snapshots remain while product master linkage is optional", async () => {
  const orderItems = tableBlock(await source("db/schema.ts"), "orderItems");
  assert.match(orderItems, /productId: integer\("product_id"\)\.references\(\(\) => products\.id\)/);
  assert.match(orderItems, /productCode: text\("product_code"\)/);
  assert.match(orderItems, /productName: text\("product_name"\)\.notNull\(\)/);
  assert.match(orderItems, /specification: text\("specification"\)/);
  assert.match(orderItems, /order_items_product_company_fk/);
});

test("inventory uses positive document quantities and an append-only signed movement ledger", async () => {
  const schema = await source("db/schema.ts");
  const lines = tableBlock(schema, "inventoryDocumentLines");
  const movements = tableBlock(schema, "inventoryMovements");
  const balances = tableBlock(schema, "inventoryBalances");

  assert.match(lines, /inventory_document_lines_quantity_check/);
  assert.match(lines, /\$\{table\.quantity\} > 0/);
  assert.match(movements, /inventory_movements_direction_check/);
  assert.match(movements, /quantityDelta: numeric\("quantity_delta"/);
  assert.match(movements, /batchNumber: text\("batch_number"\)\.notNull\(\)\.default\(""\)/);
  assert.match(movements, /inventory_movements_balance_idx[^\n]+table\.batchNumber/);
  assert.match(movements, /inventory_movements_reversal_company_fk/);
  assert.doesNotMatch(movements, /updatedAt:/, "posted inventory movements must not expose an update timestamp");
  assert.match(balances, /inventory_balances_scope_uidx/);
  assert.match(balances, /batchNumber: text\("batch_number"\)\.notNull\(\)\.default\(""\)/);
  assert.match(balances, /inventory_balances_scope_uidx[^\n]+table\.batchNumber/);
  assert.match(balances, /inventory_balances_reserved_check/);
  assert.doesNotMatch(balances, /quantityOnHand\} >= 0/, "the database permits controlled negative-stock recovery");
});

test("employee permission imports are staged without mutating login identities", async () => {
  const schema = await source("db/schema.ts");
  const proposals = tableBlock(schema, "employeePermissionProposals");
  assert.match(proposals, /proposedRole: text\("proposed_role"\)/);
  assert.match(proposals, /proposedPermissionsJson: jsonb\("proposed_permissions_json"\)/);
  assert.match(proposals, /proposedRole\} IN \('finance','warehouse','operator','auditor','viewer'\)/);
  assert.doesNotMatch(proposals, /companyMembers\.(?:id|role)/);
  assert.match(proposals, /employee_permission_proposals_decision_state_check/);
});

test("migration V2 stores multi-file records, issues and company-scoped results", async () => {
  const schema = await source("db/schema.ts");
  for (const table of ["migrationProjects", "migrationFiles", "migrationRecords", "migrationIssues", "migrationResults"]) {
    assert.match(tableBlock(schema, table), /companyId: integer\("company_id"\)\.notNull\(\)/);
  }
  assert.match(schema, /migration_files_project_company_fk/);
  assert.match(schema, /migration_files_document_company_fk/);
  assert.match(schema, /migration_records_file_project_company_fk/);
  assert.match(schema, /migration_issues_record_project_company_fk/);
  assert.match(schema, /migration_results_record_project_company_fk/);
  assert.match(tableBlock(schema, "migrationRecords"), /customValuesJson: jsonb\("custom_values_json"\)/);
  assert.match(tableBlock(schema, "migrationIssues"), /'info','warning','error','blocking'/);
});

test("new company permissions preserve the maintenance role boundary", async () => {
  const auth = await source("lib/auth.ts");
  for (const permission of [
    "products.read", "products.write", "products.import",
    "departments.read", "departments.write",
    "employees.read", "employees.write", "employees.import",
    "inventory.read", "inventory.write", "inventory.adjust", "inventory.approve",
    "migrations.read", "migrations.create", "migrations.analyze", "migrations.commit",
    "custom_fields.read", "custom_fields.manage",
  ]) {
    assert.match(auth, new RegExp(`"${permission.replace(".", "\\.")}"`), `${permission} must be registered`);
  }

  const maintainer = auth.match(/\{ key: "maintainer"[^\n]+\}/)?.[0] ?? "";
  assert.match(maintainer, /permissions: \["maintenance\.read", "maintenance\.run", "maintenance\.execute"\]/);
  assert.doesNotMatch(maintainer, /products\.|employees\.|inventory\.|migrations\.|custom_fields\./);
  assert.match(auth, /"migrations\.commit"/);
  assert.doesNotMatch(auth.match(/\{ key: "operator"[^\n]+\}/)?.[0] ?? "", /migrations\.commit/);
});

test("supplier and warehouse masters cover the real migration templates", async () => {
  const schema = await source("db/schema.ts");
  const supplier = tableBlock(schema, "suppliers");
  for (const [property, column] of [
    ["shortName", "short_name"],
    ["address", "address"],
    ["bankName", "bank_name"],
    ["bankAccountEncrypted", "bank_account_encrypted"],
    ["purchasingDepartment", "purchasing_department"],
    ["purchaserName", "purchaser_name"],
    ["settlementMethod", "settlement_method"],
  ]) {
    assert.match(
      supplier,
      new RegExp(`${property}: text\\("${column}"\\)\\.notNull\\(\\)\\.default\\(""\\)`),
      `${column} must be safe for existing supplier rows`,
    );
  }
  assert.doesNotMatch(supplier, /bankAccount: text\("bank_account"\)/, "bank account storage must remain encrypted");

  const warehouse = tableBlock(schema, "warehouses");
  assert.match(warehouse, /warehouseGroup: text\("warehouse_group"\)\.notNull\(\)\.default\(""\)/);
  assert.match(warehouse, /warehouseType: text\("warehouse_type"\)\.notNull\(\)\.default\("general"\)/);
  assert.match(warehouse, /managerName: text\("manager_name"\)\.notNull\(\)\.default\(""\)/);
  for (const [property, column, checkName] of [
    ["batchManaged", "batch_managed", "warehouses_batch_managed_check"],
    ["shippingWarehouse", "shipping_warehouse", "warehouses_shipping_warehouse_check"],
    ["returnsWarehouse", "returns_warehouse", "warehouses_returns_warehouse_check"],
    ["allowNegativeStock", "allow_negative_stock", "warehouses_allow_negative_stock_check"],
    ["allowOverShipment", "allow_over_shipment", "warehouses_allow_over_shipment_check"],
  ]) {
    assert.match(
      warehouse,
      new RegExp(`${property}: integer\\("${column}"\\)\\.notNull\\(\\)\\.default\\(0\\)`),
      `${column} must default to false`,
    );
    assert.match(
      warehouse,
      new RegExp(`${checkName}[^\\n]+table\\.${property}\\} IN \\(0, 1\\)`),
      `${column} must be constrained to 0 or 1`,
    );
  }
  assert.match(warehouse, /warehouses_type_check[^\n]+\('shipping','returns','defective','reserve','general'\)/);
  assert.match(warehouse, /shippingPriority: integer\("shipping_priority"\)\.notNull\(\)\.default\(0\)/);
  assert.match(warehouse, /returnsPriority: integer\("returns_priority"\)\.notNull\(\)\.default\(0\)/);
  assert.match(warehouse, /warehouses_shipping_priority_check[^\n]+shippingPriority\} >= 0/);
  assert.match(warehouse, /warehouses_returns_priority_check[^\n]+returnsPriority\} >= 0/);
});

test("custom field definitions persist search and AI alias metadata", async () => {
  const definitions = tableBlock(await source("db/schema.ts"), "customFieldDefinitions");
  assert.match(definitions, /searchable: integer\("searchable"\)\.notNull\(\)\.default\(0\)/);
  assert.match(definitions, /aiAliasesJson: jsonb\("ai_aliases_json"\)\.notNull\(\)\.default\(sql`'\[\]'::jsonb`\)/);
  assert.match(definitions, /custom_field_definitions_searchable_check[^\n]+searchable\} IN \(0, 1\)/);
  assert.match(definitions, /custom_field_definitions_ai_aliases_check[^\n]+jsonb_typeof\(\$\{table\.aiAliasesJson\}\) = 'array'/);
});

test("batch inventory and source document sizing have a forward-only migration", async () => {
  const schema = await source("db/schema.ts");
  const migration = await source("drizzle-postgres/0030_batch_inventory_dimensions.sql");
  const journal = JSON.parse(await source("drizzle-postgres/meta/_journal.json"));

  assert.match(tableBlock(schema, "sourceDocuments"), /size: bigint\("size", \{ mode: "number" \}\)\.notNull\(\)/);
  assert.match(migration, /ALTER TABLE "source_documents" ALTER COLUMN "size" SET DATA TYPE bigint/);
  assert.match(migration, /ALTER TABLE "inventory_balances" ADD COLUMN "batch_number" text DEFAULT '' NOT NULL/);
  assert.match(migration, /ALTER TABLE "inventory_movements" ADD COLUMN "batch_number" text DEFAULT '' NOT NULL/);
  assert.match(migration, /CREATE UNIQUE INDEX "inventory_balances_scope_uidx"[^;]+"company_id","warehouse_id","product_id","batch_number"/);
  assert.match(migration, /CREATE INDEX "inventory_movements_balance_idx"[^;]+"company_id","warehouse_id","product_id","batch_number","business_date"/);
  assert.doesNotMatch(migration, /DROP TABLE|DROP COLUMN|DELETE FROM|TRUNCATE/i);
  assert.ok(journal.entries.some(entry => entry.tag === "0030_batch_inventory_dimensions"));
});
