import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import postcss from "postcss";

const components = new URL("../app/components/", import.meta.url);
async function stylesheet(name) {
  const source = await readFile(new URL(`${name}.module.css`, components), "utf8");
  return postcss.parse(source);
}
function declarations(sheet, selector) {
  const result = {};
  sheet.walkRules(rule => {
    if (rule.parent.type !== "root" || !rule.selectors.includes(selector)) return;
    rule.walkDecls(declaration => { result[declaration.prop] = declaration.value; });
  });
  return result;
}
function noClipping(rule, label) {
  for (const property of ["overflow", "overflow-x", "overflow-y"]) {
    assert.ok(!["hidden", "clip"].includes(rule[property]), `${label} must not hide business content`);
  }
}

for (const name of ["InventoryOpeningPage", "InventoryTransfersPage", "InventoryDocumentsPage"]) {
  test(`${name}: single grid track and panel can shrink beneath the wide stock table`, async () => {
    const css = await stylesheet(name), page = declarations(css, ".page"), child = declarations(css, ".page > *");
    assert.equal(page.display, "grid");
    assert.match(page["grid-template-columns"], /^minmax\(0,\s*1fr\)$/);
    assert.equal(page["min-width"], "0");
    assert.equal(page["max-width"], "100%");
    assert.equal(child["min-width"], "0", "grid child's auto minimum must not become table width");
    noClipping(page, "page"); noClipping(child, "grid child");
    const source = await readFile(new URL(`${name}.tsx`, components), "utf8");
    assert.match(source, /className=\{styles\.page\}/);
    assert.ok(/<(?:article|div) className="panel">/.test(source), "page includes the shrinkable main panel");
    assert.match(source, /<ConfigurableDataTable/);
  });
}

const workspaces = [
  ["PurchasingPage", "PurchasingPage"],
  ["SalesFulfillmentPage", "SalesFulfillmentPage"],
  ["ProductionPage", "ProductionPage"],
  ["SettlementsPage", "PurchasingPage"],
  ["ReturnsPage", "PurchasingPage"],
];
for (const [pageName, cssName] of workspaces) {
  test(`${pageName}: main panel bounds and wrapping controls follow the containing MDI window`, async () => {
    const css = await stylesheet(cssName), workspace = declarations(css, ".workspace"), panel = declarations(css, ".workspace > :global(.panel)");
    assert.equal(workspace["min-width"], "0");
    assert.equal(workspace["max-width"], "100%");
    assert.equal(panel["min-width"], "0");
    assert.equal(panel["max-width"], "100%");
    assert.equal(declarations(css, ".workspace > :global(.section-heading)")["flex-wrap"], "wrap");
    assert.equal(declarations(css, ".workspace > :global(.section-heading) > :global(.button-row)")["flex-wrap"], "wrap");
    noClipping(workspace, "workspace"); noClipping(panel, "panel");
    const source = await readFile(new URL(`${pageName}.tsx`, components), "utf8");
    assert.ok(source.includes(`import styles from "./${cssName}.module.css"`));
    assert.ok(source.includes("page-stack ${styles.workspace}"));
    assert.match(source, /<ConfigurableDataTable/);
  });
}

test("shared table owns horizontal scrolling and does not grow its parent or shrink pixel columns", async () => {
  const css = await stylesheet("ConfigurableDataTable"), root = declarations(css, ".root"), viewport = declarations(css, ".viewport");
  for (const [label, rule] of [["root", root], ["viewport", viewport]]) {
    assert.equal(rule["min-width"], "0", label);
    assert.equal(rule["max-width"], "100%", label);
    assert.equal(rule.width, "100%", label);
    noClipping(rule, label);
  }
  assert.equal(viewport.overflow, "auto", "wide configured columns must remain accessible through the inner scrollbar");
  assert.equal(declarations(css, ".table")["table-layout"], "fixed");
  assert.equal(declarations(css, ".table > thead > tr > .settingsCell").position, "sticky");
  assert.equal(declarations(css, ".table > thead > tr > .settingsCell").right, "0");
  assert.equal(declarations(css, ".table .settingsCell").position, undefined, "empty body settings cells must not cover visible row actions");
  assert.equal(declarations(css, ".table .settingsCell")["z-index"], undefined);
  const source = await readFile(new URL("ConfigurableDataTable.tsx", components), "utf8");
  assert.match(source, /width: derived\.tableWidth, minWidth: derived\.tableWidth, maxWidth: derived\.tableWidth/);
});

test("empty/loading message stays inside the visible viewport even when configured columns are wider", async () => {
  const css = await stylesheet("ConfigurableDataTable"), content = declarations(css, ".emptyContent");
  assert.equal(content.position, "sticky"); assert.equal(content.left, "0"); assert.equal(content["max-width"], "min(100%, 100cqw)");
  assert.equal(declarations(css, ".viewport")["container-type"], "inline-size");
  assert.equal(declarations(css, ".table .empty").padding, "0");
  const source = await readFile(new URL("ConfigurableDataTable.tsx", components), "utf8");
  assert.match(source, /className=\{styles\.emptyContent\} style=\{\{ width: Math\.min\(derived\.tableWidth, viewportWidth \|\| derived\.tableWidth\) \}\} role="status"/);
});
