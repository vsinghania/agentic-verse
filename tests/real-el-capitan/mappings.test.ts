import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CoordinatorBootstrap } from '../../src/bootstrap/coordinator_bootstrap.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { ElCapitanInput } from '../../src/el_capitan/el_capitan.schemas.js';
import { Config } from '../../src/platform/config/config.js';
import { setupControlPlane } from '../support/control_plane.js';
import { fixture_schema, until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { createMappingService } from '../support/mappings.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const agent = {
  kind: 'inline',
  config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Fixture' },
} as const;
const agent_task = { kind: 'agent', agent } as const;

test('running roles follow mappings that are added, disabled, enabled and rotated', { timeout: 90_000 }, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const [alpha_settings, beta_settings] = fixture_schema.parse(JSON.parse(raw));
  assert.ok(alpha_settings?.session_definition && beta_settings);
  const { database, env, output, provision, request } = await setupControlPlane(context);
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '4000', TENANT_MAPPING_REFRESH_MS: '100' });
  const mapping_service = createMappingService(database, env);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const alpha_client = ElCapitanClientFactory.create(alpha_settings.credentials);
  const signal = new AbortController().signal;

  const owner_started = createGate();
  const owner_released = createGate();
  const fixture = new RuntimeFixture(async (_execution, _call, input) => {
    if (input.input === 'owner') {
      owner_started.resolve();
      await owner_released.promise;
    }
  });
  const shutdown = new AbortController();
  const roles = Promise.all([
    new WorkerBootstrap(database, app_config).createSupervisor(fixture.registry).run(shutdown.signal),
    new CoordinatorBootstrap(database, app_config).createCoordinator().run(shutdown.signal),
  ]);
  void roles.catch(() => shutdown.abort());
  // The database fixture registered its cleanup first, so the roles must stop before this test returns.
  async function stopRoles(): Promise<void> {
    owner_released.resolve();
    shutdown.abort();
    await roles;
  }

  async function submitRun(tenant: typeof alpha, input: string): Promise<string> {
    const run = await request('/v1/runs', 202, {
      api_key: tenant.api_key, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input },
    });
    return run.id;
  }
  const readRun = (tenant: typeof alpha, id: string) => request(`/v1/runs/${id}`, 200, { api_key: tenant.api_key });
  const waitForSuccess = (tenant: typeof alpha, id: string) =>
    until(() => readRun(tenant, id), (run) => run.el_capitan_terminal_status === 'succeeded');
  async function submitTurn(session_id: string, input: string): Promise<string> {
    const { task } = await alpha_client.tasks.submit({
      definition: AgentRunTaskDefinition.session_reference,
      input: { kind: 'session', session_id, input },
      idempotency_key: randomUUID(),
    });
    return task.id;
  }

  try {
    // Both roles started without mappings, and the first runs already wait.
    const early = [await submitRun(alpha, 'early-alpha'), await submitRun(beta, 'early-beta')] as const;
    await until(async () => output(), (log) => log.includes('Pending runs have no El Capitan tenant mapping'));
    const [alpha_mapping] = await mapping_service.importMappings(
      [{ ...alpha_settings, tenant_id: alpha.tenant_id, concurrency_per_subscription: 2 }], signal,
    );
    assert.ok(alpha_mapping);
    await waitForSuccess(alpha, early[0]);
    const waiting = await readRun(beta, early[1]);
    assert.deepEqual([waiting.status, waiting.el_capitan_task_id], ['QUEUED', null]);
    const [beta_mapping] = await mapping_service.importMappings(
      [{ ...beta_settings, tenant_id: beta.tenant_id, concurrency_per_subscription: 1 }], signal,
    );
    assert.ok(beta_mapping);
    await waitForSuccess(beta, early[1]);

    const session = await request('/v1/sessions', 201, { api_key: alpha.api_key, body: { agent } });
    const owner = await submitTurn(session.id, 'owner');
    await owner_started.promise;
    const follower = await submitTurn(session.id, 'follower');
    await until(() => alpha_client.tasks.get(follower), (task) => task.status === 'suspended');

    // Disabling stops intake at once. The assignment that already runs finishes, and its outcome is still observed.
    await mapping_service.disableMapping(alpha_mapping.id);
    await until(async () => output(), (log) => log.includes('worker intake stopped'));
    owner_released.resolve();
    await until(() => alpha_client.tasks.get(owner), (task) => task.status === 'succeeded');
    const turns = await until(
      () => request(`/v1/sessions/${session.id}/runs`, 200, { api_key: alpha.api_key }),
      (list) => list.items[0].el_capitan_terminal_status === 'succeeded',
    );
    assert.equal(turns.items[1].status, 'QUEUED');
    const paused = await submitRun(alpha, 'while-disabled');
    await waitForSuccess(beta, await submitRun(beta, 'beta-while-alpha-disabled'));
    assert.equal((await alpha_client.tasks.get(follower)).status, 'suspended');
    const pending = await readRun(alpha, paused);
    assert.deepEqual([pending.status, pending.el_capitan_task_id, pending.error], ['QUEUED', null, null]);

    await mapping_service.enableMapping(alpha_mapping.id, signal);
    await waitForSuccess(alpha, paused);
    const resumed = await until(() => alpha_client.tasks.get(follower), (task) => task.status === 'succeeded');
    assert.equal(resumed.suspension_count, 1);
    assert.deepEqual(fixture.invocations.map((call) => call.request.input).sort(), [
      'beta-while-alpha-disabled', 'early-alpha', 'early-beta', 'follower', 'owner', 'while-disabled',
    ]);

    const rotation = process.env.EL_CAPITAN_TEST_ROTATION;
    await context.test('rotation replaces the API key and broker user', {
      skip: rotation ? false : 'Set EL_CAPITAN_TEST_ROTATION to a second credential for the second tenant',
    }, async () => {
      assert.ok(rotation);
      async function readWorkerId(id: string): Promise<string> {
        const attempts = await request(`/v1/runs/${id}/attempts`, 200, { api_key: beta.api_key });
        return attempts.items[0].worker_id;
      }
      await mapping_service.rotateCredentials(beta_mapping.id, ElCapitanInput.parseCredentials(rotation), signal);
      await until(async () => output().match(/"revision":"2".*Tenant worker started/g)?.length, (count) => count === 1);
      const rotated = await submitRun(beta, 'after-rotation');
      await waitForSuccess(beta, rotated);
      const worker_ids = [await readWorkerId(early[1]), await readWorkerId(rotated)];
      assert.notEqual(worker_ids[0], worker_ids[1]);
    });
  } finally {
    await stopRoles();
  }
  assert.doesNotMatch(output(), /amqp:|api_key|broker_url/);
});

test('a task claimed after its mapping is disabled keeps its only attempt', { timeout: 60_000 }, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const [settings] = fixture_schema.parse(JSON.parse(raw));
  assert.ok(settings);
  const { database, env, output, provision } = await setupControlPlane(context);
  // The worker cannot learn about the change from a refresh, and its shutdown drain is shorter than the attempt.
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '1500', TENANT_MAPPING_REFRESH_MS: '60000' });
  const mapping_service = createMappingService(database, env);
  const tenant = await provision('customer', 'Alpha');
  const client = ElCapitanClientFactory.create(settings.credentials);
  const signal = new AbortController().signal;
  const [mapping] = await mapping_service.importMappings([{ ...settings, tenant_id: tenant.tenant_id, concurrency_per_subscription: 1 }], signal);
  assert.ok(mapping);

  const started = createGate();
  const released = createGate();
  const fixture = new RuntimeFixture(async (_execution, call) => {
    if (call === 1) {
      started.resolve();
      await released.promise;
    }
  });
  const shutdown = new AbortController();
  const supervisors: Promise<void>[] = [];
  function startWorker(): void {
    const running = new WorkerBootstrap(database, app_config).createSupervisor(fixture.registry).run(shutdown.signal);
    void running.catch(() => shutdown.abort());
    supervisors.push(running);
  }
  async function submitOnce(input: string): Promise<string> {
    const { task } = await client.tasks.submit({
      definition: AgentRunTaskDefinition.reference,
      input: { ...agent_task, input },
      idempotency_key: randomUUID(),
      execution_policy: { max_attempts: 1 },
    });
    return task.id;
  }

  try {
    startWorker();
    await until(async () => output(), (log) => log.includes('worker subscriptions opened'));
    await mapping_service.disableMapping(mapping.id);
    const claimed = await submitOnce('claimed');
    await started.promise;
    await until(async () => output(), (log) => log.includes('worker intake stopped'));
    const later = await submitOnce('later');

    // Real time has to pass here, to outlast the drain that a process shutdown would allow.
    await delay(1000);
    assert.equal((await client.tasks.get(claimed)).status, 'running');
    released.resolve();
    const completed = await until(() => client.tasks.get(claimed), (task) => task.status !== 'running');
    assert.deepEqual([completed.status, completed.attempt_count, completed.failure_count], ['succeeded', 1, 0]);
    const waiting = await client.tasks.get(later);
    assert.deepEqual([waiting.status, waiting.attempt_count], ['queued', 0]);

    await mapping_service.enableMapping(mapping.id, signal);
    startWorker();
    const resumed = await until(() => client.tasks.get(later), (task) => task.status === 'succeeded');
    assert.deepEqual([resumed.attempt_count, resumed.failure_count], [1, 0]);
  } finally {
    released.resolve();
    shutdown.abort();
    await Promise.all(supervisors);
  }
});
