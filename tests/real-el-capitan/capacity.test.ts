import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { connect } from 'amqplib';

import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { Config } from '../../src/platform/config/config.js';
import { setupControlPlane } from '../support/control_plane.js';
import { fixture_schema, TENANT_MAPPING_REFRESH_MS, until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { createMappingService } from '../support/mappings.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const agent = {
  kind: 'inline',
  config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Capacity fixture' },
} as const;

type TestTenant = ReturnType<typeof fixture_schema.parse>[number];

async function setup(context: TestContext) {
  const raw = process.env.EL_CAPITAN_TEST_TENANTS;
  assert.ok(raw, 'Set EL_CAPITAN_TEST_TENANTS to two test tenant mappings');
  const [alpha, beta] = fixture_schema.parse(JSON.parse(raw));
  assert.ok(alpha?.session_definition && beta?.session_definition);
  const plane = await setupControlPlane(context);
  const { database, env, output } = plane;
  const app_config = Config.parse({ ...env, SHUTDOWN_TIMEOUT_MS: '4000', TENANT_MAPPING_REFRESH_MS });
  const shutdown = new AbortController();
  const gates = new Map<string, ReturnType<typeof createGate>>();
  const replicas: Promise<void>[] = [];

  /** Starts one worker process role. Its runs wait until the test releases their input. */
  async function startReplica(subscribed_worker_count: number): Promise<RuntimeFixture> {
    const fixture = new RuntimeFixture((_execution, _call, { input }) => requireGate(String(input)).promise);
    const running = new WorkerBootstrap(database, app_config).createSupervisor(fixture.registry).run(shutdown.signal);
    void running.catch(() => shutdown.abort());
    replicas.push(running);
    await until(
      async () => output().match(/worker subscriptions opened/g)?.length,
      (count) => count === subscribed_worker_count,
    );
    return fixture;
  }

  function requireGate(input: string) {
    const gate = gates.get(input);
    assert.ok(gate, input);
    return gate;
  }

  async function submit(tenant: TestTenant, input: string, session_id?: string): Promise<string> {
    gates.set(input, createGate());
    const { task } = await ElCapitanClientFactory.create(tenant.credentials).tasks.submit({
      definition: session_id ? AgentRunTaskDefinition.session_reference : AgentRunTaskDefinition.reference,
      input: session_id ? { kind: 'session', session_id, input } : { kind: 'agent', agent, input },
      idempotency_key: randomUUID(),
    });
    return task.id;
  }

  async function stop(): Promise<void> {
    for (const gate of gates.values()) {
      gate.resolve();
    }
    shutdown.abort();
    await Promise.all(replicas);
  }

  return { ...plane, alpha, beta, startReplica, submit, release: (input: string) => requireGate(input).resolve(), stop };
}

/** Reads how many notifications the broker still holds because no consumer has room for them. */
async function openQueues(context: TestContext, tenant: TestTenant) {
  const connection = await connect(tenant.broker_url);
  context.after(() => connection.close());
  const channel = await connection.createChannel();
  return {
    async waitForReady(definition_version_id: string, expected: number): Promise<void> {
      const queue = `workflow.v1.ready.${tenant.el_capitan_tenant_id}.${definition_version_id}`;
      await until(async () => (await channel.checkQueue(queue)).messageCount, (count) => count === expected, 10_000);
    },
  };
}

function readInputs(fixture: RuntimeFixture, prefix = ''): string[] {
  return fixture.invocations.map(({ request }) => String(request.input)).filter((input) => input.startsWith(prefix));
}

test('a full replica leaves queued work in the broker for the replica that has room', { timeout: 60_000 }, async (context) => {
  const { database, env, provision, alpha, startReplica, submit, release, stop } = await setup(context);
  const { session_definition: _unused, ...standalone } = alpha;
  const tenant = await provision('customer', 'Alpha');
  await createMappingService(database, env).importMappings(
    [{ ...standalone, tenant_id: tenant.tenant_id, concurrency_per_subscription: 4 }], new AbortController().signal,
  );
  const client = ElCapitanClientFactory.create(alpha.credentials);
  const queues = await openQueues(context, alpha);

  try {
    const first = await startReplica(1);
    const second = await startReplica(2);
    const task_ids: string[] = [];
    for (let index = 1; index <= 8; index++) {
      task_ids.push(await submit(alpha, `task-${index}`));
    }
    await until(async () => first.invocations.length + second.invocations.length, (count) => count === 8);
    assert.deepEqual([first.invocations.length, second.invocations.length], [4, 4]);

    const ninth = await submit(alpha, 'ninth');
    await queues.waitForReady(alpha.definition_version_id, 1);
    const waiting = await client.tasks.get(ninth);
    assert.deepEqual([waiting.status, waiting.attempt_count], ['queued', 0]);

    // Only the first replica gets room. The second one still runs its four tasks.
    const [released] = readInputs(first);
    assert.ok(released);
    release(released);
    await until(async () => readInputs(first), (inputs) => inputs.includes('ninth'));
    await queues.waitForReady(alpha.definition_version_id, 0);
    assert.equal(second.invocations.length, 4);
    for (const input of readInputs(second)) {
      const task = await client.tasks.get(task_ids[Number(input.slice('task-'.length)) - 1] ?? '');
      assert.equal(task.status, 'running');
    }

    for (const input of [...readInputs(first), ...readInputs(second)]) {
      release(input);
    }
    const worker_ids = new Map<string, string>();
    for (const task_id of [...task_ids, ninth]) {
      const task = await until(() => client.tasks.get(task_id), (current) => current.status === 'succeeded');
      assert.deepEqual([task.attempt_count, task.failure_count], [1, 0]);
      const [attempt, ...others] = (await client.tasks.listAttempts(task_id)).items;
      assert.ok(attempt);
      assert.deepEqual(others, []);
      const { output } = task.result as { output: string };
      worker_ids.set(output, attempt.worker_id);
    }
    // Each replica is one worker, and nothing ran twice.
    const first_ids = new Set(readInputs(first).map((input) => worker_ids.get(input)));
    const second_ids = new Set(readInputs(second).map((input) => worker_ids.get(input)));
    assert.deepEqual([first_ids.size, second_ids.size, new Set([...first_ids, ...second_ids]).size], [1, 1, 2]);
    assert.deepEqual([first.invocations.length, second.invocations.length], [5, 4]);
  } finally {
    await stop();
  }
});

test('each definition and each tenant runs up to its own limit without borrowing', { timeout: 60_000 }, async (context) => {
  const { database, env, provision, request, alpha, beta, startReplica, submit, release, stop } = await setup(context);
  assert.ok(alpha.session_definition);
  const { session_definition: _unused, ...beta_standalone } = beta;
  const alpha_tenant = await provision('customer', 'Alpha');
  const beta_tenant = await provision('customer', 'Beta');
  await createMappingService(database, env).importMappings([
    { ...alpha, tenant_id: alpha_tenant.tenant_id, concurrency_per_subscription: 4 },
    { ...beta_standalone, tenant_id: beta_tenant.tenant_id, concurrency_per_subscription: 2 },
  ], new AbortController().signal);
  const alpha_client = ElCapitanClientFactory.create(alpha.credentials);
  const beta_client = ElCapitanClientFactory.create(beta.credentials);
  const alpha_queues = await openQueues(context, alpha);
  const beta_queues = await openQueues(context, beta);

  try {
    const replica = await startReplica(2);
    const alpha_ids: string[] = [];
    const beta_ids: string[] = [];
    for (let index = 1; index <= 5; index++) {
      alpha_ids.push(await submit(alpha, `standalone-${index}`));
      // Every turn has its own session, so session order never holds one back.
      const session = await request('/v1/sessions', 201, { api_key: alpha_tenant.api_key, body: { agent } });
      alpha_ids.push(await submit(alpha, `session-${index}`, session.id));
    }
    for (let index = 1; index <= 3; index++) {
      beta_ids.push(await submit(beta, `beta-${index}`));
    }

    await until(async () => replica.invocations.length, (count) => count === 10);
    await alpha_queues.waitForReady(alpha.definition_version_id, 1);
    await alpha_queues.waitForReady(alpha.session_definition.definition_version_id, 1);
    await beta_queues.waitForReady(beta.definition_version_id, 1);
    const countRunning = () => ['standalone-', 'session-', 'beta-'].map((prefix) => readInputs(replica, prefix).length);
    assert.deepEqual(countRunning(), [4, 4, 2]);

    // A free session slot serves only the next session turn.
    const [released] = readInputs(replica, 'session-');
    assert.ok(released);
    release(released);
    await alpha_queues.waitForReady(alpha.session_definition.definition_version_id, 0);
    await until(async () => readInputs(replica, 'session-').length, (count) => count === 5);
    await alpha_queues.waitForReady(alpha.definition_version_id, 1);
    await beta_queues.waitForReady(beta.definition_version_id, 1);
    assert.deepEqual(countRunning(), [4, 5, 2]);

    for (const prefix of ['standalone-', 'session-', 'beta-']) {
      for (let index = 1; index <= (prefix === 'beta-' ? 3 : 5); index++) {
        release(`${prefix}${index}`);
      }
    }
    for (const [client, task_ids] of [[alpha_client, alpha_ids], [beta_client, beta_ids]] as const) {
      for (const task_id of task_ids) {
        const task = await until(() => client.tasks.get(task_id), (current) => current.status === 'succeeded');
        assert.deepEqual([task.attempt_count, task.failure_count, task.suspension_count], [1, 0, 0]);
      }
    }
    assert.deepEqual(countRunning(), [5, 5, 3]);
  } finally {
    await stop();
  }
});
