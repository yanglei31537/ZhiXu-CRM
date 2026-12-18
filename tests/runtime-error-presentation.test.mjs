import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../db/runtime.ts", import.meta.url), "utf8");
const fragment = source.slice(source.indexOf("export function jsonError("), source.indexOf("export function maskPhone("));
const exports = {};
vm.runInNewContext(ts.transpileModule(fragment, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { exports, console: { error() {} }, crypto: { randomUUID: () => "test-request" }, Headers, Response, Error });

test("opening cutoff database guard returns a useful 409 without leaking internal detail", async () => {
  const error = Object.assign(new Error("inventory_opening_cutoff"), { code: "P0048", detail: "internal schema and private query" });
  const result = exports.jsonError(error), body = await result.json();
  assert.equal(result.status, 409);
  assert.equal(body.code, "inventory_opening_cutoff");
  assert.match(body.error, /正常收发货必须晚于截止日/);
  assert.doesNotMatch(JSON.stringify(body), /internal schema|private query/);
});

test("stocktake unit snapshot guard returns a useful 409 without exposing SQL details", async () => {
  const result = exports.jsonError(Object.assign(new Error("stocktake_product_unit_locked"), { code: "P0055", detail: "private SQL" }));
  assert.equal(result.status, 409);
  const body = await result.json();
  assert.equal(body.code, "stocktake_product_unit_locked");
  assert.match(body.error, /已有盘点快照.*不能修改计量单位/);
  assert.doesNotMatch(JSON.stringify(body), /private SQL/);
  const mismatched = exports.jsonError(Object.assign(new Error("stocktake_product_unit_locked"), { code: "23514" }));
  assert.equal(mismatched.status, 500); assert.equal((await mismatched.json()).error, "服务器处理失败");
});

test("unrecognized database errors remain generic; an exception code alone cannot leak its message", async () => {
  for (const code of ["P0048", "P0055", "23505", "23503"]) {
    const result = exports.jsonError(Object.assign(new Error("private SQL and source data"), { code }));
    assert.equal(result.status, 500);
    const body = await result.json();
    assert.equal(body.error, "服务器处理失败");
    assert.doesNotMatch(JSON.stringify(body), /private SQL|source data/);
  }
});

test("ordinary validation and rate-limit errors retain their existing public contract", async () => {
  const invalid = exports.jsonError(Object.assign(new Error("数量无效"), { status: 400, code: "invalid_quantity" }));
  assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error, "数量无效");
  const throttled = exports.jsonError(Object.assign(new Error("请求过于频繁"), { status: 429, retryAfter: 2.2 }));
  assert.equal(throttled.status, 429); assert.equal(throttled.headers.get("Retry-After"), "3");
});
