import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { Coordinator } from '../../src/coordinator/coordinator.js';
import { TaskGatewayDirectory } from '../../src/coordinator/task_gateway_directory.js';
import type { TaskGateway, TaskObservation } from '../../src/coordinator/task_gateway_interface.js';
import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import { MappingUnavailableError } from '../../src/el_capitan/mapping_unavailable_error.js';
import { DatabaseUnavailableError } from '../../src/lib/app_error.js';
import { Logging } from '../../src/platform/logging/logger.js';
import type { BoundRun, DispatchReservation } from '../../src/run/run.types.js';
import type { RunDispatchInterface } from '../../src/run/run_dispatch_interface.js';
import { createMapping, MappingSource } from '../support/mappings.js';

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
  enabled?: boolean;
  disable_after?: string;
  disable_tenant_after?: string;
}

async function poll(scenario: Scenario): Promise<string[]> {
  Logging.configure('silent');
  const shutdown = new AbortController();
  const calls: string[] = [];
  const mapping = createMapping(tenant_id);
  const source = new MappingSource();
  source.set(mapping, scenario.enabled);

  function record<Result>(name: string, result: Result): Result {
    calls.push(name);
    if (scenario.abort_after === name) {
      shutdown.abort();
    }
    if (scenario.disable_after === name) {
      source.set({ ...mapping, revision: 2n }, false);
    }
    if (scenario.disable_tenant_after === name) {
      source.disabled_tenants.add(tenant_id);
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
  const directory = new TaskGatewayDirectory(source, { async createGateway() { return gateway; } }, 60_000);
  await new Coordinator(dispatch, directory).poll(shutdown.signal);
  return calls;
}

test('dispatch prepares durably before submission and stops between stages on shutdown', async () => {
  assert.deepEqual(await poll({}), ['admit', 'reserve', 'prepare', 'submit', 'finish', 'scan']);
  assert.deepEqual(await poll({ abort_after: 'reserve' }), ['admit', 'reserve']);
  assert.deepEqual(await poll({ abort_after: 'prepare' }), ['admit', 'reserve', 'prepare']);
  // A submission that already left still records its outcome.
  assert.deepEqual(await poll({ abort_after: 'submit' }), ['admit', 'reserve', 'prepare', 'submit', 'finish']);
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

test('a disabled mapping observes bound tasks but starts nothing new', async () => {
  assert.deepEqual(await poll({ enabled: false }), ['scan']);
  assert.deepEqual(await poll({ enabled: false, observation: 'failed' }), ['scan', 'observe', 'reconcile']);
  assert.deepEqual(await poll({ enabled: false, observation: wait }), ['scan', 'observe']);

  // Authority is read again right before each remote request.
  assert.deepEqual(await poll({ disable_after: 'prepare' }), ['admit', 'reserve', 'prepare', 'scan']);
  assert.deepEqual(await poll({ disable_tenant_after: 'prepare' }), ['admit', 'reserve', 'prepare', 'scan']);
  const start = ['admit', 'reserve', 'scan', 'observe'];
  const waiting = { reserved: false, observation: wait };
  assert.deepEqual(await poll({ ...waiting, disable_after: 'observe' }), start);
  assert.deepEqual(await poll({ ...waiting, disable_after: 'reserve_slot' }), [...start, 'reserve_slot']);
});

function setupDynamic(refresh_ms: number) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const source = new MappingSource();
  const calls: string[] = [];
  const created: ElCapitanMapping[] = [];
  const mapped: string[][] = [];
  const state: { gateway_error?: Error; bound: BoundRun[] } = { bound: [] };
  const dispatch: RunDispatchInterface = {
    async admitApiBatch(id) {
      calls.push(`admit ${id}`);
      return undefined;
    },
    async reserve() { return undefined; },
    async prepare() { assert.fail('Unexpected preparation'); },
    async finish() { assert.fail('Unexpected outcome'); },
    async scanBoundRuns(tenant_ids) { return state.bound.filter((run) => tenant_ids.includes(run.tenant_id)); },
    async findUnmappedPending(tenant_ids) {
      mapped.push(tenant_ids);
      return tenant_ids.length === 0 ? 'unmapped-tenant' : undefined;
    },
    async reserveWaitingRun() { assert.fail('Unexpected slot reservation'); },
    async reconcile(run, observation) {
      calls.push(`reconcile ${run.tenant_id} ${String(observation)}`);
      return undefined;
    },
  };
  const directory = new TaskGatewayDirectory(source, {
    async createGateway(mapping) {
      created.push(mapping);
      if (state.gateway_error) {
        throw state.gateway_error;
      }
      return {
        async submitRun() { assert.fail('Unexpected submission'); },
        async observeTask() { return 'succeeded'; },
      };
    },
  }, refresh_ms);
  const coordinator = new Coordinator(dispatch, directory);
  const signal = new AbortController().signal;

  async function pollCalls(count = 1): Promise<string[]> {
    calls.length = 0;
    for (let index = 0; index < count; index++) {
      await coordinator.poll(signal);
    }
    return Array.from(calls);
  }

  return { source, created, mapped, state, pollCalls, output: () => lines.join('') };
}

test('membership changes keep dispatch fair and reuse unchanged gateways', async () => {
  // Every poll refreshes, so each change is visible to the next one.
  const { source, created, mapped, pollCalls, output } = setupDynamic(0);
  assert.deepEqual(await pollCalls(2), []);
  assert.match(output(), /Pending runs have no El Capitan tenant mapping/);

  for (const id of ['b', 'd', 'f']) {
    source.set(createMapping(id));
  }
  assert.deepEqual(await pollCalls(4), ['admit b', 'admit d', 'admit f', 'admit b']);
  source.set(createMapping('c'));
  source.remove('mapping-b');
  assert.deepEqual(await pollCalls(3), ['admit c', 'admit d', 'admit f']);
  source.remove('mapping-f');
  source.remove('mapping-d');
  assert.deepEqual(await pollCalls(2), ['admit c', 'admit c']);
  assert.deepEqual(created.map((mapping) => mapping.tenant_id), ['b', 'd', 'f', 'c']);

  source.set({ ...createMapping('c'), revision: 2n });
  await pollCalls(2);
  assert.equal(created.length, 5);
  assert.equal(created.at(-1)?.revision, 2n);

  // A disabled mapping still counts as mapped, so it is never reported as missing.
  source.set({ ...createMapping('c'), revision: 3n }, false);
  assert.deepEqual(await pollCalls(), []);
  assert.deepEqual(mapped.at(-1), ['c']);

  // It also never takes a turn from the tenants that can dispatch.
  source.set(createMapping('e'));
  assert.deepEqual(await pollCalls(3), ['admit e', 'admit e', 'admit e']);
});

test('an unreadable, unverified or unknown mapping defers its runs without an outcome', async () => {
  const { source, created, state, pollCalls, output } = setupDynamic(0);
  const mapping = createMapping(tenant_id);
  state.bound = [bound];
  source.setUnreadable(mapping);
  assert.deepEqual(await pollCalls(2), []);
  assert.equal(output().match(/Tenant mapping could not be read/g)?.length, 1);

  state.gateway_error = new MappingUnavailableError('engine_unavailable');
  source.set({ ...mapping, revision: 2n });
  assert.deepEqual(await pollCalls(), []);
  assert.match(output(), /Tenant mapping could not be verified/);
  assert.doesNotMatch(output(), /private-|amqp:/);
  delete state.gateway_error;
  assert.deepEqual(await pollCalls(), [`admit ${tenant_id}`, `reconcile ${tenant_id} succeeded`]);

  source.before_load = () => { throw new DatabaseUnavailableError('Tenant mappings could not be read'); };
  await assert.rejects(pollCalls(), DatabaseUnavailableError);
  source.before_load = () => undefined;
  assert.deepEqual(await pollCalls(), [`admit ${tenant_id}`, `reconcile ${tenant_id} succeeded`]);
  // Gateways are verified again after the mapping set was unknown.
  assert.ok(created.length >= 3);
});

test('polls between refreshes use the same mapping snapshot', async () => {
  const { source, created, pollCalls } = setupDynamic(60_000);
  source.set(createMapping('a'));
  await pollCalls(5);
  assert.equal(source.load_count, 1);
  assert.equal(created.length, 1);
  source.set(createMapping('b'));
  assert.deepEqual(await pollCalls(2), ['admit a', 'admit a']);
});
