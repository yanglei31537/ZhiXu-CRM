import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { validateDesktopWindowTarget, desktopWindowName } from '../lib/desktop-window-protocol.mjs';

const source = await readFile(new URL('../app/page.tsx', import.meta.url), 'utf8');
const organization = await readFile(new URL('../app/components/EnterpriseModulePages.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('app/page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function find(node, predicate) {
  if (predicate(node)) return node;
  let result; ts.forEachChild(node, child => { result ??= find(child, predicate); }); return result;
}
const functionIn = (node, name) => find(node, item => ts.isFunctionDeclaration(item) && item.name?.text === name).getText(ast);
const shell = find(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === 'SecureApplication');
const registry = find(ast, node => ts.isVariableDeclaration(node) && node.name.getText(ast) === 'navGroups');

function harness({ native = true, standalone = false, section = 'dashboard', permissions = ['departments.read', 'employees.read', 'suppliers.read', 'inventory.read', 'reports.read', 'finance.read'] } = {}) {
  const state = { domain: 'workspace', selected: section, page: section, collapsed: true, opened: [], applied: [], mobile: true };
  const ctx = { nativeDesktop: native, standalone, section,
    canonicalFinanceSection: value => value, financeWorkspaceView: () => null,
    can: permission => permissions.includes(permission), canAny: (...items) => items.some(item => permissions.includes(item)),
    setNavigationSection: value => { state.selected = value; },
    setNavigationDomain: value => { state.domain = value; },
    setModuleNavCollapsed: value => { state.collapsed = value; },
    setMobileNav: value => { state.mobile = value; },
    requestBusinessWindow: target => { state.opened.push(JSON.parse(JSON.stringify(target))); },
    applyDesktopTarget: target => { state.applied.push(JSON.parse(JSON.stringify(target))); state.page = target.module; },
  };
  for (const [, name] of registry.getText(ast).matchAll(/icon:\s*(\w+)/g)) ctx[name] = name;
  vm.createContext(ctx);
  vm.runInContext(compile(`const ${registry.getText(ast)};
    ${functionIn(ast, 'navigationDomainForSection')}
    ${functionIn(ast, 'isSectionAllowed')}
    ${functionIn(shell, 'navigate')}
    ${functionIn(shell, 'openDomain')}
    globalThis.groups=navGroups;
  `), ctx);
  return { state, ctx, group: id => ctx.groups.find(group => group.id === id) };
}

test('every business category only expands its menu, including repeated and one-function selections', () => {
  for (const native of [true, false]) {
    const h = harness({ native });
    for (const group of h.ctx.groups.filter(group => group.id !== 'workspace')) {
      h.ctx.openDomain(group); h.ctx.openDomain(group);
      assert.equal(h.state.domain, group.id); assert.equal(h.state.collapsed, false);
      assert.equal(h.state.selected, 'dashboard'); assert.equal(h.state.page, 'dashboard');
      assert.equal(h.state.opened.length, 0); assert.equal(h.state.applied.length, 0);
    }
  }
});

test('choosing an HR function opens only that exact window and leaves the workbench intact', () => {
  const h = harness(); h.ctx.openDomain(h.group('hr'));
  assert.deepEqual(Array.from(h.group('hr').items, item => item.id), ['hr-departments', 'hr-employees', 'hr-permissions']);
  h.ctx.navigate('hr-employees');
  assert.deepEqual(h.state.opened, [{ module: 'hr-employees' }]);
  assert.equal(h.state.page, 'dashboard'); assert.equal(h.state.domain, 'hr');
  h.ctx.openDomain(h.group('purchase')); h.ctx.openDomain(h.group('hr'));
  assert.equal(h.state.opened.length, 1, 'categories must not reopen/focus the previous function');
  h.ctx.navigate('hr-departments');
  assert.deepEqual(h.state.opened[1], { module: 'hr-departments' });
});

test('account selection does not prevent browsing another category; workbench remains an explicit home action', () => {
  const h = harness(); h.ctx.navigate('account'); h.ctx.openDomain(h.group('hr'));
  assert.equal(h.state.domain, 'hr'); assert.equal(h.state.selected, 'account');
  assert.equal(h.state.opened.length, 1);
  h.ctx.openDomain(h.group('workspace'));
  assert.equal(h.state.opened.length, 1); assert.deepEqual(h.state.applied, [{ module: 'dashboard' }]);
  assert.match(source, /navigationDomain === "account" \? <button data-testid="nav-account"/);
  assert.match(source, /<span>\{activePageDomainLabel\}<\/span>/);
});

test('HR leaves retain exact permissions and cannot be opened via a category to bypass access', () => {
  const h = harness({ permissions: ['departments.read'] });
  const allowed = h.group('hr').items.filter(item => h.ctx.isSectionAllowed(item.id, h.ctx.can, h.ctx.canAny));
  assert.deepEqual(Array.from(allowed, item => item.id), ['hr-departments']);
  h.ctx.navigate('hr-employees'); h.ctx.navigate('hr-permissions');
  assert.equal(h.state.opened.length, 0);
  h.ctx.navigate('hr-departments'); assert.equal(h.state.opened.length, 1);
  const none = harness({ permissions: [] }); none.ctx.navigate('hr-departments');
  assert.equal(none.state.opened.length, 0);
});

test('browser fallback changes the page only after a leaf choice', () => {
  const h = harness({ native: false }); h.ctx.openDomain(h.group('hr'));
  assert.equal(h.state.applied.length, 0); h.ctx.navigate('hr-permissions');
  assert.deepEqual(h.state.applied, [{ module: 'hr-permissions' }]); assert.equal(h.state.opened.length, 0);
});

test('HR window IDs are distinct and their fixed views do not render a duplicate tab switcher', () => {
  const scope = { companyId: 1, userId: 7 }, names = [];
  for (const moduleId of ['hr-departments', 'hr-employees', 'hr-permissions']) {
    assert.deepEqual(validateDesktopWindowTarget({ module: moduleId }), { module: moduleId }); names.push(desktopWindowName(scope, moduleId));
  }
  assert.equal(new Set(names).size, 3);
  assert.match(source, /section === "hr-departments" \? "departments" : section === "hr-employees" \? "employees" : section === "hr-permissions" \? "permissions"/);
  assert.match(organization, /const tab = view \?\? legacyTab/);
  assert.match(organization, /\{!view && <Tabs value=\{tab\}/);
  assert.match(organization, /function switchTab\(next: OrganizationTab\) \{ if \(view\) return/);
  assert.match(source, /id === "organization" \? \["hr-departments", "hr-employees", "hr-permissions"\]/);
  assert.match(source, /onOpenWindow=\{!standalone && !nativeDesktop/);
});
