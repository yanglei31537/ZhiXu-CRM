import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DESKTOP_MODULES, validateDesktopWindowTarget, readDesktopWindowContext, hasDesktopWindowFlag, readDesktopWindowTarget, buildDesktopWindowUrl, desktopWindowName } from '../lib/desktop-window-protocol.mjs';

test('desktop targets allow module navigation and typed identifiers only', () => {
  for (const moduleId of DESKTOP_MODULES) assert.deepEqual(validateDesktopWindowTarget({ module: moduleId }), { module: moduleId });
  for (const input of [null, [], { module:'__proto__' }, { module:'orders', command:'rm' }, { module:'orders', id:'1' }, { module:'orders', id:-1 }, { module:'orders', id:Infinity }, { module:'orders', id:0 }, { module:'orders', url:'file:///secret' }]) assert.equal(validateDesktopWindowTarget(input), null);
});
test('assistant deep links carry scoped module and reply identifiers, never prompts or files', () => {
  const target = { module: 'assistant', sourceModule: 'crm', conversationId: 'a207f741-b18b-44c4-908d-96fbef8c428a' };
  const url = new URL(buildDesktopWindowUrl('http://localhost:3001/', { companyId: 5, userId: 3, target }));
  assert.deepEqual(readDesktopWindowTarget(url.search, url.hash), target);
  assert.equal(readDesktopWindowTarget(url.search, '#/crm'), null);
  for (const change of [{ module: 'customers' }, { sourceModule: 'assistant' }, { sourceModule: 'fake' },
    { conversationId: 'sensitive message' }, { conversationId: 9 }, { text: 'x' }, { attachment: 'x' }, { id: 2 }]) {
    assert.equal(validateDesktopWindowTarget({ ...target, ...change }), null);
  }
});
test('chat links contain only the module and the account/company scope', () => {
  const target = { module: 'chat' }, scope = { companyId: 6, userId: 8 };
  const url = new URL(buildDesktopWindowUrl('http://localhost:3001/?draft=test#/orders', { ...scope, target }));
  assert.equal(url.hash, '#/chat');
  assert.deepEqual(readDesktopWindowTarget(url.search, url.hash), target);
  assert.deepEqual(readDesktopWindowContext(url.search), scope);
  assert.equal(url.searchParams.has('draft'), false);
  assert.equal(readDesktopWindowTarget(url.search, '#/assistant'), null);
  for (const extra of [{ id: 3 }, { peerId: 5 }, { userName: 'name' }, { text: 'message' }, { file: 'file' }, { sourceModule: 'crm' }]) {
    assert.equal(validateDesktopWindowTarget({ ...target, ...extra }), null);
  }
  assert.equal(validateDesktopWindowTarget({ module: 'assistant', sourceModule: 'chat' }), null);
});
test('source pair and entity are validated without interpreting IDs as permissions', () => {
  const target = { module:'settlement-receivables', sourceType:'sales_order', sourceId:42 };
  assert.deepEqual(validateDesktopWindowTarget(target), target);
  assert.equal(validateDesktopWindowTarget({ module:'settlement-receivables', sourceId:42 }), null);
  assert.equal(validateDesktopWindowTarget({ ...target, sourceType:'anything' }), null);
  assert.equal(validateDesktopWindowTarget({ module:'crm', entity:'admin' }), null);
});
test('search deep links carry only valid existing target kinds and IDs', () => {
  for (const kind of ['order','customer','customer_group','customer_entity','org_unit']) {
    const target = { module:kind === 'order' ? 'orders' : 'customers', searchDetail:{ kind,id:1,customerId:2,customerGroupId:3,orgUnitId:4 } };
    assert.deepEqual(validateDesktopWindowTarget(target), target);
  }
  assert.equal(validateDesktopWindowTarget({ module:'customers', searchDetail:{kind:'customer',id:1,password:'secret'} }), null);
});
test('window context rejects ambiguous, missing, duplicate and oversized scopes', () => {
  assert.equal(hasDesktopWindowFlag(''), false);
  assert.equal(hasDesktopWindowFlag('?businessWindow=no'), true);
  assert.deepEqual(readDesktopWindowContext('?businessWindow=1&companyId=50&userId=7'), { companyId:50,userId:7 });
  for (const search of ['?businessWindow=1', '?businessWindow=2&companyId=50&userId=7', '?businessWindow=1&companyId=-50&userId=7', '?businessWindow=1&companyId=50&userId=7&companyId=51', '?businessWindow=1&companyId=50&userId=7&target=a&target=b', 'x'.repeat(4097)]) assert.equal(readDesktopWindowContext(search),null);
});
test('independent window URL round trips its scope and target, stripping unrelated query secrets', () => {
  const request = { companyId:50,userId:7,target:{ module:'sales-fulfillment',id:123 } };
  const url = new URL(buildDesktopWindowUrl('http://127.0.0.1:3001/?token=do-not-copy#/review',request));
  assert.equal(url.searchParams.has('token'),false);
  assert.deepEqual(readDesktopWindowContext(url.search),{companyId:50,userId:7});
  assert.deepEqual(readDesktopWindowTarget(url.search,url.hash),request.target);
  assert.equal(readDesktopWindowTarget(url.search,'#/system'),null);
  assert.throws(()=>buildDesktopWindowUrl('javascript:alert(1)',request));
  assert.throws(()=>buildDesktopWindowUrl('http://user:pass@localhost:3001',request));
});
test('different users, companies and modules cannot share one window name', () => {
  const names = [desktopWindowName({companyId:1,userId:1},'orders'),desktopWindowName({companyId:2,userId:1},'orders'),desktopWindowName({companyId:1,userId:2},'orders'),desktopWindowName({companyId:1,userId:1},'inventory')];
  assert.equal(new Set(names).size,4);
  assert.throws(()=>desktopWindowName({companyId:NaN,userId:1},'orders'));
});
test('optional browser entry can resolve a plain hash without pretending to be a bound desktop window', () => {
  assert.deepEqual(readDesktopWindowTarget('', '#/inventory'), { module:'inventory' });
  assert.equal(readDesktopWindowContext(''),null);
  assert.equal(readDesktopWindowTarget('?businessWindow=1', '#/inventory'),null);
});
test('full-document workspace tracks portal forms, protects close and never creates tiny nested windows', () => {
  const ui=readFileSync(new URL('../app/components/NativeBusinessWorkspace.tsx',import.meta.url),'utf8');
  const css=readFileSync(new URL('../app/components/NativeBusinessWorkspace.css',import.meta.url),'utf8');
  assert.match(ui,/document\.addEventListener\('input', markDirty, true\)/);
  assert.match(ui,/zhixu:workspace-form-saved/);
  assert.match(ui,/beforeunload/);
  assert.match(ui,/data-busy/);
  assert.match(ui,/form\.isConnected/);
  assert.doesNotMatch(ui,/DockviewReact|iframe|addFloatingGroup/);
  assert.match(css,/\.native-business-body\{[^}]*overflow:auto/);
  assert.match(css,/is-standalone\{height:100dvh/);
});
