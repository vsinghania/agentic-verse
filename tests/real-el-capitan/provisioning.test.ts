import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { CoordinatorBootstrap } from '../../src/bootstrap/coordinator_bootstrap.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { Config } from '../../src/platform/config/config.js';
import { runs } from '../../src/run/repositories/run.schema.js';
import { setupControlPlane } from '../support/control_plane.js';
import { fixture_schema, until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { createMappingService } from '../support/mappings.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const agent = {
  kind: 'inline',
  config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Fixture' },
} as const;

const operator_schema = z.strictObject({ endpoint: z.string(), api_key: z.string() });

// Credential discovery needs an engine at v0.7.0 or later and API keys that can read broker credentials.
test('tenants provisioned over HTTP execute in running roles and settle while suspended', { timeout: 90_000 }, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const fixtures = fixture_schema.parse(JSON.parse(raw));
  const [alpha_fixture, beta_fixture] = fixtures;
  assert.ok(alpha_fixture && beta_fixture);
  const plane = await setupControlPlane(context, {
    EL_CAPITAN_ALLOWED_ENDPOINTS: Array.from(new Set(fixtures.map((fixture) => fixture.credentials.endpoint))).join(','),
  });
  const { administer, database, env, output, request } = plane;
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '4000', TENANT_MAPPING_REFRESH_MS: '100' });

  const started = createGate();
  const released = createGate();
  const runtime = new RuntimeFixture(async (_execution, _call, input) => {
    if (input.input === 'in-progress') {
      started.resolve();
      await released.promise;
    }
  });
  const shutdown = new AbortController();
  const roles = Promise.all([
    new WorkerBootstrap(database, app_config).createSupervisor(runtime.registry).run(shutdown.signal),
    new CoordinatorBootstrap(database, app_config).createCoordinator().run(shutdown.signal),
  ]);
  void roles.catch(() => shutdown.abort());

  const createRequest = (name: string, { credentials }: NonNullable<typeof alpha_fixture>) => ({ name, el_capitan: credentials });
  const provisionOverHttp = (status: number, key: string, body: unknown) =>
    administer('/tenants', status, { headers: { 'Idempotency-Key': key }, body });
  const submitRun = (api_key: string, input: string, status = 202) =>
    request('/v1/runs', status, { api_key, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input } });

  try {
    const alpha_request = createRequest('Alpha', alpha_fixture);
    const [alpha, beta] = await Promise.all([
      provisionOverHttp(201, 'alpha', alpha_request),
      provisionOverHttp(201, 'beta', createRequest('Beta', beta_fixture)),
    ]);
    assert.deepEqual(await provisionOverHttp(200, 'alpha', alpha_request), { ...alpha, api_key: { id: alpha.api_key.id } });
    const entries = await createMappingService(database, env).loadMappings();
    const pinned = entries.find((entry) => entry.tenant_id === alpha.tenant.id)?.mapping;
    assert.deepEqual([pinned?.definition_version_id, pinned?.content_hash], [
      alpha_fixture.definition_version_id, alpha_fixture.content_hash,
    ]);
    assert.deepEqual([pinned?.el_capitan_tenant_id, pinned?.broker_url], [
      alpha_fixture.el_capitan_tenant_id, alpha_fixture.broker_url,
    ]);
    // The engine itself reports that this key belongs to the other tenant.
    const foreign = await administer(`/tenants/${alpha.tenant.id}/el-capitan-mapping/rotate`, 409, {
      body: { api_key: beta_fixture.credentials.api_key },
    });
    assert.match(foreign.error.message, /another El Capitan tenant/);

    // Neither role restarts. Both find the new tenants by themselves.
    const auth = { api_key: alpha.api_key.key };
    const waitForSuccess = (api_key: string, id: string) => until(
      () => request(`/v1/runs/${id}`, 200, { api_key }), (run) => run.el_capitan_terminal_status === 'succeeded',
    );
    await Promise.all([alpha, beta].map(async ({ api_key }) =>
      waitForSuccess(api_key.key, (await submitRun(api_key.key, 'first')).id)
    ));

    const accepted = await submitRun(auth.api_key, 'in-progress');
    await started.promise;
    const path = `/tenants/${alpha.tenant.id}`;
    await administer(path, 200, { method: 'PATCH', body: { status: 'suspended' } });
    await submitRun(auth.api_key, 'refused', 403);

    const alpha_client = ElCapitanClientFactory.create(alpha_fixture.credentials);
    const submitTask = async (input: string) => (await alpha_client.tasks.submit({
      definition: AgentRunTaskDefinition.session_reference,
      input: { kind: 'agent', agent, input },
      idempotency_key: randomUUID(),
    })).task.id;
    const refused_task = await submitTask('refused-task');
    released.resolve();
    // The engine ends the task after its only attempt instead of delivering it again.
    const refused = await until(() => alpha_client.tasks.get(refused_task), (task) => task.status === 'failed');
    assert.deepEqual([refused.error_code, refused.attempt_count], ['permanent_failure', 1]);
    // Another tenant is not affected.
    await waitForSuccess(beta.api_key.key, (await submitRun(beta.api_key.key, 'beta')).id);

    // Reactivation needs no provisioning. The run that was accepted before the suspension finished during it.
    await until(
      () => database.db.select().from(runs).where(eq(runs.id, accepted.id)),
      ([run]) => run?.el_capitan_terminal_status === 'succeeded',
    );
    const { tenant_mapping } = await administer(path, 200, { method: 'PATCH', body: { status: 'active' } });
    assert.deepEqual([tenant_mapping.status, tenant_mapping.revision], ['active', '1']);
    assert.equal((await waitForSuccess(auth.api_key, accepted.id)).status, 'SUCCEEDED');
    const task = await submitTask('external');
    await until(() => alpha_client.tasks.get(task), ({ status }) => status === 'succeeded');
    assert.deepEqual(runtime.invocations.map((call) => call.request.input).sort(), [
      'beta', 'external', 'first', 'first', 'in-progress',
    ]);
  } finally {
    // The roles must stop before the database fixture drops the database.
    released.resolve();
    shutdown.abort();
    await roles;
  }
  for (const { credentials, broker_url } of fixtures) {
    assert.ok(!output().includes(credentials.api_key) && !output().includes(broker_url));
  }
  assert.match(output(), /"reason":"tenant_suspended"/);
});

test('an explicit refresh restores execution after El Capitan rotated the broker user', {
  timeout: 90_000,
  skip: process.env.EL_CAPITAN_TEST_OPERATOR ? false : 'Set EL_CAPITAN_TEST_OPERATOR to the engine endpoint and an operator key',
}, async (context) => {
  const operator = operator_schema.parse(JSON.parse(process.env.EL_CAPITAN_TEST_OPERATOR ?? ''));
  const { endpoint } = operator;
  const suffix = randomUUID();
  async function operateEngine(path: string, body?: unknown) {
    const response = await fetch(`${endpoint}/v1/admin/tenants${path}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${operator.api_key}`, 'Content-Type': 'application/json', 'Idempotency-Key': suffix,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.ok(response.ok, `El Capitan returned ${response.status}`);
    return response.json();
  }
  const engine_tenant = await operateEngine('', {
    name: `agenticverse-refresh-${suffix}`, initial_api_key_can_read_broker_credentials: true,
  });
  const engine_path = `/${engine_tenant.tenant.id}`;

  const plane = await setupControlPlane(context, { EL_CAPITAN_ALLOWED_ENDPOINTS: endpoint });
  const { administer, database, env, output, request } = plane;
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '4000', TENANT_MAPPING_REFRESH_MS: '100' });
  const shutdown = new AbortController();
  const roles = Promise.all([
    new WorkerBootstrap(database, app_config).createSupervisor(new RuntimeFixture().registry).run(shutdown.signal),
    new CoordinatorBootstrap(database, app_config).createCoordinator().run(shutdown.signal),
  ]);
  void roles.catch(() => shutdown.abort());

  try {
    const provision = (status: number, key: string, api_key: string) => administer('/tenants', status, {
      headers: { 'Idempotency-Key': key }, body: { name: 'Refresh', el_capitan: { endpoint, api_key } },
    });
    const limited = await operateEngine(`${engine_path}/api-keys`, { name: 'limited' });
    assert.match((await provision(409, 'limited', limited.api_key)).error.message, /can_read_broker_credentials/);

    const created = await provision(201, 'refresh', engine_tenant.api_key.key);
    const auth = { api_key: created.api_key.key };
    async function execute(input: string): Promise<void> {
      const { id } = await request('/v1/runs', 202, {
        ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input },
      });
      const run = await until(
        () => request(`/v1/runs/${id}`, 200, auth), ({ el_capitan_terminal_status }) => el_capitan_terminal_status !== null,
      );
      assert.equal(run.status, 'SUCCEEDED');
    }
    await execute('before-rotation');

    const rotated = await operateEngine(`${engine_path}/broker-credentials/rotate`);
    const rotate_path = `/tenants/${created.tenant.id}/el-capitan-mapping/rotate`;
    const refreshed = await administer(rotate_path, 200, { method: 'POST' });
    assert.equal(refreshed.revision, '2');
    const [entry] = await createMappingService(database, env).loadMappings();
    assert.equal(entry?.mapping?.broker_url, rotated.broker_credentials.url);
    assert.notEqual(rotated.broker_credentials.url, engine_tenant.broker_credentials.url);
    await execute('after-rotation');

    // A second refresh finds nothing new and changes nothing in El Capitan.
    assert.equal((await administer(rotate_path, 200, { method: 'POST' })).revision, '2');
  } finally {
    shutdown.abort();
    await roles;
  }
  assert.ok(!output().includes(engine_tenant.api_key.key));
  assert.doesNotMatch(output(), /amqps?:/);
});
