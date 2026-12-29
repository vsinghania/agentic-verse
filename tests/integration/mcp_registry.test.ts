import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { version as uuidVersion } from 'uuid';

import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { mcp_egress_origins } from '../../src/mcp_server/repositories/mcp_egress_origin.schema.js';
import { Config } from '../../src/platform/config/config.js';
import { Database } from '../../src/platform/database/database.js';
import { tools } from '../../src/tool/repositories/tool.schema.js';
import { setupControlPlane } from '../support/control_plane.js';
import { mockTool, startMockMcp } from '../support/mock_mcp.js';

const origins_path = '/mcp-egress-origins';
const keyed_schema = {
  type: 'object',
  properties: { input: { type: 'string' }, idempotency_key: { type: 'string' } },
  required: ['input', 'idempotency_key'],
};

function keyedTool(name = 'write', inputSchema: object = keyed_schema) {
  return { name, description: name, inputSchema };
}

test('only an operator manages the exact, paginated origin registry', { timeout: 30_000 }, async (context) => {
  const { administer, request, provision } = await setupControlPlane(context);
  const platform = { api_key: (await provision('platform', 'Platform')).api_key };
  const customer = { api_key: (await provision('customer', 'Customer')).api_key };
  assert.deepEqual(await administer(origins_path, 200), { items: [], next_cursor: null });

  const first = await administer(origins_path, 201, { body: { origin: 'https://one.example' } });
  assert.equal(uuidVersion(first.id), 7);
  assert.deepEqual([first.origin, first.enabled], ['https://one.example', true]);
  const second = await administer(origins_path, 201, { body: { origin: 'https://one.example:8443' } });

  // Only an operator approves origins. The platform tenant no longer does, and the former path is gone.
  await request(`/v1/admin${origins_path}`, 401);
  for (const tenant of [platform, customer]) {
    await request(`/v1/admin${origins_path}`, 401, tenant);
    await request(`/v1/admin${origins_path}`, 401, { ...tenant, body: { origin: 'https://two.example' } });
    await request(`/v1/admin${origins_path}/${first.id}`, 401, { ...tenant, method: 'PATCH', body: { enabled: false } });
    await request(`/v1${origins_path}`, 404, tenant);
  }

  const disabled = await administer(`${origins_path}/${first.id}`, 200, { method: 'PATCH', body: { enabled: false } });
  assert.deepEqual(disabled, { ...first, enabled: false, updated_at: disabled.updated_at });
  await administer(origins_path, 409, { body: { origin: first.origin } });
  await administer(origins_path, 409, { body: { origin: second.origin } });
  const page = await administer(`${origins_path}?limit=1`, 200);
  assert.deepEqual(page, { items: [disabled], next_cursor: first.id });
  const rest = await administer(`${origins_path}?limit=1&after=${page.next_cursor}`, 200);
  assert.deepEqual(rest, { items: [second], next_cursor: null });
  const enabled = await administer(`${origins_path}/${first.id}`, 200, { method: 'PATCH', body: { enabled: true } });
  assert.equal(enabled.enabled, true);

  await administer(`${origins_path}/${randomUUID()}`, 404, { method: 'PATCH', body: { enabled: true } });
  for (const body of [{}, { enabled: 'true' }, { enabled: true, origin: 'https://two.example' }]) {
    await administer(`${origins_path}/${first.id}`, 400, { method: 'PATCH', body });
  }
  for (const origin of [
    'https://*.example', 'https://two.example/mcp', 'https://two.example/', 'https://user:secret@two.example',
    'https://two.example?a=b', 'https://two.example#a', 'http://two.example', 'http://127.0.0.1:5000',
  ]) {
    await administer(origins_path, 400, { body: { origin } });
  }
  assert.equal((await administer(origins_path, 200)).items.length, 2);
});

test('production rejects a persisted loopback approval', { timeout: 30_000 }, async (context) => {
  const remote = await startMockMcp(context);
  const { administer, request, provision, database } = await setupControlPlane(context, {
    NODE_ENV: 'production',
    MCP_ALLOW_LOOPBACK: 'true',
  });
  const customer = { api_key: (await provision('customer', 'Customer')).api_key };
  await administer(origins_path, 400, { body: { origin: remote.origin } });
  await database.db.insert(mcp_egress_origins).values({ origin: remote.origin });
  await request('/v1/mcp-servers', 400, { ...customer, body: { name: 'Loopback', endpoint_url: remote.endpoint } });
  assert.equal(remote.requests, 0);
});

async function createWorker(context: TestContext, env: NodeJS.ProcessEnv) {
  const settings = Config.parse(env);
  const database = Database.create(settings.database);
  context.after(() => database.close());
  return new WorkerBootstrap(database, settings).createToolProvider();
}

test('running API and worker replicas follow approval, revocation and registry failure', { timeout: 30_000 }, async (context) => {
  const remote = await startMockMcp(context);
  const { request, provision, database, env, output, approveOrigin } = await setupControlPlane(context, {
    MCP_ALLOW_LOOPBACK: 'true',
  });
  const worker = await createWorker(context, env);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const auth = { api_key: alpha.api_key };
  const secret = randomUUID();
  const credential = await request('/v1/credentials', 201, { ...auth, body: {
    binding_key: 'tools', mechanism: 'bearer', allowed_origin: remote.origin, secret,
  } });
  const binding = { scope: 'tenant', credential_id: credential.id, mechanism: 'bearer' };
  const input = { name: 'Remote', endpoint_url: remote.endpoint, auth: binding };
  await request('/v1/mcp-servers', 400, { ...auth, body: input });
  assert.equal(remote.requests, 0);

  const approval = await approveOrigin(remote.origin);
  const setApproval = async (enabled: boolean) => {
    await database.db.update(mcp_egress_origins).set({ enabled }).where(eq(mcp_egress_origins.id, approval.id));
  };
  remote.setList(({ headers }) => {
    assert.equal(headers.authorization, `Bearer ${secret}`);
    return { tools: [mockTool('one')] };
  });
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: input });
  const server_path = `/v1/mcp-servers/${server.id}`;
  const tool = (await request(`${server_path}/tools`, 200, auth)).items[0];

  // Approval is global, while the server, tool and credential stay with their tenant.
  await request(server_path, 404, { api_key: beta.api_key });
  await request('/v1/mcp-servers', 400, { api_key: beta.api_key, body: input });
  assert.equal(await worker.loadTool(beta.context, tool.id), undefined);

  const definition = await worker.loadTool(alpha.context, tool.id);
  assert.ok(definition);
  const prepare = () => worker.prepareTool(alpha.context, null, definition, { input: 'x' });
  const signal = AbortSignal.timeout(20_000);
  const denied = { status: 'FAILED', output: { error: 'tool_unavailable' }, error: 'tool_unavailable' };
  assert.equal((await (await prepare())?.invoke(null, signal))?.status, 'COMPLETED');

  const revoked = await prepare();
  assert.ok(revoked);
  await setApproval(false);
  let contacts = remote.requests;
  assert.deepEqual(await revoked.invoke(null, signal), denied);
  assert.equal(await prepare(), undefined);
  await request(`${server_path}/refresh`, 400, { ...auth, method: 'POST' });
  await request(server_path, 400, { ...auth, method: 'PATCH', body: { endpoint_url: remote.endpoint } });
  await request(server_path, 400, { ...auth, method: 'PATCH', body: { auth: { scope: 'none' } } });
  await request(server_path, 200, { ...auth, method: 'PATCH', body: { status: 'disabled' } });
  await request(server_path, 400, { ...auth, method: 'PATCH', body: { status: 'active' } });
  assert.equal(remote.requests, contacts);
  assert.equal((await request(`${server_path}/tools`, 200, auth)).items[0].id, tool.id);

  await setApproval(true);
  await request(server_path, 200, { ...auth, method: 'PATCH', body: { status: 'active' } });
  const restored = await prepare();
  assert.ok(restored);
  await database.db.execute(sql`ALTER TABLE mcp_egress_origins RENAME TO unavailable_origins`);
  contacts = remote.requests;
  assert.deepEqual(await restored.invoke(null, signal), denied);
  assert.equal(await prepare(), undefined);
  await request(`${server_path}/refresh`, 503, { ...auth, method: 'POST' });
  assert.equal(remote.requests, contacts);
  await database.db.execute(sql`ALTER TABLE unavailable_origins RENAME TO mcp_egress_origins`);
  assert.equal((await (await prepare())?.invoke(null, signal))?.status, 'COMPLETED');
  assert.ok(!output().includes(secret));
});

async function setupTools(context: TestContext) {
  const remote = await startMockMcp(context);
  // Lock waits are part of the concurrency cases, so they must outlast the one-second default.
  const plane = await setupControlPlane(context, { MCP_ALLOW_LOOPBACK: 'true', DB_QUERY_TIMEOUT_MS: '8000' });
  await plane.approveOrigin(remote.origin);
  const alpha = await plane.provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  async function register(...catalogue: unknown[]) {
    remote.setList(() => ({ tools: catalogue }));
    const server = await plane.request('/v1/mcp-servers', 201, { ...auth, body: { name: 'Remote', endpoint_url: remote.endpoint } });
    const path = `/v1/mcp-servers/${server.id}`;
    const { items } = await plane.request(`${path}/tools`, 200, auth);
    return { server, path, items, refresh: (status = 200) => plane.request(`${path}/refresh`, status, { ...auth, method: 'POST' }) };
  }
  const getTool = (id: string) => plane.request(`/v1/tools/${id}`, 200, auth);
  const patchTool = (id: string, status: number, body: unknown) =>
    plane.request(`/v1/tools/${id}`, status, { ...auth, method: 'PATCH', body });
  return { ...plane, remote, alpha, auth, register, getTool, patchTool };
}

test('idempotency support is an owner attestation for a declared key contract', { timeout: 30_000 }, async (context) => {
  const { request, provision, database, alpha, register, getTool, patchTool } = await setupTools(context);
  const beta = await provision('customer', 'Beta');
  const { properties, required } = keyed_schema;
  const { items, path } = await register(
    { ...keyedTool(), annotations: { idempotentHint: true }, idempotency_key_supported: true },
    mockTool('unkeyed'),
    keyedTool('optional', { ...keyed_schema, required: ['input'] }),
    keyedTool('integer', { ...keyed_schema, properties: { ...properties, idempotency_key: { type: 'integer' } } }),
    keyedTool('reserved', { ...keyed_schema, properties: { ...properties, retry_of: { type: 'string' } } }),
    keyedTool('recursive', { ...keyed_schema, properties: { ...properties, input: { $ref: '#' } } }),
    keyedTool('malformed', { ...keyed_schema, properties: { ...properties, input: { type: 'nope' } } }),
    keyedTool('undeclared', { type: 'object', properties: { input: { type: 'string' } }, required }),
  );
  assert.ok(items.every((tool: { idempotency_key_supported: boolean }) => tool.idempotency_key_supported === false));
  const [write, ...unsupported] = items;
  assert.equal(write.native_name, 'write');

  await patchTool(write.id, 200, { retry_safety: 'idempotent' });
  assert.equal((await getTool(write.id)).idempotency_key_supported, false);
  const support = { idempotency_key_supported: true };
  await request(`/v1/tools/${write.id}`, 404, { api_key: beta.api_key, method: 'PATCH', body: support });
  for (const body of [{}, { idempotency_key_supported: 'true' }, { idempotency_key_supported: null }]) {
    await patchTool(write.id, 400, body);
  }
  const enabled = await patchTool(write.id, 200, support);
  assert.equal(enabled.idempotency_key_supported, true);
  assert.equal(enabled.retry_safety, 'idempotent');
  assert.equal(Object.hasOwn(enabled, 'server_revision'), false);
  assert.deepEqual(await getTool(write.id), enabled);
  assert.deepEqual((await request(`${path}/tools`, 200, { api_key: alpha.api_key })).items[0], enabled);

  assert.equal(unsupported.length, 7);
  for (const tool of unsupported) {
    // One rejected field rejects the whole patch.
    await patchTool(tool.id, 400, { ...support, enabled: false });
    const current = await getTool(tool.id);
    assert.deepEqual([current.idempotency_key_supported, current.enabled], [false, true], tool.native_name);
    await patchTool(tool.id, 200, { idempotency_key_supported: false });
  }

  const [built_in] = await database.db.insert(tools).values({
    tenant_id: alpha.tenant_id, type: 'built_in', native_name: 'local', input_schema: keyed_schema,
  }).returning();
  assert.ok(built_in);
  await patchTool(built_in.id, 400, support);
});

test('reconciliation keeps an attestation only for the same schema and connection', { timeout: 30_000 }, async (context) => {
  const { request, remote, auth, register, getTool, patchTool } = await setupTools(context);
  const { items, path, refresh } = await register(keyedTool('write'), keyedTool('other'));
  const [write, other] = items;
  const support = { idempotency_key_supported: true };
  const readSupport = async () => [
    (await getTool(write.id)).idempotency_key_supported,
    (await getTool(other.id)).idempotency_key_supported,
  ];
  await patchTool(write.id, 200, { ...support, retry_safety: 'idempotent' });
  await patchTool(other.id, 200, support);

  // Key order carries no meaning in JSON Schema.
  const { type, properties, required } = keyed_schema;
  remote.setList(() => ({ tools: [
    { ...keyedTool('write', { required, properties, type }), description: 'Reworded' }, keyedTool('other'),
  ] }));
  await refresh();
  await request(path, 200, { ...auth, method: 'PATCH', body: { name: 'Renamed', endpoint_url: remote.endpoint } });
  assert.deepEqual(await readSupport(), [true, true]);
  assert.equal((await getTool(write.id)).description, 'Reworded');

  const changed = keyedTool('write', { ...keyed_schema, properties: { ...properties, input: { type: 'integer' } } });
  remote.setList(() => ({ tools: [changed] }));
  await refresh();
  assert.deepEqual(await readSupport(), [false, true]);
  const reset = await getTool(write.id);
  assert.deepEqual([reset.id, reset.retry_safety, reset.status], [write.id, 'idempotent', 'available']);
  assert.equal((await getTool(other.id)).status, 'unavailable');

  // Restoring the earlier schema does not restore consent.
  remote.setList(() => ({ tools: [keyedTool('write')] }));
  await refresh();
  assert.deepEqual(await readSupport(), [false, true]);
  await patchTool(write.id, 200, support);

  // A new binding also covers tools that are missing from the new catalogue.
  const credential = await request('/v1/credentials', 201, { ...auth, body: {
    binding_key: 'tools', mechanism: 'bearer', allowed_origin: remote.origin, secret: randomUUID(),
  } });
  remote.setList(() => ({ tools: [{ name: 'invalid', inputSchema: { type: 'array' } }] }));
  const binding = { auth: { scope: 'tenant', credential_id: credential.id, mechanism: 'bearer' } };
  await request(path, 502, { ...auth, method: 'PATCH', body: binding });
  assert.deepEqual(await readSupport(), [true, true]);
  remote.setList(() => ({ tools: [keyedTool('write')] }));
  await request(path, 200, { ...auth, method: 'PATCH', body: binding });
  assert.deepEqual(await readSupport(), [false, false]);

  await patchTool(write.id, 200, { ...support, enabled: false });
  await patchTool(other.id, 200, support);
  await patchTool(write.id, 200, { idempotency_key_supported: false });
  await patchTool(other.id, 200, { idempotency_key_supported: false });
  assert.deepEqual(await readSupport(), [false, false]);

  await patchTool(write.id, 200, support);
  const second = await startMockMcp(context);
  second.setList(() => ({ tools: [keyedTool('write')] }));
  await request('/v1/mcp-servers', 400, { ...auth, body: { name: 'Second', endpoint_url: second.endpoint } });
  await request(path, 400, { ...auth, method: 'PATCH', body: { endpoint_url: second.endpoint, auth: { scope: 'none' } } });
  assert.deepEqual(await readSupport(), [true, false]);
});

test('a changed endpoint clears idempotency support', { timeout: 30_000 }, async (context) => {
  const { request, auth, register, getTool, patchTool, approveOrigin } = await setupTools(context);
  const { items, path } = await register(keyedTool());
  await patchTool(items[0].id, 200, { idempotency_key_supported: true, enabled: false });
  const second = await startMockMcp(context);
  second.setList(() => ({ tools: [keyedTool()] }));
  await approveOrigin(second.origin);
  await request(path, 200, { ...auth, method: 'PATCH', body: { endpoint_url: second.endpoint } });
  const tool = await getTool(items[0].id);
  assert.deepEqual([tool.idempotency_key_supported, tool.enabled], [false, false]);
});

test('concurrent attestation and reconciliation never leave consent for a different contract', { timeout: 30_000 }, async (context) => {
  const { env, remote, register, getTool, patchTool } = await setupTools(context);
  const { items, server, refresh } = await register(keyedTool());
  const id = items[0].id;
  const changed = { ...keyed_schema, properties: { ...keyed_schema.properties, input: { type: 'integer' } } };
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  async function waitForBlockedQuery() {
    const deadline = AbortSignal.timeout(5000);
    while (true) {
      const { rows } = await client.query(
        'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))',
      );
      if (rows.length > 0) {
        return;
      }
      await delay(10, undefined, { signal: deadline });
    }
  }
  try {
    // Reconciliation commits after the attestation validated the previous schema.
    await client.query('BEGIN');
    await client.query('UPDATE mcp_servers SET revision = revision + 1 WHERE id = $1', [server.id]);
    await client.query('UPDATE tools SET input_schema = $1 WHERE id = $2', [JSON.stringify(changed), id]);
    const stale = patchTool(id, 409, { idempotency_key_supported: true });
    await waitForBlockedQuery();
    await client.query('COMMIT');
    await stale;
    assert.equal((await getTool(id)).idempotency_key_supported, false);

    // The attestation commits while a changed catalogue waits to reconcile.
    await client.query('BEGIN');
    await client.query('SELECT id FROM mcp_servers WHERE id = $1 FOR SHARE', [server.id]);
    await client.query('UPDATE tools SET idempotency_key_supported = true WHERE id = $1', [id]);
    remote.setList(() => ({ tools: [keyedTool()] }));
    const reconciled = refresh();
    await waitForBlockedQuery();
    await client.query('COMMIT');
    await reconciled;
    const tool = await getTool(id);
    assert.equal(tool.idempotency_key_supported, false);
    assert.deepEqual(tool.input_schema, keyed_schema);
  } finally {
    await client.end();
  }
});
