import '../scripts/validation-typescript-loader.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const { permissionsForMembership, permissionsForRole, COMPANY_PERMISSIONS } = await import('../lib/auth.ts');
const { parseEmployeeAccessPolicy } = await import('../lib/employee-access-policy.ts');
const { validAccountIdentifier } = await import('../lib/account-identifier.ts');
const { readBoundedFormRequest, validatePaperFile } = await import('../lib/bounded-form-request.ts');

test('custom role replaces viewer rights, preserves presets and fails closed on corrupt data', () => {
  const policy = { template: 'custom', customRoleId: 1, permissions: ['company.read', 'orders.read'] };
  assert.deepEqual(permissionsForMembership('viewer', policy), policy.permissions);
  assert.deepEqual(permissionsForMembership('viewer', JSON.stringify(policy)), policy.permissions);
  assert.deepEqual(permissionsForMembership('operator', null), permissionsForRole('operator'));
  assert.deepEqual(permissionsForMembership('owner', policy), permissionsForRole('owner'));
  assert.deepEqual(permissionsForMembership('viewer', '{broken'), []);
  assert.deepEqual(permissionsForMembership('viewer', { ...policy, permissions: ['company.read', 'members.manage'] }), []);
});

test('department templates cannot add unknown rights, control-plane rights or missing company entry', () => {
  const base = { template: 'custom', customRoleId: 1, permissions: ['company.read'] };
  for (const permission of ['company.manage', 'members.manage', 'services.write', 'settings.write', 'maintenance.execute', 'root']) {
    assert.throws(() => parseEmployeeAccessPolicy({ ...base, permissions: ['company.read', permission] }, COMPANY_PERMISSIONS));
  }
  assert.throws(() => parseEmployeeAccessPolicy({ ...base, customRoleId: -1 }, COMPANY_PERMISSIONS));
  assert.throws(() => parseEmployeeAccessPolicy({ ...base, permissions: [] }, COMPANY_PERMISSIONS));
  assert.throws(() => parseEmployeeAccessPolicy({ ...base, arbitrarySql: 'UPDATE users' }, COMPANY_PERMISSIONS));
});

test('email usernames and original usernames share a single validation rule', () => {
  for (const value of ['employee@example.com', 'sales.team+one@example.com', 'operator_1']) assert.equal(validAccountIdentifier(value), true);
  for (const value of ['a', 'two words', 'a@invalid', 'a@example.com\r\nBCC:x@y.com', 'a'.repeat(255)]) assert.equal(validAccountIdentifier(value), false);
});

test('paper intake enforces real multipart size and file signatures, not just declared MIME', async () => {
  const bytes = Buffer.from([137,80,78,71,13,10,26,10,0]);
  await validatePaperFile(new File([bytes], 'one.png', { type: 'image/png' }));
  await assert.rejects(validatePaperFile(new File(['html'], 'spoof.png', { type: 'image/png' })), /格式不符/);
  await assert.rejects(validatePaperFile(new File([], 'empty.pdf', { type: 'application/pdf' })), /20MB/);
  const form = new FormData(); form.set('file', new File([bytes], 'one.png', { type: 'image/png' }));
  const request = () => new Request('http://localhost/api/intake', { method: 'POST', body: form });
  assert.ok((await readBoundedFormRequest(request())).get('file') instanceof File);
  // Use a wire-format body; Node's lazy FormData encoder does not support
  // cancellation while its asynchronous serializer is enqueueing chunks.
  const encoded = request();
  const oversized = new Request(encoded.url, { method: 'POST', headers: encoded.headers, body: await encoded.arrayBuffer() });
  await assert.rejects(readBoundedFormRequest(oversized, 40), /上传请求/);
  await assert.rejects(readBoundedFormRequest(new Request('http://localhost/api/intake', { method: 'POST', body: '{}' })), /文件上传表单/);
});
