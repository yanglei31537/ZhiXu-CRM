import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { fitWorkspaceWindow, readWorkspaceLayout, arrangeWorkspaceWindows, WORKSPACE_MIN_WIDTH, WORKSPACE_MIN_HEIGHT } from '../lib/workspace-layout.ts';
import { buildDesktopWindowUrl, desktopWindowName, readDesktopWindowContext } from '../lib/desktop-window-protocol.mjs';

test('窗口几何限制在当前显示区，损坏数值不能把窗口藏到屏幕外', () => {
  const item = fitWorkspaceWindow({ id:'orders', x:1e8, y:-500, width:Infinity, height:NaN }, { width:900, height:600 });
  assert.ok(item.x >= 0 && item.x + item.width <= 900);
  assert.ok(item.y >= 0 && item.y + item.height <= 600);
});
test('布局只恢复允许的模块，拒绝重复和旧公司越权条目', () => {
  const value = readWorkspaceLayout(JSON.stringify({version:1,activeId:'system',windows:[{id:'orders'},{id:'system'},{id:'orders'},{id:'__proto__'}]}),['orders'],{width:900,height:600});
  assert.equal(value.windows.length,1); assert.equal(value.activeId,'orders');
  assert.equal(value.windows[0].id,'orders');
});
test('坏 JSON、异常版本和过大布局可安全回退', () => {
  assert.equal(readWorkspaceLayout('{',[],{width:900,height:600}),null);
  assert.equal(readWorkspaceLayout('x'.repeat(50001),[],{width:900,height:600}),null);
  assert.equal(readWorkspaceLayout('{"version":2,"windows":[]}',[],{width:900,height:600}),null);
});
test('最小化窗口保留列表但不能成为恢复时的活动窗口', () => {
  const value=readWorkspaceLayout(JSON.stringify({version:1,activeId:'orders',windows:[{id:'orders',minimized:true},{id:'inventory',minimized:false}]}),['orders','inventory'],{width:900,height:600});
  assert.equal(value.activeId,'inventory'); assert.equal(value.windows[0].minimized,true);
});
test('平铺全部窗口无重叠，层叠不关闭窗口', () => {
  const ids=['orders','inventory','purchasing','settlements'];
  const tiled=arrangeWorkspaceWindows(ids,{width:1200,height:800},'tile');
  assert.equal(tiled.length,4);
  assert.deepEqual(tiled.map(item=>[item.x,item.y]),[[0,0],[600,0],[0,400],[600,400]]);
  assert.equal(arrangeWorkspaceWindows(ids,{width:1200,height:800},'cascade').length,4);
});

function assertVisibleTilesFit(items, size) {
  const visible = items.filter(item => !item.minimized);
  for (const item of visible) {
    assert.ok(item.width >= Math.min(WORKSPACE_MIN_WIDTH, size.width));
    assert.ok(item.height >= Math.min(WORKSPACE_MIN_HEIGHT, size.height));
    assert.ok(item.x >= 0 && item.x + item.width <= size.width);
    assert.ok(item.y >= 0 && item.y + item.height <= size.height);
  }
  for (let first = 0; first < visible.length; first++) {
    for (let second = first + 1; second < visible.length; second++) {
      const a = visible[first], b = visible[second];
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${a.id} overlaps ${b.id}`);
    }
  }
}

test('22个窗口按最小尺寸平铺，超出容量仅最小化，不丢窗口或活动优先顺序', () => {
  const ids = ['active-orders', ...Array.from({ length: 21 }, (_, index) => `module-${index}`)];
  const size = { width: 1200, height: 700 };
  const items = arrangeWorkspaceWindows(ids, size, 'tile');
  assert.deepEqual(items.map(item => item.id), ids);
  assert.equal(items.filter(item => !item.minimized).length, 4);
  assert.equal(items.filter(item => item.minimized).length, 18);
  assert.equal(items[0].id, 'active-orders');
  assert.equal(items[0].minimized, false);
  assertVisibleTilesFit(items, size);
});

test('小视口以视口为最小尺寸，单窗口可见且不会溢出', () => {
  for (const size of [{ width: 320, height: 180 }, { width: 160, height: 90 }, { width: 480, height: 260 }]) {
    const items = arrangeWorkspaceWindows(['orders', 'inventory', 'production'], size, 'tile');
    assert.deepEqual(items[0], { id: 'orders', x: 0, y: 0, ...size, minimized: false });
    assert.equal(items.filter(item => !item.minimized).length, 1);
    assertVisibleTilesFit(items, size);
    assert.deepEqual(fitWorkspaceWindow(items[0], size), items[0]);
  }
});

test('平铺保存再恢复不放大、不重叠、不漂移，保留最小化状态', () => {
  const ids = Array.from({ length: 22 }, (_, index) => `module-${index}`);
  for (const size of [{ width: 1200, height: 700 }, { width: 1441, height: 801 }, { width: 479, height: 259 }]) {
    const windows = arrangeWorkspaceWindows(ids, size, 'tile');
    const saved = { version: 1, activeId: ids[0], windows };
    const restored = readWorkspaceLayout(JSON.stringify(saved), ids, size);
    assert.deepEqual(restored, saved);
    const restoredAgain = readWorkspaceLayout(JSON.stringify(restored), ids, size);
    assert.deepEqual(restoredAgain, saved);
    assertVisibleTilesFit(restored.windows, size);
  }
});

test('缩小视口时夹紧窗口；空列表和异常视口仍返回有限几何', () => {
  const item = fitWorkspaceWindow({ id: 'orders', x: 900, y: 700, width: 1000, height: 700 }, { width: 300, height: 160 });
  assert.deepEqual(item, { id: 'orders', x: 0, y: 0, width: 300, height: 160, minimized: false });
  assert.deepEqual(arrangeWorkspaceWindows([], { width: 900, height: 600 }, 'tile'), []);
  for (const size of [{ width: 0, height: 0 }, { width: NaN, height: Infinity }, { width: -50, height: -200 }]) {
    const windows = arrangeWorkspaceWindows(['orders', 'inventory'], size, 'tile');
    for (const window of windows) for (const key of ['x', 'y', 'width', 'height']) assert.ok(Number.isFinite(window[key]));
  }
});
test('多窗口不以 iframe 或条件卸载来伪装，保留会话状态且业务权限仍检查', () => {
  const ui=readFileSync(new URL('../app/components/DesktopWorkspace.tsx',import.meta.url),'utf8');
  const app=readFileSync(new URL('../app/page.tsx',import.meta.url),'utf8');
  assert.match(ui,/defaultRenderer="always"/); assert.match(ui,/renderer: "always"/);
  assert.match(ui,/dirtyForms/); assert.match(ui,/window\.confirm/);
  const native=readFileSync(new URL('../app/components/NativeBusinessWorkspace.tsx',import.meta.url),'utf8');
  const manager=readFileSync(new URL('../desktop/window-manager.mjs',import.meta.url),'utf8');
  const browser=readFileSync(new URL('../lib/desktop-window.ts',import.meta.url),'utf8');
  // Verify the actual workspace props regardless of the order of optional tools.
  const source = ts.createSourceFile('page.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findWorkspace = node => ts.isJsxOpeningElement(node) && node.tagName.getText(source) === 'NativeBusinessWorkspace'
    ? node : ts.forEachChild(node, findWorkspace);
  const workspace = findWorkspace(source);
  assert.ok(workspace, '业务界面必须使用原生工作区');
  const props = new Map(workspace.attributes.properties.filter(ts.isJsxAttribute)
    .map(prop => [prop.name.getText(source), prop.initializer?.getText(source)]));
  assert.equal(props.get('label'), '{activeLabel}');
  assert.equal(props.get('moduleId'), '{section}');
  assert.match(app, /openDesktopBusinessWindow\(\{ companyId: company\.id, userId: user\.id, target \}\)/);
  assert.match(app, /standalone && !isSectionAllowed\(standaloneModule as Section, can, canAny\)/);
  assert.match(app, /session\.user\.id !== scope\.userId/);
  assert.match(app, /company\.id === scope\.companyId && company\.status === "active"/);
  assert.match(app,/const items = group\.items\.filter\(item => isSectionAllowed\(item\.id, can, canAny\)/);
  assert.match(manager, /const key = protocol\.desktopWindowName\(scope, target\.module, target\.id\);\s+const existing = business\.get\(key\)/);
  assert.match(manager, /focus\(existing\.window\);\s+return \{ opened: true \}/);
  assert.match(browser, /window\.open\('', desktopWindowName\(request, request\.target\.module, request\.target\.id\)/);
  assert.doesNotMatch(ui + native,/<iframe|dangerouslySetInnerHTML/);
  assert.match(native, /dirtyForms/); assert.match(native, /window\.confirm/);
  const names = new Set();
  for (const companyId of [1, 2]) for (const userId of [4, 5]) for (const moduleId of ["inventory", "orders"]) {
    const scope = { companyId, userId };
    const name = desktopWindowName(scope, moduleId);
    assert.ok(!names.has(name), "每个公司、账号、业务模块都必须有独立窗口");
    names.add(name);
    const url = new URL(buildDesktopWindowUrl("http://127.0.0.1:3000/", { ...scope, target: { module: moduleId } }));
    const recovered = readDesktopWindowContext(url.search);
    assert.deepEqual(recovered, scope);
    assert.equal(desktopWindowName(recovered, moduleId), name);
  }
});

test('离开公司、退出和按钮增删行都纳入防丢稿，提交不能误关闭', () => {
  const ui=readFileSync(new URL('../app/components/DesktopWorkspace.tsx',import.meta.url),'utf8');
  const app=readFileSync(new URL('../app/page.tsx',import.meta.url),'utf8');
  assert.match(ui,/data-dirty-action/);
  assert.match(ui,/zhixu:workspace-before-leave/);
  assert.match(ui,/zhixu:workspace-form-saved/);
  assert.match(ui,/\.modal-layer\[data-busy="true"\]/);
  assert.match(app,/onClick=\{guardedSwitchCompany\}/);
  assert.match(app,/void guardedLogout\(\)/);
});

test('窗口位置使用带标题栏的外框，重载不累积位移，生产有独立业务域', () => {
  const ui=readFileSync(new URL('../app/components/DesktopWorkspace.tsx',import.meta.url),'utf8');
  const app=readFileSync(new URL('../app/page.tsx',import.meta.url),'utf8');
  assert.match(ui,/toJSON\(\).floatingGroups/);
  assert.match(app,/id: "production", label: "生产", icon: Factory/);
  assert.match(app,/section === "production"\) return can\("inventory.read"\) && can\("products.read"\)/);
  assert.match(app,/useState<Section>\(initialSection\)/);
});
