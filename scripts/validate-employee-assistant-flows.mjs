import './validation-typescript-loader.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import nodemailer from 'nodemailer';
import sharp from 'sharp';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

assert.ok(process.env.ZHIXU_VALIDATION_CLUSTER, 'Use the disposable-cluster runner');
const source = new URL(process.env.DATABASE_URL);
assert.equal(source.hostname, '127.0.0.1');
const name = `zhixu_validation_access_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, groups = 0;
const originalFetch = globalThis.fetch, originalTransport = nodemailer.createTransport;
const pass = label => { groups++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source); target.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: target.href, APP_ENV: 'development', DEMO_MODE: 'false',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), INITIAL_ADMIN_PASSWORD: `Aa!${randomBytes(20).toString('hex')}`,
    STORAGE_DRIVER: 'local', EMAIL_SMTP_ALLOWED_HOSTS: '127.0.0.1', AI_SERVICE_ALLOWED_HOSTS: '127.0.0.1' });
  // Prohibit accidental external traffic; AI and email providers are simulated in-process.
  globalThis.fetch = async () => { throw new Error('Unexpected network request in isolated validation'); };
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL('../drizzle-postgres', import.meta.url)) });
  const { PostgresDatabase } = await import('../db/postgres-compat.ts');
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { ensureDatabase } = await import('../db/runtime.ts'); await ensureDatabase();
  const auth = await import('../lib/auth.ts');
  const roles = await import('../app/api/custom-roles/route.ts');
  const accounts = await import('../app/api/organization/employees/[id]/account/route.ts');
  const members = await import('../app/api/members/route.ts');
  const memberUpdate = await import('../app/api/members/[id]/route.ts');
  const login = await import('../app/api/auth/login/route.ts');
  const change = await import('../app/api/auth/change-password/route.ts');
  const assistant = await import('../app/api/assistant/route.ts');
  const paper = await import('../app/api/assistant/paper/route.ts');
  const approve = await import('../app/api/reviews/[id]/approve/route.ts');
  const { encryptSecret } = await import('../lib/secrets.ts');
  const { hashPassword, verifyPassword } = await import('../lib/passwords.ts');
  const insert = async (sql, values = []) => (await pool.query(`${sql} RETURNING id`, values)).rows[0].id;
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const companyId = await insert("INSERT INTO companies(name,short_name,tax_number) VALUES ('验证公司','验证','TESTCOMPANY0000003')");
  const companyB = await insert("INSERT INTO companies(name,short_name,tax_number) VALUES ('隔离公司','隔离','TESTCOMPANY0000004')");
  const ownerId = await insert("INSERT INTO users(username,display_name,password_hash,must_change_password) VALUES ('access_owner','验证管理员',$1,0)", [await hashPassword('ValidationOnly!2026')]);
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner')", [companyId, ownerId]);
  const tokenFor = async id => {
    const token = randomBytes(32).toString('base64url');
    await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash('sha256').update(token).digest('hex'), id]);
    return `zhixu_session=${token}`;
  };
  const ownerCookie = await tokenFor(ownerId), origin = 'http://localhost:3147';
  const req = (url, body, cookie = ownerCookie, method = 'POST') => new Request(`${origin}${url}`, {
    method, headers: { origin, cookie, 'Content-Type': 'application/json' }, ...(method !== 'GET' ? { body: JSON.stringify(body) } : {}) });
  const context = id => ({ params: Promise.resolve({ id: String(id) }) });
  const expect = async (response, status = 200) => { const body = await response.json(); assert.equal(response.status, status, JSON.stringify(body)); return body; };
  const departmentId = await insert("INSERT INTO company_departments(company_id,code,name) VALUES ($1,'AUDIT','督察小组')", [companyId]);
  const otherDepartment = await insert("INSERT INTO company_departments(company_id,code,name) VALUES ($1,'OTHER','其他公司部门')", [companyB]);
  const employee = (code, email, company = companyId, department = departmentId) => insert("INSERT INTO employees(company_id,department_id,employee_code,name,job_title,email) VALUES ($1,$2,$3,$3,'督察成员',$4)", [company, department, code, email]);
  const employeeId = await employee('演练员工甲', 'employee1@example.test');
  const peerId = await employee('同组员工', 'peer@example.test');
  await pool.query("INSERT INTO email_service_configs(company_id,host,port,security,auth_mode,from_name,from_email,enabled) VALUES ($1,'127.0.0.1',587,'starttls','none','验证','sender@example.test',1)", [companyId]);
  let catalog = await expect(await roles.GET(req(`/api/custom-roles?companyId=${companyId}`, null, ownerCookie, 'GET')));
  assert.equal(catalog.roles.length, 8); assert.ok(catalog.positions.some(p => p.job_title === '督察成员'));
  const roleBody = { companyId, departmentId, jobTitle: '督察成员', permissions: ['company.read', 'orders.read', 'audit.read'] };
  await expect(await roles.POST(req('/api/custom-roles', { ...roleBody, departmentId: otherDepartment })), 400);
  await expect(await roles.POST(req('/api/custom-roles', { ...roleBody, permissions: ['company.read', 'members.manage'] })), 400);
  const custom = await expect(await roles.POST(req('/api/custom-roles', roleBody)));
  const customValue = `custom:${custom.id}`;
  catalog = await expect(await roles.GET(req(`/api/custom-roles?companyId=${companyId}`, null, ownerCookie, 'GET')));
  assert.equal(catalog.customRoles[0].label, '督察小组 · 督察成员');
  assert.equal((await one('SELECT user_id FROM employees WHERE id=$1', [peerId])).user_id, null);
  pass('preset roles preserved; custom department/job schemes; no automatic enrollment; tenant validation');

  const mail = []; let smtpFailure = false;
  nodemailer.createTransport = () => ({ sendMail: async message => {
    if (smtpFailure) throw Object.assign(new Error('mock rejected'), { code: 'EAUTH' });
    mail.push(message); return { accepted: [message.to], messageId: `<validation-${mail.length}@example.test>` };
  }, close() {} });
  const accountPost = (id, action, role = customValue, cookie = ownerCookie) => accounts.POST(req(`/api/organization/employees/${id}/account`, { companyId, action, role }, cookie), context(id));
  let account = (await expect(await accountPost(employeeId, 'provision'))).account;
  assert.equal(account.username, 'employee1@example.test'); assert.equal(account.invitation_status, 'sent');
  assert.equal(mail.length, 1); assert.equal(mail[0].to, 'employee1@example.test');
  const temporary = mail[0].text.match(/临时密码：([^\n]+)/)[1];
  const user = await one('SELECT * FROM users WHERE id=$1', [account.user_id]);
  assert.equal(user.must_change_password, 1); assert.ok(await verifyPassword(temporary, user.password_hash));
  assert.ok(!JSON.stringify(account).includes(temporary));
  assert.equal((await one('SELECT credential_encrypted FROM employee_account_invitations WHERE employee_id=$1', [employeeId])).credential_encrypted, '');
  await expect(await accountPost(employeeId, 'provision')); assert.equal(mail.length, 1);
  assert.equal((await one('SELECT count(*) AS n FROM users WHERE username=$1', ['employee1@example.test'])).n, 1);
  const allAudit = JSON.stringify((await pool.query('SELECT detail_json FROM audit_logs')).rows);
  assert.ok(!allAudit.includes(temporary));
  pass('one-click email account, hashed temporary password, no plaintext API/audit leak, repeat-click idempotency');

  const logged = await login.POST(req('/api/auth/login', { identifier: account.username, password: temporary }));
  const loginCookie = logged.headers.get('set-cookie').split(';')[0];
  const loginBody = await expect(logged); assert.equal(loginBody.user.mustChangePassword, true);
  await assert.rejects(auth.requireCompanyPermission(req('/api/orders', null, loginCookie, 'GET'), companyId, 'orders.read'), /密码/);
  const changed = await change.POST(req('/api/auth/change-password', { currentPassword: temporary, newPassword: 'Aa!4-' + randomBytes(24).toString('hex') }, loginCookie));
  const employeeCookie = changed.headers.get('set-cookie')?.split(';')[0];
  await expect(changed); assert.ok(employeeCookie);
  await expect(await login.POST(req('/api/auth/login', { identifier: account.username, password: temporary })), 401);
  await assert.rejects(auth.requireUser(req('/api/orders', null, loginCookie, 'GET')));
  await auth.requireCompanyPermission(req('/api/orders', null, employeeCookie, 'GET'), companyId, 'orders.read');
  await assert.rejects(auth.requireCompanyPermission(req('/api/orders', null, employeeCookie, 'GET'), companyId, 'orders.write'));
  await expect(await accountPost(employeeId, 'resend'), 409);
  await expect(await roles.POST(req('/api/custom-roles', roleBody, employeeCookie)), 403);
  const payload = await auth.authPayload((await auth.requireUser(req('/api/me', null, employeeCookie, 'GET'))).user);
  assert.equal(payload.companies.find(c => c.id === companyId).roleName, '督察小组 · 督察成员');
  pass('email login, mandatory password change, old session/password invalidated, backend custom grants enforced');

  await expect(await roles.POST(req('/api/custom-roles', { ...roleBody, id: custom.id, revision: 1, permissions: ['company.read', 'customers.read'] })));
  await expect(await roles.POST(req('/api/custom-roles', { ...roleBody, id: custom.id, revision: 1 })), 409);
  await assert.rejects(auth.requireCompanyPermission(req('/api/orders', null, employeeCookie, 'GET'), companyId, 'orders.read'));
  await auth.requireCompanyPermission(req('/api/customers', null, employeeCookie, 'GET'), companyId, 'customers.read');
  await pool.query("UPDATE company_departments SET name='独立督察组' WHERE id=$1", [departmentId]);
  catalog = await expect(await roles.GET(req(`/api/custom-roles?companyId=${companyId}`, null, ownerCookie, 'GET')));
  assert.equal(catalog.customRoles[0].label, '独立督察组 · 督察成员');
  await expect(await accountPost(employeeId, 'permissions', 'operator'));
  assert.equal((await one('SELECT access_policy FROM company_members WHERE company_id=$1 AND user_id=$2', [companyId, account.user_id])).access_policy, null);
  await expect(await memberUpdate.PUT(req('/api/members/x', { companyId, role: customValue }, ownerCookie, 'PUT'), context(account.member_id)));
  const memberList = await expect(await members.GET(req(`/api/members?companyId=${companyId}`, null, ownerCookie, 'GET')));
  assert.equal(memberList.members.find(m => m.userId === account.user_id).role, customValue);
  pass('scheme updates affect assigned accounts immediately; revision conflict, rename, preset restore, member management');

  const failedId = await employee('重发验证', 'retry@example.test'); smtpFailure = true;
  const failedAccount = (await expect(await accountPost(failedId, 'provision', 'operator'))).account;
  assert.equal(failedAccount.invitation_status, 'failed');
  const oldHash = (await one('SELECT password_hash FROM users WHERE id=$1', [failedAccount.user_id])).password_hash;
  await expect(await accountPost(failedId, 'resend'), 429);
  await pool.query("UPDATE employee_account_invitations SET attempted_at=now()-interval '2 minutes' WHERE employee_id=$1", [failedId]);
  smtpFailure = false;
  assert.equal((await expect(await accountPost(failedId, 'resend'))).account.invitation_status, 'sent');
  assert.notEqual((await one('SELECT password_hash FROM users WHERE id=$1', [failedAccount.user_id])).password_hash, oldHash);
  const expiredPassword = mail.at(-1).text.match(/临时密码：([^\n]+)/)[1];
  await pool.query("UPDATE users SET temporary_password_expires_at=now()-interval '1 minute' WHERE id=$1", [failedAccount.user_id]);
  await expect(await login.POST(req('/api/auth/login', { identifier: failedAccount.username, password: expiredPassword })), 403);
  const existingId = await employee('重复邮箱', 'employee1@example.test');
  await expect(await accountPost(existingId, 'provision'), 409);
  const foreignEmployee = await employee('隔离员工', 'other@example.test', companyB, otherDepartment);
  await expect(await accountPost(foreignEmployee, 'provision'), 404);
  pass('SMTP failure persists recoverable status; explicit resend rotates; expiry and duplicate/cross-company protection');

  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'TEST','纸单客户集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'TEST','纸单客户')", [companyId, groupId]);
  assert.ok(customerId);
  const orgUnitId = await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'PUR','采购部')", [companyId, groupId, customerId]);
  const vision = await insert("INSERT INTO service_configs(company_id,name,provider,protocol,base_url,model,api_key_encrypted,enabled,status,max_retries,last_test_status) VALUES ($1,'测试视觉','custom','multipart_json','http://127.0.0.1:9999/vision','test',$2,1,'active',0,'success')", [companyId, await encryptSecret('test-only-no-real-key')]);
  await pool.query("INSERT INTO ai_service_routes(company_id,intake_id) VALUES ($1,$2)", [companyId, vision]);
  const conversationId = randomUUID();
  await expect(await assistant.POST(req('/api/assistant', { action: 'create', companyId, conversationId })));
  const png = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#f2b021' } }).png().toBuffer();
  let calls = 0, providerFailure = false;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'http://127.0.0.1:9999/vision'); calls++;
    assert.ok(options.body instanceof FormData);
    if (providerFailure) return Response.json({ error: 'mock provider failure' }, { status: 500 });
    return Response.json({ schemaVersion: 2, documentType: 'single_order', customerName: '纸单客户', taxNumber: '', customerOrderNumber: 'HISTORY-2016', orderDate: '2016-02-03', amountIncludingTax: 120, taxRate: 0, confidence: .99, fieldConfidence: {},
      rows: [{ rowNumber: 1, rowType: 'detail', customerName: '纸单客户', departmentName: '采购部', customerOrderNumber: 'HISTORY-2016', orderDate: '2016-02-03', productCode: 'P1', productName: '配件', quantity: 3, unit: '个', unitPriceIncludingTax: 40, amountIncludingTax: 120, taxRate: 0, confidence: .99 }] });
  };
  const paperPost = (requestId, bytes = png, cookie = ownerCookie, cid = companyId, conv = conversationId) => {
    const form = new FormData(); form.set('companyId', String(cid)); form.set('conversationId', conv); form.set('requestId', requestId);
    form.set('file', new File([bytes], 'paper.png', { type: 'image/png' }));
    return paper.POST(new Request(`${origin}/api/assistant/paper`, { method: 'POST', headers: { origin, cookie }, body: form }));
  };
  const requestId = randomUUID();
  const captured = await expect(await paperPost(requestId));
  assert.equal(captured.task.status, 'completed', JSON.stringify(captured));
  assert.ok(captured.task.result.reviewId); assert.equal(captured.task.result.card.rows[0].date, '2016-02-03');
  assert.equal((await one('SELECT count(*) AS n FROM review_tasks WHERE company_id=$1', [companyId])).n, 1);
  assert.equal((await one('SELECT count(*) AS n FROM orders WHERE company_id=$1', [companyId])).n, 0);
  const extraction = await one('SELECT order_date,product_name,quantity FROM document_extraction_rows WHERE company_id=$1', [companyId]);
  assert.equal(extraction.order_date, '2016-02-03'); assert.equal(extraction.product_name, '配件'); assert.equal(Number(extraction.quantity), 3);
  await expect(await paperPost(requestId)); assert.equal(calls, 1);
  await expect(await paperPost(requestId, Buffer.concat([png, Buffer.from('changed')])), 409);
  await expect(await paperPost(randomUUID(), Buffer.from('not really a PNG')), 415);
  await expect(await paperPost(randomUUID(), png, employeeCookie), 403);
  await expect(await paperPost(randomUUID(), png, ownerCookie, companyB), 403);
  pass('paper upload -> configured vision service -> assistant card -> real review rows; history dates; idempotency and tenant/permission boundaries');

  providerFailure = true;
  const broken = await expect(await paperPost(randomUUID()));
  assert.equal(broken.task.status, 'failed');
  assert.equal((await one('SELECT count(*) AS n FROM source_documents WHERE company_id=$1', [companyId])).n, 1);
  assert.equal((await one('SELECT count(*) AS n FROM review_tasks WHERE company_id=$1', [companyId])).n, 1);
  assert.equal((await one('SELECT count(*) AS n FROM orders WHERE company_id=$1', [companyId])).n, 0);
  assert.ok(!JSON.stringify(broken).includes('test-only-no-real-key'));
  pass('provider failure is visible, no orphan review/document, no formal order or credential leakage');
  const reviewId = captured.task.result.reviewId;
  const reviewPhotos = await import('../app/api/reviews/[id]/image/route.ts');
  const orderPhotos = await import('../app/api/orders/[id]/evidence/route.ts');
  const image = await reviewPhotos.GET(req(`/api/reviews/${reviewId}/image?companyId=${companyId}`, null, ownerCookie, 'GET'), context(reviewId));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('Content-Type'), 'image/jpeg');
  const before = Buffer.from(await image.arrayBuffer());
  assert.equal((await sharp(before).metadata()).width, 60);
  const evidence = await one("SELECT count(*)::int AS n FROM capture_images WHERE company_id=$1 AND actor_id=$2 AND origin='ai_assistant'", [companyId, ownerId]);
  assert.equal(evidence.n, 1);
  const correction = { rows: [{ customerId, orgUnitId }] };
  await expect(await approve.POST(req(`/api/reviews/${reviewId}/approve`, correction, employeeCookie), context(reviewId)), 403);
  await expect(await approve.POST(req(`/api/reviews/${reviewId}/approve`, correction), context(reviewId)), 201);
  const posted = await one('SELECT id,order_date,customer_id,org_unit_id,amount_including_tax FROM orders WHERE company_id=$1', [companyId]);
  const path = `/api/orders/${posted.id}/evidence?companyId=${companyId}`;
  const summary = await expect(await orderPhotos.GET(req(path, null, ownerCookie, 'GET'), context(posted.id)));
  assert.equal(summary.count, 1);
  assert.match(summary.note, /AI 助手/);
  const attachment = await orderPhotos.GET(req(path + '&image=1', null, ownerCookie, 'GET'), context(posted.id));
  assert.equal(attachment.status, 200);
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), before);
  pass('approved assistant order links the same single preview through retries and failed recognition');
  assert.equal(posted.order_date, '2016-02-03'); assert.equal(posted.customer_id, customerId); assert.equal(posted.org_unit_id, orgUnitId); assert.equal(Number(posted.amount_including_tax), 120);
  await expect(await approve.POST(req(`/api/reviews/${reviewId}/approve`, correction), context(reviewId)), 409);
  assert.equal((await one('SELECT count(*) AS n FROM orders WHERE company_id=$1', [companyId])).n, 1);
  pass('assistant photo review posts exactly one historical order with correct customer/department and approval permission');
  // Two customer PO numbers on one photographed statement must share one source image.
  globalThis.fetch = async url => {
    assert.equal(String(url), 'http://127.0.0.1:9999/vision');
    return Response.json({ schemaVersion: 2, documentType: 'summary_table', customerName: '纸单客户',
      orderDate: '2016-02-04', amountIncludingTax: 240, taxRate: 0, confidence: .99,
      rows: [1,2].map(rowNumber => ({ rowNumber, rowType: 'detail', customerName: '纸单客户', departmentName: '采购部',
        customerOrderNumber: 'SPLIT-' + rowNumber, orderDate: '2016-02-04', productCode: 'P1', productName: '配件',
        quantity: 3, unit: '个', unitPriceIncludingTax: 40, amountIncludingTax: 120, taxRate: 0, confidence: .99 })) });
  };
  const another = await sharp({ create: { width: 75, height: 110, channels: 3, background: '#5271c0' } }).png().toBuffer();
  const split = await expect(await paperPost(randomUUID(), another));
  assert.equal(split.task.status, 'completed');
  const splitId = split.task.result.reviewId;
  const second = await reviewPhotos.GET(req(`/api/reviews/${splitId}/image?companyId=${companyId}`, null, ownerCookie, 'GET'), context(splitId));
  assert.equal(second.status, 200);
  const shared = Buffer.from(await second.arrayBuffer());
  assert.notDeepEqual(shared, before);
  const splitResult = await expect(await approve.POST(req(`/api/reviews/${splitId}/approve`,
    {rows: [{customerId, orgUnitId}, {customerId, orgUnitId}]}), context(splitId)), 201);
  assert.equal(splitResult.orders.length, 2);
  assert.notEqual(splitResult.orders[0].id, splitResult.orders[1].id);
  for (const {id} of splitResult.orders) {
    const photo = await orderPhotos.GET(req(`/api/orders/${id}/evidence?companyId=${companyId}&image=1`, null, ownerCookie, 'GET'), context(id));
    assert.equal(photo.status, 200);
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), shared);
  }
  assert.equal((await one('SELECT count(*)::int AS n FROM capture_images WHERE company_id=$1', [companyId])).n, 2);
  pass('one statement split into two orders shares the same image and does not reuse an unrelated photo');
  if (process.env.VALIDATION_PLAYWRIGHT_MODULE) {
    const { validateAccessUi } = await import('./validate-employee-assistant-ui.mjs');
    await validateAccessUi({ companyId, departmentId, ownerCookie, pool, fetch: originalFetch });
  }
  console.log(`Verified ${groups} employee/custom-role/paper flow groups; mock SMTP and AI, zero real outbound delivery.`);
} finally {
  globalThis.fetch = originalFetch; nodemailer.createTransport = originalTransport;
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
