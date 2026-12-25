import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const shared = await import("../lib/growth-repeat.ts");
const source = await readFile(new URL("../app/components/RepeatPanel.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const today = "2026-01-01";
const p = { id: 2, name: "示例", active:true, code: "P", unit:"包", revision:1, taxRate:"0.130000", spec:"件", snapshot:"snap",
  rules:[{ id:3, kind:"pack", label:"托", state:"approved", factor:"12.5000", productRevision:1, baseUnit:"包" }],
  history:[{ orderNumber:"SO-1", orderId:1, date:today, unit:"包", quantity:"10.0000", returned:"3", net:"7.000000",
    unitPrice:"11.3000", taxRate:"0.130000", spec:"件", consistent:true }],
};
p.cadence = shared.repeatCadence(p,today);
const props = { p, customerId:4, companyId:5, currentUserId:1, today, initialPhrase:"按上次两托",
  permissions:[...shared.REPEAT_READ,"orders.write"], setBusy(){}, changed(){} };
function load(react, fetch) {
  const exports = {};
  const modules = { "react":react, "react/jsx-runtime":jsx, "../../lib/growth-repeat":shared, "./RepeatPanel.module.css":{ default:{} } };
  vm.runInNewContext(code + "\nexports.Review=Review;", {
    exports, require: name => modules[name], fetch, URLSearchParams, crypto, AbortController, Error,
  });
  return exports;
}

test("repeat UI: read-only cannot create a quote, restricted roles cannot see any order detail", () => {
  const panel = load(React);
  const restricted = renderToStaticMarkup(React.createElement(panel.default,{ ...props, permissions:[] }));
  assert.match(restricted,/权限/); assert.doesNotMatch(restricted,/SO-1/);
  const html = renderToStaticMarkup(React.createElement(panel.Review,{ ...props, permissions:shared.REPEAT_READ }));
  assert.match(html,/SO-1/); assert.match(html,/7包/); assert.match(html,/仅可预览/);
  assert.doesNotMatch(html,/生成报价草稿<\/button>/);
});

test("repeat UI: user must confirm again after changing price, and the original phrase reaches the server", async () => {
  let cursor = 0;
  const state = [], writes = [];
  const react = {
    useEffect() {},
    useState(initial) {
      const slot = cursor++;
      if (!(slot in state)) state[slot] = initial;
      return [state[slot], v => { state[slot] = typeof v === "function" ? v(state[slot]) : v; }];
    },
    useRef(value) { const slot = cursor++; return state[slot] ??= {current:value}; },
  };
  const panel = load(react, async (url, init) => {
    writes.push([url, JSON.parse(init.body)]);
    return Response.json({ok:true,quotationId:8});
  });
  const draw = () => { cursor = 0; return panel.Review(props); };
  function nodes(e) {
    if (Array.isArray(e)) return e.flatMap(nodes);
    return e?.props ? [e, ...nodes(e.props.children)] : [];
  }
  const field = predicate => nodes(draw()).find(n => n.type === "input" && predicate(n.props)).props;
  const submit = () => nodes(draw()).find(n => n.type === "button" && n.props.children === "生成报价草稿").props;
  const changePrice = value => field(x => x.maxLength === 20 && !x.disabled).onChange({target:{value}});
  changePrice("11.30");
  field(x => x.maxLength === 10).onChange({target:{value:"0.13"}});
  field(x => x.type === "date").onChange({target:{value:today}});
  assert.match(renderToStaticMarkup(draw()),/282.50/);
  const confirm = () => field(x => x.type === "checkbox").onChange({target:{checked:true}});
  assert.equal(submit().disabled,true);
  confirm(); assert.equal(submit().disabled,false);
  changePrice("11.31"); assert.equal(submit().disabled,true);
  confirm(); submit().onClick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes.length,1);
  assert.equal(writes[0][0],"/api/growth/repeat");
  const payload = writes[0][1];
  assert.equal(payload.phrase,"按上次两托"); assert.equal(payload.confirmed,true);
  assert.equal(payload.unitPrice,"11.31"); assert.equal(payload.action,"quote"); assert.equal(payload.snapshot,"snap");
  assert.equal(submit().disabled,true);
});
