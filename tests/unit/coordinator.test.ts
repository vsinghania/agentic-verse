import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { Coordinator } from '../../src/coordinator/coordinator.js';
import type { TaskGateway, TaskObservation } from '../../src/coordinator/task_gateway_interface.js';
import { Logging } from '../../src/platform/logging/logger.js';
import type { BoundRun, DispatchReservation } from '../../src/run/run.types.js';
import type { RunDispatchInterface } from '../../src/run/run_dispatch_interface.js';

const tenant_id = randomUUID();
const run_id = randomUUID();
const wait = { suspension_id: 'suspension', session_id: randomUUID() };
const reservation: DispatchReservation = {
  id: randomUUID(),
  tenant_id,
  run_id,
  reservation_id: randomUUID(),
  prepared_count: 0,
  policy: { max_attempts: 3, max_suspensions: 0, attempt_timeout_ms: 1000, retry_base_ms: 250, retry_cap_ms: 2000 },
};
const bound: BoundRun = {
  id: run_id,
  tenant_id,
  source: 'el_capitan',
  session_id: wait.session_id,
  el_capitan_task_id: 'task',
  status: 'QUEUED',
  active_attempt_id: null,
};

interface Scenario {
  abort_after?: string;
  observation?: TaskObservation;
  slot_available?: boolean;
  reserved?: boolean;
  tenant_kind?: 'customer' | 'platform';
}

async function poll(scenario: Scenario): Promise<string[]> {
  Logging.configure('silent');
  const shutdown = new AbortController();
  const calls: string[] = [];

  function record<Result>(name: string, result: Result): Result {
    calls.push(name);
    if (scenario.abort_after === name) {
      shutdown.abort();
    }
    return result;
  }

  const dispatch: RunDispatchInterface = {
    async admitApiBatch() { return record('admit', undefined); },
    async reserve() { return record('reserve', scenario.reserved === false ? undefined : reservation); },
    async prepare() { return record('prepare', true); },
    async finish() { return record('finish', undefined); },
    async scanBoundRuns() { return record('scan', scenario.observation ? [bound] : []); },
    async findUnmappedPending() { return undefined; },
    async reserveWaitingRun() { return record('reserve_slot', scenario.slot_available ?? true); },
    async reconcile() { return record('reconcile', undefined); },
  };
  const gateway: TaskGateway = {
    async submitRun() { return record('submit', { outcome: { kind: 'accepted' as const, task_id: 'task' } }); },
    async observeTask() { return record('observe', scenario.observation ?? 'nonterminal'); },
    async resumeAdmission(run, admission) {
      assert.deepEqual([run, admission], [bound, wait]);
      record('resume', undefined);
    },
  };
  const tenants = {
    async findActiveTenant() { return { tenant_id, kind: scenario.tenant_kind ?? 'customer' }; },
  };
  await new Coordinator(dispatch, new Map([[tenant_id, gateway]]), tenants).poll(shutdown.signal);
  return calls;
}

test('dispatch prepares durably before submission and stops between stages on shutdown', async () => {
  assert.deepEqual(await poll({}), ['admit', 'reserve', 'prepare', 'submit', 'finish', 'scan']);
  assert.deepEqual(await poll({ abort_after: 'reserve' }), ['admit', 'reserve']);
  assert.deepEqual(await poll({ abort_after: 'prepare' }), ['admit', 'reserve', 'prepare']);
  // A submission that already left still records its outcome.
  assert.deepEqual(await poll({ abort_after: 'submit' }), ['admit', 'reserve', 'prepare', 'submit', 'finish']);
  assert.deepEqual(await poll({ tenant_kind: 'platform' }), ['scan']);
});

test('reconciliation resumes a wait only with its local slot and records terminal outcomes', async () => {
  const start = ['admit', 'reserve', 'scan', 'observe'];
  const cases: [Scenario, string[]][] = [
    [{ observation: 'nonterminal' }, []],
    [{ observation: 'succeeded' }, ['reconcile']],
    [{ observation: 'task_timeout' }, ['reconcile']],
    [{ observation: wait }, ['reserve_slot', 'resume']],
    [{ observation: wait, slot_available: false }, ['reserve_slot']],
    [{ observation: wait, abort_after: 'reserve_slot' }, ['reserve_slot']],
    [{ observation: wait, abort_after: 'observe' }, []],
    [{ observation: 'failed', abort_after: 'observe' }, []],
  ];
  for (const [scenario, expected] of cases) {
    assert.deepEqual(await poll({ reserved: false, ...scenario }), [...start, ...expected]);
  }
});
