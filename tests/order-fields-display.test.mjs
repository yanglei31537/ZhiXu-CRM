import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const rules = await import("../lib/sales-field-rules.ts");
const { settlementPaidSql, settlementCreditSql } = await import("../lib/settlement-return-service.ts");
const cache = new Map();
function load(file, deps) {
  if (!cache.has(file)) {
    const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    cache.set(file, ts.transpileModule(source, { fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText);
  }
  const exports = {};
  vm.runInNewContext(cache.get(file), { exports, URL, Response, Buffer, require(id) {
    assert.ok(Object.hasOwn(deps, id), id);
    return deps[id];
  } });
  return exports;
}
class AuthError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
const rule = (fieldKey, label, kind = "record", extra = {}) => ({ fieldKey, label, kind, revision: 3, ...extra });
const orderRow = {
  sales_field_rules: [rule("pay", "结算方式", "credit", { match: "月结" }), rule("rate", "提成比例", "ratio"),
    rule("flag", "是否加急", "group"), rule("mileage", "里程", "sum"), rule("empty", "未填"),
    rule("safe", "客户密码"), rule("bank_account", "账号")],
  gross: "10.05", custom_values: { __zhixuProtectedV1: "header" }, credit_sale: false,
};
const lineRow = {
  line_number: 9, product_name: "支架", gross: "1.50",
  sales_field_rules: [rule("rate", "单行比例", "ratio"), rule("tags", "分类")],
  custom_values: { __zhixuProtectedV1: "line" },
};
const bill = { billNumber: "AR-test", amount: "10.05", remaining: "3.05", refundDue: "0.00", dueDate: "2026-12-31" };
async function query({ order = orderRow, items = [lineRow], finance = false, denied = false, path = "42", search = "companyId=7", bad = false } = {}) {
  const calls = [], permission = [], opened = [];
  const runtime = {
    jsonError: error => Response.json({ error: error.message }, { status: error.status }),
    ensureDatabase: () => ({ transaction: run => run({ prepare(sql) {
      if (sql.startsWith("SET TRANSACTION")) return { run() {} };
      return { bind(...args) {
        calls.push({ sql, args });
        if (sql.includes("FROM orders o")) return { first: () => order };
        if (sql.includes("FROM order_items")) return { all: () => ({ results: items }) };
        if (sql.includes("FROM settlement_bills")) return { all: () => ({ results: [bill] }) };
        throw Error("unexpected SQL");
      } };
    } }) }),
  };
  const auth = { AuthError, requireCompanyPermission: (_req, id, right) => {
    permission.push([id, right]);
    if (denied) throw new AuthError("无权", 403);
    return { permissions: finance ? ["orders.read", "finance.read"] : ["orders.read"] };
  } };
  const security = load("lib/enterprise-api-security.ts", { "./auth": auth, "./secrets": {
    decryptSecret(id) {
      opened.push(id);
      if (bad) throw Error("SENSITIVE");
      return JSON.stringify(id === "header"
        ? { pay: "月结", rate: 10, flag: false, mileage: 0, empty: " ", safe: "SENSITIVE", bank_account: "SENSITIVE", extra: "SENSITIVE" }
        : { rate: 50, tags: ["甲", "乙"] });
    },
  } });
  const route = load("app/api/orders/[id]/fields/route.ts", {
    "../../../../../db/runtime": runtime, "../../../../../lib/auth": auth,
    "../../../../../lib/enterprise-api-security": security, "../../../../../lib/sales-field-rules": rules,
    "../../../../../lib/settlement-return-service": { settlementPaidSql, settlementCreditSql },
  });
  const response = await route.GET(new Request("https://crm.invalid/api/orders/" + path + "/fields?" + search), { params: Promise.resolve({ id: path }) });
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { status: response.status, data: await response.json(), calls, permission, opened };
}

test("snapshot labels, false, zero, selections and separate order and line rounding", async () => {
  const { status, data, calls, permission, opened } = await query();
  assert.equal(status, 200);
  assert.deepEqual(permission, [[7, "orders.read"]]);
  assert.deepEqual(opened, ["header", "line"]);
  assert.equal(data.creditSale, true);
  assert.equal(data.receivables, null);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.sql.includes("company_id=?") && !c.sql.includes("settlement_bills")));
  assert.deepEqual(calls.map(c => c.args), [[7, 42], [7, 42]]);
  assert.deepEqual(data.fields.map(f => f.text), ["月结", "10%", "否", "0", "已保护", "已保护", "50%", "甲、乙"]);
  assert.deepEqual(data.fields.filter(f => f.calculated).map(f => [f.label, f.calculated]), [["提成比例", "1.01"], ["单行比例", "0.75"]]);
  assert.match(data.fields.at(-1).scope, /第 9 行 · 支架/);
  assert.doesNotMatch(JSON.stringify(data), /SENSITIVE|fieldKey|custom_values|__zhixuProtectedV1|AR-test/);
});

test("manual credit receipt without snapshots still shows current bills only to finance readers", async () => {
  const order = { ...orderRow, sales_field_rules: [], credit_sale: true };
  const result = await query({ order, items: [], finance: true });
  assert.deepEqual(result.opened, []);
  assert.equal(result.data.creditSale, true);
  assert.deepEqual(result.data.receivables, [bill]);
  const { sql, args } = result.calls.at(-1);
  assert.deepEqual(args, [7, 42]);
  assert.match(sql, /b\.company_id=\? AND b\.order_id=\? AND b\.direction='receivable'/);
  assert.ok(sql.includes(settlementPaidSql) && sql.includes(settlementCreditSql));
  assert.match(sql, /b\.status='open'/);
  assert.equal((await query({ order, items: [] })).data.receivables, null);
});

test("unmatched option is retained as a value and does not trigger a credit lookup", async () => {
  const order = { ...orderRow, sales_field_rules: [rule("pay", "方式", "credit", { match: "季度结算" })] };
  const { data, calls } = await query({ order, items: [], finance: true });
  assert.equal(data.fields[0].matched, false);
  assert.equal(data.creditSale, false);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(data), /季度结算/);
});

test("invalid, unauthorized and cross-company requests never decrypt", async () => {
  for (const [input, status] of [[{ path: "1.5" }, 400], [{ search: "companyId=7&companyId=8" }, 400],
    [{ denied: true }, 403], [{ order: null }, 404]]) {
    const result = await query(input);
    assert.equal(result.status, status);
    assert.deepEqual(result.opened, []);
    assert.equal(result.calls.length, status === 404 ? 1 : 0);
  }
});

test("decryption errors never reveal stored values", async () => {
  const { status, data } = await query({ bad: true });
  assert.equal(status, 500);
  assert.doesNotMatch(JSON.stringify(data), /SENSITIVE/);
});

test("order detail renders readable labels, calculation and permitted bill only", async () => {
  for (const finance of [true, false]) {
    const { data } = await query({ finance });
    const { default: Detail } = load("app/components/OrderFieldDetail.tsx", {
      "react/jsx-runtime": jsx, "../../lib/sales-field-rules": rules,
      react: { useState: initial => [initial === null ? data : initial, () => {}], useEffect() {} },
    });
    const html = renderToStaticMarkup(jsx.jsx(Detail, { companyId: 7, orderId: 42 }));
    assert.match(html, /赊销挂账/);
    assert.match(html, /提成比例/);
    assert.match(html, /¥1\.01/);
    assert.equal(html.includes("AR-test"), finance);
  }
});
