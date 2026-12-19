import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const { readReportSettlements } = await import("../lib/report-settlements.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { settlementSignedSql } = await import("../lib/settlement-return-service.ts");
const dates = ["2024-02-01", "2024-02-29"];
const amounts = {
  inflow: "200.00", outflow: "350.50", netMovement: "-150.50",
  salesNetReceipts: "200.00", purchaseNetPayments: "350.50", moduleNetReceipts: "0.00", moduleNetPayments: "0.00",
  receivable: "9007199254740993.01", payable: "600.00", refundToCustomers: "70.00", refundFromSuppliers: "0.00",
};

async function inspect() {
  const calls = [];
  // Exercise the production ? to $n translation with a fake driver, without a database.
  const db = new PostgresDatabase({ query: async (sql, values) => {
    calls.push({ sql, values });
    return { rows: [amounts], rowCount: 1 };
  } });
  const data = await readReportSettlements(db, 7, ...dates);
  assert.equal(calls.length, 1);
  return { ...calls[0], data };
}

test("report binds one company and an inclusive range, preserving all cents", async () => {
  const { sql, values, data } = await inspect();
  assert.deepEqual(values, [7, ...dates, 7, dates[1]]);
  assert.deepEqual(sql.match(/\$\d+/g), ["$1", "$2", "$3", "$4", "$5"]);
  assert.match(sql, /p\.company_id=\$4/);
  assert.match(sql, /e\.business_date<=\$5::date/);
  assert.match(sql, /e\.currency='CNY'/);
  assert.deepEqual(data, { dateFrom: dates[0], dateTo: dates[1], currency: "CNY", ...amounts });
});

test("period flow uses ledger signs and keeps originals of later reversals", async () => {
  const { sql } = await inspect();
  assert.ok(sql.includes(settlementSignedSql));
  assert.doesNotMatch(sql, /e\.reversal_id IS (NOT )?NULL/);
  assert.match(sql, /SUM\(e\.inflow\) FILTER \(WHERE e\.business_date>=d\.start_day\)/);
  assert.match(sql, /SUM\(e\.outflow\) FILTER \(WHERE e\.business_date>=d\.start_day\)/);
  assert.match(sql, /SUM\(inflow-outflow\) FILTER \(WHERE source_type='sales_order'\)/);
  assert.match(sql, /SUM\(inflow-outflow\) FILTER \(WHERE source_type='module_record' AND direction='receivable'\)/);
  assert.match(sql, /SUM\(outflow-inflow\) FILTER \(WHERE source_type='purchase_receipt'\)/);
  assert.match(sql, /SUM\(outflow-inflow\) FILTER \(WHERE source_type='module_record' AND direction='payable'\)/);
});

test("cutoff rolls forward prior bills, aggregates payments and credits separately and isolates refunds", async () => {
  const { sql } = await inspect();
  assert.match(sql, /GROUP BY e\.company_id,e\.bill_id/);
  assert.match(sql, /GROUP BY ca\.company_id,ca\.bill_id/);
  assert.match(sql, /SUM\(ca\.amount\) AS credited/);
  assert.match(sql, /c\.business_date<=d\.cutoff/);
  assert.match(sql, /b\.business_date<=d\.cutoff/);
  assert.doesNotMatch(sql, /b\.business_date>=|c\.business_date>=/);
  assert.match(sql, /b\.status='cancelled' AND \(b\.updated_at AT TIME ZONE 'Asia\/Shanghai'\)::date<=d\.cutoff/);
  assert.match(sql, /b\.amount-COALESCE\(c\.credited,0\)-COALESCE\(p\.paid,0\)/);
  assert.equal(sql.match(/SUM\(GREATEST\(balance,0\)\)/g)?.length, 2);
  assert.equal(sql.match(/SUM\(GREATEST\(-balance,0\)\)/g)?.length, 2);
});

test("invalid ranges or company ids never reach the driver", async () => {
  const db = { prepare() { assert.fail("unexpected query"); } };
  await assert.rejects(readReportSettlements(db, 7, dates[0], "2024-02-30"), RangeError);
  await assert.rejects(readReportSettlements(db, 7, dates[1], dates[0]), RangeError);
  await assert.rejects(readReportSettlements(db, 0, ...dates), /公司/);
});

test("report displays precise signed values, company scope and cancellation assumption", async () => {
  const source = readFileSync(new URL("../app/components/ReportSettlements.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require(id) {
    if (id === "react/jsx-runtime") return jsx;
    if (id.endsWith(".module.css")) return { default: {} };
    throw Error("unexpected client import " + id);
  } });
  const { data } = await inspect();
  const html = renderToStaticMarkup(jsx.jsx(exports.default, { data }));
  for (const label of ["全公司", "应收未收", "应付未付", "待退客户", "供应商待退回", "自定义功能净收款", "自定义功能净付款", "撤销", "北京时间", ...dates, "-150.50", "9,007,199,254,740,993.01"]) {
    assert.ok(html.includes(label), label);
  }
});
