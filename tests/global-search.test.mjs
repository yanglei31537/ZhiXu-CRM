import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("global search is company scoped, permission filtered and bounded", async () => {
  const route = await source("app/api/search/route.ts");

  assert.match(route, /requireCompanyPermission\(request, companyId, "company\.read"\)/);
  assert.match(route, /auth\.permissions\.includes\("customers\.read"\)/);
  assert.match(route, /auth\.permissions\.includes\("orders\.read"\)/);
  assert.match(route, /query\.length > 80/);
  assert.match(route, /FROM customer_groups g[\s\S]*WHERE g\.company_id=\?/);
  assert.match(route, /FROM customers c[\s\S]*WHERE c\.company_id=\?/);
  assert.match(route, /FROM customer_org_units u[\s\S]*WHERE u\.company_id=\?/);
  assert.match(route, /JOIN customers c ON c\.id=o\.customer_id AND c\.company_id=o\.company_id/);
  assert.match(route, /WHERE o\.company_id=\?/);
  assert.match(route, /strpos\(lower\([\s\S]*lower\(\?\)\)>0/,
    "bound literal substring search must not treat percent and underscore as wildcards");
  assert.equal((route.match(/LIMIT 8/g) ?? []).length, 3);
  assert.match(route, /type: "customer_group"/);
  assert.match(route, /type: "customer_entity"/);
  assert.match(route, /type: "org_unit"/);
  assert.doesNotMatch(route, /\$\{query\}/);
  assert.doesNotMatch(route, /bank_account|bankAccount/,
    "global search must not retrieve or return bank account data");
  assert.doesNotMatch(route, /status!='archived'|status!='cancelled'/,
    "historical customer and order records must remain searchable");
  assert.match(route, /"Cache-Control": "private, no-store, max-age=0"/);
});

test("the top search handles stale requests and opens the selected record detail", async () => {
  const [page, styles] = await Promise.all([
    source("app/page.tsx"),
    source("app/globals.css"),
  ]);

  assert.match(page, /function GlobalSearch/);
  assert.match(page, /\/api\/search\?companyId=\$\{company\.id\}&q=\$\{encodeURIComponent\(term\)\}/);
  assert.match(page, /window\.setTimeout\(async \(\) => \{/);
  assert.match(page, /new AbortController\(\)/);
  assert.match(page, /requestGeneration !== generation\.current/);
  assert.match(page, /<GlobalSearch onSelect=\{openSearchResult\} \/>/);
  assert.match(page, /searchDetail: \{ kind: result\.type, id: result\.id, customerId: result\.customerId, customerGroupId: result\.customerGroupId, orgUnitId: result\.orgUnitId \}/);
  assert.match(page, /setDetailTarget\(target.searchDetail \? \{ \.\.\.target.searchDetail, token: detailSequence.current \}/);
  assert.match(page, /<CustomersPage detailTarget=/);
  assert.match(page, /<OrdersPage detailTarget=/);
  assert.match(page, /openCustomer\(detailTarget\.id\)/);
  assert.match(page, /openOrder\(detailTarget\.id, false\)/);
  const searchHandler = page.slice(page.indexOf("function openSearchResult"), page.indexOf("function openBusinessTarget"));
  assert.match(searchHandler, /requestBusinessWindow\(target\)/);
  assert.match(searchHandler, /applyDesktopTarget\(target\)/);
  const targetHandler = page.slice(page.indexOf("function applyDesktopTarget"), page.indexOf("function requestBusinessWindow"));
  assert.match(targetHandler, /if \(checkDirty && !confirmWorkspaceNavigation\(section\)\) return false/);
  assert.ok(targetHandler.indexOf("confirmWorkspaceNavigation") < targetHandler.indexOf("setDetailTarget"), "dirty destination must be confirmed before overwriting its record");
  assert.match(page, /orderDetailAbort\.current\?\.abort\(\)/);
  assert.match(page, /targetUnit = detail\.units\.find\(unit => unit\.id === targetOrgUnitId\)/);
  assert.match(page, /targetUnit\?\.customerId[\s\S]*detail\.entities\.find\(entity => entity\.id === targetCustomerId\)\?\.id/,
    "a department search must select its owning entity and an entity search must select that exact entity");
  assert.match(page, /setSelectedEntityId\(selectedCustomerId\)/);
  assert.match(page, /setSelectedUnitId\(targetUnit\?\.id \?\? 0\)/);
  assert.match(page, /targetGroupId = matchedGroup\?\.id \?\? directGroupId/,
    "an archived direct search result must still open by its scoped group id");
  assert.match(page, /targetCustomerId,[\s\S]*targetOrgUnitId,[\s\S]*\);/,
    "the direct search target must be forwarded to the customer workspace opener");
  assert.match(page, /setDetailTarget\(null\)/,
    "normal navigation must clear an old direct-detail request");
  assert.match(styles, /\.global-search-results/);
  assert.match(styles, /\.global-search-list/);
  assert.match(styles, /\.global-search-state/);
});
