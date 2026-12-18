import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("reports expose company, entity and department dimensions with tenant-scoped filters", async () => {
  const reports = await source("app/api/reports/route.ts");
  assert.match(reports, /customer_group[\s\S]*entity[\s\S]*department/);
  assert.match(reports, /group: "customer_group"/);
  assert.match(reports, /unit: "department"/);
  assert.match(reports, /breakdown:/);
  assert.match(reports, /groupName:/);
  assert.match(reports, /entityName:/);
  assert.match(reports, /unitPath:/);
  assert.match(reports, /customerGroupId/);
  assert.match(reports, /customerId/);
  assert.match(reports, /orgUnitId/);
  assert.match(reports, /o\.customer_group_id=\?/);
  assert.match(reports, /o\.customer_id=\?/);
  assert.match(reports, /WITH RECURSIVE selected_units/);
  assert.match(reports, /o\.status IN \('stored','completed'\)/);
  assert.match(reports, /COUNT\(DISTINCT oi\.order_id\)/,
    "product joins must never multiply the order count");
  assert.match(reports, /SUM\(oi\.amount_including_tax\)/,
    "product totals must come from item amounts rather than repeated order amounts");
});

test("summary approval posts detail rows and retains totals as reviewed controls", async () => {
  const approval = await source("app/api/reviews/[id]/approve/route.ts");
  assert.match(approval, /reconcileExtractionRows/);
  assert.match(approval, /filter\(row => row\.extraction\.rowType === "detail"\)/);
  assert.match(approval, /status='posted'/);
  assert.match(approval, /status='reviewed'/);
  assert.match(approval, /extraction_row_id/);
  assert.match(approval, /extraction_row_already_posted/);
  assert.match(approval, /总表审核不会静默新建主体/);
  assert.match(approval, /未建立或匹配不唯一/);
});

test("CSV export includes organization, product and source provenance without formula injection", async () => {
  const exportRoute = await source("app/api/reports/export/route.ts");
  for (const header of ["归属公司", "采购主体", "部门路径", "产品编码", "产品名称", "源文件", "源行"]) {
    assert.ok(exportRoute.includes(header), `missing export header: ${header}`);
  }
  assert.match(exportRoute, /COUNT\(DISTINCT oi\.order_id\)/);
  assert.match(exportRoute, /import \{ csvCell \} from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/csv"/);
  const csv = await source("lib/csv.ts");
  assert.match(csv, /\^\[=\+\\-@\]/);
  assert.match(csv, /value\.trimStart\(\)/);
  assert.match(exportRoute, /reports\.export/);
  assert.match(exportRoute, /group: "customer_groups"/);
  assert.match(exportRoute, /unit: "departments"/);
  assert.match(exportRoute, /o\.status IN \('stored','completed'\)/);
});

test("historical organization filters and exports retain archived ownership", async () => {
  const [reports, exportRoute] = await Promise.all([
    source("app/api/reports/route.ts"),
    source("app/api/reports/export/route.ts"),
  ]);

  for (const [name, route] of [["report", reports], ["export", exportRoute]]) {
    const start = route.indexOf("WITH RECURSIVE selected_units");
    const end = route.indexOf("SELECT id FROM selected_units)", start);
    assert.ok(start >= 0 && end > start, `${name} route is missing recursive department filtering`);
    const selectedUnitScope = route.slice(start, end);
    assert.doesNotMatch(selectedUnitScope, /status='active'/,
      `${name} route must include archived descendants when reading historical orders`);
  }

  assert.doesNotMatch(exportRoute, /WHERE c\.company_id=\? AND c\.status!='archived'/,
    "archiving a purchasing entity must not remove its historical export row");
  assert.doesNotMatch(exportRoute, /WHERE g\.company_id=\? AND g\.status!='archived'/,
    "archiving a customer group must not remove its historical export row");
});
