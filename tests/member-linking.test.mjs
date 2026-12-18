import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function source(relativePath) {
  return readFile(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

test("existing-account membership is explicit, tenant-scoped and serialized", async () => {
  const route = await source("app/api/members/route.ts");
  const post = route.slice(route.indexOf("export async function POST"), route.indexOf("function validateNewMember"));

  assert.match(post, /requireCompanyPermission\(request, companyId, "members\.manage"\)/);
  assert.match(route, /SELECT id FROM companies WHERE id=\? FOR UPDATE/);
  assert.match(post, /WHERE lower\(username\)=lower\(\?\) FOR UPDATE/);
  assert.match(post, /WHERE company_id=\? AND user_id=\? FOR UPDATE/);
  assert.match(post, /INSERT INTO company_members \(company_id,user_id,role,status,access_policy\)/);
  assert.match(post, /resolveRoleSelection\(transaction, companyId, role\)/);
  assert.match(post, /existing_account_not_found/);
  assert.match(post, /member_exists/);
  assert.match(route, /owner_role_required/);
  assert.match(post, /owner_protected/);
  assert.match(post, /link_existing/);
  assert.match(post, /reactivate_existing/);
  assert.match(post, /globalProfileChanged: false/);
  assert.doesNotMatch(post, /UPDATE users SET/,
    "linking an account must only create or reactivate a company membership");
});

test("existing-account mode rejects global identity fields while new-account mode remains available", async () => {
  const [route, page] = await Promise.all([
    source("app/api/members/route.ts"),
    source("app/page.tsx"),
  ]);

  assert.match(route, /for \(const field of \["displayName", "email", "phone", "temporaryPassword"\]\)/);
  assert.match(route, /existing_account_global_fields_forbidden/);
  assert.match(route, /mode === "create" \? validateNewMember/);
  assert.match(route, /INSERT INTO users/,
    "the original create-new-account path must remain available");

  const membersSection = page.slice(page.indexOf("function MembersSection"), page.indexOf("function SecureSystemSettingsPage"));
  assert.match(membersSection, /创建新账号/);
  assert.match(membersSection, /加入已有账号/);
  assert.match(membersSection, /body = \{ companyId, mode: "existing", username, role \}/,
    "the existing-account request must contain only tenant id, username and company role");
  assert.match(membersSection, /memberServerErrors/);
  assert.match(membersSection, /has-field-error/);
  assert.match(membersSection, /passwordProblem\(memberDraft\.temporaryPassword, memberDraft\.username\)/);
  assert.match(membersSection, /mode: "create"/);
  assert.match(membersSection, /temporaryPassword/);
});
