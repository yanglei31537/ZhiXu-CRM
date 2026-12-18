import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CUSTOMER_IMPORT_MAX_BYTES,
  CUSTOMER_IMPORT_MAX_ROWS,
  CustomerImportFormatError,
  parseCustomerImportCsv,
} from "../lib/customer-import.ts";

const validTaxA = "TEST00000000000901";
const validTaxB = "TESTPUBLIC00000004";

test("customer CSV parser supports Chinese headers, quoted fields and UTF-8 BOM", () => {
  const parsed = parseCustomerImportCsv(`\uFEFF客户名称,统一社会信用代码,联系人,开票地址,银行账号\r\n"样例,虚构测试有限公司",${validTaxA.toLowerCase()},张三,"演示区\n测试街"," 1053 2401 "\r\n`);
  assert.equal(parsed.rowCount, 1);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.rows[0], {
    rowNumber: 2,
    name: "样例,虚构测试有限公司",
    taxNumber: validTaxA,
    contactName: "张三",
    contactPhone: "",
    invoiceAddress: "演示区\n测试街",
    invoicePhone: "",
    bankName: "",
    bankAccount: "1053 2401",
  });
});

test("customer CSV parser reports field validation and duplicate rows without silently dropping the batch", () => {
  const parsed = parseCustomerImportCsv(`name,tax_number,contact_phone\n同名客户,${validTaxA},123\n 同名客户 ,${validTaxB},456\n其他客户,INVALID,789\n`);
  assert.equal(parsed.rowCount, 3);
  assert.equal(parsed.rows.length, 3);
  assert.ok(parsed.errors.some(error => error.row === 3 && error.field === "客户名称" && /第 2 行/.test(error.message)));
  assert.ok(parsed.errors.some(error => error.row === 4 && error.field === "统一社会信用代码" && /15-20/.test(error.message)));
});

test("customer CSV parser accepts missing tax numbers for traceable needs-update imports", () => {
  const withoutTaxColumn = parseCustomerImportCsv("客户名称,联系人\n历史客户甲,张三\n");
  assert.deepEqual(withoutTaxColumn.errors, []);
  assert.equal(withoutTaxColumn.rows[0].taxNumber, "");

  const blankTax = parseCustomerImportCsv("客户名称,统一社会信用代码\n历史客户乙,\n");
  assert.deepEqual(blankTax.errors, []);
  assert.equal(blankTax.rows[0].taxNumber, "");
});

test("customer CSV parser rejects unsafe structure and enforces the record cap", () => {
  assert.throws(() => parseCustomerImportCsv("统一社会信用代码,联系人\nTEST00000000000901,张三"), error => error instanceof CustomerImportFormatError && error.code === "missing_required_header");
  assert.throws(() => parseCustomerImportCsv("客户名称,统一社会信用代码,备注\n测试客户,TEST00000000000901,x"), error => error instanceof CustomerImportFormatError && error.code === "unknown_header");
  assert.throws(() => parseCustomerImportCsv(`客户名称,统一社会信用代码\n"未闭合,${validTaxA}`), error => error instanceof CustomerImportFormatError && error.code === "unclosed_quote");

  const records = Array.from({ length: CUSTOMER_IMPORT_MAX_ROWS + 1 }, (_, index) => `客户${index},913205830676${String(index).padStart(6, "0")}`).join("\n");
  assert.throws(() => parseCustomerImportCsv(`客户名称,统一社会信用代码\n${records}`), error => error instanceof CustomerImportFormatError && error.code === "too_many_rows");
  assert.equal(CUSTOMER_IMPORT_MAX_BYTES, 256 * 1024);
});

test("customer import endpoint is permission-gated, tenant-scoped, atomic and audited", async () => {
  const route = await readFile(new URL("../app/api/customers/import/route.ts", import.meta.url), "utf8");
  const permission = route.indexOf('requireCompanyPermission(request, companyId, "customers.write")');
  const bodyRead = route.indexOf("request.arrayBuffer()");
  assert.match(route, /requireMutationOrigin\(request\)/);
  assert.ok(permission >= 0 && bodyRead > permission, "authorization must happen before reading the CSV body");
  assert.match(route, /CUSTOMER_IMPORT_MAX_BYTES/);
  assert.match(route, /TextDecoder\("utf-8", \{ fatal: true \}\)/);
  assert.match(route, /db\.transaction\(async transaction/);
  assert.match(route, /pg_advisory_xact_lock\(hashtext\('system-management-customer-code'\),\?\)/);
  assert.match(route, /WHERE company_id=\? AND \(name=\? OR tax_number=\?\)/);
  assert.match(route, /row\.taxNumber \? "active" : "needs_update"/);
  assert.match(route, /row\.taxNumber \|\| null/);
  assert.match(route, /encryptSecret\(row\.bankAccount\)/);
  assert.match(route, /"bulk_import", "customer_import"/);
  assert.match(route, /"bulk_import_failed", "customer_import"/);
  assert.match(route, /source: "csv_import"/);
  assert.match(route, /importErrorResponse\(".*未导入任何/);
});

test("customer archive page wires the import button, template, limits and explicit feedback", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /onClick=\{openImportModal\}/);
  assert.match(page, /\/api\/customers\/import\?companyId=\$\{companyId\}/);
  assert.match(page, /type="file" accept="\.csv,text\/csv"/);
  assert.match(page, /downloadCustomerImportTemplate/);
  assert.match(page, /CUSTOMER_IMPORT_MAX_ROWS/);
  assert.match(page, /importFeedback\.errors\.map/);
  assert.match(page, /只有全部通过才会一次性入库/);
});
