import { createGate } from '../support/gate.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { and, eq, sql } from 'drizzle-orm';
import { version as uuidVersion } from 'uuid';

import { Coordinator } from '../../src/coordinator/coordinator.js';
import type { TaskObservation } from '../../src/coordinator/task_gateway_interface.js';
import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { ValidationError } from '../../src/lib/app_error.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import { Tracing } from '../../src/platform/tracing/tracing.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import type { AttemptIdentity } from '../../src/run/run.types.js';
import { dispatch_outbox, raw_run_events, run_attempts, run_events, runs } from '../../src/run/repositories/run.schema.js';
import { agents } from '../../src/agent/repositories/agent.schema.js';
import { subjects } from '../../src/subject/repositories/subject.schema.js';
import { launchApi } from '../support/api_process.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createGatewayDirectory } from '../support/mappings.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Pinned instructions' };
const inline = { kind: 'inline', config };

function identity(task_id: string, fence = 9_007_199_254_740_993n): AttemptIdentity {
  return { el_capitan_task_id: task_id, el_capitan_attempt_id: randomUUID(), worker_id: 'integration-worker', fencing_token: fence };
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
  const detail = await request(`/v1/runs/${created.id}`, 200, auth);
  assert.deepEqual(detail.input, body.input);
  assert.equal(detail.entry_agent_id, agent.id);
  assert.equal(detail.entry_agent_version_id, agent.default_version.id);
  assert.equal(detail.entry_agent_version, 1);
  assert.equal(detail.el_capitan_terminal_status, null);
  for (const hidden of ['pinned_graph', 'graph', 'request_hash', 'config', 'instructions']) {
    assert.equal(detail[hidden], undefined);
  }
  await request(`/v1/runs/${created.id}`, 404, foreign);
  await request(`/v1/runs/${created.id}/attempts`, 404, foreign);
  const other = await request('/v1/runs', 202, { ...foreign, headers, body: { agent: inline, input: null } });
  assert.notEqual(other.id, created.id);
  const inline_detail = await request(`/v1/runs/${other.id}`, 200, foreign);
  assert.equal(inline_detail.input, null);
  assert.equal(inline_detail.entry_agent_id, null);
  assert.equal(inline_detail.entry_agent_version_id, null);
  assert.equal(inline_detail.entry_agent_version, null);
  const exact = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': 'exact' },
    body: { agent: { kind: 'registered', id: agent.id, version: 1 }, input: null },
  });
  const exact_detail = await request(`/v1/runs/${exact.id}`, 200, auth);
  assert.equal(exact_detail.entry_agent_version_id, detail.entry_agent_version_id);
  const first_page = await request('/v1/runs?limit=1', 200, auth);
  assert.deepEqual(first_page.items.map((run: { id: string }) => run.id), [created.id]);
  assert.equal(first_page.items[0].input, undefined);
  assert.equal(first_page.items[0].entry_agent_id, undefined);
  assert.equal(first_page.next_cursor, created.id);
  const second_page = await request(`/v1/runs?limit=1&after=${first_page.next_cursor}`, 200, auth);
  assert.deepEqual(second_page.items.map((run: { id: string }) => run.id), [exact.id]);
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
  const dependencies = new RunDependencies(database, new ControlPlaneDependencies(database));
  const attempts = dependencies.run_attempt_service;
  const dispatch = dependencies.run_dispatch_service;
  const first_fixture_call = createGate();
  const hold_first = createGate();
  const runtime = new RuntimeFixture(async (_context, call) => {
    if (call === 1) {
      first_fixture_call.resolve();
      await hold_first.promise;
    }
  });
  const execution = new RunExecutor(attempts, runtime.registry);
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
  const restarted = new RunExecutor(
    new RunDependencies(database, new ControlPlaneDependencies(database)).run_attempt_service,
    // A replay of a committed run needs no adapter at all.
    new RuntimeRegistry([]),
  );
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
  const row = await dependencies.run_repository.findRun(alpha.tenant_id, created.id);
  assert.equal(row?.el_capitan_task_id, task_id);
  const local_attempts = await database.db.select().from(run_attempts).where(and(
    eq(run_attempts.tenant_id, alpha.tenant_id), eq(run_attempts.run_id, created.id),
  )).orderBy(run_attempts.attempt_number);
  assert.deepEqual(local_attempts.map((attempt) => attempt.fencing_token), [first_identity.fencing_token, second.fencing_token]);
  const [snapshot] = await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 5);
  assert.ok(snapshot);
  const observations = await Promise.all([dispatch.reconcile(snapshot, 'failed'), dispatch.reconcile(snapshot, 'failed')]);
  assert.equal(observations.filter((outcome) => outcome === 'terminal_divergence').length, 1);
  assert.equal(await dispatch.reconcile(snapshot, 'succeeded'), undefined);
  const confirmed = await dependencies.run_repository.findRunDetail(alpha.tenant_id, created.id);
  assert.equal(confirmed?.status, 'SUCCEEDED');
  assert.equal(confirmed?.el_capitan_terminal_status, 'failed');
  assert.equal(confirmed?.output, null);
  assert.equal(confirmed?.final_node_id, 'root');
  assert.deepEqual(await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 5), []);
  assert.equal((await database.db.select().from(run_events).where(eq(run_events.run_id, created.id))).length, 6);
});

test('dispatch separates expired reservations, prepared submissions, and definitive rejection', {
  timeout: 25_000,
}, async (context) => {
  const exporter = new InMemorySpanExporter();
  const tracing = Tracing.start({ service_name: 'test-dispatch', endpoint: undefined }, exporter);
  context.after(() => tracing.close());
  const { database, output, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const submitRun = (key: string) => request('/v1/runs', 202, {
    ...auth, headers: { 'Idempotency-Key': key }, body: { agent: inline, input: key },
  });
  const expireReservation = (run_id: string) => database.db.update(dispatch_outbox)
    .set({ reserved_until: sql`now() - interval '1 second'` }).where(eq(dispatch_outbox.run_id, run_id));
  const outboxForRun = async (run_id: string) => {
    const [row] = await database.db.select().from(dispatch_outbox).where(eq(dispatch_outbox.run_id, run_id));
    assert.ok(row);
    return row;
  };
  const control_plane_dependencies = new ControlPlaneDependencies(database);
  const dependencies = new RunDependencies(database, control_plane_dependencies);
  const dispatch_a = dependencies.run_dispatch_service;
  const dispatch_b = dependencies.run_dispatch_service;

  const rejected = await submitRun('expired-before-preparation');
  const reservations = await Promise.all([dispatch_a.reserve(alpha.tenant_id), dispatch_b.reserve(alpha.tenant_id)]);
  assert.equal(reservations.filter(Boolean).length, 1);
  const unprepared = reservations.find(Boolean);
  assert.ok(unprepared);
  assert.equal(await dispatch_a.finish(unprepared, { kind: 'rejected' }), undefined);
  assert.equal((await outboxForRun(rejected.id)).attempt_count, 0);
  await expireReservation(rejected.id);

  const reclaimed = await dispatch_b.reserve(alpha.tenant_id);
  assert.ok(reclaimed);
  assert.equal(reclaimed.prepared_count, 0);
  assert.equal(await dispatch_a.prepare(unprepared), false);
  assert.deepEqual(await Promise.all([dispatch_a.prepare(reclaimed), dispatch_b.prepare(reclaimed)]).then(
    (prepared) => prepared.sort(),
  ), [false, true]);
  assert.equal((await outboxForRun(rejected.id)).attempt_count, 1);
  assert.equal(await dispatch_b.finish(reclaimed, { kind: 'rejected' }), 'submission_rejected');
  const rejected_outbox = await outboxForRun(rejected.id);
  assert.equal(rejected_outbox.status, 'PENDING');
  assert.equal(rejected_outbox.reservation_id, null);
  assert.equal((await request(`/v1/runs/${rejected.id}`, 200, auth)).error.code, 'dispatch_rejected');
  assert.equal(await dispatch_a.reserve(alpha.tenant_id), undefined);
  assert.deepEqual((await database.db.select().from(run_events).where(eq(run_events.run_id, rejected.id))
    .orderBy(run_events.sequence)).map((event) => event.event_type), ['run.queued', 'run.failed']);
  assert.deepEqual(await dispatch_a.scanBoundRuns([alpha.tenant_id], undefined, 10), []);

  const ambiguous = await submitRun('expired-after-preparation');
  const crashed = await dispatch_a.reserve(alpha.tenant_id);
  assert.ok(crashed);
  assert.equal(await dispatch_a.prepare(crashed), true);
  await expireReservation(ambiguous.id);
  const replay = await dispatch_b.reserve(alpha.tenant_id);
  assert.ok(replay);
  assert.equal(replay.run_id, crashed.run_id);
  assert.equal(replay.prepared_count, 1);
  assert.equal(await dispatch_b.prepare(replay), true);
  assert.equal(await dispatch_a.finish(crashed, { kind: 'accepted', task_id: randomUUID() }), undefined);
  assert.equal(await dispatch_b.finish(replay, { kind: 'rejected' }), 'rejected_after_uncertainty');
  assert.equal((await outboxForRun(ambiguous.id)).last_error, 'rejected_after_uncertainty');
  assert.equal((await request(`/v1/runs/${ambiguous.id}`, 200, auth)).status, 'QUEUED');

  await database.db.update(dispatch_outbox).set({ next_attempt_at: sql`now() - interval '1 second'` })
    .where(eq(dispatch_outbox.run_id, ambiguous.id));
  const redelivery = await dispatch_a.reserve(alpha.tenant_id);
  assert.ok(redelivery);
  assert.equal(redelivery.run_id, ambiguous.id);
  assert.equal(redelivery.prepared_count, 2);
  assert.equal(await dispatch_a.prepare(redelivery), true);
  const engine_task = randomUUID();
  await dispatch_a.finish(redelivery, { kind: 'accepted', task_id: engine_task });
  assert.equal((await dependencies.run_repository.findRun(alpha.tenant_id, ambiguous.id))?.el_capitan_task_id, engine_task);

  const racing = await submitRun('bound-before-rejection');
  const in_flight = await dispatch_a.reserve(alpha.tenant_id);
  assert.ok(in_flight);
  assert.equal(await dispatch_a.prepare(in_flight), true);
  const engine_winner = randomUUID();
  const worker = dependencies.run_attempt_service;
  await worker.admitAttempt(alpha.tenant_id, racing.id, 'api', identity(engine_winner), new AbortController().signal);
  assert.equal(await dispatch_a.finish(in_flight, { kind: 'idempotency_conflict' }), undefined);
  assert.equal((await outboxForRun(racing.id)).status, 'DISPATCHED');
  const winner = await request(`/v1/runs/${racing.id}`, 200, auth);
  assert.equal(winner.el_capitan_task_id, engine_winner);
  assert.equal(winner.status, 'RUNNING');

  const already_bound = await submitRun('bound-before-reservation');
  await worker.admitAttempt(alpha.tenant_id, already_bound.id, 'api', identity(randomUUID()), new AbortController().signal);
  const reserve_bound = await dispatch_a.reserve(alpha.tenant_id);
  assert.ok(reserve_bound);
  assert.equal(await dispatch_a.prepare(reserve_bound), false);
  assert.equal((await outboxForRun(already_bound.id)).attempt_count, 0);
  assert.equal((await outboxForRun(already_bound.id)).status, 'DISPATCHED');

  const traced_rejection = await submitRun('traced-rejection');
  const coordinator = new Coordinator(dispatch_a, createGatewayDirectory(alpha.tenant_id, {
    async submitRun(run_id) {
      assert.equal(run_id, traced_rejection.id);
      return { outcome: { kind: 'rejected' }, error: new ValidationError('private submission response') };
    },
    async observeTask() { return 'nonterminal'; },
  }));
  await coordinator.poll(new AbortController().signal);
  const span = exporter.getFinishedSpans().find((entry) => entry.name === 'run.dispatch');
  assert.ok(span);
  assert.equal(span.status.code, SpanStatusCode.ERROR);
  assert.equal(span.attributes['dispatch.outcome'], 'rejected');
  const log = output().trim().split('\n').map((line) => JSON.parse(line))
    .find((entry) => entry.diagnostic === 'submission_rejected');
  assert.deepEqual(log?.err, { type: 'ValidationError', code: 'invalid_input' });
  assert.equal(log?.trace_id, span.spanContext().traceId);
  assert.equal(log?.span_id, span.spanContext().spanId);
  assert.doesNotMatch(output(), /private submission response/);
});

test('terminal engine observations retire only matching current runs and preserve committed results', {
  timeout: 25_000,
}, async (context) => {
  const exporter = new InMemorySpanExporter();
  const tracing = Tracing.start({ service_name: 'test-coordinator', endpoint: undefined }, exporter);
  context.after(() => tracing.close());
  const { database, output, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const control_plane_dependencies = new ControlPlaneDependencies(database);
  const dependencies = new RunDependencies(database, control_plane_dependencies);
  const dispatch = dependencies.run_dispatch_service;
  const attempts = dependencies.run_attempt_service;
  const execution = new RunExecutor(attempts, new RuntimeFixture().registry);
  const signal = new AbortController().signal;
  let observation: TaskObservation | Error = new ValidationError('private reconciliation response');
  const observed_tasks: string[] = [];
  const coordinator = new Coordinator(dispatch, createGatewayDirectory(alpha.tenant_id, {
    async submitRun() { throw new Error('Unexpected submission'); },
    async observeTask(task_id: string) {
      observed_tasks.push(task_id);
      if (observation instanceof Error) {
        throw observation;
      }
      return observation;
    },
  }));

  async function createBoundRun(key: string, input: string) {
    const run = await request('/v1/runs', 202, {
      ...auth, headers: { 'Idempotency-Key': key }, body: { agent: inline, input },
    });
    const reservation = await dispatch.reserve(alpha.tenant_id);
    assert.ok(reservation);
    assert.equal(reservation.run_id, run.id);
    assert.equal(await dispatch.prepare(reservation), true);
    const task = identity(randomUUID());
    await dispatch.finish(reservation, { kind: 'accepted', task_id: task.el_capitan_task_id });
    return { id: reservation.run_id, task };
  }

  const completed = await createBoundRun('success-unconfirmed', 'durable output');
  await execution.executeRun(alpha.context, completed.id, 'api', completed.task, signal);
  await coordinator.poll(signal);
  assert.doesNotMatch(output(), /private reconciliation response/);
  assert.match(output(), /El Capitan task reconciliation failed/);
  observation = 'nonterminal';
  await coordinator.poll(signal);
  assert.equal((await request(`/v1/runs/${completed.id}`, 200, auth)).el_capitan_terminal_status, null);
  observation = 'succeeded';
  await coordinator.poll(signal);
  assert.deepEqual(observed_tasks, [completed.task.el_capitan_task_id, completed.task.el_capitan_task_id, completed.task.el_capitan_task_id]);
  const confirmed = await request(`/v1/runs/${completed.id}`, 200, auth);
  assert.equal(confirmed.el_capitan_terminal_status, 'succeeded');
  assert.equal(confirmed.output, 'durable output');
  const [failure_span, waiting_span, confirmation_span] = exporter.getFinishedSpans()
    .filter((span) => span.name === 'run.reconcile');
  assert.ok(failure_span && waiting_span && confirmation_span);
  assert.equal(failure_span.status.code, SpanStatusCode.ERROR);
  assert.equal(waiting_span.attributes['reconciliation.observed'], 'nonterminal');
  assert.equal(confirmation_span.attributes['reconciliation.observed'], 'succeeded');
  const diagnostic = output().trim().split('\n').map((line) => JSON.parse(line))
    .find((entry) => entry.msg === 'El Capitan task reconciliation failed');
  assert.deepEqual(diagnostic?.err, { type: 'ValidationError', code: 'invalid_input' });
  assert.equal(diagnostic?.trace_id, failure_span.spanContext().traceId);
  assert.equal(diagnostic?.span_id, failure_span.spanContext().spanId);
  assert.equal((await database.db.select().from(run_events).where(eq(run_events.run_id, completed.id))).length, 4);
  const restarted = dependencies.run_dispatch_service;
  assert.deepEqual(await restarted.scanBoundRuns([alpha.tenant_id], undefined, 1), []);
  for (const key of ['older-confirmed-run', 'another-confirmed-run']) {
    const historical = await createBoundRun(key, 'historical output');
    await execution.executeRun(alpha.context, historical.id, 'api', historical.task, signal);
    await coordinator.poll(signal);
  }

  const late = await createBoundRun('late-timeout', 'durable output');
  await execution.executeRun(alpha.context, late.id, 'api', late.task, signal);
  observation = 'task_timeout';
  await coordinator.poll(signal);
  const preserved = await request('/v1/runs/' + late.id, 200, auth);
  assert.equal(preserved.status, 'SUCCEEDED');
  assert.equal(preserved.output, 'durable output');
  assert.equal(preserved.el_capitan_terminal_status, 'failed');
  assert.equal(preserved.error, null);
  assert.deepEqual(await restarted.scanBoundRuns([alpha.tenant_id], undefined, 1), []);

  const timed = await createBoundRun('queued-timeout', 'none');
  await coordinator.poll(signal);
  await coordinator.poll(signal);
  const expired = await request('/v1/runs/' + timed.id, 200, auth);
  assert.equal(expired.status, 'FAILED');
  assert.equal(expired.el_capitan_terminal_status, 'failed');
  assert.equal(expired.error.code, 'task_timeout');
  assert.equal(observed_tasks.filter((task) => task === timed.task.el_capitan_task_id).length, 1);
  const events = await dependencies.run_repository.listEvents(alpha.tenant_id, timed.id, 0n, 10);
  assert.equal(events.at(-1)?.event_type, 'run.failed');
  assert.deepEqual(events.at(-1)?.payload, { error_code: 'task_timeout' });

  const failed = await createBoundRun('permanent', 'permanent');
  await assert.rejects(execution.executeRun(alpha.context, failed.id, 'api', failed.task, signal), RunDeliveryRejected);
  observation = 'succeeded';
  await coordinator.poll(signal);
  await coordinator.poll(signal);
  const divergence = await request(`/v1/runs/${failed.id}`, 200, auth);
  assert.equal(divergence.status, 'FAILED');
  assert.equal(divergence.el_capitan_terminal_status, 'succeeded');
  assert.equal(divergence.error.code, 'runtime_failed');
  assert.equal(observed_tasks.filter((task) => task === failed.task.el_capitan_task_id).length, 1);
  assert.equal(output().match(/terminal_divergence/g)?.length, 2);

  const missing = await createBoundRun('missing-local-result', 'none');
  await coordinator.poll(signal);
  await coordinator.poll(signal);
  const unreported = await request(`/v1/runs/${missing.id}`, 200, auth);
  assert.equal(unreported.status, 'FAILED');
  assert.equal(unreported.error.code, 'missing_local_result');
  assert.equal(unreported.el_capitan_terminal_status, 'succeeded');
  assert.equal(unreported.output, null);
  assert.equal(observed_tasks.filter((task) => task === missing.task.el_capitan_task_id).length, 1);
  assert.equal(output().match(/"discrepancy":"missing_local_result"/g)?.length, 1);
  assert.deepEqual(await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 1), []);

  const skipped = await createBoundRun('skipped', 'none');
  const [stale] = await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 1);
  assert.ok(stale);
  assert.equal(stale.id, skipped.id);
  const admitted = await attempts.admitAttempt(alpha.tenant_id, skipped.id, 'api', skipped.task, signal);
  assert.equal(admitted.kind, 'admitted');
  assert.equal(await dispatch.reconcile(stale, 'failed'), undefined);
  assert.equal((await request(`/v1/runs/${skipped.id}`, 200, auth)).el_capitan_terminal_status, null);
  const [current] = await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 1);
  assert.ok(current);
  await database.db.execute(sql`
    ALTER TABLE run_events ADD CONSTRAINT test_reconcile_failure
      CHECK (event_type <> 'run.failed') NOT VALID
  `);
  await assert.rejects(dispatch.reconcile(current, 'skipped'));
  const rolled_back = await request(`/v1/runs/${skipped.id}`, 200, auth);
  assert.equal(rolled_back.el_capitan_terminal_status, null);
  assert.equal(rolled_back.status, 'RUNNING');
  assert.equal((await request(`/v1/runs/${skipped.id}/attempts`, 200, auth)).items[0].status, 'RUNNING');
  await database.db.execute(sql`ALTER TABLE run_events DROP CONSTRAINT test_reconcile_failure`);
  observation = 'skipped';
  await coordinator.poll(signal);
  const terminal = await request(`/v1/runs/${skipped.id}`, 200, auth);
  assert.equal(terminal.status, 'FAILED');
  assert.equal(terminal.el_capitan_terminal_status, 'skipped');
  assert.equal(terminal.error.code, 'execution_skipped');
  assert.equal((await request(`/v1/runs/${skipped.id}/attempts`, 200, auth)).items[0].status, 'ABANDONED');
  assert.deepEqual(await dispatch.scanBoundRuns([alpha.tenant_id], undefined, 1), []);
  await assert.rejects(database.db.execute(sql`
    UPDATE runs SET el_capitan_terminal_status = 'running' WHERE id = ${skipped.id}
  `));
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
  const dependencies = new RunDependencies(database, new ControlPlaneDependencies(database));
  const state = dependencies.run_attempt_service;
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
