import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
const file = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const tax = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "TaxPage");
assert.ok(tax?.body);
const code = tax.getText(file);
const getFunction = name => tax.body.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(file);
const balance = orderId => ({ canRequest: true, message: "可申请", balance: { orderId, amountIncludingTax: "90.40", taxAmount: "10.40" } });

test("changing selected invoice order aborts prior requests and ignores a late old response", async () => {
  const state = {}, pending = [];
  const context = {
    AbortController, requestBusy: { current: false }, orderSelectionAbort: { current: null }, orderSelectionRequest: { current: 0 }, companyId: 1,
    pendingOrders: [{ id: 1 }, { id: 2 }], apiFetch: (url, options) => new Promise(resolve => pending.push({ url, signal: options.signal, resolve })),
    setSelectedOrderId: value => { state.selectedOrderId = value; }, setBuyerProfile: value => { state.buyer = value; },
    setInvoiceItems: value => { state.items = value; }, setInvoiceEligibility: value => { state.eligibility = value; },
    setInvoiceError: value => { state.error = value; }, setEligibilityLoading: value => { state.loading = value; },
    setRetainedCandidate: value => { state.retained = value; },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(getFunction("chooseOrder"), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
  const first = context.chooseOrder(1); assert.equal(pending.length, 2);
  const second = context.chooseOrder(2); assert.equal(pending.length, 4); assert.equal(pending[0].signal.aborted, true);
  const response = data => ({ ok: true, json: async () => data });
  pending[2].resolve(response({ order: { customerName: "第二个客户", amountIncludingTax: 113, taxRate: 0.13 } }));
  pending[3].resolve(response(balance(2))); await second;
  assert.equal(state.eligibility.balance.orderId, 2); assert.equal(state.items[0].amountIncludingTax, "90.40"); assert.equal(state.items[0].unitPriceIncludingTax, "90.40");
  pending[0].resolve(response({ order: { customerName: "旧客户", taxRate: 0.09 } })); pending[1].resolve(response(balance(1))); await first;
  assert.equal(state.selectedOrderId, 2); assert.equal(state.eligibility.balance.orderId, 2); assert.equal(state.buyer.name, "第二个客户"); assert.equal(state.loading, false);
});

test("eligibility failure and a full return cannot leave editable old invoice items", async () => {
  for (const canRequest of [false, null]) {
    const state = { items: ["old"] };
    const context = { AbortController, requestBusy: { current: false }, orderSelectionAbort: { current: null }, orderSelectionRequest: { current: 0 }, companyId: 1,
      pendingOrders: [{ id: 1 }], apiFetch: async url => ({ ok: !url.includes("eligibility") || canRequest !== null,
        json: async () => url.includes("eligibility") ? canRequest === null ? { error: "余额服务失败" } : { ...balance(1), canRequest, message: "全额退货" } : { order: { customerName: "客户", taxRate: 0.13 } } }),
      setSelectedOrderId() {}, setBuyerProfile() {}, setInvoiceItems: value => { state.items = value; }, setInvoiceEligibility: value => { state.eligibility = value; },
      setInvoiceError: value => { state.error = value; }, setEligibilityLoading: value => { state.loading = value; },
      setRetainedCandidate: value => { state.retained = value; },
    };
    vm.createContext(context); vm.runInContext(ts.transpileModule(getFunction("chooseOrder"), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
    await context.chooseOrder(1); assert.equal(state.items.length, 0); assert.equal(state.loading, false);
    if (canRequest === null) { assert.equal(state.error, "余额服务失败"); assert.equal(state.eligibility, null); } else assert.equal(state.eligibility.canRequest, false);
  }
});

test("invoice dialog previews original return and net amounts, blocks stale totals and refreshes red-review tasks", () => {
  for (const field of ["originalAmountIncludingTax", "originalTaxAmount", "returnedAmountIncludingTax", "returnedTaxAmount", "amountIncludingTax", "taxAmount"]) assert.ok(code.includes(`invoiceEligibility.balance.${field}`));
  assert.match(code, /invoiceGrossCents !== invoiceCents\(invoiceEligibility\.balance\.amountIncludingTax\)/);
  assert.match(code, /if \(invoiceGrossCents === null \|\| invoiceNetMismatch\)/);
  assert.match(code, /invoiceEligibility\.balance\.orderId !== selectedOrder\.id/);
  assert.match(code, /role="alert" tabIndex=\{-1\} ref=\{requestErrorElement\}/);
  assert.match(code, /fieldset disabled=\{saving \|\| eligibilityLoading \|\| !invoiceEligibility\?\.canRequest\}/);
  assert.match(getFunction("reconcileAmbiguousDelivery"), /Promise\.all\(\[loadInvoices\(\), loadReconciliations\(\), refresh\(\)\]\)/);
  assert.match(getFunction("dispatchInvoice"), /loadReconciliations\(\)/);
  assert.match(getFunction("invoiceAction"), /原票已开 · 待红字核对/);
  assert.doesNotMatch(getFunction("chooseOrder"), /amountValue|gross\.toFixed/);
});

test("submit refuses stale order, original gross and mismatched net tax before posting", async () => {
  for (const scenario of ["old_order", "old_gross", "wrong_tax"]) {
    let calls = 0, error = "";
    const context = { requestBusy: { current: false }, selectedOrder: { id: 2 }, canRequest: true, eligibilityLoading: false,
      invoiceEligibility: balance(scenario === "old_order" ? 1 : 2), invoiceGrossCents: BigInt(scenario === "old_gross" ? 11300 : 9040),
      invoiceNetMismatch: scenario === "old_gross", invoiceTaxEstimate: scenario === "wrong_tax" ? 13 : 10.4,
      setInvoiceError: value => { error = value; }, requestErrorElement: { current: null }, window: { setTimeout: fn => fn() },
      apiFetch: async () => { calls++; throw new Error("must not post"); },
    };
    vm.createContext(context); vm.runInContext(ts.transpileModule(getFunction("submitInvoice"), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
    await context.submitInvoice({ preventDefault() {} }); assert.equal(calls, 0); assert.ok(error.length > 5);
  }
});

test("pending invoice candidates use server eligibility pagination/search, abort stale reads and never infer tasks from bootstrap history", async () => {
  const effect = tax.body.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(file) === "useEffect" && node.getText(file).includes('pending_invoice: "1"'));
  assert.ok(effect, "candidate loading must call the authoritative order-list pending filter");
  const callback = effect.expression.arguments[0].getText(file), state = {}, timers = [], requests = [];
  const context = { showRequest: true, companyId: 1, candidatePage: 1, candidateQuery: "旧关键词", AbortController, URLSearchParams,
    setTimeout(fn) { const timer = { fn }; timers.push(timer); return timer; }, clearTimeout(timer) { timer.cancelled = true; },
    setCandidateLoading: value => { state.loading = value; }, setCandidateError: value => { state.error = value; },
    setPendingCandidates: value => { state.rows = value; }, setCandidateTotal: value => { state.total = value; },
    normalizeOrderRow: row => row, apiFetch: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })),
  };
  vm.createContext(context); vm.runInContext(ts.transpileModule(`globalThis.loadCandidates = ${callback}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const firstCleanup = context.loadCandidates(); timers.shift().fn();
  assert.equal(new URL(requests[0].url, "http://localhost").searchParams.get("pending_invoice"), "1");
  firstCleanup(); assert.equal(requests[0].options.signal.aborted, true);
  context.candidatePage = 2; context.candidateQuery = "客户新关键词";
  const secondCleanup = context.loadCandidates(); timers.shift().fn();
  const query = new URL(requests[1].url, "http://localhost").searchParams;
  assert.equal(query.get("page"), "2"); assert.equal(query.get("pageSize"), "50"); assert.equal(query.get("q"), "客户新关键词");
  const response = body => ({ ok: true, json: async () => body });
  requests[1].resolve(response({ orders: [{ id: 151, migration_mode: "live" }], total: 175 })); await new Promise(resolve => setImmediate(resolve));
  requests[0].resolve(response({ orders: [{ id: 1, migration_mode: "archive_only" }], total: 1 })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.rows[0].id, 151); assert.equal(state.total, 175); assert.equal(state.loading, false); secondCleanup();
  assert.doesNotMatch(code, /orders\.filter\([^\n]*invoiceStatus\s*===\s*"pending"/);
  assert.match(code, /overview\.pendingInvoiceCount/);
});

test("invoice candidate selection survives page changes but is not duplicated when the selected row is on the current page", () => {
  const declaration = tax.body.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
    .find(node => node.name.getText(file) === "pendingOrders");
  const expression = declaration.initializer.getText(file);
  const selected = { id: 11, no: "PENDING-11" }, current = { id: 51, no: "PENDING-51" };
  let rows = vm.runInNewContext(expression, { retainedCandidate: selected, pendingCandidates: [current] });
  assert.deepEqual(Array.from(rows, row => row.id), [11, 51]);
  rows = vm.runInNewContext(expression, { retainedCandidate: selected, pendingCandidates: [selected, current] });
  assert.deepEqual(Array.from(rows, row => row.id), [11, 51]);
  assert.match(getFunction("openRequest"), /setRetainedCandidate\(null\)/);
});

test("internal invoice fields accompany the CRM request only and never the provider dispatch", async () => {
  const calls = [], form = {};
  const context = {
    requestBusy: { current: false }, selectedOrder: { id: 2 }, companyId: 1, canRequest: true, eligibilityLoading: false,
    invoiceEligibility: balance(2), invoiceGrossCents: 9040n, invoiceNetMismatch: false, invoiceTaxEstimate: 10.4,
    FormData: class { get(key) { return key === "invoiceType" ? "vat_special" : ""; } },
    invoiceItems: [{ name:"示例", quantity:"1", unitPriceIncludingTax:"90.40", amountIncludingTax:"90.40", taxRatePercent:"13" }],
    businessFieldPayload: target => { assert.equal(target,form); return { businessFields: { label: "模拟内部标记" } }; },
    sendAfterSave: true, setInvoiceError: message => assert.equal(message,""), setSaving() {}, setShowRequest() {},
    setInvoiceMessage() {}, loadInvoices() {}, loadReconciliations() {}, refresh() {},
    apiFetch: async (url, options) => {
      calls.push([url,JSON.parse(options.body)]);
      return {ok:true, json:async () => ({ invoice:{id:23, requestNumber:"SIM-1"} })};
    },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(getFunction("submitInvoice"), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
  await context.submitInvoice({ preventDefault() {}, currentTarget:form });
  assert.equal(calls.length,2);
  assert.equal(calls[0][0],"/api/invoices");
  assert.deepEqual(calls[0][1].businessFields,{label:"模拟内部标记"});
  assert.doesNotMatch(JSON.stringify(calls[0][1].invoiceItems), /模拟内部标记/);
  assert.deepEqual(calls[1],["/api/invoices/23/dispatch",{ action:"submit" }]);
  assert.match(code, /<BusinessValues companyId=\{companyId\} entityType="invoice_request" recordId=\{invoiceDetail.id\}/);
  assert.match(code, /<BusinessFields companyId=\{companyId\} entityType="invoice_request"/);
  assert.match(code, /<FieldSetupButton companyId=\{companyId\} entityType="invoice_request"/);
});
