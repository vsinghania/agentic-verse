import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { RunExecutor } from '../../src/run/run_executor.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import type { AttemptOwner, RunRecord } from '../../src/run/run.types.js';
import type { RunAttemptServiceInterface } from '../../src/run/run_attempt_service_interface.js';
import { PermanentRuntimeError } from '../../src/runtime/runtime_error.js';
import type { RuntimeAdapter } from '../../src/runtime/runtime_interface.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import type { RuntimeResult } from '../../src/runtime/runtime.types.js';

const run_id = randomUUID();
const identity = { el_capitan_task_id: 'task', el_capitan_attempt_id: 'attempt', fencing_token: 1n, worker_id: 'worker' };
const tenant = { tenant_id: randomUUID(), kind: 'customer' as const };
const owner: AttemptOwner = {
  ...identity, tenant_id: tenant.tenant_id, run_id, local_attempt_id: randomUUID(), attempt_number: 1,
};
const run = {
  id: run_id,
  tenant_id: tenant.tenant_id,
  subject_id: null,
  session_id: null,
  entry_node_id: 'root',
  input: 'go',
  graph: { entry_node_id: 'root', nodes: [{ node_id: 'root', runtime: { kind: 'openai_agents' } }], edges: [] },
} as unknown as RunRecord;

interface Scenario {
  unregistered?: boolean;
  run?: Partial<RunRecord>;
  stored_replay?: boolean;
  execute?: (shutdown: AbortController) => RuntimeResult;
  commit?: (shutdown: AbortController) => void;
  committed_output?: string;
}

function setup(scenario: Scenario) {
  const calls: unknown[] = [];
  const shutdown = new AbortController();
  const attempts: RunAttemptServiceInterface = {
    async admitAttempt() {
      return scenario.stored_replay
        ? { kind: 'stored', output: 'stored' }
        : { kind: 'admitted', run: { ...run, ...scenario.run }, owner };
    },
    async readCommittedSessionTurns() {
      calls.push('history');
      return [];
    },
    async commitSuccess(target, result) {
      assert.equal(target, owner);
      calls.push(['success', result.output]);
      scenario.commit?.(shutdown);
    },
    async readCommittedResult(target) {
      assert.equal(target, owner);
      calls.push('read_committed');
      return scenario.committed_output === undefined ? undefined : { output: scenario.committed_output };
    },
    async commitFailure(target, error, permanent) {
      assert.equal(target, owner);
      calls.push(['failure', error.code, permanent]);
    },
    createInvocationRecorder() {
      return {
        async readInvocationHistory() { return []; },
        async recordInvocationStart() { assert.fail('Unexpected invocation'); },
        async recordInvocationOutcome() { assert.fail('Unexpected invocation'); },
        async recordStreamBatch() { assert.fail('Unexpected batch'); },
      };
    },
    async recordNativeEvent() { assert.fail('Unexpected native event'); },
  };
  const adapter: RuntimeAdapter = {
    async execute() {
      calls.push('runtime');
      return scenario.execute ? scenario.execute(shutdown) : { output: 'done', final_node_id: 'root' };
    },
  };
  const execution = new RunExecutor(attempts, new RuntimeRegistry(
    scenario.unregistered ? [] : [{ kind: 'openai_agents', adapter }],
  ));
  return {
    calls,
    shutdown,
    result: () => execution.executeRun(tenant, run_id, 'api', identity, shutdown.signal),
  };
}

test('a committed result is returned and a matching replay never reaches the runtime', async () => {
  const committed = setup({});
  assert.deepEqual(await committed.result(), { run_id, output: 'done' });
  assert.deepEqual(committed.calls, ['runtime', ['success', 'done']]);

  const replay = setup({ stored_replay: true });
  assert.deepEqual(await replay.result(), { run_id, output: 'stored' });
  assert.deepEqual(replay.calls, []);

  const unregistered = setup({ stored_replay: true, unregistered: true });
  assert.deepEqual(await unregistered.result(), { run_id, output: 'stored' });
  assert.deepEqual(unregistered.calls, []);
});

test('a failed commit replays a verified result and is never recorded as a runtime failure', async () => {
  const failure = new Error('connection lost');
  function commit() {
    throw failure;
  }
  const uncertain = setup({ commit, committed_output: 'done' });
  assert.deepEqual(await uncertain.result(), { run_id, output: 'done' });
  assert.deepEqual(uncertain.calls, ['runtime', ['success', 'done'], 'read_committed']);

  const failed = setup({ commit });
  await assert.rejects(failed.result(), (error) => error === failure);
  assert.deepEqual(failed.calls, ['runtime', ['success', 'done'], 'read_committed']);
});

test('runtime failures separate permanent, retryable, cancelled and replaced attempts', async () => {
  const permanent = new PermanentRuntimeError('unsupported_graph');
  const rejected = setup({ execute: () => { throw permanent; } });
  await assert.rejects(rejected.result(), (error) => error instanceof RunDeliveryRejected && error.cause === permanent);
  assert.deepEqual(rejected.calls, ['runtime', ['failure', 'unsupported_graph', true]]);

  const unregistered = setup({ unregistered: true, run: { session_id: randomUUID() } });
  await assert.rejects(unregistered.result(), RunDeliveryRejected);
  assert.deepEqual(unregistered.calls, [['failure', 'runtime_unavailable', true]]);

  const transient = new Error('provider unavailable');
  const retryable = setup({ execute: () => { throw transient; } });
  await assert.rejects(retryable.result(), (error) =>
    error instanceof Error && !(error instanceof RunDeliveryRejected) && error.cause === transient);
  assert.deepEqual(retryable.calls, ['runtime', ['failure', 'runtime_failed', false]]);

  const lost = new RunOwnershipLost();
  const replaced = setup({ execute: () => { throw lost; } });
  await assert.rejects(replaced.result(), (error) => error === lost);
  assert.deepEqual(replaced.calls, ['runtime']);

  const reason = new Error('lease lost');
  const cancelled = setup({
    execute: (shutdown) => {
      shutdown.abort(reason);
      throw transient;
    },
  });
  await assert.rejects(cancelled.result(), (error) => error === reason);
  assert.deepEqual(cancelled.calls, ['runtime']);

  const late = setup({
    execute: (shutdown) => {
      shutdown.abort(reason);
      return { output: 'late', final_node_id: 'root' };
    },
  });
  await assert.rejects(late.result(), (error) => error === reason);
  assert.deepEqual(late.calls, ['runtime']);
});

test('results must match the pinned graph and the session contract', async () => {
  const session = { session_id: randomUUID() };
  const cases: [Partial<RunRecord>, RuntimeResult][] = [
    [{}, { output: 'done', final_node_id: 'unknown' }],
    [{}, { output: 'done', final_node_id: 'root', runtime_context: {} }],
    [session, { output: 'done', final_node_id: 'root' }],
    [session, { output: 'done', final_node_id: 'root/child', runtime_context: {} }],
  ];
  for (const [overrides, result] of cases) {
    const { calls, result: execute } = setup({ run: overrides, execute: () => result });
    await assert.rejects(execute(), RunDeliveryRejected);
    assert.deepEqual(calls.at(-1), ['failure', 'invalid_runtime_result', true]);
  }
  const accepted = setup({
    run: session,
    execute: () => ({ output: 'done', final_node_id: 'root', runtime_context: {} }),
  });
  assert.equal((await accepted.result()).output, 'done');
  assert.deepEqual(accepted.calls, ['history', 'runtime', ['success', 'done']]);
});
