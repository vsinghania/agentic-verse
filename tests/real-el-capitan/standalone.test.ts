import { eq, sql } from 'drizzle-orm';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { APIError, ElCapitanWorker, WorkerOutcome } from 'el-capitan-sdk';
import { z } from 'zod';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { AgentRunTaskHandler } from '../../src/el_capitan/adapters/agent_run_task_handler.js';
import { dispatch_outbox } from '../../src/run/repositories/run.schema.js';
import { run_task_input } from '../../src/run/run.schemas.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { createGate } from '../support/gate.js';
import { CoordinatorBootstrap } from '../../src/bootstrap/coordinator_bootstrap.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createMappingService } from '../support/mappings.js';
import { Config } from '../../src/platform/config/config.js';
import { OpenAiRuntime } from '../../src/runtime/adapters/openai_runtime.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import { OpenAiFixture } from '../support/openai.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

import { fixture_schema, TENANT_MAPPING_REFRESH_MS, until } from '../support/el_capitan.js';

const agent = {
  kind: 'inline',
  config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Real transport fixture' },
} as const;

test('real El Capitan transports both run origins across isolated tenants, retries and workflow steps', {
  timeout: 90_000,
}, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two independently provisioned El Capitan tenant mappings');
  const env_mappings = fixture_schema.safeParse(JSON.parse(raw));
  assert.ok(env_mappings.success, 'Invalid real El Capitan fixture mapping');
  const database_fixture = await setupControlPlane(context);
  const { database, provision, request } = database_fixture;
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const [alpha_config, beta_config] = env_mappings.data;
  assert.ok(alpha_config && beta_config);
  const mapping_service = createMappingService(database, database_fixture.env);
  await mapping_service.importMappings([
    { ...alpha_config, tenant_id: alpha.tenant_id, concurrency_per_subscription: 1 },
    { ...beta_config, tenant_id: beta.tenant_id, concurrency_per_subscription: 1 },
  ], new AbortController().signal);
  assert.equal(alpha_config.content_hash, beta_config.content_hash);
  const alpha_client = ElCapitanClientFactory.create(alpha_config.credentials);
  const beta_client = ElCapitanClientFactory.create(beta_config.credentials);
  await assert.rejects(
    AgentRunTaskDefinition.verify(alpha_client.task_definitions, beta_config.definition_version_id, beta_config.content_hash),
    /configured tenant and contract/,
  );

  const retry_seen = new Set<string>();
  const deterministic = new RuntimeFixture(async (execution, _call, request) => {
    if (request.input === 'retry' && !retry_seen.has(execution.run_id)) {
      retry_seen.add(execution.run_id);
      throw new Error('first runtime attempt failed');
    }
  });
  const app_config = Config.parse({ ...database_fixture.env, SHUTDOWN_TIMEOUT_MS: '2000', TENANT_MAPPING_REFRESH_MS });
  const worker_bootstrap = new WorkerBootstrap(database, app_config);
  let provider_aborted = false;
  const provider = new OpenAiFixture([
    { before: async () => { throw new Error('Transient failure'); } },
    { text: 'recovered' },
    { before: async () => { throw new Error('Retry within the overall deadline'); } },
    {
      before: async (signal) => {
        try {
          await delay(60_000, undefined, { signal });
        } finally {
          provider_aborted = signal.aborted;
        }
      },
    },
    { before: async () => { throw new Error('Workflow retry'); } },
  ]);
  const runtime = new OpenAiRuntime(provider.provider, worker_bootstrap.createToolProvider());
  const shutdown = new AbortController();
  const coordinator = new CoordinatorBootstrap(database, app_config).createCoordinator();
  const auth = { api_key: alpha.api_key };
  const local = new RunDependencies(database, new ControlPlaneDependencies(database));
  const dispatch = local.run_dispatch_service;

  const retry_admission = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': randomUUID() },
    body: {
      agent: {
        ...agent,
        config: { ...agent.config, limits: { max_attempts: 4, attempt_timeout_ms: 45_000, run_timeout_ms: 30_000 } },
      },
      input: 'prepared-replay',
    },
  });
  const prepared = await dispatch.reserve(alpha.tenant_id);
  assert.ok(prepared);
  assert.equal(prepared.run_id, retry_admission.id);
  assert.equal(await dispatch.prepare(prepared), true);
  const accepted = await alpha_client.tasks.submit({
    idempotency_key: retry_admission.id,
    definition: AgentRunTaskDefinition.reference,
    input: { kind: 'existing_run', run_id: retry_admission.id },
    execution_policy: prepared.policy,
  });
  assert.equal(prepared.policy.max_attempts, 4);
  assert.equal(prepared.policy.attempt_timeout_ms, 45_000);
  assert.equal(prepared.policy.task_timeout_ms, 30_000);
  assert.deepEqual(accepted.task.execution_policy, prepared.policy);
  // Lose the acceptance after El Capitan commits. A new reservation replays the same request.
  await database.db.update(dispatch_outbox).set({ reserved_until: sql`now() - interval '1 second'` })
    .where(eq(dispatch_outbox.run_id, retry_admission.id));
  await coordinator.poll(shutdown.signal);
  const replayed = await request(`/v1/runs/${retry_admission.id}`, 200, auth);
  assert.equal(replayed.el_capitan_task_id, accepted.task.id);
  assert.deepEqual((await alpha_client.tasks.get(accepted.task.id)).execution_policy, prepared.policy);

  const conflicted = await request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input: 'definitive-collision' },
  });
  const prior = await dispatch.reserve(alpha.tenant_id);
  assert.ok(prior);
  assert.equal(prior.run_id, conflicted.id);
  assert.equal(await dispatch.prepare(prior), true);
  const different = await alpha_client.tasks.submit({
    idempotency_key: conflicted.id,
    definition: AgentRunTaskDefinition.reference,
    input: { kind: 'existing_run', run_id: randomUUID() },
    execution_policy: AgentRunTaskDefinition.policy,
  });
  await database.db.update(dispatch_outbox).set({ reserved_until: sql`now() - interval '1 second'` })
    .where(eq(dispatch_outbox.run_id, conflicted.id));
  const services = [
    coordinator.run(shutdown.signal),
    worker_bootstrap.createSupervisor(new RuntimeRegistry([{
      kind: 'openai_agents',
      adapter: {
        execute: (input, execution) => typeof input.input === 'string' && input.input.startsWith('provider-')
          ? runtime.execute(input, execution)
          : deterministic.execute(input, execution),
      },
    }])).run(shutdown.signal),
  ];
  const service_result = Promise.all(services);
  void service_result.catch(() => shutdown.abort());
  context.after(async () => {
    shutdown.abort();
    await service_result;
  });

  const collision = await until(
    () => request(`/v1/runs/${conflicted.id}`, 200, auth), (run) => run.status === 'FAILED',
  );
  assert.equal(collision.error.code, 'dispatch_rejected');
  assert.equal(collision.el_capitan_task_id, null);
  assert.equal(collision.el_capitan_terminal_status, null);
  const [conflict_outbox] = await database.db.select().from(dispatch_outbox).where(eq(dispatch_outbox.run_id, conflicted.id));
  assert.equal(conflict_outbox?.last_error, 'idempotency_conflict');
  assert.equal(conflict_outbox?.attempt_count, 2);
  assert.equal(conflict_outbox?.reservation_id, null);
  assert.notEqual(different.task.id, accepted.task.id);
  const replay_terminal = await until(
    () => request(`/v1/runs/${retry_admission.id}`, 200, auth), (run) => run.el_capitan_terminal_status === 'succeeded',
  );
  assert.equal(replay_terminal.output, 'prepared-replay');
  assert.equal(replay_terminal.el_capitan_task_id, accepted.task.id);

  const primary_response = await request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input: 'retry' },
  });
  const primary = await until(
    () => request(`/v1/runs/${primary_response.id}`, 200, auth),
    (run) => run.el_capitan_terminal_status === 'succeeded',
  );
  assert.equal(primary.status, 'SUCCEEDED');
  assert.equal(primary.output, 'retry');
  const engine_primary = await until(
    () => alpha_client.tasks.get(primary.el_capitan_task_id), (task) => task.status === 'succeeded',
  );
  assert.deepEqual(engine_primary.result, { run_id: primary.id, output: 'retry' });
  assert.equal(engine_primary.workflow_run_id, undefined);
  assert.equal(engine_primary.definition_version_id, alpha_config.definition_version_id);
  assert.equal(engine_primary.attempt_count, 2);
  assert.equal(Object.hasOwn(engine_primary.execution_policy, 'task_timeout_ms'), false);
  const engine_attempts = (await alpha_client.tasks.listAttempts(engine_primary.id)).items;
  const local_attempts = (await request(`/v1/runs/${primary.id}/attempts`, 200, auth)).items;
  assert.deepEqual(local_attempts.map((item: { el_capitan_attempt_id: string; fencing_token: string }) => [
    item.el_capitan_attempt_id, item.fencing_token,
  ]), engine_attempts.map((item) => [item.id, item.fencing_token.toString()]));

  await assert.rejects(beta_client.tasks.get(engine_primary.id), (error) => error instanceof APIError && error.status === 404);
  const foreign = await beta_client.tasks.submit({
    definition: AgentRunTaskDefinition.reference, idempotency_key: randomUUID(), input: { kind: 'existing_run', run_id: primary.id },
  });
  const rejected = await until(() => beta_client.tasks.get(foreign.task.id), (task) => task.status === 'failed');
  assert.equal(rejected.attempt_count, 1);

  const external = await beta_client.tasks.submit({
    definition: AgentRunTaskDefinition.reference,
    idempotency_key: randomUUID(),
    input: { kind: 'agent', agent, input: [1, null, 'direct'] },
  });
  const direct = await until(() => beta_client.tasks.get(external.task.id), (task) => task.status === 'succeeded');
  const outcome = z.object({ run_id: z.uuid(), output: z.unknown() }).parse(direct.result);
  assert.deepEqual(outcome.output, [1, null, 'direct']);
  const external_run = await request(`/v1/runs/${outcome.run_id}`, 200, { api_key: beta.api_key });
  assert.equal(external_run.source, 'el_capitan');
  assert.deepEqual(external_run.input, [1, null, 'direct']);
  assert.equal(external_run.entry_agent_id, null);
  assert.equal(external_run.el_capitan_workflow_run_id, null);
  assert.equal(external_run.el_capitan_task_id, external.task.id);
  await request(`/v1/runs/${outcome.run_id}`, 404, auth);

  const workflow = await alpha_client.workflow_runs.submit({
    idempotency_key: randomUUID(),
    input: null,
    inline_definition: {
      nodes: [{
        key: 'execute',
        kind: 'task',
        definition: AgentRunTaskDefinition.reference,
        input: { kind: 'agent', agent, input: 42 },
      }],
      output: { ok: true },
    },
  });
  const node = await alpha_client.workflow_runs.getNode(workflow.run.id, 'execute');
  const step = await until(() => alpha_client.tasks.get(node.task_id), (task) => task.status === 'succeeded');
  const step_result = z.object({ run_id: z.uuid(), output: z.unknown() }).parse(step.result);
  assert.equal(step_result.output, 42);
  const step_run = await request(`/v1/runs/${step_result.run_id}`, 200, auth);
  assert.equal(step_run.el_capitan_workflow_run_id, workflow.run.id);
  assert.equal(step_run.el_capitan_task_id, node.task_id);

  const recovery = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { agent, input: 'provider-retry' },
  });
  const completed = await until(
    () => request('/v1/runs/' + recovery.id, 200, auth), (run) => run.el_capitan_terminal_status === 'succeeded',
  );
  assert.equal(completed.output, 'recovered');
  assert.match(String(provider.requests[1]?.instructions), /Recovery attempt 2/);
  assert.equal((await alpha_client.tasks.get(completed.el_capitan_task_id)).attempt_count, 2);

  // Codex is a valid configured kind, but this worker registers no adapter for it.
  const unregistered = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': randomUUID() },
    body: {
      agent: { ...agent, config: { ...agent.config, runtime: { kind: 'codex', model: 'fixture' } } },
      input: 'provider-permanent',
    },
  });
  const failed = await until(
    () => request('/v1/runs/' + unregistered.id, 200, auth), (run) => run.el_capitan_terminal_status === 'failed',
  );
  assert.equal(failed.error.code, 'runtime_unavailable');
  assert.equal((await alpha_client.tasks.get(failed.el_capitan_task_id)).attempt_count, 1);
  assert.equal(provider.requests.length, 2);

  const timed = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': randomUUID() },
    body: {
      agent: {
        ...agent,
        config: { ...agent.config, limits: { run_timeout_ms: 5000, attempt_timeout_ms: 30_000, max_attempts: 5 } },
      },
      input: 'provider-timeout',
    },
  });
  const expired = await until(
    () => request('/v1/runs/' + timed.id, 200, auth),
    (run) => run.el_capitan_terminal_status === 'failed',
  );
  await until(async () => provider_aborted, (aborted) => aborted, 5000);
  assert.equal(expired.status, 'FAILED');
  assert.equal(expired.error.code, 'task_timeout');
  assert.equal(expired.output, null);
  const task = await alpha_client.tasks.get(expired.el_capitan_task_id);
  assert.equal(task.error_code, 'task_timeout');
  assert.equal(task.execution_policy.task_timeout_ms, 5000);
  assert.equal(task.attempt_count, 2);
  const attempts = (await alpha_client.tasks.listAttempts(task.id)).items;
  assert.equal(attempts.length, 2);
  const [first, second] = attempts;
  assert.ok(first?.finished_at && second);
  assert.equal(first.deadline_at, second.deadline_at);
  assert.ok(Date.parse(second.started_at) > Date.parse(first.finished_at));
  assert.ok(Date.parse(second.deadline_at) - Date.parse(second.started_at) < task.execution_policy.attempt_timeout_ms);
  assert.equal((await request('/v1/runs/' + timed.id + '/attempts', 200, auth)).items[1].status, 'ABANDONED');
  const events = await local.run_repository.listEvents(alpha.tenant_id, timed.id, 0n, 50);
  assert.equal(events.filter((event) => event.event_type === 'run.failed').length, 1);
  assert.deepEqual(events.at(-1)?.payload, { error_code: 'task_timeout' });
  assert.deepEqual(await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 10), []);

  const registered = await request('/v1/agents', 201, {
    ...auth,
    body: {
      name: 'Workflow budget',
      config: { ...agent.config, limits: { max_attempts: 1, run_timeout_ms: 100, max_model_invocations: 1 } },
    },
  });
  const override = await alpha_client.workflow_runs.submit({
    idempotency_key: randomUUID(),
    input: null,
    inline_definition: {
      nodes: [{
        key: 'execute',
        kind: 'task',
        definition: AgentRunTaskDefinition.reference,
        execution_policy: { max_attempts: 5, task_timeout_ms: 15_000 },
        input: {
          kind: 'agent',
          agent: { kind: 'registered', scope: 'local', id: registered.id, version: 1 },
          input: 'provider-workflow',
        },
      }],
      output: { ok: true },
    },
  });
  const overridden = await alpha_client.workflow_runs.getNode(override.run.id, 'execute');
  const step_task = await until(() => alpha_client.tasks.get(overridden.task_id), (item) => item.status === 'failed');
  assert.equal(step_task.execution_policy.max_attempts, 5);
  assert.equal(step_task.execution_policy.task_timeout_ms, 15_000);
  assert.equal(step_task.attempt_count, 2);
  assert.equal(step_task.error_code, 'permanent_failure');
  const external_budget = await local.run_repository.findRunByTask(alpha.tenant_id, step_task.id);
  assert.equal(external_budget?.run.error?.code, 'runtime_limit_exceeded');
  assert.equal(provider.requests.length, 5);

  for (const [input, attempts, code] of [['permanent', 1, 'runtime_failed'], ['exhaust', 3, 'execution_exhausted']] as const) {
    const submitted = await request('/v1/runs', 202, {
      ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input },
    });
    const terminal = await until(() => request(`/v1/runs/${submitted.id}`, 200, auth), (run) => run.el_capitan_terminal_status === 'failed');
    assert.equal(terminal.status, 'FAILED');
    assert.equal(terminal.error.code, code);
    const engine = await until(() => alpha_client.tasks.get(terminal.el_capitan_task_id), (task) => task.status === 'failed');
    assert.equal(engine.attempt_count, attempts);
  }
});

test('real lease expiry replaces an interrupted attempt and recovers a committed result after lost acknowledgement', {
  timeout: 115_000,
}, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const parsed = fixture_schema.safeParse(JSON.parse(raw));
  assert.ok(parsed.success, 'Invalid real El Capitan fixture mapping');
  const [alpha_config, beta_config] = parsed.data;
  assert.ok(alpha_config && beta_config);
  const { database, env, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Lease replacement');
  const beta = await provision('customer', 'Lost acknowledgement');
  const mapping_service = createMappingService(database, env);
  await mapping_service.importMappings([
    { ...alpha_config, tenant_id: alpha.tenant_id, concurrency_per_subscription: 1 },
    { ...beta_config, tenant_id: beta.tenant_id, concurrency_per_subscription: 1 },
  ], new AbortController().signal);
  const stored = await mapping_service.loadMappings();
  const alpha_mapping = stored.find((entry) => entry.tenant_id === alpha.tenant_id)?.mapping;
  const beta_mapping = stored.find((entry) => entry.tenant_id === beta.tenant_id)?.mapping;
  assert.ok(alpha_mapping && beta_mapping);

  const entered = createGate();
  const committed = createGate();
  const release_runtime = createGate();
  const release_ack = createGate();
  const abandoned = new AbortController();
  const replacement = new AbortController();
  const runtime = new RuntimeFixture(async (_execution, _call, input) => {
    if (input.input === 'lease-loss') {
      entered.resolve();
      await release_runtime.promise;
    }
  });
  const repositories = new RunDependencies(database, new ControlPlaneDependencies(database));
  const execution = new RunExecutor(
    repositories.run_attempt_service,
    runtime.registry,
  );
  const alpha_client = ElCapitanClientFactory.create(alpha_config.credentials);
  const beta_client = ElCapitanClientFactory.create(beta_config.credentials);
  const alpha_worker_id = `test-${randomUUID()}`;
  const beta_worker_id = `test-${randomUUID()}`;
  const retireWorker = () => assert.fail('Unexpected retirement');
  const no_drain_limit = new AbortController().signal;
  const [alpha_subscription] = MappingSubscriptions.list(alpha_mapping);
  const [beta_subscription] = MappingSubscriptions.list(beta_mapping);
  assert.ok(alpha_subscription && beta_subscription);
  const first_handler = new AgentRunTaskHandler(
    alpha_mapping, alpha_subscription, alpha_worker_id, mapping_service, alpha_client.tasks, repositories.run_service, execution,
    no_drain_limit, retireWorker,
  );
  const commit_handler = new AgentRunTaskHandler(
    beta_mapping, beta_subscription, beta_worker_id, mapping_service, beta_client.tasks, repositories.run_service, execution,
    no_drain_limit, retireWorker,
  );
  const first_worker = ElCapitanWorker.create({
    ...alpha_config.credentials,
    worker_id: alpha_worker_id,
    broker_url: alpha_mapping.broker_url,
    shutdown_drain_ms: 30,
    handlers: [first_handler],
  });
  const commit_worker = ElCapitanWorker.create({
    ...beta_config.credentials,
    worker_id: beta_worker_id,
    broker_url: beta_mapping.broker_url,
    shutdown_drain_ms: 30,
    handlers: [{
      definition: commit_handler.definition,
      expected_content_hash: commit_handler.expected_content_hash,
      async execute(task, signal) {
        const outcome = await commit_handler.execute(task, signal);
        committed.resolve();
        await release_ack.promise;
        return outcome;
      },
    }],
  });
  const worker_runs = Promise.all([first_worker.run(abandoned.signal), commit_worker.run(abandoned.signal)]);
  void worker_runs.catch(() => abandoned.abort());
  let replacement_runs: Promise<void> | undefined;
  context.after(async () => {
    abandoned.abort();
    replacement.abort();
    release_runtime.resolve();
    release_ack.resolve();
    await Promise.all([worker_runs, replacement_runs]);
  });

  const [lease_task, ack_task] = await Promise.all([
    alpha_client.tasks.submit({
      idempotency_key: randomUUID(), definition: AgentRunTaskDefinition.reference,
      input: { kind: 'agent', agent, input: 'lease-loss' },
    }),
    beta_client.tasks.submit({
      idempotency_key: randomUUID(), definition: AgentRunTaskDefinition.reference,
      input: { kind: 'agent', agent, input: 'lost-ack' },
    }),
  ]);
  await Promise.race([
    Promise.all([entered.promise, committed.promise]),
    delay(10_000, undefined, { signal: abandoned.signal }).then(() => { throw new Error('Worker test gate timed out'); }),
  ]);
  assert.equal((await beta_client.tasks.get(ack_task.task.id)).status, 'running');
  abandoned.abort();
  await worker_runs;
  const first_invocation = runtime.invocations.find((call) => call.request.input === 'lease-loss');
  const committed_invocation = runtime.invocations.find((call) => call.request.input === 'lost-ack');
  assert.ok(first_invocation?.context.execution_signal.aborted && committed_invocation);
  release_ack.resolve();

  const replacement_runtime = new RuntimeFixture();
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '2000', TENANT_MAPPING_REFRESH_MS });
  replacement_runs = new WorkerBootstrap(database, app_config)
    .createSupervisor(replacement_runtime.registry)
    .run(replacement.signal);
  void replacement_runs.catch(() => replacement.abort());
  const [lease_result, ack_result] = await Promise.all([
    until(() => alpha_client.tasks.get(lease_task.task.id), (task) => task.status === 'succeeded', 65_000),
    until(() => beta_client.tasks.get(ack_task.task.id), (task) => task.status === 'succeeded', 65_000),
  ]);
  release_runtime.resolve();
  assert.equal(lease_result.attempt_count, 2);
  assert.equal(ack_result.attempt_count, 2);
  assert.deepEqual(ack_result.result, { run_id: committed_invocation.context.run_id, output: 'lost-ack' });
  assert.deepEqual(lease_result.result, { run_id: first_invocation.context.run_id, output: 'lease-loss' });
  assert.deepEqual(replacement_runtime.invocations.map((call) => call.request.input), ['lease-loss']);
  const attempt_log = (await alpha_client.tasks.listAttempts(lease_task.task.id)).items;
  assert.deepEqual(attempt_log.map((attempt) => attempt.status), ['lease_expired', 'succeeded']);
  const [first, second] = attempt_log;
  assert.ok(first && second && second.fencing_token > first.fencing_token);
  const local = await request(`/v1/runs/${first_invocation.context.run_id}/attempts`, 200, { api_key: alpha.api_key });
  assert.deepEqual(local.items.map((attempt: { status: string }) => attempt.status), ['ABANDONED', 'SUCCEEDED']);
  const reused = await request(`/v1/runs/${committed_invocation.context.run_id}/attempts`, 200, { api_key: beta.api_key });
  assert.equal(reused.items.length, 1);
  assert.equal(reused.items[0].status, 'SUCCEEDED');
  const coordinator = new CoordinatorBootstrap(database, app_config).createCoordinator();
  await coordinator.poll(replacement.signal);
  const confirmed = await request(`/v1/runs/${committed_invocation.context.run_id}`, 200, { api_key: beta.api_key });
  assert.equal(confirmed.el_capitan_terminal_status, 'succeeded');
  assert.equal(confirmed.output, 'lost-ack');
});

test('engine success without a committed result fails the standalone run once', { timeout: 45_000 }, async (context) => {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const parsed = fixture_schema.safeParse(JSON.parse(raw));
  assert.ok(parsed.success, 'Invalid real El Capitan fixture mapping');
  const [config] = parsed.data;
  assert.ok(config);
  const { database, env, output, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Missing result');
  await createMappingService(database, env).importMappings(
    [{ ...config, tenant_id: alpha.tenant_id, concurrency_per_subscription: 1 }],
    new AbortController().signal,
  );
  const app_config = Config.parse(env);
  const local = new RunDependencies(database, new ControlPlaneDependencies(database));
  const client = ElCapitanClientFactory.create(config.credentials);
  const worker_id = `test-${randomUUID()}`;
  const shutdown = new AbortController();
  const worker = ElCapitanWorker.create({
    ...config.credentials,
    worker_id,
    broker_url: config.broker_url,
    shutdown_drain_ms: 1000,
    handlers: [{
      definition: AgentRunTaskDefinition.reference,
      expected_content_hash: config.content_hash,
      async execute(task, signal) {
        const input = run_task_input.parse(task.input);
        assert.equal(input.kind, 'agent');
        const { kind: _kind, ...create } = input;
        const { run } = await local.run_service.admitExternalRun(alpha.context, create, task.task_id, undefined);
        await local.run_attempt_service.admitAttempt(alpha.tenant_id, run.id, 'el_capitan', {
          el_capitan_task_id: task.task_id,
          el_capitan_attempt_id: task.attempt_id,
          fencing_token: task.fencing_token,
          worker_id,
        }, signal);
        // Report success while the local attempt is still running.
        return WorkerOutcome.success({ run_id: run.id, output: 'unrecorded' });
      },
    }],
  });
  const running = worker.run(shutdown.signal);
  void running.catch(() => shutdown.abort());
  context.after(async () => {
    shutdown.abort();
    await running;
  });

  const submitted = await client.tasks.submit({
    idempotency_key: randomUUID(), definition: AgentRunTaskDefinition.reference,
    input: { kind: 'agent', agent, input: 'unrecorded' },
  });
  const task = await until(() => client.tasks.get(submitted.task.id), (current) => current.status === 'succeeded');
  const { run_id } = z.object({ run_id: z.string() }).parse(task.result);
  const auth = { api_key: alpha.api_key };
  assert.equal((await request(`/v1/runs/${run_id}`, 200, auth)).status, 'RUNNING');
  const coordinator = new CoordinatorBootstrap(database, app_config).createCoordinator();
  await coordinator.poll(shutdown.signal);
  await coordinator.poll(shutdown.signal);
  const failed = await request(`/v1/runs/${run_id}`, 200, auth);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.error.code, 'missing_local_result');
  assert.equal(failed.el_capitan_terminal_status, 'succeeded');
  assert.equal(failed.output, null);
  const events = await local.run_repository.listEvents(alpha.tenant_id, run_id, 0n, 10);
  assert.deepEqual(events.map((event) => event.event_type), [
    'run.queued', 'attempt.started', 'attempt.abandoned', 'run.failed',
  ]);
  assert.equal(output().match(/"discrepancy":"missing_local_result"/g)?.length, 1);
});
