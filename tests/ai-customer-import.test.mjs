import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomBytes } from "node:crypto";
import ExcelJS from "exceljs";

const { prepareAssistantCustomers: prepare } = await import("../lib/ai-customer-import.ts");
const previousKey = process.env.DATA_ENCRYPTION_KEY;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
after(() => {
  if (previousKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
  else process.env.DATA_ENCRYPTION_KEY = previousKey;
});
const scope = { companyId: 12, userId: 52, sessionHash: "synthetic-session" };
const csv = (body, mapping) => ({ format: "csv", bytes: Buffer.from(body), mapping });
function database(matches = []) {
  return {
    prepare(sql) {
      assert.match(sql, /^SELECT name,tax_number FROM customers WHERE company_id=\?/);
      return { bind(companyId, names, taxes) {
        assert.equal(companyId, 12);
        assert.ok(JSON.parse(names).length > 0);
        assert.ok(Array.isArray(JSON.parse(taxes)));
        return { all: async () => ({ results: matches }) };
      } };
    },
  };
}
async function xlsx(rows, multi = false) {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("客户").addRows(rows);
  if (multi) workbook.addWorksheet("其他").addRows(rows);
  return { format: "xlsx", bytes: Buffer.from(await workbook.xlsx.writeBuffer()) };
}

test("assistant import previews are scoped, masked and never include canonical private data", async () => {
  const input = csv('\uFEFF公司名称,手机号,税号,银行账号,备注\n"试,样",13900000011,TESTPUBLIC00000001,880000000000000061,不应返回');
  const result = await prepare(database(), scope, input);
  const { preview } = result;
  assert.equal(result.csv, undefined);
  assert.deepEqual(preview.mapping, ["name", "contactPhone", "taxNumber", "bankAccount", ""]);
  assert.equal(preview.sample[0].name, "试,样");
  assert.doesNotMatch(JSON.stringify(preview), /13900000011|TESTPUBLIC00000001|880000000000000061|不应返回/);
  assert.ok(preview.reviewToken);
  const commit = await prepare(database(), scope, { ...input, mapping: preview.mapping }, preview.reviewToken);
  assert.match(commit.csv, /"试,样".*"880000000000000061"/);
  assert.doesNotMatch(commit.csv, /不应返回/);
});

test("ambiguous or unmapped headers require manual correction, and no column may shadow another", async () => {
  const input = csv("单位名称,客户名,手机号\n客户甲,客户乙,13900000012");
  const { preview } = await prepare({}, scope, input);
  assert.deepEqual(preview.mapping, ["", "", "contactPhone"]);
  assert.ok(preview.errorCount);
  assert.equal(preview.reviewToken, undefined);
  const repeated = await prepare({}, scope, { ...input, mapping: ["name", "name", ""] });
  assert.ok(repeated.preview.errorCount);
  await assert.rejects(prepare({}, scope, { ...input, mapping: ["name", "__proto__", ""] }), /列对应/);
  const fixed = await prepare(database(), scope, { ...input, mapping: ["", "name", "contactPhone"] });
  assert.equal(fixed.preview.sample[0].name, "客户乙");
  assert.ok(fixed.preview.reviewToken);
  assert.equal(fixed.preview.needsUpdate, 1);
});

test("review is invalidated by any change in bytes, field mapping, employee, login, company or time", async () => {
  const input = csv("客户名称,备注\n甲,乙", ["name", ""]);
  const { preview } = await prepare(database(), scope, input);
  for (const variant of [{ ...scope, userId: 14 }, { ...scope, sessionHash: "second" }]) {
    await assert.rejects(prepare(database(), variant, input, preview.reviewToken), /核对已过期/);
  }
  const otherDb = { prepare() { return { bind() { return { all: async () => ({ results: [] }) }; } }; } };
  await assert.rejects(prepare(otherDb, { ...scope, companyId: 13 }, input, preview.reviewToken), /核对已过期/);
  await assert.rejects(prepare(database(), scope, { ...input, mapping: ["", "name"] }, preview.reviewToken), /核对已过期/);
  await assert.rejects(prepare(database(), scope, csv("客户名称,备注\n甲,丙", input.mapping), preview.reviewToken), /核对已过期/);
  await assert.rejects(prepare(database(), scope, input, "0000000000000." + "f".repeat(64)), /核对已过期/);
  await assert.rejects(prepare(database(), scope, input, ""), /核对已过期/);
});

test("invalid rows retain original line numbers, including blank records and embedded line breaks", async () => {
  const { preview } = await prepare({}, scope, csv('公司名称,联系人,税号\n\n客户甲,"一\n二",\n\n客户甲,小李,INVALID'));
  assert.equal(preview.errorCount, 2);
  assert.equal(preview.errors[1].row, 6);
  assert.match(preview.errors[1].message, /第 3 行/);
  assert.equal(preview.reviewToken, undefined);
  const unselected = await prepare({}, scope, csv("客户名称,其他\n客户甲,1\n,2"));
  assert.equal(unselected.preview.errorCount, 1);
  assert.equal(unselected.preview.reviewToken, undefined);
});

test("XLSX preview keeps text identifiers intact and rejects formulas, risky Excel numbers and multiple sheets", async () => {
  const rows = [["客户名称", "银行账号"], ["客户甲", "880000000000000061"]];
  const input = await xlsx(rows);
  const { preview } = await prepare(database(), scope, input);
  assert.ok(preview.reviewToken);
  const { csv: canonical } = await prepare(database(), scope, { ...input, mapping: preview.mapping }, preview.reviewToken);
  assert.match(canonical, /880000000000000061/);
  const numeric = await prepare({}, scope, await xlsx([rows[0], ["客户甲", 880000000000000061]]));
  assert.match(numeric.preview.errors[0].message, /精度/);
  await assert.rejects(prepare({}, scope, await xlsx(rows, true)), /单独另存/);
  await assert.rejects(prepare({}, scope, await xlsx([rows[0], ["客户甲", { formula: "2+4", result: 6 }]])), /公式/);
});

test("new conflicts between review and confirmation stop the whole batch", async () => {
  const input = csv("客户名称,税号\nSample,TESTPUBLIC00000002\n第二户,", ["name", "taxNumber"]);
  const { preview } = await prepare(database(), scope, input);
  const commit = await prepare(database([{ name: "sample", tax_number: "TESTPUBLIC00000002" }]), scope, input, preview.reviewToken);
  assert.equal(commit.csv, undefined);
  assert.equal(commit.preview.errorCount, 2);
  assert.equal(commit.preview.reviewToken, undefined);
});

test("over-limit and non UTF-8 input cannot enter customer import", async () => {
  await assert.rejects(prepare({}, scope, csv("客户名称\n" + "甲\n".repeat(201))), /200/);
  await assert.rejects(prepare({}, scope, { format: "csv", bytes: Buffer.alloc(2 * 1024 * 1024 + 1) }), /2 MiB/);
  await assert.rejects(prepare({}, scope, { format: "csv", bytes: Buffer.from([255, 254, 252]) }), /UTF-8/);
});
