import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PinnedGraph } from '../../src/agent/agent.types.js';
import { RuntimeExecutionControl } from '../../src/runtime/runtime_execution_control.js';
import { ExecutionBudget, LocalLimitExceeded } from '../../src/runtime/execution_budget.js';
import { PermanentRuntimeError } from '../../src/runtime/runtime_error.js';
import { createGate } from '../support/gate.js';

function setup() {
  const execution = new AbortController();
  const graph = {
    nodes: [
      { node_id: 'root', limits: { max_tool_invocations: 1 } },
      { node_id: 'root/child', limits: {} },
    ],
  } as unknown as PinnedGraph;
  const budget = new ExecutionBudget(graph, []);
  return { execution, budget, control: new RuntimeExecutionControl(budget, execution.signal) };
}

test('the first fatal failure stops the attempt and later failures never replace it', async () => {
  const { control } = setup();
  const first = new Error('first');
  control.requireRunning();
  await assert.rejects(control.trackToolOperation(async () => { throw first; }), (error) => error === first);
  control.recordModelFailure('root-agent', new Error('second'));
  assert.throws(() => control.requireRunning(), (error) => error === first);
});

test('a delegate limit becomes parent output and leaves the attempt running', async () => {
  const { control } = setup();
  control.recordModelFailure('child-agent', new LocalLimitExceeded());
  assert.equal(control.hasReachedLimit('child-agent'), true);
  assert.equal(control.hasReachedLimit('root-agent'), false);
  assert.deepEqual(await control.trackToolOperation(async () => { throw new LocalLimitExceeded(); }), {
    error: 'delegation_limit_exceeded',
  });
  control.requireRunning();
});

test('an exhausted root budget and cancellation both stop the attempt', () => {
  const { control, budget, execution } = setup();
  budget.reserve('root/child', 'tool');
  assert.throws(() => budget.reserve('root/child', 'tool'), PermanentRuntimeError);
  assert.throws(() => control.requireRunning(), { code: 'runtime_limit_exceeded' });
  const reason = new Error('lease lost');
  execution.abort(reason);
  assert.throws(() => control.requireRunning(), (error) => error === reason);
});

test('drain waits for running operations and the ones they start', async () => {
  const { control } = setup();
  const release = createGate();
  const nested_release = createGate();
  let nested: Promise<unknown> | undefined;
  const failed = assert.rejects(control.trackToolOperation(async () => {
    await release.promise;
    nested = control.trackToolOperation(async () => {
      await nested_release.promise;
      return 'nested';
    });
    throw new Error('outer failed');
  }));
  let drained = false;
  const draining = control.drainActiveOperations().then(() => { drained = true; });
  release.resolve();
  await failed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  nested_release.resolve();
  await draining;
  assert.equal(await nested, 'nested');
});
