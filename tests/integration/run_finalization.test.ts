import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { eq, sql } from 'drizzle-orm';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { Id } from '../../src/lib/id.js';
import { raw_run_events, run_attempts, runs } from '../../src/run/repositories/run.schema.js';
import type { AttemptOwner, RunError } from '../../src/run/run.types.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import { setupControlPlane } from '../support/control_plane.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const agent = {
  kind: 'inline' as const,
  config: {
    runtime: { kind: 'openai_agents' as const, model: 'fixture' },
    instructions: 'Pinned',
    tools: [],
    instruction_policy_ids: [],
    edges: [],
    limits: {},
  },
};
const failure: RunError = { code: 'runtime_failed', message: 'The runtime attempt failed' };
const identity = (task_id: string, fencing_token = 1n) => ({
  el_capitan_task_id: task_id,
  el_capitan_attempt_id: randomUUID(),
  worker_id: randomUUID(),
  fencing_token,
});

async function setup(context: TestContext) {
  const plane = await setupControlPlane(context);
  const { database, provision } = plane;
  const alpha = await provision('customer', 'Alpha');
  const signal = AbortSignal.timeout(20_000);
  const a = new RunDependencies(database, new ControlPlaneDependencies(database));
  const b = new RunDependencies(database, new ControlPlaneDependencies(database));

  async function register(input = 'input', tenant = alpha) {
    const task = randomUUID();
    const { run } = await a.run_service.admitExternalRun(tenant.context, { agent, input }, task, undefined);
    return { id: run.id, task };
  }

  async function admit(run: { id: string; task: string }, fence = 1n, tenant = alpha): Promise<AttemptOwner> {
    const admitted = await a.run_attempt_service.admitAttempt(
      tenant.tenant_id, run.id, 'el_capitan', identity(run.task, fence), signal,
    );
    assert.equal(admitted.kind, 'admitted');
    return admitted.owner;
  }

  async function snapshot(id: string) {
    const bound = (await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 50)).find((row) => row.id === id);
    assert.ok(bound);
    return bound;
  }

  // One completed tool call, with its agent and a model call still in flight.
  async function startInvocations(owner: AttemptOwner) {
    const recorder = a.run_attempt_service.createInvocationRecorder(owner, signal);
    const agent_id = Id.generate();
    const tool_id = Id.generate();
    const model_id = Id.generate();
    await recorder.recordInvocationStart(agent_id, {
      kind: 'agent',
      node_id: 'root',
      parent_id: null,
      agent_id: null,
      agent_version_id: null,
      origin_tool_id: null,
      input: 'input',
    });
    await recorder.recordInvocationStart(tool_id, {
      kind: 'tool',
      name: 'lookup',
      node_id: 'root',
      parent_id: agent_id,
      input: {},
      tool_id: null,
      server_id: null,
      call_id: 'call',
      retry_safety: 'unknown',
      operation_id: null,
      retry_of: null,
      binding_hash: null,
    });
    await recorder.recordInvocationOutcome('tool', tool_id, { status: 'COMPLETED', output: 'found' });
    await recorder.recordInvocationStart(model_id, { kind: 'model', node_id: 'root', parent_id: agent_id, model: 'fixture', input: {} });
    return { recorder, model_id };
  }

  async function readInvocations(id: string) {
    const page = { limit: 10 };
    const rows = [];
    for (const kind of ['agent', 'tool', 'model'] as const) {
      rows.push(...await a.run_service.listInvocations(alpha.context, id, kind, page).then((result) => result.items));
    }
    return rows;
  }

  async function readStatuses(id: string) {
    return Object.fromEntries((await readInvocations(id)).map((row) => [row.kind, row.status]));
  }

  async function readEvents(id: string) {
    return (await a.run_repository.listEvents(alpha.tenant_id, id, 0n, 100)).map((event) => event.event_type);
  }

  async function readState(id: string) {
    const [run] = await database.db.select().from(runs).where(eq(runs.id, id));
    const attempts = await database.db.select().from(run_attempts).where(eq(run_attempts.run_id, id))
      .orderBy(run_attempts.attempt_number);
    return { run, attempts, invocations: await readInvocations(id), events: await readEvents(id) };
  }

  async function rejectingEvent(event_type: string, operation: () => Promise<unknown>) {
    await database.db.execute(sql.raw(
      `ALTER TABLE run_events ADD CONSTRAINT reject_event CHECK (event_type <> '${event_type}') NOT VALID`,
    ));
    try {
      await assert.rejects(operation());
    } finally {
      await database.db.execute(sql`ALTER TABLE run_events DROP CONSTRAINT reject_event`);
    }
  }

  return {
    ...plane, alpha, a, b, signal, register, admit, snapshot, startInvocations, readInvocations, readStatuses,
    readEvents, readState, rejectingEvent,
  };
}

test('engine success without a local result fails queued and retrying standalone runs once', async (context) => {
  const { a, b, alpha, signal, register, snapshot, readEvents, admit } = await setup(context);
  const queued = await register();
  const bound = await snapshot(queued.id);
  const outcomes = await Promise.all([a.run_dispatch_service.reconcile(bound, 'succeeded'), b.run_dispatch_service.reconcile(bound, 'succeeded')]);
  assert.deepEqual(outcomes.filter(Boolean), ['missing_local_result']);
  assert.equal(await a.run_dispatch_service.reconcile(bound, 'succeeded'), undefined);
  const failed = await a.run_service.getRun(alpha.context, queued.id);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.session_id, null);
  assert.equal(failed.error?.code, 'missing_local_result');
  assert.equal(failed.el_capitan_terminal_status, 'succeeded');
  assert.equal(failed.output, null);
  assert.equal(failed.final_node_id, null);
  assert.deepEqual(await readEvents(queued.id), ['run.queued', 'run.failed']);

  const retrying = await register('exhaust');
  const execution = new RunExecutor(a.run_attempt_service, new RuntimeFixture().registry);
  const before_attempt = await snapshot(retrying.id);
  await assert.rejects(execution.executeRun(alpha.context, retrying.id, 'el_capitan', identity(retrying.task), signal));
  assert.equal(await a.run_dispatch_service.reconcile(before_attempt, 'succeeded'), undefined);
  const between_attempts = await snapshot(retrying.id);
  assert.equal(between_attempts.status, 'RETRYING');
  assert.equal(await a.run_dispatch_service.reconcile(between_attempts, 'succeeded'), 'missing_local_result');
  assert.deepEqual(await readEvents(retrying.id), ['run.queued', 'attempt.started', 'attempt.failed', 'run.failed']);
  const [attempt] = await a.run_attempt_repository.listAttempts(alpha.tenant_id, retrying.id, { limit: 5 });
  assert.equal(attempt?.status, 'FAILED');
  assert.equal(attempt?.error?.code, 'runtime_failed');

  const replaced = await register('exhaust');
  await assert.rejects(execution.executeRun(alpha.context, replaced.id, 'el_capitan', identity(replaced.task), signal));
  const stale = await snapshot(replaced.id);
  await admit(replaced, 2n);
  assert.equal(await a.run_dispatch_service.reconcile(stale, 'succeeded'), undefined);
  const current = await a.run_service.getRun(alpha.context, replaced.id);
  assert.equal(current.status, 'RUNNING');
  assert.equal(current.el_capitan_terminal_status, null);
  assert.deepEqual((await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 50)).map((row) => row.id), [replaced.id]);
});

test('engine success without a local result abandons the running attempt atomically and rejects its late writes', async (context) => {
  const {
    a, b, alpha, signal, register, admit, snapshot, startInvocations, readInvocations, readStatuses, readEvents,
    readState, rejectingEvent,
  } = await setup(context);
  const run = await register();
  const owner = await admit(run);
  const { recorder, model_id } = await startInvocations(owner);
  const bound = await snapshot(run.id);
  const before = await readState(run.id);
  for (const event_type of ['model.unknown', 'attempt.abandoned', 'run.failed']) {
    await rejectingEvent(event_type, () => a.run_dispatch_service.reconcile(bound, 'succeeded'));
    assert.deepEqual(await readState(run.id), before, event_type);
  }

  const outcomes = await Promise.all([a.run_dispatch_service.reconcile(bound, 'succeeded'), b.run_dispatch_service.reconcile(bound, 'succeeded')]);
  assert.deepEqual(outcomes.filter(Boolean), ['missing_local_result']);
  assert.deepEqual((await readEvents(run.id)).slice(before.events.length), [
    'agent.unknown', 'model.unknown', 'attempt.abandoned', 'run.failed',
  ]);
  assert.deepEqual(await readStatuses(run.id), { agent: 'UNKNOWN', tool: 'COMPLETED', model: 'UNKNOWN' });
  const findTool = (rows: Awaited<ReturnType<typeof readInvocations>>) => rows.find((row) => row.kind === 'tool');
  assert.deepEqual(findTool(await readInvocations(run.id)), findTool(before.invocations));
  assert.equal((await a.run_attempt_repository.listAttempts(alpha.tenant_id, run.id, { limit: 5 }))[0]?.status, 'ABANDONED');

  const terminal = await readState(run.id);
  const result = { output: 'late', final_node_id: 'root' };
  await assert.rejects(recorder.recordInvocationOutcome('model', model_id, { status: 'COMPLETED', output: 'late' }), RunOwnershipLost);
  await assert.rejects(a.run_attempt_service.commitSuccess(owner, result, signal), RunOwnershipLost);
  await assert.rejects(a.run_attempt_service.commitFailure(owner, failure, false, signal), RunOwnershipLost);
  await assert.rejects(
    a.run_attempt_service.admitAttempt(alpha.tenant_id, run.id, 'el_capitan', identity(run.task, 2n), signal),
    RunDeliveryRejected,
  );
  assert.deepEqual(await readState(run.id), terminal);
  assert.equal(terminal.run?.status, 'FAILED');
  assert.equal(terminal.run?.output, null);
  assert.deepEqual(await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 5), []);
});

test('every attempt outcome shares one finalization policy and rolls back as a whole', async (context) => {
  const {
    a, signal, register, admit, startInvocations, readStatuses, readEvents, readState, rejectingEvent,
  } = await setup(context);
  const unknown = { agent: 'UNKNOWN', tool: 'COMPLETED', model: 'UNKNOWN' };

  const failed = await register();
  const failed_owner = await admit(failed);
  await startInvocations(failed_owner);
  const running = await readState(failed.id);
  for (const event_type of ['agent.unknown', 'attempt.failed']) {
    await rejectingEvent(event_type, () => a.run_attempt_service.commitFailure(failed_owner, failure, false, signal));
    assert.deepEqual(await readState(failed.id), running, event_type);
  }
  await a.run_attempt_service.commitFailure(failed_owner, failure, false, signal);
  assert.deepEqual(await readStatuses(failed.id), unknown);
  assert.deepEqual((await readEvents(failed.id)).slice(running.events.length), [
    'agent.unknown', 'model.unknown', 'attempt.failed',
  ]);

  const superseded = await register();
  await startInvocations(await admit(superseded));
  const first = await readState(superseded.id);
  await rejectingEvent('attempt.abandoned', () => admit(superseded, 2n));
  assert.deepEqual(await readState(superseded.id), first);
  await admit(superseded, 2n);
  assert.deepEqual(await readStatuses(superseded.id), unknown);
  assert.deepEqual((await readEvents(superseded.id)).slice(first.events.length), [
    'agent.unknown', 'model.unknown', 'attempt.abandoned', 'attempt.started',
  ]);

  const succeeded = await register();
  const owner = await admit(succeeded);
  await startInvocations(owner);
  const pending = await readState(succeeded.id);
  const result = { output: 'answer', final_node_id: 'root', streamed: true, usage: { total_tokens: 2 } };
  await rejectingEvent('attempt.succeeded', () => a.run_attempt_service.commitSuccess(owner, result, signal));
  assert.deepEqual(await readState(succeeded.id), pending);
  await a.run_attempt_service.commitSuccess(owner, result, signal);
  const committed = await readState(succeeded.id);
  assert.deepEqual(committed.invocations, pending.invocations);
  assert.deepEqual(committed.events.slice(pending.events.length), ['text.final', 'attempt.succeeded', 'run.succeeded']);
  assert.equal(committed.attempts[0]?.status, 'SUCCEEDED');
  assert.deepEqual(committed.attempts[0]?.usage, { total_tokens: 2 });
});

test('single and batched raw events share one limit per attempt and fail without advancing the sequence', async (context) => {
  const { a, database, alpha, provision, signal, register, admit, readEvents } = await setup(context);
  const run = await register();
  const owner = await admit(run);
  const recorder = a.run_attempt_service.createInvocationRecorder(owner, signal);
  let observed = 0;

  function observe(count: number) {
    return Array.from({ length: count }, () => ({ event_type: 'fixture.batch', payload: { index: ++observed } }));
  }

  function flush(count: number, text = '') {
    return recorder.recordStreamBatch({ runtime: 'openai_agents', model_id: randomUUID(), events: observe(count), text });
  }

  function record(target = owner) {
    const event = { runtime: 'codex' as const, event_type: 'fixture.single', payload: { index: ++observed } };
    return a.run_attempt_service.recordNativeEvent(target, event, signal);
  }

  async function read(attempt_id = owner.local_attempt_id) {
    const rows = await database.db.select().from(raw_run_events).where(eq(raw_run_events.attempt_id, attempt_id))
      .orderBy(raw_run_events.sequence);
    const [attempt] = await database.db.select({ next: run_attempts.next_raw_event_sequence }).from(run_attempts)
      .where(eq(run_attempts.id, attempt_id));
    return { rows, next: attempt?.next };
  }

  await record();
  await flush(100);
  await record();
  await flush(0);
  assert.equal((await read()).next, 103n);
  const oversized = [...observe(2), { event_type: 'fixture.oversized', payload: 'x'.repeat(9000) }];
  await assert.rejects(recorder.recordStreamBatch({ runtime: 'openai_agents', model_id: randomUUID(), events: oversized, text: 'x' }));
  assert.equal((await read()).next, 103n);
  assert.equal((await read()).rows.length, 102);
  observed -= 2;

  await flush(150);
  await flush(10, 'crossing');
  await flush(10, 'saturated');
  await record();
  const full = await read();
  assert.equal(full.next, 257n);
  assert.deepEqual(full.rows.map((row) => row.sequence), Array.from({ length: 256 }, (_, index) => BigInt(index + 1)));
  assert.deepEqual(full.rows.map((row) => row.payload), Array.from({ length: 256 }, (_, index) => ({ index: index + 1 })));
  assert.deepEqual(full.rows.filter((row) => row.runtime === 'codex').map((row) => row.sequence), [1n, 102n]);
  assert.equal((await readEvents(run.id)).filter((type) => type === 'text.delta').length, 2);

  const replacement = await admit(run, 2n);
  await assert.rejects(flush(1), RunOwnershipLost);
  await assert.rejects(record(), RunOwnershipLost);
  assert.deepEqual(await read(), full);
  await record(replacement);
  assert.equal((await read(replacement.local_attempt_id)).rows.length, 1);

  const beta = await provision('customer', 'Beta');
  const other = await admit(await register('input', beta), 1n, beta);
  await record(other);
  const [isolated] = (await read(other.local_attempt_id)).rows;
  assert.equal(isolated?.tenant_id, beta.tenant_id);
  assert.equal(isolated?.sequence, 1n);
  await assert.rejects(record({ ...other, tenant_id: alpha.tenant_id }), RunOwnershipLost);

  // Batches had no cumulative limit before this contract, so an attempt can already be past it.
  await database.db.update(run_attempts).set({ next_raw_event_sequence: 400n })
    .where(eq(run_attempts.id, other.local_attempt_id));
  await record(other);
  const historical = await read(other.local_attempt_id);
  assert.equal(historical.next, 400n);
  assert.equal(historical.rows.length, 1);
});
