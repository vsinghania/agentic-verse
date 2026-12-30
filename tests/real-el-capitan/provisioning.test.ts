import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { eq } from 'drizzle-orm';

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

// The identity lookup needs an engine at v0.5.0 or later.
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

  function createRequest(name: string, { el_capitan_tenant_id, credentials, broker_url }: NonNullable<typeof alpha_fixture>) {
    return { name, el_capitan: { ...credentials, tenant_id: el_capitan_tenant_id, broker_url } };
  }
  const provisionOverHttp = (status: number, key: string, body: unknown) =>
    administer('/tenants', status, { headers: { 'Idempotency-Key': key }, body });
  const submitRun = (api_key: string, input: string, status = 202) =>
    request('/v1/runs', status, { api_key, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input } });

  try {
    // The engine itself reports that this key belongs to the other tenant.
    const mismatched = createRequest('Alpha', { ...alpha_fixture, credentials: beta_fixture.credentials });
    assert.match((await provisionOverHttp(409, 'mismatched', mismatched)).error.message, /another El Capitan tenant/);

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
