import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { devNull } from 'node:os';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { eq, sql } from 'drizzle-orm';

import { operator_api_keys } from '../../src/operator/repositories/operator_api_key.schema.js';
import { Config } from '../../src/platform/config/config.js';
import { tenant_mappings } from '../../src/tenant_mapping/repositories/tenant_mapping.schema.js';
import { ApiBootstrap } from '../../src/web-server/api_bootstrap.js';
import { setupControlPlane } from '../support/control_plane.js';
import { listenOnLoopback } from '../support/http_listener.js';
import { createMappingService } from '../support/mappings.js';
import { setupProvisioning } from '../support/provisioning.js';

const execFileAsync = promisify(execFile);

test('operator and tenant keys never work in each other\'s API', { timeout: 30_000 }, async (context) => {
  const { administer, base_url, database, operators, output, provision, request } = await setupControlPlane(context);
  const operator = await operators.issueKey({ label: 'Operator' });
  const customer = await provision('customer', 'Customer');
  const platform = await provision('platform', 'Platform');

  const denied = await request('/v1/admin/tenants', 401);
  for (const authorization of [
    `Bearer ${customer.api_key}`, `Bearer ${platform.api_key}`, `Bearer ${customer.api_key.replace('avk_', 'avo_')}`,
    `Bearer ${operator.api_key}x`, operator.api_key, `Basic ${operator.api_key}`,
  ]) {
    assert.deepEqual(await request('/v1/admin/tenants', 401, { authorization }), denied);
  }
  for (const path of ['/v1/api-keys', '/v1/runs', '/v1/agents', '/v1/unknown']) {
    await request(path, 401, { api_key: operator.api_key });
    await request(path, 401, { authorization: `Bearer ${operator.api_key.replace('avo_', 'avk_')}` });
  }
  // The path is checked only after the key, and an unknown admin path never falls through to tenant authentication.
  await request('/v1/admin/unknown', 401, { api_key: customer.api_key });
  assert.equal((await administer('/unknown', 404)).error.message, 'Route not found');

  const response = await fetch(`${base_url}/v1/admin/tenants`, { headers: { Authorization: `Bearer ${operator.api_key}` } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).items.length, 2);

  // Revocation and expiry apply to the next request.
  await operators.revokeKey(operator.id);
  assert.deepEqual(await request('/v1/admin/tenants', 401, { api_key: operator.api_key }), denied);
  const expiring = await operators.issueKey({ label: 'Expiring', expires_at: new Date(Date.now() + 60_000) });
  await request('/v1/admin/tenants', 200, { api_key: expiring.api_key });
  await database.db.update(operator_api_keys).set({ expires_at: sql`now() - interval '1 second'` })
    .where(eq(operator_api_keys.id, expiring.id));
  assert.deepEqual(await request('/v1/admin/tenants', 401, { api_key: expiring.api_key }), denied);

  const [stored] = await database.db.select().from(operator_api_keys).where(eq(operator_api_keys.id, operator.id));
  assert.match(stored?.key_digest ?? '', /^[a-f0-9]{64}$/);
  assert.ok(output().includes(`"operator_key_id":"${operator.id}"`));
  for (const key of [operator.api_key, expiring.api_key, customer.api_key]) {
    assert.ok(!output().includes(key));
  }
});

test('the operator command creates, lists and revokes keys', { timeout: 30_000 }, async (context) => {
  const { env, request } = await setupControlPlane(context);
  const run = (...args: string[]) => execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/operator_key.ts', ...args], {
    env: { PATH: process.env.PATH, DOTENV_PATH: devNull, ...env },
    timeout: 10_000,
  });
  const created = JSON.parse((await run('create', '--label', 'Bootstrap')).stdout);
  assert.match(created.api_key, /^avo_/);
  await request('/v1/admin/tenants', 200, { api_key: created.api_key });

  const [listed, ...failures] = await Promise.all([
    run('list'),
    ...[['create'], ['create', '--label', ' '], ['create', '--label', 'Old', '--expires-at', '2020-01-01T00:00:00Z'],
      ['revoke'], ['revoke', randomUUID()], ['delete', created.id]].map((args) => run(...args).then(
      () => assert.fail(`Accepted ${args.join(' ')}`),
      (error: { code: number; stdout: string; stderr: string }) => error,
    )),
  ]);
  const { api_key, ...metadata } = created;
  assert.deepEqual(JSON.parse(listed.stdout), { items: [metadata], next_cursor: null });
  assert.ok(!listed.stdout.includes(api_key));
  for (const failure of failures) {
    assert.deepEqual([failure.code, failure.stdout], [1, '']);
    assert.doesNotMatch(failure.stderr, /    at /);
  }

  assert.ok(JSON.parse((await run('revoke', created.id)).stdout).revoked_at);
  await request('/v1/admin/tenants', 401, { api_key });
});

test('operators manage tenants and their keys', { timeout: 30_000 }, async (context) => {
  const { administer, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const platform = await provision('platform', 'Platform');

  const page = await administer('/tenants?limit=2', 200);
  assert.deepEqual(page.items.map((tenant: { id: string }) => tenant.id), [alpha.tenant_id, beta.tenant_id]);
  assert.equal(page.next_cursor, beta.tenant_id);
  const rest = await administer(`/tenants?limit=2&after=${page.next_cursor}`, 200);
  assert.deepEqual(rest.items.map((tenant: { id: string }) => tenant.id), [platform.tenant_id]);
  assert.deepEqual(Object.keys(page.items[0]).sort(), [
    'created_at', 'id', 'kind', 'name', 'status', 'tenant_mapping', 'updated_at',
  ]);
  assert.equal(page.items[0].tenant_mapping, null);

  const path = `/tenants/${alpha.tenant_id}`;
  assert.equal((await administer(path, 200, { method: 'PATCH', body: { name: ' Renamed ' } })).name, 'Renamed');
  for (const body of [{}, { status: 'provisioning' }, { status: 'disabled' }, { kind: 'platform' }, { name: '' }]) {
    await administer(path, 400, { method: 'PATCH', body });
  }
  const missing = `/tenants/${randomUUID()}`;
  await administer(missing, 404);
  await administer(missing, 404, { method: 'PATCH', body: { status: 'suspended' } });
  await administer(`${missing}/api-keys`, 404);
  await administer(`${missing}/api-keys`, 404, { body: { label: 'Key' } });
  await administer('/tenants/not-an-id', 400);

  // Every tenant reads the global registry, so its owner cannot be suspended.
  await administer(`/tenants/${platform.tenant_id}`, 409, { method: 'PATCH', body: { status: 'suspended' } });

  const issued = await administer(`${path}/api-keys`, 201, { body: { label: 'Support' } });
  await request('/v1/api-keys', 200, { api_key: issued.api_key });
  const { items } = await administer(`${path}/api-keys`, 200);
  assert.deepEqual(items.map((key: { id: string }) => key.id), [alpha.key_id, issued.id]);
  assert.ok(items.every((key: object) => !('api_key' in key) && !('key_digest' in key)));
  await administer(`/tenants/${beta.tenant_id}/api-keys/${issued.id}/revoke`, 404, { method: 'POST' });
  await administer(`${path}/api-keys/${issued.id}/revoke`, 200, { method: 'POST' });
  await request('/v1/api-keys', 401, { api_key: issued.api_key });

  // Tenants still manage their own keys, and only theirs.
  const own = await request('/v1/api-keys', 201, { api_key: alpha.api_key, body: { label: 'Own' } });
  await request(`/v1/api-keys/${own.id}/revoke`, 404, { api_key: beta.api_key, method: 'POST' });
});

test('operators change a mapping within its fixed identity', { timeout: 30_000 }, async (context) => {
  const { administer, createRequest, database, engine, output, provision, provisionOverHttp } = await setupProvisioning(context);
  const { tenant } = await provisionOverHttp(createRequest('Acme'), 'acme', 201);
  const other = await provisionOverHttp(createRequest('Other'), 'other', 201);
  const path = `/tenants/${tenant.id}/el-capitan-mapping`;
  const mapping = await administer(path, 200);
  assert.deepEqual([mapping.tenant_id, mapping.el_capitan_tenant_id, mapping.revision], [tenant.id, 'engine-acme', '1']);

  const patch = (status: number, body: unknown) => administer(path, status, { method: 'PATCH', body });
  assert.equal((await patch(200, { concurrency_per_subscription: 2, expected_revision: '1' })).revision, '2');
  await patch(409, { concurrency_per_subscription: 3, expected_revision: '1' });
  for (const change of [
    {}, { concurrency_per_subscription: 9 }, { expected_revision: '2' },
    { concurrency_per_subscription: 2, expected_revision: 2 },
    { concurrency_per_subscription: 2, el_capitan_tenant_id: 'engine-other' },
    { concurrency_per_subscription: 2, definition_version_id: 'other' },
    { concurrency_per_subscription: 2, session_definition: { definition_version_id: 'other', content_hash: 'a'.repeat(64) } },
    { concurrency_per_subscription: 2, endpoint: engine.endpoint },
  ]) {
    await patch(400, change);
  }

  // Rotation reaches the engine with the new key, at the stored endpoint only.
  engine.tenants.set('private-key-rotated', { id: 'engine-acme', status: 'active' });
  engine.brokerUrls.set('private-key-rotated', 'amqps://wfe-tenant-engine-acme.b2:private-rotated@broker.example/');
  const rotate = (status: number, body: unknown) => administer(`${path}/rotate`, status, { body });
  for (const fixed of [
    { endpoint: engine.endpoint }, { tenant_id: 'engine-acme' }, { el_capitan_tenant_id: 'engine-acme' },
    { broker_url: 'amqps://worker:private-supplied@broker.example/' },
  ]) {
    await rotate(400, { api_key: 'private-key-rotated', ...fixed });
  }
  assert.equal((await rotate(200, { api_key: 'private-key-rotated', expected_revision: '2' })).revision, '3');

  const post = (action: string, status: number, body?: unknown) =>
    administer(`${path}/${action}`, status, { method: 'POST', ...(body === undefined ? {} : { body }) });
  assert.deepEqual(await post('disable', 409, { expected_revision: '2' }).then(({ error }) => error.code), 'conflict');
  assert.equal((await post('disable', 200)).status, 'disabled');
  assert.equal((await post('enable', 200, { expected_revision: '4' })).status, 'active');
  assert.equal((await administer(`/tenants/${other.tenant.id}/el-capitan-mapping`, 200)).revision, '1');

  // There is no other way to change a mapping, and a tenant without one has none to change.
  const unmapped = await provision('customer', 'Unmapped');
  await administer(`/tenants/${unmapped.tenant_id}/el-capitan-mapping`, 404);
  await administer(`/tenants/${unmapped.tenant_id}/el-capitan-mapping/disable`, 404, { method: 'POST' });
  await administer(path, 404, { method: 'DELETE' });
  await administer(path, 404, { method: 'POST', body: {} });

  const views = JSON.stringify([await administer(path, 200), await administer('/tenants', 200)]);
  assert.doesNotMatch(views + output(), /private-|amqps:|wfe-tenant-|encrypted_credentials/);
});

test('a mapping refresh follows an upstream rotation and never leaves its tenant', { timeout: 60_000 }, async (context) => {
  const { administer, createRequest, database, engine, env, output, provisionOverHttp } = await setupProvisioning(context);
  const { tenant } = await provisionOverHttp(createRequest('Acme'), 'acme', 201);
  await provisionOverHttp(createRequest('Other'), 'other', 201);
  const path = `/tenants/${tenant.id}/el-capitan-mapping`;
  const rotate = (status: number, body?: unknown) =>
    administer(`${path}/rotate`, status, { method: 'POST', ...(body === undefined ? {} : { body }) });
  const service = createMappingService(database, env);
  async function readMapping() {
    const mapping = (await service.loadMappings()).find((entry) => entry.tenant_id === tenant.id)?.mapping;
    assert.ok(mapping);
    return mapping;
  }
  const readRow = async () => (await database.db.select().from(tenant_mappings).where(eq(tenant_mappings.tenant_id, tenant.id)))[0];

  // Nothing changed upstream, so no worker has to restart.
  assert.equal((await rotate(200)).revision, '1');

  const rotated = 'amqps://wfe-tenant-engine-acme.b2:private-rotated@broker.example/';
  engine.brokerUrls.set('private-key-Acme', rotated);
  assert.equal((await rotate(200, { expected_revision: '1' })).revision, '2');
  const refreshed = await readMapping();
  assert.deepEqual([refreshed.broker_url, refreshed.credentials.api_key], [rotated, 'private-key-Acme']);
  assert.deepEqual([refreshed.el_capitan_tenant_id, refreshed.credentials.endpoint], ['engine-acme', engine.endpoint]);

  // Every refusal leaves the row as it was. A key of another tenant never gets as far as its broker credentials.
  const before = await readRow();
  const read_count = { value: 0 };
  engine.onBrokerCredentials = () => {
    read_count.value += 1;
    return undefined;
  };
  assert.match((await rotate(409, { api_key: 'private-key-Other' })).error.message, /another El Capitan tenant/);
  await rotate(409, { expected_revision: '1' });
  assert.equal(read_count.value, 0);
  engine.tenants.set('private-key-limited', { id: 'engine-acme', status: 'active' });
  assert.match((await rotate(409, { api_key: 'private-key-limited' })).error.message, /can_read_broker_credentials/);
  engine.onBrokerCredentials = () => ({ status: 404 });
  assert.match((await rotate(503)).error.message, /Upgrade it to v0\.7\.0/);
  engine.onBrokerCredentials = () => undefined;
  assert.deepEqual(await readRow(), before);

  // A change that commits during the engine requests wins.
  engine.brokerUrls.set('private-key-Acme', rotated.replace('.b2:', '.c3:'));
  engine.onBrokerCredentials = async () => {
    await administer(path, 200, { method: 'PATCH', body: { concurrency_per_subscription: 2 } });
    return undefined;
  };
  await rotate(409);
  engine.onBrokerCredentials = () => undefined;
  assert.equal((await readMapping()).broker_url, rotated);

  // A disabled mapping stays disabled. Unreadable credentials need a replacement key, which repairs them.
  await administer(`${path}/disable`, 200, { method: 'POST' });
  await database.db.update(tenant_mappings).set({ encryption_key_id: 'lost' }).where(eq(tenant_mappings.tenant_id, tenant.id));
  await rotate(503);
  const repaired = await rotate(200, { api_key: 'private-key-Acme' });
  assert.equal(repaired.status, 'disabled');
  assert.equal((await readMapping()).broker_url, rotated.replace('.b2:', '.c3:'));

  assert.doesNotMatch(JSON.stringify(repaired) + output(), /private-|amqps:|wfe-tenant-/);
});

test('a mapping refresh sends no key to an endpoint outside the allowlist', { timeout: 60_000 }, async (context) => {
  const plane = await setupProvisioning(context);
  const { createRequest, database, engine, env, operators, output, provisionOverHttp } = plane;
  const { tenant, tenant_mapping } = await provisionOverHttp(createRequest('Acme'), 'acme', 201);
  engine.tenants.set('private-key-rotated', { id: 'engine-acme', status: 'active' });
  engine.brokerUrls.set('private-key-rotated', 'amqps://wfe-tenant-engine-acme.b2:private-rotated@broker.example/');
  const { api_key: operator_key } = await operators.issueKey({ label: 'Restarted deployment' });
  const readRow = async () => (await database.db.select().from(tenant_mappings).where(eq(tenant_mappings.tenant_id, tenant.id)))[0];
  const before = await readRow();

  let request_count = 0;
  const count = () => {
    request_count += 1;
    return undefined;
  };
  engine.onIdentity = count;
  engine.onBrokerCredentials = count;
  engine.onLookup = count;

  // The same database behind an API whose deployment no longer lists the stored endpoint.
  const deployments: [string, number, RegExp][] = [
    ['https://other-engine.example', 400, /not in EL_CAPITAN_ALLOWED_ENDPOINTS/],
    ['', 503, /EL_CAPITAN_ALLOWED_ENDPOINTS is not configured/],
  ];
  for (const [allowed_endpoints, status, message] of deployments) {
    const config = Config.parse({ ...env, EL_CAPITAN_ALLOWED_ENDPOINTS: allowed_endpoints });
    const base_url = await listenOnLoopback(context, new ApiBootstrap(database, config).createApp());
    for (const body of [{}, { api_key: 'private-key-rotated' }]) {
      const response = await fetch(`${base_url}/v1/admin/tenants/${tenant.id}/el-capitan-mapping/rotate`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${operator_key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const { error } = await response.json();
      assert.equal(response.status, status);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /private-|127\.0\.0\.1/);
    }
  }
  assert.equal(request_count, 0);
  assert.deepEqual(await readRow(), before);

  // The list limits discovery over HTTP only. Roles still read the mapping, and the CLI path still changes it.
  const service = createMappingService(database, { ...env, EL_CAPITAN_ALLOWED_ENDPOINTS: '' });
  assert.ok((await service.loadMappings())[0]?.mapping);
  const rotated = await service.rotateCredentials(tenant_mapping.id, {
    api_key: 'private-key-rotated', broker_url: 'amqps://wfe-tenant-engine-acme.b2:private-rotated@broker.example/',
  }, AbortSignal.timeout(8000));
  assert.equal(rotated.revision, '2');
  assert.ok(request_count > 0);
  assert.doesNotMatch(output(), /private-|amqps:/);
});
