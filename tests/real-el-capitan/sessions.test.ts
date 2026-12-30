import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ElCapitanWorker } from 'el-capitan-sdk';

import { RunExecutor } from '../../src/run/run_executor.js';
import { AgentRunTaskHandler } from '../../src/el_capitan/adapters/agent_run_task_handler.js';
import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { CoordinatorBootstrap } from '../../src/bootstrap/coordinator_bootstrap.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { ElCapitanDispatch } from '../../src/el_capitan/adapters/el_capitan_dispatch.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';
import { Config } from '../../src/platform/config/config.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createMappingService } from '../support/mappings.js';
import { fixture_schema, TENANT_MAPPING_REFRESH_MS, until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const agent = {
  kind: 'inline',
  config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Session fixture' },
};
const definition = AgentRunTaskDefinition.session_reference;

async function setup(context: TestContext, suspension_timeout_ms?: number, concurrency_per_subscription = 1) {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw);
  const [first, second] = fixture_schema.parse(JSON.parse(raw));
  assert.ok(first?.session_definition && second?.session_definition, 'Provision execute v2 for both tenants');
  const { database, env, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const mapping_service = createMappingService(database, env);
  await mapping_service.importMappings([
    {
      ...first,
      tenant_id: alpha.tenant_id,
      session_definition: { ...first.session_definition, suspension_timeout_ms },
      concurrency_per_subscription,
    },
    { ...second, tenant_id: beta.tenant_id, concurrency_per_subscription: 1 },
  ], new AbortController().signal);
  const stored = await mapping_service.loadMappings();
  const mapping = stored.find((entry) => entry.tenant_id === alpha.tenant_id)?.mapping;
  const other_mapping = stored.find((entry) => entry.tenant_id === beta.tenant_id)?.mapping;
  assert.ok(mapping?.session_definition && other_mapping?.session_definition);
  const auth = { api_key: alpha.api_key };
  const client = ElCapitanClientFactory.create(first.credentials);
  const other = ElCapitanClientFactory.create(second.credentials);
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '2000', TENANT_MAPPING_REFRESH_MS });
  const coordinators = new CoordinatorBootstrap(database, app_config);
  const worker_bootstrap = new WorkerBootstrap(database, app_config);
  const local = new RunDependencies(database, new ControlPlaneDependencies(database));
  const shutdown = new AbortController();
  const signal = shutdown.signal;
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const path = '/v1/sessions/' + session.id;
  const coordinator = coordinators.createCoordinator();
  const gateway = new ElCapitanDispatch(
    client.tasks,
    first.definition_version_id,
    first.session_definition.definition_version_id,
    client.suspensions,
  );
  function startWorkers(runtime: RuntimeFixture) {
    const workers = worker_bootstrap.createSupervisor(runtime.registry).run(signal);
    void workers.catch(() => shutdown.abort());
    context.after(async () => {
      shutdown.abort();
      await workers;
    });
  }

  async function submit(input: string, execution_policy?: { max_suspensions?: number; task_timeout_ms?: number }) {
    const result = await client.tasks.submit({
      definition,
      input: { kind: 'session', session_id: session.id, input },
      idempotency_key: randomUUID(),
      ...(execution_policy ? { execution_policy } : {}),
    });
    return result.task.id;
  }

  async function pollUntil(task_id: string, status: string) {
    return until(async () => {
      await coordinator.poll(signal);
      return client.tasks.get(task_id);
    }, (task) => task.status === status);
  }

  return {
    alpha, auth, client, other, session, path, local, request, coordinators, mapping_service, mapping, other_mapping,
    signal, gateway,
    startWorkers, submit, pollUntil, coordinator,
  };
}

test('v2 waits durably, frees the worker, resumes once after coordinator replacement and shares FIFO with v1', {
  timeout: 80_000,
}, async (context) => {
  const {
    alpha, auth, client, other, session, path, local, request, coordinators, mapping, other_mapping, signal, gateway,
    startWorkers, submit, pollUntil, coordinator,
  } = await setup(context);
  assert.ok(mapping.session_definition && other_mapping.session_definition);
  const v2 = mapping.session_definition;
  const registered = await AgentRunTaskDefinition.verify(
    client.task_definitions, v2.definition_version_id, v2.content_hash, signal, 2n,
  );
  assert.equal(registered.default_execution_policy.max_suspensions, 1);
  assert.equal((await AgentRunTaskDefinition.provision(client.task_definitions, 2n)).id, registered.id);
  await assert.rejects(AgentRunTaskDefinition.verify(
    client.task_definitions, other_mapping.session_definition.definition_version_id, v2.content_hash, signal, 2n,
  ));
  await assert.rejects(AgentRunTaskDefinition.verify(
    client.task_definitions, v2.definition_version_id, '0'.repeat(64), signal, 2n,
  ));
  const fixture = new RuntimeFixture();
  startWorkers(fixture);
  const first = await submit('permanent');
  await pollUntil(first, 'failed');
  const paused = await request(path, 200, auth);
  assert.equal(paused.status, 'PAUSED');
  assert.equal((await client.tasks.get(first)).suspension_count, 0);

  const workflow = await client.workflow_runs.submit({
    idempotency_key: randomUUID(),
    input: null,
    inline_definition: {
      nodes: [
        {
          key: 'one',
          kind: 'task',
          definition,
          input: { kind: 'session', session_id: session.id, input: 'workflow-one' },
        },
        {
          key: 'two',
          kind: 'task',
          definition,
          depends_on: ['one'],
          input: { kind: 'session', session_id: session.id, input: 'workflow-two' },
        },
      ],
      output: { ok: true },
    },
  });
  const node = await client.workflow_runs.getNode(workflow.run.id, 'one');
  const waiting = await pollUntil(node.task_id, 'suspended');
  assert.ok(waiting.suspension);
  assert.equal(waiting.suspension.expires_at, null);
  const rows = await local.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10);
  const bound = rows.find((run) => run.el_capitan_task_id === node.task_id);
  assert.ok(bound);
  assert.equal(bound.active_attempt_id, null);
  assert.deepEqual(await local.run_attempt_repository.listAttempts(alpha.tenant_id, bound.id, { limit: 10 }), []);
  const api = await request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { session_id: session.id, input: 'interactive' },
  });
  await coordinator.poll(signal);
  assert.equal((await request('/v1/runs/' + api.id, 200, auth)).el_capitan_task_id, null);
  const disabled = await submit('zero-waits', { max_suspensions: 0 });
  const exhausted = await pollUntil(disabled, 'failed');
  assert.equal(exhausted.suspension_count, 0);
  assert.equal(exhausted.error_code, 'permanent_failure');
  const denied = await other.tasks.submit({
    definition,
    input: { kind: 'session', session_id: session.id, input: 'foreign' },
    idempotency_key: randomUUID(),
  });
  await until(() => other.tasks.get(denied.task.id), (task) => task.status === 'failed');
  assert.equal(fixture.invocations.length, 1);
  assert.equal((await request(path, 200, auth)).paused_by_run_id, paused.paused_by_run_id);

  await request(path + '/resume', 200, { ...auth, method: 'POST' });
  const wait = await gateway.observeTask(node.task_id, signal, bound);
  assert.ok(typeof wait === 'object');
  assert.equal(await local.run_dispatch_service.reserveWaitingRun(bound), true);
  assert.equal((await request(path, 200, auth)).active_run_id, bound.id);
  // Lose the coordinator after reserving the slot. Both replacements can observe the same wait.
  const replacement = coordinators.createCoordinator();
  await Promise.all([coordinator.poll(signal), replacement.poll(signal)]);
  const done = await pollUntil(node.task_id, 'succeeded');
  assert.equal(done.suspension_count, 1);
  assert.equal(done.attempt_count, 2);
  assert.equal(done.failure_count, 0);
  assert.equal(done.has_pending_resume, false);
  const persisted = await client.suspensions.get(node.task_id, waiting.suspension.id);
  assert.equal(persisted.status, 'resumed');
  assert.ok(persisted.resume_input_acknowledged_at);
  assert.deepEqual(persisted.resume_input, persisted.request);
  await gateway.resumeAdmission(bound, wait, signal);
  assert.equal((await client.tasks.get(node.task_id)).attempt_count, 2);
  const next = await client.workflow_runs.getNode(workflow.run.id, 'two');
  await pollUntil(next.task_id, 'succeeded');
  const list = await request(path + '/runs', 200, auth);
  assert.deepEqual(list.items.map((run: { input: string }) => run.input),
    ['permanent', 'workflow-one', 'interactive', 'zero-waits', 'workflow-two']);
  assert.equal(list.items[1].el_capitan_workflow_run_id, workflow.run.id);
  assert.equal(list.items[1].el_capitan_task_id, node.task_id);
  assert.equal(list.items[2].status, 'SUCCEEDED');
  assert.equal((await client.tasks.get(list.items[2].el_capitan_task_id)).definition.version, 1n);
  assert.equal(list.items[4].el_capitan_workflow_run_id, workflow.run.id);
  assert.deepEqual(fixture.invocations.map(({ request }) => request.input),
    ['permanent', 'workflow-one', 'interactive', 'workflow-two']);
});

test('a coordinator waits for committed suspension when the previous owner finishes first', {
  timeout: 40_000,
}, async (context) => {
  const {
    auth, client, path, request, local, mapping_service, mapping, submit, pollUntil, coordinator, signal,
  } = await setup(context);
  assert.ok(mapping.session_definition);
  const worker_id = 'av-' + randomUUID();
  const active = createGate();
  const release = createGate();
  const intending = createGate();
  const suspend = createGate();
  const fixture = new RuntimeFixture(async (_execution, _call, input) => {
    if (input.input === 'owner') {
      active.resolve();
      await release.promise;
    }
  });
  const [, subscription] = MappingSubscriptions.list(mapping);
  assert.ok(subscription);
  const handler = new AgentRunTaskHandler(
    mapping,
    subscription,
    worker_id,
    mapping_service,
    client.tasks,
    local.run_service,
    new RunExecutor(local.run_attempt_service, fixture.registry),
    new AbortController().signal,
    () => assert.fail('Unexpected retirement'),
  );
  const worker = ElCapitanWorker.create({
    ...mapping.credentials,
    worker_id,
    broker_url: mapping.broker_url,
    concurrency_per_subscription: 2,
    handlers: [{
      definition: handler.definition,
      expected_content_hash: handler.expected_content_hash,
      async execute(task, execution_signal) {
        const outcome = await handler.execute(task, execution_signal);
        if (outcome.kind === 'suspension') {
          intending.resolve();
          await suspend.promise;
        }
        return outcome;
      },
    }],
  });
  const shutdown = new AbortController();
  const service = worker.run(shutdown.signal);
  context.after(async () => {
    release.resolve();
    suspend.resolve();
    shutdown.abort();
    await service;
  });
  const first = await submit('owner');
  await active.promise;
  const second = await submit('wait');
  await intending.promise;
  release.resolve();
  await pollUntil(first, 'succeeded');
  await coordinator.poll(signal);
  assert.equal((await client.tasks.get(second)).status, 'running');
  assert.equal((await request(path, 200, auth)).active_run_id, null);
  assert.equal(fixture.invocations.length, 1);
  suspend.resolve();
  const done = await pollUntil(second, 'succeeded');
  assert.equal(done.suspension_count, 1);
  assert.equal(done.attempt_count, 2);
  assert.equal(fixture.invocations.length, 2);
  assert.equal((await request(path, 200, auth)).active_run_id, null);
});

test('finite suspension expiry skips the waiting turn while retaining the active owner', { timeout: 45_000 }, async (context) => {
  const { auth, client, path, request, startWorkers, submit, pollUntil, coordinators, signal } = await setup(context, 1500, 2);
  const started = createGate();
  const release = createGate();
  const fixture = new RuntimeFixture(async (_execution, _call, input) => {
    if (input.input === 'active') {
      started.resolve();
      await release.promise;
    }
  });
  startWorkers(fixture);
  context.after(() => release.resolve());
  const first = await submit('active');
  await started.promise;
  const waiting = await submit('expire');
  const suspended = await until(() => client.tasks.get(waiting), (task) => task.status === 'suspended');
  assert.ok(suspended.suspension?.expires_at);
  const expired = await pollUntil(waiting, 'failed');
  assert.equal(expired.error_code, 'suspension_timeout');
  const session = await request(path, 200, auth);
  assert.equal(session.status, 'OPEN');
  const list = await request(path + '/runs', 200, auth);
  assert.equal(session.active_run_id, list.items[0].id);
  assert.equal(list.items[1].status, 'FAILED');
  assert.equal(list.items[1].entry_node_id, null);
  assert.equal(fixture.invocations.length, 1);
  release.resolve();
  await pollUntil(first, 'succeeded');
  const coordinator = coordinators.createCoordinator();
  await coordinator.poll(signal);
  assert.equal((await request(path, 200, auth)).active_run_id, null);
});

test('the overall deadline excludes durable wait and continues the counted budget after resume', {
  timeout: 45_000,
}, async (context) => {
  const { alpha, local, auth, client, path, request, startWorkers, submit, pollUntil, coordinator, signal } = await setup(context);
  let aborted = false;
  const fixture = new RuntimeFixture(async (execution, _call, input) => {
    if (input.input === 'slow') {
      try {
        await delay(20_000, undefined, { signal: execution.execution_signal });
      } finally {
        aborted = execution.execution_signal.aborted;
      }
    }
  });
  startWorkers(fixture);
  await pollUntil(await submit('permanent'), 'failed');
  const fast = await submit('quick', { task_timeout_ms: 2500 });
  const suspended = await pollUntil(fast, 'suspended');
  assert.ok(suspended.suspension);
  const queued = await local.run_repository.findRunByTask(alpha.tenant_id, fast);
  assert.ok(queued);
  assert.deepEqual(await local.run_attempt_repository.listAttempts(alpha.tenant_id, queued.run.id, { limit: 10 }), []);
  const after = performance.now() + 3000;
  const waited = await until(() => client.tasks.get(fast), (task) => performance.now() > after || task.status === 'failed');
  assert.equal(waited.status, 'suspended', waited.error_code);
  await request(path + '/resume', 200, { ...auth, method: 'POST' });
  const completed = await pollUntil(fast, 'succeeded');
  assert.equal(completed.id, fast);
  assert.equal(completed.has_pending_resume, false);
  const wait = await client.suspensions.get(fast, suspended.suspension.id);
  assert.ok(wait.resumed_at && wait.resume_input_acknowledged_at);
  const [before, resumed] = (await client.tasks.listAttempts(fast)).items;
  assert.ok(before && resumed);
  const excluded_ms = Date.parse(wait.resumed_at) - Date.parse(wait.suspended_at);
  const shifted_ms = Date.parse(resumed.deadline_at) - Date.parse(before.deadline_at);
  context.diagnostic(`Committed suspension ${excluded_ms} ms, deadline shift ${shifted_ms} ms`);
  assert.ok(excluded_ms >= 2500);
  assert.ok(Math.abs(shifted_ms - excluded_ms) <= 1, 'Deadline must shift by the committed suspension duration');
  assert.ok(Date.parse(resumed.deadline_at) - Date.parse(resumed.started_at) < 2500);
  assert.equal((await local.run_attempt_repository.listAttempts(alpha.tenant_id, queued.run.id, { limit: 10 })).length, 1);
  await pollUntil(await submit('permanent'), 'failed');
  const slow = await submit('slow', { task_timeout_ms: 3000 });
  await pollUntil(slow, 'suspended');
  await request(path + '/resume', 200, { ...auth, method: 'POST' });
  const timed = await pollUntil(slow, 'failed');
  assert.equal(timed.error_code, 'task_timeout');
  await until(async () => aborted, Boolean);
  const runs = await until(async () => {
    await coordinator.poll(signal);
    return request(path + '/runs', 200, auth);
  }, (page) => page.items.at(-1).el_capitan_terminal_status === 'failed');
  assert.equal(runs.items.at(-1).error.code, 'task_timeout');
  const paused = await request(path, 200, auth);
  assert.equal(paused.status, 'PAUSED');
  assert.equal(paused.paused_by_run_id, runs.items.at(-1).id);
  assert.equal(paused.active_run_id, null);
});
