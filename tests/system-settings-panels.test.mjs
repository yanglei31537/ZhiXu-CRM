import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as runtime from 'react/jsx-runtime';

// Keep the real conditions, keys and ordering from the desktop settings page.
const source = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
const page = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const settings = page.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'SecureSystemSettingsPage');
const compiled = ts.transpileModule(settings.getText(page) + '\nexport {SecureSystemSettingsPage};', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function panels(companyId, permissions) {
  const can = key => permissions.includes(key);
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, require(id) { assert.equal(id, 'react/jsx-runtime'); return runtime; },
    useState: initial => [initial, () => {}], useEffect() {},
    useAccess: () => ({ can, canAny: (...keys) => keys.some(can) }),
    SectionTitle: 'section-title', MembersSection: 'members', ServiceConfigSection: 'ai-services',
    EmailConfigSection: 'mail', InboxSettings: 'inbox', ShieldCheck: 'shield',
  });
  const element = exports.SecureSystemSettingsPage({company:{id: companyId, revision:1, name:'Example'}, roles:[]});
  return Array.from(element.props.children).filter(Boolean);
}

test('AI settings and inbox keep distinct, stable identities in the same company', () => {
  const grants = ['members.read', 'services.read', 'services.write'];
  const identities = id => {
    const items = panels(id, grants);
    for (const type of ['ai-services', 'mail', 'inbox']) assert.equal(items.filter(i => i.type === type).length, 1);
    const keys = items.map(i => i.key).filter(k => k != null);
    assert.equal(new Set(keys).size, keys.length, 'duplicate settings keys leave old AI panels in the DOM');
    return items.filter(i => ['ai-services','inbox'].includes(i.type)).map(i => i.key);
  };
  const keys = identities(1);
  assert.deepEqual(identities(1), keys);
  assert.ok(identities(2).every((key, i) => key !== keys[i]), 'avoid carrying drafts between companies');
});

test('service viewers have one read-only section and no inbox editor', () => {
  const items = panels(1, ['services.read']);
  const ai = items.filter(i => i.type === 'ai-services');
  assert.equal(ai.length, 1);
  assert.equal(ai[0].props.canManage, false);
  assert.ok(!items.some(i => i.type === 'inbox'));
  assert.ok(!panels(1, ['members.read']).some(i => i.type === 'ai-services'));
});
