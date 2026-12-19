import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const routes = [
  "app/api/products/route.ts", "app/api/organization/route.ts", "app/api/inventory/route.ts",
  "app/api/custom-fields/route.ts", "app/api/migrations/projects/route.ts",
];

test("enterprise mutations verify origin and company scope before writes", async () => {
  for (const path of routes) {
    const route = await source(path);
    assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"), `${path} origin order`);
    assert.match(route, /positiveInteger\(payload\.companyId, "\\u516c\\u53f8"\)/);
    assert.match(route, /requireCompanyPermission\(request, companyId,/);
    assert.match(route, /assertOnlyKeys\(/);
    assert.match(route, /jsonError\(error\)/);
  }
});

test("audit helper encrypts custom JSON envelopes and redacts sensitive audit keys", async () => {
  const helper = await source("lib/enterprise-api-security.ts");
  assert.match(helper, /__zhixuProtectedV1/);
  assert.match(helper, /encryptSecret\(JSON\.stringify\(record\)\)/);
  assert.match(helper, /readJsonRecord\(value, decryptSecret\)/);
  assert.match(helper, /await decrypt\(protectedValue\)/);
  assert.match(helper, /SENSITIVE_KEY/);
  assert.match(helper, /"\[PROTECTED\]"/);
  assert.match(helper, /unknown_custom_fields/);
  assert.match(helper, /required_custom_field_missing/);
});

test("products and organization APIs are tenant scoped and preserve account boundaries", async () => {
  const products = await source("app/api/products/route.ts");
  const organization = await source("app/api/organization/route.ts");
  assert.match(products, /requireCompanyPermission\(request, companyId, "products\.read"\)/);
  assert.match(products, /requireCompanyPermission\(request, companyId, "suppliers\.read"\)/);
  const mutations = await source("lib/product-mutations.ts");
  assert.match(products, /return createProduct\(transaction, payload, companyId, auth\.user\.id, auth\.user\.displayName\)/);
  assert.match(products, /updateMasterRecord\(transaction,/);
  assert.match(mutations, /protectDefinedCustomValues\(db, companyId, "product"/);
  assert.match(mutations, /payload\.primarySupplierId \?\? payload\.supplierId/);
  assert.match(products, /phone: maskPhone/);
  assert.match(organization, /requireCompanyPermission\(request, companyId, "departments\.read"\)/);
  assert.match(organization, /auth\.permissions\.includes\("employees\.read"\)/);
  assert.match(organization, /INSERT INTO employee_permission_proposals/);
  assert.match(organization, /permissionProposalStoredAsPending/);
  assert.doesNotMatch(organization, /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:users|company_members)/i);
  assert.doesNotMatch(organization, /members\.manage/);
});

test("inventory adjustment atomically posts immutable movements and balance projections", async () => {
  const [inventory, service] = await Promise.all([source("app/api/inventory/route.ts"), source("lib/inventory-adjustment-service.ts")]);
  assert.match(service, /db\.transaction\(async tx/);
  assert.match(inventory, /requireCompanyPermission\(request, companyId, "inventory\.adjust"\)/);
  assert.match(inventory, /requireCompanyPermission\(request, companyId, "inventory\.approve"\)/);
  assert.match(inventory, /postInventoryAdjustment\(await ensureDatabase\(\), companyId, auth\.user, payload\)/);
  assert.match(service, /INSERT INTO inventory_documents/);
  assert.match(service, /ABS\(\?::numeric\)/);
  assert.doesNotMatch(service, /Math\.abs\(line\.quantityDelta\)/);
  assert.match(service, /INSERT INTO inventory_movements/);
  assert.match(service, /SELECT id,code,name,batch_managed,allow_negative_stock FROM warehouses/);
  assert.match(service, /batchManaged && !line\.batchNumber/);
  assert.match(service, /!batchManaged && line\.batchNumber/);
  assert.match(service, /INSERT INTO inventory_movements[\s\S]*batch_number/);
  assert.match(service, /INSERT INTO inventory_balances[\s\S]*ON CONFLICT\(company_id,warehouse_id,product_id,batch_number\) DO UPDATE/);
  assert.match(service, /allow_negative_stock/);
  assert.match(await source("lib/inventory-ledger-service.ts"), /batchNumber: String\(r\.batch_number \?\? ""\)/);
  assert.doesNotMatch(service, /(?:UPDATE|DELETE FROM) inventory_movements/i);
});

test("custom fields use real searchable/aliases columns and normalize UI aliases", async () => {
  const route = await source("app/api/custom-fields/route.ts");
  assert.match(route, /value === "stock_document" \? "inventory_document"/);
  assert.match(route, /value === "multiselect" \? "multi_select"/);
  assert.match(route, /searchable,ai_aliases_json/);
  assert.match(route, /JSON\.stringify\(aiAliases\)/);
  assert.match(route, /custom_fields\.manage/);
});

test("migration projects advertise bounded direct registration without pretending 10GB support", async () => {
  const route = await source("app/api/migrations/projects/route.ts");
  assert.match(route, /INSERT INTO migration_projects/);
  assert.match(route, /migrations\.create/);
  assert.match(route, /supportedModuleTypes: MODULE_TYPES/);
  assert.match(route, /directUpload: true/);
  assert.match(route, /directUploadMaxBytes: DATA_IMPORT_MAX_BYTES/);
  assert.match(route, /resumableUpload: false/);
  assert.match(route, /tenGigabyteUpload: false/);
  assert.match(route, /maxTotalRows: DATA_IMPORT_MAX_ROWS/);
  assert.match(route, /action: "register_files", available: true/);
  assert.doesNotMatch(route, /request\.formData\(\)|multipart|10\s*GB/i);
});
