import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';

import { eq, sql } from 'drizzle-orm';
import { version as uuidVersion } from 'uuid';

import { Config } from '../../src/platform/config/config.js';
import { tenant_api_keys } from '../../src/tenant/repositories/tenant_api_key.schema.js';
import { tenants } from '../../src/tenant/repositories/tenant.schema.js';
import { tenant_mappings } from '../../src/tenant_mapping/repositories/tenant_mapping.schema.js';
import { tenant_provisionings } from '../../src/tenant_provisioning/repositories/tenant_provisioning.schema.js';
import { ApiBootstrap } from '../../src/web-server/api_bootstrap.js';
import { createGate } from '../support/gate.js';
import { listenOnLoopback } from '../support/http_listener.js';
import { createMappingService } from '../support/mappings.js';
import { setupProvisioning } from '../support/provisioning.js';

type Fixture = Awaited<ReturnType<typeof setupProvisioning>>;

const PRIVATE_VALUES = /private-|amqps:|wfe-tenant-|broker\.example|avk_|avo_/;

/** The state after a failed attempt: one incomplete tenant and nothing that could be used. */
async function requireIncomplete({ database: { db } }: Fixture, tenant_count = 1): Promise<void> {
  const rows = await db.select().from(tenants);
  assert.deepEqual(rows.map((tenant) => tenant.status), Array.from({ length: tenant_count }, () => 'provisioning'));
  assert.equal(await db.$count(tenant_api_keys), 0);
  assert.equal(await db.$count(tenant_mappings), 0);
  assert.deepEqual((await db.select().from(tenant_provisionings)).map((row) => row.completed_at),
    Array.from({ length: tenant_count }, () => null));
}

test('one request provisions a usable tenant, and a replay returns it without its key', { timeout: 30_000 }, async (context) => {
  const fixture = await setupProvisioning(context);
  const { administer, createRequest, database, engine, env, output, provisionOverHttp, request } = fixture;
  const body = { ...createRequest('Acme'), initial_api_key: { label: 'Backend' } };
  const created = await provisionOverHttp(body, 'acme', 201);
  assert.deepEqual(created, {
    tenant: { ...created.tenant, name: 'Acme', kind: 'customer', status: 'active' },
    api_key: { id: created.api_key.id, key: created.api_key.key },
    tenant_mapping: {
      id: created.tenant_mapping.id,
      target_product: 'el_capitan',
      target_tenant_id: 'engine-acme',
      status: 'active',
      revision: '1',
    },
  });
  assert.deepEqual([created.tenant.id, created.api_key.id, created.tenant_mapping.id].map(uuidVersion), [7, 7, 7]);

  const auth = { api_key: created.api_key.key };
  const { items: [key] } = await request('/v1/api-keys', 200, auth);
  assert.deepEqual([key.id, key.label], [created.api_key.id, 'Backend']);

  // Both definitions were registered in the engine tenant and pinned.
  const [entry] = await createMappingService(database, env).loadMappings();
  assert.equal(entry?.tenant_id, created.tenant.id);
  assert.equal(entry?.mapping?.definition_version_id, 'engine-acme-v1');
  assert.equal(entry?.mapping?.session_definition?.definition_version_id, 'engine-acme-v2');
  assert.deepEqual(entry?.mapping?.credentials, { endpoint: engine.endpoint, api_key: 'private-key-Acme' });
  // The identity and the broker URL came from the engine.
  assert.equal(entry?.mapping?.el_capitan_tenant_id, 'engine-acme');
  assert.equal(entry?.mapping?.broker_url, engine.brokerUrls.get('private-key-Acme'));

  // A replay needs no engine.
  engine.onIdentity = () => assert.fail('A completed request called the engine');
  engine.onBrokerCredentials = () => assert.fail('A completed request read broker credentials');
  const replay = await provisionOverHttp(body, 'acme', 200);
  assert.deepEqual(replay, { ...created, api_key: { id: created.api_key.id } });
  assert.deepEqual(await administer(`/tenants/${created.tenant.id}`, 200), {
    ...created.tenant, tenant_mapping: created.tenant_mapping,
  });

  // It describes the tenant as it is now, and revoking the first key does not lose the record.
  await administer(`/tenants/${created.tenant.id}`, 200, { method: 'PATCH', body: { status: 'suspended' } });
  await administer(`/tenants/${created.tenant.id}/api-keys/${created.api_key.id}/revoke`, 200, { method: 'POST' });
  const later = await provisionOverHttp(body, 'acme', 200);
  assert.deepEqual([later.tenant.status, later.api_key], ['suspended', { id: created.api_key.id }]);

  assert.doesNotMatch(JSON.stringify([replay, later]) + output(), PRIVATE_VALUES);
  const { rows } = await database.db.execute(sql`
    SELECT (SELECT json_agg(p) FROM tenant_provisionings p) AS provisionings, (SELECT json_agg(m) FROM tenant_mappings m) AS mappings
  `);
  assert.doesNotMatch(JSON.stringify(rows), PRIVATE_VALUES);
});

test('an idempotency key belongs to one request, whichever operator sends it', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, operators, provisionOverHttp, request } = await setupProvisioning(context);
  const body = createRequest('Acme');
  const { el_capitan } = body;
  const created = await provisionOverHttp(body, 'acme', 201);

  const changes = [
    { ...body, name: 'Other' },
    { ...body, initial_api_key: { label: 'Other' } },
    { ...body, el_capitan: { ...el_capitan, api_key: 'private-key-other' } },
    { ...body, el_capitan: { ...el_capitan, concurrency_per_subscription: 2 } },
  ];
  for (const change of changes) {
    const { error } = await provisionOverHttp(change, 'acme', 409);
    assert.doesNotMatch(error.message, PRIVATE_VALUES);
  }
  // Defaults that are written out describe the same request.
  await provisionOverHttp({ ...body, initial_api_key: { label: 'Initial key' } }, 'acme', 200);

  const replacement = await operators.issueKey({ label: 'Replacement operator' });
  const replay = await request('/v1/admin/tenants', 200, {
    api_key: replacement.api_key, body, headers: { 'Idempotency-Key': 'acme' },
  });
  assert.equal(replay.tenant.id, created.tenant.id);
  assert.equal(await database.db.$count(tenants), 1);
});

test('a request without an endpoint uses the default, and naming the default is the same request', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, engine, env, provisionOverHttp } = await setupProvisioning(context);
  for (const [name, first_omits] of [['Omitted', true], ['Named', false]] as const) {
    const named = createRequest(name);
    const omitted = { name, el_capitan: { api_key: named.el_capitan.api_key } };
    const [first, second] = first_omits ? [omitted, named] : [named, omitted];

    const created = await provisionOverHttp(first, name, 201);
    assert.deepEqual(await provisionOverHttp(second, name, 200), { ...created, api_key: { id: created.api_key.id } });
    const entry = (await createMappingService(database, env).loadMappings()).find(({ tenant_id }) => tenant_id === created.tenant.id);
    assert.equal(entry?.mapping?.credentials.endpoint, engine.endpoint);
  }
  assert.equal(await database.db.$count(tenants), 2);
});

test('an explicit endpoint replaces the default, and each must be allowed', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, engine, env, provisionOverHttp } = await setupProvisioning(context, {
    EL_CAPITAN_ENDPOINT: 'https://private-default.example',
  });
  const body = createRequest('Acme');
  const { api_key } = body.el_capitan;

  for (const el_capitan of [{ api_key }, { api_key, endpoint: 'https://private-other.example' }]) {
    const { error } = await provisionOverHttp({ ...body, el_capitan }, 'acme', 400);
    assert.match(error.message, /not in EL_CAPITAN_ALLOWED_ENDPOINTS/);
    assert.doesNotMatch(error.message, PRIVATE_VALUES);
  }
  assert.equal(await database.db.$count(tenants), 0);

  await provisionOverHttp(body, 'acme', 201);
  const [entry] = await createMappingService(database, env).loadMappings();
  assert.equal(entry?.mapping?.credentials.endpoint, engine.endpoint);
});

test('a request without an endpoint is refused if there is no default', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, provisionOverHttp } = await setupProvisioning(context, { EL_CAPITAN_ENDPOINT: undefined });
  const body = createRequest('Acme');
  const { error } = await provisionOverHttp({ ...body, el_capitan: { api_key: body.el_capitan.api_key } }, 'acme', 400);
  assert.equal(error.code, 'invalid_input');
  assert.match(error.message, /el_capitan\.endpoint is required/);
  assert.equal(await database.db.$count(tenants), 0);
  await provisionOverHttp(body, 'acme', 201);
});

test('the default endpoint follows the transport rules even if it is allowed', { timeout: 30_000 }, async (context) => {
  const refused: [string, RegExp][] = [
    ['http://private-remote.example', /must use HTTPS/],
    ['http://el-capitan:8080', /ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT/],
  ];
  for (const [endpoint, message] of refused) {
    await context.test(endpoint, async (subtest) => {
      const { createRequest, database, provisionOverHttp } = await setupProvisioning(subtest, {
        EL_CAPITAN_ALLOWED_ENDPOINTS: endpoint, EL_CAPITAN_ENDPOINT: endpoint,
      });
      const { name, el_capitan: { api_key } } = createRequest('Acme');
      const { error } = await provisionOverHttp({ name, el_capitan: { api_key } }, 'acme', 400);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, PRIVATE_VALUES);
      assert.equal(await database.db.$count(tenants), 0);
    });
  }
});

test('a new default endpoint leaves existing mappings and their requests alone', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, engine, env, operators, provisionOverHttp } = await setupProvisioning(context);
  const named = createRequest('Acme');
  const omitted = { name: named.name, el_capitan: { api_key: named.el_capitan.api_key } };
  const { tenant } = await provisionOverHttp(omitted, 'acme', 201);
  const before = await database.db.select().from(tenant_mappings);

  // The same database behind an API whose deployment moved its default to another allowed engine.
  const next_endpoint = 'https://next-engine.example';
  const config = Config.parse({
    ...env, EL_CAPITAN_ALLOWED_ENDPOINTS: `${engine.endpoint},${next_endpoint}`, EL_CAPITAN_ENDPOINT: next_endpoint,
  });
  const base_url = await listenOnLoopback(context, new ApiBootstrap(database, config).createApp());
  const { api_key } = await operators.issueKey({ label: 'Restarted deployment' });
  async function send(path: string, body: unknown): Promise<number> {
    const response = await fetch(`${base_url}/v1/admin/tenants${path}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${api_key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'acme' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    await response.arrayBuffer();
    return response.status;
  }

  // A refresh still asks the stored engine, and the omitted endpoint now means a different request.
  assert.equal(await send(`/${tenant.id}/el-capitan-mapping/rotate`, {}), 200);
  assert.equal(await send('', omitted), 409);
  assert.equal(await send('', named), 200);
  assert.deepEqual(await database.db.select().from(tenant_mappings), before);
});

test('invalid input creates nothing and no error repeats a value', { timeout: 30_000 }, async (context) => {
  const { administer, createRequest, database, engine, output, provisionOverHttp } = await setupProvisioning(context);
  engine.onIdentity = () => assert.fail('An invalid request called the engine');
  const body = createRequest('Acme');
  const { el_capitan } = body;
  const invalid = [
    {},
    { ...body, name: ' ' },
    { ...body, status: 'active' },
    { ...body, tenant_id: 'private-tenant' },
    { ...body, el_capitan: { ...el_capitan, api_key: 'private key' } },
    // Both are discovered. Accepting them would suggest that they have an effect.
    { ...body, el_capitan: { ...el_capitan, tenant_id: 'engine-acme' } },
    { ...body, el_capitan: { ...el_capitan, broker_url: engine.brokerUrls.get('private-key-Acme') } },
    { ...body, el_capitan: { ...el_capitan, endpoint: 'https://private-engine.example' } },
    { ...body, el_capitan: { ...el_capitan, endpoint: `${el_capitan.endpoint}/private-path` } },
    { ...body, el_capitan: { ...el_capitan, endpoint: 'http://private-remote.example' } },
    { ...body, el_capitan: { ...el_capitan, endpoint: null } },
    { ...body, el_capitan: { ...el_capitan, endpoint: '' } },
    { ...body, el_capitan: { ...el_capitan, concurrency_per_subscription: 9 } },
    { ...body, el_capitan: { ...el_capitan, definition_version_id: 'private-definition' } },
  ];
  for (const input of invalid) {
    const { error } = await provisionOverHttp(input, 'invalid', 400);
    assert.equal(error.code, 'invalid_input');
    assert.doesNotMatch(JSON.stringify(error), PRIVATE_VALUES);
  }
  await administer('/tenants', 400, { body });
  await provisionOverHttp(body, 'has space', 400);
  assert.equal(await database.db.$count(tenants), 0);
  assert.equal(await database.db.$count(tenant_provisionings), 0);
  assert.doesNotMatch(output(), PRIVATE_VALUES);
});

test('provisioning is unavailable until the deployment allows an engine and has a key', { timeout: 30_000 }, async (context) => {
  await context.test('no allowed engine', async (subtest) => {
    const { createRequest, provisionOverHttp, database } = await setupProvisioning(subtest, { EL_CAPITAN_ALLOWED_ENDPOINTS: '' });
    const { error } = await provisionOverHttp(createRequest('Acme'), 'acme', 503);
    assert.match(error.message, /EL_CAPITAN_ALLOWED_ENDPOINTS/);
    assert.equal(await database.db.$count(tenants), 0);
  });
  await context.test('no encryption key', async (subtest) => {
    const { createRequest, provisionOverHttp, database } = await setupProvisioning(subtest, { CREDENTIAL_ENCRYPTION_KEY: undefined });
    await provisionOverHttp(createRequest('Acme'), 'acme', 503);
    assert.equal(await database.db.$count(tenants), 0);
  });
});

test('a local Compose address is refused before anything is reserved unless the deployment opts in', { timeout: 30_000 }, async (context) => {
  const { createRequest, provisionOverHttp, database } = await setupProvisioning(context, {
    EL_CAPITAN_ALLOWED_ENDPOINTS: 'http://el-capitan:8080',
  });
  const body = createRequest('Acme');
  const { error } = await provisionOverHttp({
    ...body,
    el_capitan: { ...body.el_capitan, endpoint: 'http://el-capitan:8080' },
  }, 'acme', 400);
  assert.match(error.message, /ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT/);
  assert.doesNotMatch(JSON.stringify(error), PRIVATE_VALUES);
  assert.equal(await database.db.$count(tenants), 0);
});

test('a tenant is provisioned at the local Compose address when the deployment opts in', { timeout: 30_000 }, async (context) => {
  const endpoint = 'http://el-capitan:8080';
  const { createRequest, provisionOverHttp, database, engine, env, output } = await setupProvisioning(context, {
    EL_CAPITAN_ALLOWED_ENDPOINTS: endpoint,
    ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: 'true',
  });
  const requested = engine.routeOrigin(context, endpoint);
  const body = createRequest('Acme');
  const broker_url = 'amqp://wfe-tenant-engine-acme.a1:private-broker@el-capitan-rabbitmq:5672/';
  engine.brokerUrls.set('private-key-Acme', broker_url);
  const created = await provisionOverHttp({ ...body, el_capitan: { ...body.el_capitan, endpoint } }, 'acme', 201);
  assert.equal(created.tenant_mapping.status, 'active');
  assert.ok(requested.length > 0);

  // The exception belongs to the deployment, so it is not stored with the mapping.
  const [entry] = await createMappingService(database, env).loadMappings();
  assert.deepEqual(entry?.mapping?.credentials, { endpoint, api_key: 'private-key-Acme' });
  assert.equal(entry?.mapping?.broker_url, broker_url);
  assert.doesNotMatch(output(), PRIVATE_VALUES);
});

test('an engine failure leaves the tenant incomplete and the same request resumes it', { timeout: 30_000 }, async (context) => {
  const fixture = await setupProvisioning(context);
  const { administer, createRequest, engine, output, provisionOverHttp } = fixture;
  const body = createRequest('Acme');
  const engine_tenant = engine.tenants.get('private-key-Acme');
  assert.ok(engine_tenant);

  // Each failure ends one attempt. The status tells whether repeating the request can help.
  const failures: [string, number, () => void][] = [
    ['unreachable', 503, () => { engine.onIdentity = () => ({ status: 500 }); }],
    ['redirected', 503, () => { engine.onIdentity = () => ({ status: 307 }); }],
    ['malformed', 503, () => { engine.onIdentity = () => ({ status: 200, body: { id: 'engine-acme' } }); }],
    ['unknown status', 503, () => { engine.onIdentity = () => ({ status: 200, body: { id: 'engine-acme', status: 'other' } }); }],
    ['too old for the identity API', 503, () => { engine.onIdentity = () => ({ status: 404 }); }],
    ['suspended', 503, () => { engine_tenant.status = 'suspended'; }],
    ['rejected key', 409, () => { engine.onIdentity = () => ({ status: 401 }); }],
    ['definitions unavailable', 503, () => { engine.onDefinition = () => ({ status: 503 }); }],
    ['different definition', 409, () => {
      engine.onDefinition = () => ({ status: 409, body: { error: { code: 'idempotency_conflict', message: 'Conflict' } } });
    }],
  ];
  for (const [name, status, arrange] of failures) {
    arrange();
    const { error } = await provisionOverHttp(body, 'acme', status);
    assert.doesNotMatch(error.message, PRIVATE_VALUES, name);
    await requireIncomplete(fixture);
    engine.onIdentity = () => undefined;
    engine.onDefinition = () => undefined;
    engine_tenant.status = 'active';
  }

  // Only the original request completes the tenant.
  const { items: [incomplete] } = await administer('/tenants', 200);
  assert.deepEqual([incomplete.status, incomplete.tenant_mapping], ['provisioning', null]);
  const path = `/tenants/${incomplete.id}`;
  await administer(path, 409, { method: 'PATCH', body: { status: 'active' } });
  await administer(path, 409, { method: 'PATCH', body: { status: 'suspended' } });
  await administer(`${path}/api-keys`, 409, { body: { label: 'Early key' } });
  await requireIncomplete(fixture);

  const created = await provisionOverHttp(body, 'acme', 201);
  assert.equal(created.tenant.id, incomplete.id);
  assert.doesNotMatch(output(), PRIVATE_VALUES);
});

test('undiscoverable broker credentials activate nothing, and a retry reads them again', { timeout: 60_000 }, async (context) => {
  const fixture = await setupProvisioning(context);
  const { createRequest, database, engine, env, output, provisionOverHttp } = fixture;
  const body = createRequest('Acme');
  const reply = (status: number, code: string) => ({ status, body: { error: { code, message: 'private-engine-message' } } });
  const issue = (url: string, tenant_id = 'engine-acme') => ({ status: 200, body: { tenant_id, broker_credentials: { url } } });
  const usable = 'amqps://worker:private-broker@broker.example/';

  const failures: [ReturnType<typeof reply> | ReturnType<typeof issue> | { status: number }, number, RegExp][] = [
    [reply(403, 'permission_denied'), 409, /can_read_broker_credentials/],
    [reply(401, 'unauthorized'), 409, /rejected the tenant API key/],
    [reply(404, 'not_found'), 503, /Upgrade it to v0\.7\.0/],
    [reply(409, 'broker_credentials_not_stored'), 503, /Rotate them there once/],
    [reply(503, 'broker_credentials_pending'), 503, /is changing the broker credentials/],
    [reply(503, 'broker_not_configured'), 503, /does not manage broker credentials/],
    [reply(403, 'tenant_suspended'), 503, /tenant is suspended/],
    [{ status: 500 }, 503, /did not confirm/],
    [issue(usable, 'engine-other'), 503, /for another tenant/],
    [issue('amqps://wfe-tenant-engine-other.a1:private-broker@broker.example/'), 503, /for another tenant/],
    [issue('amqp://worker:private-broker@broker.example/'), 503, /WORKER_BROKER_URL/],
    [issue('amqp://worker:private-broker@el-capitan-rabbitmq:5672/'), 503, /WORKER_BROKER_URL/],
    [issue('amqps://broker.example/private-path'), 503, /WORKER_BROKER_URL/],
    [issue('private-malformed'), 503, /WORKER_BROKER_URL/],
  ];
  engine.onDefinition = () => assert.fail('Definitions were registered');
  for (const [failure, status, message] of failures) {
    engine.onBrokerCredentials = () => failure;
    const { error } = await provisionOverHttp(body, 'acme', status);
    assert.match(error.message, message);
    assert.doesNotMatch(error.message, PRIVATE_VALUES);
    await requireIncomplete(fixture);
  }

  // The operator rotated upstream meanwhile, which does not change the request.
  engine.onBrokerCredentials = () => undefined;
  engine.onDefinition = () => undefined;
  const rotated = 'amqps://wfe-tenant-engine-acme.b2:private-rotated@broker.example/';
  engine.brokerUrls.set('private-key-Acme', rotated);
  await provisionOverHttp(body, 'acme', 201);
  const [entry] = await createMappingService(database, env).loadMappings();
  assert.equal(entry?.mapping?.broker_url, rotated);
  assert.doesNotMatch(output(), PRIVATE_VALUES);
});

test('concurrent requests create one tenant and one key, without locks during engine calls', { timeout: 30_000 }, async (context) => {
  const { createRequest, base_url, database, engine, operators } = await setupProvisioning(context);
  const body = createRequest('Acme');
  const { api_key } = await operators.issueKey({ label: 'Concurrent operator' });
  // Every request waits here at once, so anything still locked belongs to one that is calling the engine.
  let arrived = 0;
  let held: unknown;
  const inspected = createGate();
  context.after(() => inspected.resolve());
  engine.onIdentity = async () => {
    if (++arrived === 5) {
      const { rows } = await database.db.execute(sql`
        SELECT
          (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND database = (
            SELECT oid FROM pg_database WHERE datname = current_database()
          )) AS advisory_locks,
          (SELECT count(*)::int FROM pg_stat_activity
            WHERE datname = current_database() AND state LIKE 'idle in transaction%') AS open_transactions
      `);
      held = rows[0];
      inspected.resolve();
    }
    await inspected.promise;
    return undefined;
  };
  const responses = await Promise.all(Array.from({ length: 5 }, async () => {
    const response = await fetch(`${base_url}/v1/admin/tenants`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${api_key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'acme' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  }));
  assert.deepEqual(held, { advisory_locks: 0, open_transactions: 0 });
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200, 200, 200, 201]);
  assert.deepEqual(new Set(responses.map((response) => response.cache)), new Set(['no-store']));
  assert.equal(new Set(responses.map((response) => response.body.tenant.id)).size, 1);
  assert.equal(responses.filter((response) => response.body.api_key.key !== undefined).length, 1);
  assert.equal(await database.db.$count(tenant_api_keys), 1);
  assert.equal(await database.db.$count(tenant_mappings), 1);
});

test('a slow attempt cannot finish after a faster one', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, engine, provisionOverHttp } = await setupProvisioning(context);
  const body = createRequest('Acme');
  const arrived = createGate();
  const released = createGate();
  context.after(() => released.resolve());
  let calls = 0;
  engine.onIdentity = async () => {
    if (++calls === 1) {
      arrived.resolve();
      await released.promise;
    }
    return undefined;
  };
  const slow = provisionOverHttp(body, 'acme', 200);
  await arrived.promise;
  const fast = await provisionOverHttp(body, 'acme', 201);
  released.resolve();
  assert.deepEqual(await slow, { ...fast, api_key: { id: fast.api_key.id } });
  assert.equal(await database.db.$count(tenant_api_keys), 1);
});

test('a failed or abandoned commit publishes nothing and can be repeated', { timeout: 30_000 }, async (context) => {
  const fixture = await setupProvisioning(context);
  const { createRequest, base_url, database, engine, operators, provisionOverHttp } = fixture;
  const body = createRequest('Acme');
  await database.db.execute(sql`ALTER TABLE tenant_mappings ADD CONSTRAINT fixture_failure CHECK (false) NOT VALID`);
  await provisionOverHttp(body, 'acme', 500);
  await requireIncomplete(fixture);
  await database.db.execute(sql`ALTER TABLE tenant_mappings DROP CONSTRAINT fixture_failure`);

  // The key is shown once, so a caller that disconnects must not consume it.
  const { api_key } = await operators.issueKey({ label: 'Disconnecting operator' });
  const caller = new AbortController();
  const abandoned = createGate();
  engine.onIdentity = async (incoming) => {
    caller.abort();
    // The API gives up its own request to the engine once it sees the disconnect.
    await once(incoming.socket, 'close');
    abandoned.resolve();
    return undefined;
  };
  await assert.rejects(fetch(`${base_url}/v1/admin/tenants`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${api_key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'acme' },
    body: JSON.stringify(body),
    signal: caller.signal,
  }), { name: 'AbortError' });
  await abandoned.promise;
  await requireIncomplete(fixture);

  engine.onIdentity = () => undefined;
  assert.ok((await provisionOverHttp(body, 'acme', 201)).api_key.key);
});

test('a lost response is recovered with a new key and the old one is revoked', { timeout: 30_000 }, async (context) => {
  const { administer, createRequest, provisionOverHttp, request } = await setupProvisioning(context);
  const body = createRequest('Acme');
  const lost = await provisionOverHttp(body, 'acme', 201);
  const { tenant, api_key } = await provisionOverHttp(body, 'acme', 200);
  assert.equal(api_key.key, undefined);

  const replacement = await administer(`/tenants/${tenant.id}/api-keys`, 201, { body: { label: 'Replacement' } });
  await administer(`/tenants/${tenant.id}/api-keys/${api_key.id}/revoke`, 200, { method: 'POST' });
  await request('/v1/api-keys', 200, { api_key: replacement.api_key });
  await request('/v1/api-keys', 401, { api_key: lost.api_key.key });
});

test('engine tenants, credentials and capacity stay exclusive in the final commit', { timeout: 30_000 }, async (context) => {
  const fixture = await setupProvisioning(context);
  const { administer, createRequest, database, provisionOverHttp } = fixture;
  await provisionOverHttp(createRequest('Acme'), 'acme', 201);
  await provisionOverHttp(createRequest('Acme'), 'duplicate', 409);
  const { items } = await administer('/tenants', 200);
  assert.deepEqual(items.map((tenant: { status: string }) => tenant.status), ['active', 'provisioning']);

  // Each tenant uses both definitions, so one at 8 takes 16 of the 32 slots.
  const large = createRequest('Large');
  await provisionOverHttp({ ...large, el_capitan: { ...large.el_capitan, concurrency_per_subscription: 8 } }, 'large', 201);
  const blocked = createRequest('Blocked');
  const body = { ...blocked, el_capitan: { ...blocked.el_capitan, concurrency_per_subscription: 8 } };
  const { error } = await provisionOverHttp(body, 'blocked', 409);
  assert.match(error.message, /slots/);
  assert.equal(await database.db.$count(tenant_mappings), 2);

  // Nothing about the tenant has to change once there is room.
  const [first] = items;
  await administer(`/tenants/${first.id}/el-capitan-mapping/disable`, 200, { method: 'POST' });
  await provisionOverHttp(body, 'blocked', 201);
});

test('a changed encryption key cannot compare requests, but completed tenants stay', { timeout: 30_000 }, async (context) => {
  const { createRequest, database, provisionOverHttp } = await setupProvisioning(context, {
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  });
  const body = createRequest('Acme');
  const { tenant } = await provisionOverHttp(body, 'acme', 201);
  await database.db.update(tenant_provisionings).set({ fingerprint_key_id: 'previous' });
  const { error } = await provisionOverHttp(body, 'acme', 409);
  assert.match(error.message, /encryption key changed/);
  const [stored] = await database.db.select().from(tenants).where(eq(tenants.id, tenant.id));
  assert.equal(stored?.status, 'active');
});
