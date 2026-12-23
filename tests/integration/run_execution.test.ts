import { createGate } from '../support/gate.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { and, eq, sql } from 'drizzle-orm';
import { version as uuidVersion } from 'uuid';

import { RegistryDependencies } from '../../src/bootstrap/registry_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { RunAttemptService } from '../../src/run/run_attempt_service.js';
import { RunDispatchService } from '../../src/run/run_dispatch_service.js';
import { RunExecution } from '../../src/run/run_execution.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import type { AttemptIdentity } from '../../src/run/run.types.js';
import { dispatch_outbox, raw_run_events, run_attempts, run_events, runs } from '../../src/run/repositories/run.schema.js';
import { agents } from '../../src/agent/repositories/agent.schema.js';
import { subjects } from '../../src/subject/repositories/subject.schema.js';
import { launchApi } from '../support/api_process.js';
import { setupControlPlane } from '../support/control_plane.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Pinned instructions' };
const inline = { kind: 'inline', config };

function identity(task_id: string, fence = 9_007_199_254_740_993n): AttemptIdentity {
  return { task_id, attempt_id: randomUUID(), worker_id: 'integration-worker', fencing_token: fence };
}

test('run HTTP admission scopes authorization, normalizes replay, pins versions and rolls back partial writes', {
  timeout: 25_000,
}, async (context) => {
  const { database, env, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const platform = await provision('platform', 'Platform');
  const auth = { api_key: alpha.api_key };
  const foreign = { api_key: beta.api_key };
  const headers = { 'Idempotency-Key': 'stable-key' };
  const agent = await request('/v1/agents', 201, { ...auth, body: { name: 'Local', config } });
  const body = {
    agent: { kind: 'registered', id: agent.id },
    input: { b: [1, 2], a: null },
    subject_external_ref: ' customer-1 ',
  };

  await request('/v1/runs', 401, { body, headers });
  await request('/v1/runs', 403, { api_key: platform.api_key, body, headers });
  await request('/v1/runs', 400, { ...auth, body });
  await request('/v1/runs', 400, { ...auth, headers, body: { ...body, tenant_id: beta.tenant_id } });
  await request('/v1/runs', 400, { ...auth, headers, body: { ...body, input: 9007199254740992 } });
  const created = await request('/v1/runs', 202, { ...auth, headers, body });
  assert.equal(created.status, 'QUEUED');
  assert.equal(uuidVersion(created.id), 7);
  assert.equal(created.pinned_graph, undefined);
  assert.equal(created.request_hash, undefined);

  await request(`/v1/agents/${agent.id}/versions`, 201, { ...auth, body: { config: { ...config, instructions: 'New' } } });
  const replay = await request('/v1/runs', 200, {
    ...auth, headers, body: { ...body, subject_external_ref: 'customer-1', input: { a: null, b: [1, 2] } },
  });
  assert.equal(replay.id, created.id);
  await request('/v1/runs', 409, { ...auth, headers, body: { ...body, input: null } });
  await request(`/v1/runs/${created.id}`, 404, foreign);
  await request(`/v1/runs/${created.id}/attempts`, 404, foreign);
  const other = await request('/v1/runs', 202, { ...foreign, headers, body: { agent: inline, input: null } });
  assert.notEqual(other.id, created.id);
  assert.deepEqual((await request('/v1/runs?limit=1', 200, auth)).items.map((run: { id: string }) => run.id), [created.id]);
  const [stored] = await database.db.select().from(runs).where(eq(runs.id, created.id));
  assert.match(JSON.stringify(stored?.pinned_graph), /Pinned instructions/);
  assert.doesNotMatch(JSON.stringify(stored?.pinned_graph), /New/);
  assert.equal((await database.db.select().from(dispatch_outbox).where(eq(dispatch_outbox.run_id, created.id))).length, 1);

  const global = await request('/v1/agents', 201, { api_key: platform.api_key, body: { name: 'Global', config } });
  await database.db.execute(sql`
    CREATE FUNCTION refuse_outbox() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'outbox injection'; END; $$;
    CREATE TRIGGER refuse_outbox BEFORE INSERT ON dispatch_outbox FOR EACH ROW EXECUTE FUNCTION refuse_outbox();
  `);
  await request('/v1/runs', 500, {
    ...auth,
    headers: { 'Idempotency-Key': 'rollback' },
    body: { agent: { kind: 'registered', scope: 'global', id: global.id, version: 1 }, subject_external_ref: 'rollback', input: null },
  });
  assert.equal((await database.db.select().from(subjects).where(eq(subjects.external_ref, 'rollback'))).length, 0);
  assert.equal((await database.db.select().from(agents).where(eq(agents.source_agent_id, global.id))).length, 0);
  assert.equal((await database.db.select().from(runs).where(eq(runs.idempotency_key, 'rollback'))).length, 0);
  await database.db.execute(sql`DROP TRIGGER refuse_outbox ON dispatch_outbox`);
  const compiled = launchApi(context, { ...env, TEST_BUILT_API: 'true' });
  const port = await compiled.waitForListening();
  const response = await fetch(`http://127.0.0.1:${port}/v1/runs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${alpha.api_key}`,
      'Idempotency-Key': 'compiled-transaction',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ agent: inline, input: false }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 202);
  const compiled_id = (await response.json()).id;
  assert.equal((await database.db.select().from(dispatch_outbox).where(eq(dispatch_outbox.run_id, compiled_id))).length, 1);
  compiled.child.kill('SIGTERM');
  assert.deepEqual(await compiled.exited, { code: 0, signal: null });
});

test('worker binding, exact fences, replacement and commit-before-ack keep runs and event sequences consistent', {
  timeout: 25_000,
}, async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const auth = { api_key: alpha.api_key };
  const created = await request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': 'worker-binding' }, body: { agent: inline, input: null },
  });
  const dependencies = new RunDependencies(database, new RegistryDependencies(database));
  const attempts = new RunAttemptService(database.transactions, dependencies.runs, dependencies.attempts);
  const dispatch = new RunDispatchService(database.transactions, dependencies.runs, dependencies.attempts, dependencies.outbox);
  const first_fixture_call = createGate();
  const hold_first = createGate();
  const runtime = new RuntimeFixture(async (_context, call) => {
    if (call === 1) {
      first_fixture_call.resolve();
      await hold_first.promise;
    }
  });
  const execution = new RunExecution(attempts, runtime);
  const signal = new AbortController().signal;
  const task_id = randomUUID();
  const first_identity = identity(task_id);
  const first_dispatch = await dispatch.reserve(alpha.tenant_id);
  assert.ok(first_dispatch);
  assert.equal(await dispatch.prepare(first_dispatch), true);
  await assert.rejects(execution.executeRun(beta.context, created.id, 'api', first_identity, signal), RunDeliveryRejected);
  const first = execution.executeRun(alpha.context, created.id, 'api', first_identity, signal);
  const stale = assert.rejects(first, RunOwnershipLost);
  context.after(() => hold_first.resolve());
  await first_fixture_call.promise;
  await assert.rejects(execution.executeRun(alpha.context, created.id, 'api', first_identity, signal), RunOwnershipLost);
  const losing_task = randomUUID();
  assert.equal(await dispatch.finish(first_dispatch, { kind: 'accepted', task_id: losing_task }), 'association_conflict');
  await assert.rejects(execution.executeRun(alpha.context, created.id, 'api', identity(losing_task), signal), RunDeliveryRejected);

  const second = identity(task_id, first_identity.fencing_token + 1n);
  assert.deepEqual(await execution.executeRun(alpha.context, created.id, 'api', second, signal), {
    run_id: created.id, output: null,
  });
  const stale_context = runtime.invocations[0]?.context;
  assert.ok(stale_context);
  await assert.rejects(stale_context.recordNativeEvent({ event_type: 'fixture.stale', counters: {} }), RunOwnershipLost);
  hold_first.resolve();
  await stale;
  await assert.rejects(execution.executeRun(alpha.context, created.id, 'api', first_identity, signal), RunDeliveryRejected);
  const restarted = new RunExecution(new RunAttemptService(database.transactions, dependencies.runs, dependencies.attempts), runtime);
  assert.deepEqual(await restarted.executeRun(alpha.context, created.id, 'api', identity(task_id, second.fencing_token + 1n), signal), {
    run_id: created.id, output: null,
  });
  assert.equal(runtime.invocations.length, 2);

  const attempts_page = await request(`/v1/runs/${created.id}/attempts?limit=1`, 200, auth);
  assert.equal(attempts_page.next_cursor, 1);
  assert.equal(attempts_page.items[0].fencing_token, first_identity.fencing_token.toString());
  assert.equal(attempts_page.items[0].status, 'ABANDONED');
  const ordered = await database.db.select().from(run_events).where(eq(run_events.run_id, created.id)).orderBy(run_events.sequence);
  assert.deepEqual(ordered.map((event) => event.sequence), [1n, 2n, 3n, 4n, 5n, 6n]);
  assert.deepEqual(ordered.map((event) => event.event_type), [
    'run.queued', 'attempt.started', 'attempt.abandoned', 'attempt.started', 'attempt.succeeded', 'run.succeeded',
  ]);
  const raw = await database.db.select().from(raw_run_events).where(eq(raw_run_events.tenant_id, alpha.tenant_id));
  assert.deepEqual(raw.map((event) => event.sequence), [1n, 1n]);
  assert.equal(raw.length, 2);
  const row = await dependencies.runs.findRun(alpha.tenant_id, created.id);
  assert.equal(row?.el_capitan_task_id, task_id);
  const local_attempts = await database.db.select().from(run_attempts).where(and(
    eq(run_attempts.tenant_id, alpha.tenant_id), eq(run_attempts.run_id, created.id),
  )).orderBy(run_attempts.attempt_number);
  assert.deepEqual(local_attempts.map((attempt) => attempt.fencing_token), [first_identity.fencing_token, second.fencing_token]);
  const [snapshot] = await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 5);
  assert.ok(snapshot);
  assert.equal(await dispatch.reconcile(snapshot, 'failed'), 'terminal_divergence');
  assert.equal((await dependencies.runs.findRun(alpha.tenant_id, created.id))?.status, 'SUCCEEDED');
});

test('dispatch reservations recover safely from expiry, stale completion, ambiguous submission and terminal rejection', {
  timeout: 25_000,
}, async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const submitRun = (key: string) => request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': key }, body: { agent: inline, input: key },
  });
  const created = await submitRun('ambiguous');
  const dependencies = new RunDependencies(database, new RegistryDependencies(database));
  const dispatch_a = new RunDispatchService(database.transactions, dependencies.runs, dependencies.attempts, dependencies.outbox);
  const dispatch_b = new RunDispatchService(database.transactions, dependencies.runs, dependencies.attempts, dependencies.outbox);
  const reservations = await Promise.all([dispatch_a.reserve(alpha.tenant_id), dispatch_b.reserve(alpha.tenant_id)]);
  assert.equal(reservations.filter(Boolean).length, 1);
  const first = reservations.find(Boolean);
  assert.ok(first);
  assert.equal(await dispatch_a.prepare(first), true);
  assert.equal(await dispatch_a.finish(first, { kind: 'unconfirmed' }), undefined);

  await database.db.update(dispatch_outbox).set({ next_attempt_at: sql`now() - interval '1 second'` });
  const crashed = await dispatch_b.reserve(alpha.tenant_id);
  assert.ok(crashed);
  assert.equal(crashed.run_id, first.run_id);
  await database.db.update(dispatch_outbox).set({ reserved_until: sql`now() - interval '1 second'` });
  const redelivery = await dispatch_a.reserve(alpha.tenant_id);
  assert.ok(redelivery);
  assert.equal(redelivery.run_id, first.run_id);
  assert.equal(redelivery.attempt_count, 3);
  assert.equal(await dispatch_b.prepare(crashed), false);
  await dispatch_b.finish(crashed, { kind: 'accepted', task_id: randomUUID() });
  assert.equal((await dependencies.runs.findRun(alpha.tenant_id, created.id))?.el_capitan_task_id, null);
  const winner = randomUUID();
  await dispatch_a.finish(redelivery, { kind: 'accepted', task_id: winner });
  assert.equal((await dependencies.runs.findRun(alpha.tenant_id, created.id))?.el_capitan_task_id, winner);
  assert.equal(await dispatch_a.reserve(alpha.tenant_id), undefined);

  const rejected = await submitRun('rejected');
  const reservation = await dispatch_b.reserve(alpha.tenant_id);
  assert.ok(reservation);
  await dispatch_b.finish(reservation, { kind: 'rejected' });
  assert.equal((await dependencies.runs.findRun(alpha.tenant_id, rejected.id))?.error?.code, 'dispatch_rejected');
  assert.equal(await dispatch_a.reserve(alpha.tenant_id), undefined);
  const [outbox] = await database.db.select().from(dispatch_outbox).where(eq(dispatch_outbox.run_id, rejected.id));
  assert.equal(outbox?.status, 'PENDING');
  assert.equal(outbox?.reservation_id, null);
});

test('attempt lifecycle rolls back both the state and allocated event sequence on a failed write', {
  timeout: 25_000,
}, async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const created = await request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': 'event-failure' }, body: { agent: inline, input: 'output' },
  });
  const dependencies = new RunDependencies(database, new RegistryDependencies(database));
  const state = new RunAttemptService(database.transactions, dependencies.runs, dependencies.attempts);
  const task = identity(randomUUID());
  const signal = new AbortController().signal;
  const admitted = await state.admitAttempt(alpha.tenant_id, created.id, 'api', task, signal);
  assert.equal(admitted.kind, 'admitted');
  if (admitted.kind !== 'admitted') {
    return;
  }
  await database.db.execute(sql`
    ALTER TABLE run_events ADD CONSTRAINT refuse_success CHECK (event_type <> 'run.succeeded');
  `);
  const result = { output: 'output', final_node_id: 'root' };
  await assert.rejects(state.commitSuccess(admitted.owner, result, signal));
  const [after_failure] = await database.db.select().from(runs).where(eq(runs.id, created.id));
  assert.equal(after_failure?.status, 'RUNNING');
  assert.equal(after_failure?.next_event_sequence, 3n);
  assert.equal(after_failure?.output, null);
  await database.db.execute(sql`ALTER TABLE run_events DROP CONSTRAINT refuse_success`);
  await state.commitSuccess(admitted.owner, result, signal);
  const events = await database.db.select().from(run_events).where(eq(run_events.run_id, created.id)).orderBy(run_events.sequence);
  assert.deepEqual(events.map((event) => event.sequence), [1n, 2n, 3n, 4n]);
  assert.equal(events.at(-1)?.event_type, 'run.succeeded');
});
