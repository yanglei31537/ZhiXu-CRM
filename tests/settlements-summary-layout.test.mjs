import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import postcss from "postcss";

const css = postcss.parse(await readFile(new URL("../app/components/SettlementsPage.module.css", import.meta.url), "utf8"));
const rules = selector => { const result = []; css.walkRules(selector, rule => result.push(rule)); return result; };
const declaration = (rule, property) => rule.nodes.find(node => node.type === "decl" && node.prop === property)?.value;

test("aging has its own full-width container and one wrapping summary line, separate from source-selection five columns", () => {
  const summary = rules(".billSummary")[0];
  assert.equal(declaration(summary, "width"), "100%");
  assert.equal(declaration(summary, "container-type"), "inline-size");
  assert.equal(declaration(summary, "container-name"), "bill-aging");
  assert.equal(declaration(summary, "grid-template-columns"), undefined);
  const line = rules(".billSummaryLine")[0];
  assert.equal(declaration(line, "display"), "flex");
  assert.equal(declaration(line, "flex-wrap"), "wrap");
  assert.equal(declaration(line, "flex-direction"), undefined);
  assert.equal(declaration(rules(".sourceSummary")[0], "grid-template-columns"), "repeat(5, minmax(0, 1fr))", "source editor layout is unchanged");
});

test("aging responds to MDI content width with 2, 3 and 6 equal columns, not browser viewport", () => {
  const grid = rules(".billAgingGrid"), expected = [[350, 2], [650, 3], [950, 6]];
  for (const [width, columns] of expected) {
    const applicable = grid.filter(rule => rule.parent.type !== "atrule" || (rule.parent.name === "container" && width >= Number(rule.parent.params.match(/min-width: (\d+)px/)?.[1])));
    assert.equal(declaration(applicable.at(-1), "grid-template-columns"), `repeat(${columns}, minmax(0, 1fr))`);
  }
  for (const rule of [...rules(".billSummaryCard"), ...grid, ...rules(".billAgingCell")]) assert.equal(declaration(rule, "min-height"), undefined, "no artificial tall block ahead of the table");
  assert.equal(declaration(rules(".billAgingCell > strong")[0], "overflow-wrap"), "anywhere", "large exact amounts wrap instead of being truncated");
});
