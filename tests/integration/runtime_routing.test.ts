import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { Config } from '../../src/platform/config/config.js';
import { RunDeliveryRejected } from '../../src/run/run_execution_error.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { OpenAiRuntime } from '../../src/runtime/adapters/openai_runtime.js';
import { PermanentRuntimeError } from '../../src/runtime/runtime_error.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createGate } from '../support/gate.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const openai = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'First' };
const codex = { runtime: { kind: 'codex', model: 'fixture' }, instructions: 'Second' };

async function setup(context: TestContext) {
  const { database, env, provision, request } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Alpha');
  const auth = { api_key: tenant.api_key };
  const attempts = new RunDependencies(database, new ControlPlaneDependencies(database)).run_attempt_service;

  async function submit(agent: object, input: string): Promise<string> {
    const run = await request('/v1/runs', 202, {
      ...auth, headers: { 'Idempotency-Key': randomUUID() }, body: { agent, input },
    });
    return run.id;
  }
  let fencing_token = 0n;
  function execute(registry: RuntimeRegistry, run_id: string, signal = AbortSignal.timeout(10_000)) {
    return new RunExecutor(attempts, registry).executeRun(tenant.context, run_id, 'api', {
      el_capitan_task_id: `task-${run_id}`,
      el_capitan_attempt_id: randomUUID(),
      worker_id: 'routing-worker',
      // Every redelivery carries a higher fence, as El Capitan guarantees.
      fencing_token: ++fencing_token,
    }, signal);
  }
  return { database, env, request, auth, submit, execute };
}

test('one worker routes concurrent runs by the runtime kind of their pinned version', { timeout: 25_000 }, async (context) => {
  const { request, auth, submit, execute } = await setup(context);
  const agent = await request('/v1/agents', 201, { ...auth, body: { name: 'Routed', config: openai } });
  const pinned_first = await submit({ kind: 'registered', id: agent.id, version: 1 }, 'first');
  // The latest version selects another runtime. It must not change a run that is already pinned.
  await request(`/v1/agents/${agent.id}/versions`, 201, { ...auth, body: { config: codex } });
  const pinned_second = await submit({ kind: 'registered', id: agent.id, version: 2 }, 'second');

  // Both adapters must be inside an attempt before either may finish.
  const entered = { openai: createGate(), codex: createGate() };
  const openai_runtime = new RuntimeFixture(async () => {
    entered.openai.resolve();
    await entered.codex.promise;
  });
  const codex_runtime = new RuntimeFixture(async () => {
    entered.codex.resolve();
    await entered.openai.promise;
  });
  const registry = new RuntimeRegistry([
    { kind: 'openai_agents', adapter: openai_runtime },
    { kind: 'codex', adapter: codex_runtime },
  ]);
  const shutdown = new AbortController();
  const other = new AbortController();
  const outcomes = await Promise.all([
    execute(registry, pinned_first, shutdown.signal),
    execute(registry, pinned_second, other.signal),
  ]);
  assert.deepEqual(outcomes.map((outcome) => outcome.output), ['first', 'second']);

  const [first] = openai_runtime.invocations;
  const [second] = codex_runtime.invocations;
  assert.ok(first && second);
  assert.equal(openai_runtime.invocations.length + codex_runtime.invocations.length, 2);
  assert.equal(first.context.run_id, pinned_first);
  assert.equal(second.context.run_id, pinned_second);
  assert.equal(first.request.graph.nodes[0]?.runtime.kind, 'openai_agents');
  assert.notEqual(first.context.recorder, second.context.recorder);
  assert.notEqual(first.context.attempt_id, second.context.attempt_id);
  assert.equal(first.context.execution_signal, shutdown.signal);
  assert.equal(second.context.execution_signal, other.signal);
});

test('a missing runtime fails its run permanently and keeps stored results available', { timeout: 25_000 }, async (context) => {
  const { database, env, request, auth, submit, execute } = await setup(context);
  const fixture = new RuntimeFixture();
  const completed = await submit({ kind: 'inline', config: openai }, 'done');
  assert.equal((await execute(fixture.registry, completed)).output, 'done');

  const unavailable = await submit({ kind: 'inline', config: codex }, 'codex');
  await assert.rejects(execute(fixture.registry, unavailable), (error) =>
    error instanceof RunDeliveryRejected && error.cause instanceof PermanentRuntimeError);
  const failed = await request(`/v1/runs/${unavailable}`, 200, auth);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.error.code, 'runtime_unavailable');
  assert.equal(fixture.invocations.length, 1);

  // Production composition without a provider key registers nothing, yet still replays the committed output.
  const { OPENAI_API_KEY: _omitted, ...without_key } = env as NodeJS.ProcessEnv;
  const empty = new WorkerBootstrap(database, Config.parse(without_key)).createRuntimeRegistry();
  assert.throws(() => empty.requireAdapter('openai_agents'), PermanentRuntimeError);
  assert.equal((await execute(empty, completed)).output, 'done');
  const rejected = await submit({ kind: 'inline', config: openai }, 'later');
  await assert.rejects(execute(empty, rejected), RunDeliveryRejected);
  assert.equal((await request(`/v1/runs/${rejected}`, 200, auth)).error.code, 'runtime_unavailable');

  const keyed = new WorkerBootstrap(database, Config.parse({ ...without_key, OPENAI_API_KEY: 'fixture-key' }))
    .createRuntimeRegistry();
  assert.ok(keyed.requireAdapter('openai_agents') instanceof OpenAiRuntime);
  assert.throws(() => keyed.requireAdapter('codex'), PermanentRuntimeError);
});
