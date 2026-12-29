import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { test } from 'node:test';

import { eq, sql } from 'drizzle-orm';
import { version as uuidVersion } from 'uuid';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { CredentialService } from '../../src/credential/credential_service.js';
import { CredentialRepository } from '../../src/credential/repositories/credential_repository.js';
import { credentials } from '../../src/credential/repositories/credential.schema.js';
import { PostgresError } from '../../src/platform/database/postgres_error.js';
import { CredentialCipher } from '../../src/credential/credential_cipher.js';
import { SubjectRepository } from '../../src/subject/repositories/subject_repository.js';
import { SubjectService } from '../../src/subject/subject_service.js';
import { tenant_api_keys } from '../../src/tenant/repositories/tenant_api_key.schema.js';
import { tenants } from '../../src/tenant/repositories/tenant.schema.js';
import { setupControlPlane } from '../support/control_plane.js';

test('provisions tenant keys explicitly and applies tenant scope and live revocation', { timeout: 30_000 }, async (context) => {
  const fixture = await setupControlPlane(context);
  const { request, provision, provisionFromCli, output, base_url } = fixture;
  const db = fixture.database.db;
  const alpha = await provisionFromCli('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const platform = await provision('platform', 'Global registry');
  await assert.rejects(provision('platform', 'Duplicate registry'), { code: 'conflict' });
  await request('/healthz', 200);
  await request('/readyz', 200);

  const denied = await request('/v1/api-keys', 401);
  for (const authorization of ['Basic invalid', 'Bearer wrong', `Bearer ${alpha.api_key}, Bearer ${beta.api_key}`]) {
    assert.deepEqual(await request('/v1/api-keys', 401, { authorization }), denied);
  }

  const { items } = await request('/v1/api-keys?limit=1', 200, {
    api_key: alpha.api_key,
    headers: { 'X-Tenant-Id': beta.tenant_id },
  });
  assert.deepEqual(items.map((key: { id: string }) => key.id), [alpha.key_id]);
  assert.deepEqual(Object.keys(items[0]).sort(), ['created_at', 'expires_at', 'id', 'label', 'revoked_at']);
  const [stored] = await db.select().from(tenant_api_keys).where(eq(tenant_api_keys.id, alpha.key_id));
  assert.match(stored?.key_digest ?? '', /^[a-f0-9]{64}$/);
  assert.ok(stored?.key_digest !== alpha.api_key);

  const auth = { api_key: alpha.api_key };
  await request('/v1/api-keys?tenant_id=' + beta.tenant_id, 400, auth);
  await request('/v1/api-keys?limit=101', 400, auth);
  await request('/v1/api-keys', 400, { ...auth, body: { label: 'no', kind: 'platform' } });
  await request(`/v1/api-keys/${platform.key_id}/revoke`, 404, { ...auth, method: 'POST' });

  await request('/v1/api-keys?after=bad-id', 400, auth);
  await request('/v1/global-agents', 401);
  const duplicate_status = await new Promise<number | undefined>((resolve, reject) => {
    const attempt = get(base_url + '/v1/api-keys', {
      headers: [
        'Host', new URL(base_url).host,
        'Authorization', `Bearer ${alpha.api_key}`,
        'Authorization', `Bearer ${beta.api_key}`,
      ],
      signal: AbortSignal.timeout(4000),
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    attempt.on('error', reject);
  });
  assert.equal(duplicate_status, 401);

  const second = await request('/v1/api-keys', 201, { ...auth, body: { label: '  Replacement  ' } });
  assert.equal(second.label, 'Replacement');
  assert.deepEqual([alpha.tenant_id, alpha.key_id, second.id].map(uuidVersion), [7, 7, 7]);
  const first_page = await request('/v1/api-keys?limit=1', 200, auth);
  assert.equal(first_page.next_cursor, first_page.items[0].id);
  const last_page = await request(`/v1/api-keys?limit=1&after=${first_page.next_cursor}`, 200, auth);
  assert.equal(last_page.next_cursor, null);
  assert.notEqual(last_page.items[0].id, first_page.items[0].id);
  await request(`/v1/api-keys/${alpha.key_id}/revoke`, 200, { api_key: second.api_key, method: 'POST' });
  assert.deepEqual(await request('/v1/api-keys', 401, auth), denied);

  await db.update(tenant_api_keys).set({ expires_at: sql`now() - interval '1 second'` })
    .where(eq(tenant_api_keys.id, second.id));
  assert.deepEqual(await request('/v1/api-keys', 401, { api_key: second.api_key }), denied);
  // An incomplete tenant looks like an unknown key. A suspended one is told why.
  await db.update(tenants).set({ status: 'provisioning' }).where(eq(tenants.id, beta.tenant_id));
  assert.deepEqual(await request('/v1/api-keys', 401, { api_key: beta.api_key }), denied);
  await db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, beta.tenant_id));
  assert.equal((await request('/v1/api-keys', 403, { api_key: beta.api_key })).error.code, 'tenant_suspended');
  for (const key of [alpha.api_key, beta.api_key, second.api_key, platform.api_key]) {
    assert.ok(!output().includes(key));
  }
});

test('scopes subjects, encrypted credentials and instruction policy mutations', { timeout: 30_000 }, async (context) => {
  const fixture = await setupControlPlane(context);
  const { request, provision, env, output } = fixture;
  const { db } = fixture.database;
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const subjects = new SubjectService(new SubjectRepository(fixture.database.transactions));
  const encryption_key = env.CREDENTIAL_ENCRYPTION_KEY;
  assert.ok(encryption_key);
  const service = new CredentialService(
    new CredentialRepository(fixture.database.transactions),
    subjects,
    new CredentialCipher(encryption_key, 'local-v1'),
    new ControlPlaneDependencies(fixture.database).tenant_lock,
    fixture.database.transactions,
  );

  const simultaneous = await Promise.all(Array.from({ length: 9 }, () => subjects.resolveSubject(alpha.context, 'owner')));
  const [owner] = simultaneous;
  assert.ok(owner);
  assert.equal(new Set(simultaneous.map((subject) => subject.id)).size, 1);
  const other = await subjects.resolveSubject(beta.context, 'owner');
  assert.notEqual(other.id, owner.id);
  await assert.rejects(subjects.requireActiveSubject(alpha.context, other.id), { code: 'not_found' });

  const origin = 'https://tools.example';
  const original_secret = randomUUID();
  const subject_secret = randomUUID();
  const rotated_secret = randomUUID();
  const auth = { api_key: alpha.api_key };
  const body = { binding_key: 'tools', mechanism: 'bearer', allowed_origin: origin, secret: original_secret };
  const tenant_credential = await request('/v1/credentials', 201, { ...auth, body });
  const subject_credential = await request('/v1/credentials', 201, {
    ...auth, body: { ...body, secret: subject_secret, subject_external_ref: 'owner' },
  });
  assert.equal(subject_credential.subject_id, owner.id);
  assert.deepEqual([tenant_credential.id, owner.id, subject_credential.id].map(uuidVersion), [7, 7, 7]);
  await request('/v1/credentials', 409, { ...auth, body: { ...body, subject_external_ref: ' owner ' } });
  await request('/v1/credentials', 201, { ...auth, body: { ...body, subject_external_ref: 'other subject' } });
  await request('/v1/credentials', 400, { ...auth, body: { ...body, subject_external_ref: 'x'.repeat(257) } });
  await request('/v1/credentials', 201, { ...auth, body: { ...body, subject_external_ref: 'x'.repeat(256) } });
  const tenant_binding = { scope: 'tenant', credential_id: tenant_credential.id, mechanism: 'bearer' } as const;
  const subject_binding = {
    scope: 'subject', subject_id: owner.id, binding_key: 'tools', mechanism: 'bearer',
  } as const;
  assert.ok((await service.resolveCredential(alpha.context, tenant_binding, origin)).get('authorization') === `Bearer ${original_secret}`);
  assert.ok((await service.resolveCredential(alpha.context, subject_binding, origin)).get('authorization') === `Bearer ${subject_secret}`);
  await assert.rejects(service.resolveCredential(alpha.context, tenant_binding, 'https://elsewhere.example'), { code: 'invalid_input' });
  await assert.rejects(service.resolveCredential(alpha.context, {
    ...subject_binding, binding_key: 'tenant-only',
  }, origin), { code: 'invalid_input' });
  await assert.rejects(service.resolveCredential(beta.context, tenant_binding, origin), { code: 'invalid_input' });
  await assert.rejects(service.resolveCredential(alpha.context, {
    ...subject_binding, subject_id: other.id,
  }, origin), { code: 'not_found' });
  await request('/v1/credentials', 409, { ...auth, body });
  const foreign = { api_key: beta.api_key };
  await request(`/v1/credentials/${tenant_credential.id}`, 404, foreign);
  await request(`/v1/credentials/${tenant_credential.id}`, 404, {
    ...foreign, method: 'PATCH', body: { secret: rotated_secret },
  });

  const [stored] = await db.select().from(credentials).where(eq(credentials.id, tenant_credential.id));
  assert.ok(stored);
  const cross_subject = { ...stored, id: randomUUID(), subject_id: other.id };
  await assert.rejects(db.insert(credentials).values(cross_subject), (error) =>
    PostgresError.isConstraint(error, '23503', 'credentials_subject_tenant_fk'));
  assert.ok(!stored.encrypted_secret.includes(original_secret));

  const path = `/v1/credentials/${tenant_credential.id}`;
  const rotated = await request(path, 200, { ...auth, method: 'PATCH', body: { secret: rotated_secret } });
  assert.ok((await service.resolveCredential(alpha.context, tenant_binding, origin)).get('authorization') === `Bearer ${rotated_secret}`);
  await db.update(credentials).set({ expires_at: sql`now() - interval '1 second'` }).where(eq(credentials.id, tenant_credential.id));
  await assert.rejects(service.resolveCredential(alpha.context, tenant_binding, origin), { code: 'invalid_input' });
  await request(`${path}/revoke`, 200, { ...auth, method: 'POST' });
  await request(path, 409, { ...auth, method: 'PATCH', body: { secret: rotated_secret } });
  await request('/v1/credentials', 409, { ...auth, body });
  await assert.rejects(service.resolveCredential(alpha.context, tenant_binding, origin), { code: 'invalid_input' });

  const policy = await request('/v1/instruction-policies', 201, {
    ...auth, body: { name: '  Policy  ', instructions: ' Apply internal style. ' },
  });
  assert.equal(uuidVersion(policy.id), 7);
  assert.equal(policy.name, 'Policy');
  assert.equal(policy.enabled, true);
  const policy_path = `/v1/instruction-policies/${policy.id}`;
  await request(policy_path, 404, foreign);
  await request(policy_path, 404, { ...foreign, method: 'PATCH', body: { enabled: false } });
  await request(policy_path, 200, { ...auth, method: 'PATCH', body: { enabled: false } });
  const renamed = await request(policy_path, 200, { ...auth, method: 'PATCH', body: { name: 'Renamed' } });
  assert.equal(renamed.enabled, false);

  const list = await request('/v1/credentials', 200, auth);
  const metadata = JSON.stringify({ tenant_credential, subject_credential, rotated, list });
  assert.doesNotMatch(metadata, /encrypted_secret|encryption_key_id/);
  for (const secret of [original_secret, subject_secret, rotated_secret, stored.encrypted_secret]) {
    assert.ok(!metadata.includes(secret));
    assert.ok(!output().includes(secret));
  }
});
