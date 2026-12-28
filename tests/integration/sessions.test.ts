import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { eq, sql } from 'drizzle-orm';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { ConflictError, NotFoundError } from '../../src/lib/app_error.js';
import { PostgresError } from '../../src/platform/database/postgres_error.js';
import { dispatch_outbox, runs } from '../../src/run/repositories/run.schema.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import { sessions } from '../../src/session/repositories/session.schema.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createGate } from '../support/gate.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Pinned' };
const agent = { kind: 'inline', config };
const identity = (task_id: string, fencing_token = 1n) => ({
  el_capitan_task_id: task_id,
  el_capitan_attempt_id: randomUUID(),
  worker_id: randomUUID(),
  fencing_token,
});

test('explicit sessions pin transitive versions and subject and scope all HTTP operations', async (context) => {
  const { database, request, provision } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const platform = await provision('platform', 'Platform');
  const auth = { api_key: alpha.api_key };
  const foreign = { api_key: beta.api_key };
  const global = await request('/v1/agents', 201, {
    api_key: platform.api_key,
    body: { name: 'Global', config },
  });
  const local = await request('/v1/agents', 201, {
    ...auth,
    body: {
      name: 'Local',
      config: {
        ...config,
        edges: [{
          placement: 'child',
          kind: 'delegation',
          agent: { kind: 'registered', scope: 'global', id: global.id },
        }],
      },
    },
  });
  const session = await request('/v1/sessions', 201, {
    ...auth,
    body: { agent: { kind: 'registered', id: local.id }, subject_external_ref: 'customer-1' },
  });
  assert.equal(session.continuation_policy, 'entry_agent');
  assert.equal(session.entry_agent_version_id, local.default_version.id);
  assert.ok(session.subject_id);
  assert.equal(session.status, 'OPEN');
  assert.equal(session.active_run_id, null);
  assert.doesNotMatch(JSON.stringify(session), /Pinned|pinned_graph|runtime_context/);
  assert.deepEqual(await database.db.select().from(runs), []);
  assert.deepEqual(await database.db.select().from(dispatch_outbox), []);
  const path = '/v1/sessions/' + session.id;
  assert.deepEqual(await request(path, 200, auth), session);
  assert.deepEqual((await request('/v1/sessions', 200, foreign)).items, []);
  await request(path, 404, foreign);
  await request(path + '/runs', 404, foreign);
  await request(path + '/resume', 404, { ...foreign, method: 'POST' });
  const headers = { 'Idempotency-Key': 'first' };
  const body = { session_id: session.id, input: null };
  await request('/v1/runs', 404, { ...foreign, headers, body });
  await request('/v1/runs', 400, { ...auth, headers, body: { ...body, agent } });
  await request('/v1/runs', 400, { ...auth, headers, body: { ...body, subject_external_ref: 'other' } });
  await request('/v1/sessions', 400, { ...auth, body: { agent, continuation_policy: 'invalid' } });
  const deps = new RunDependencies(database, new ControlPlaneDependencies(database));
  await assert.rejects(deps.run_service.admitExternalRun(beta.context, body, randomUUID(), undefined), NotFoundError);
  for (const [id, api_key] of [[local.id, alpha.api_key], [global.id, platform.api_key]]) {
    await request('/v1/agents/' + id + '/versions', 201, {
      api_key,
      body: { config: { ...config, instructions: 'New' } },
    });
  }
  const first = await request('/v1/runs', 202, { ...auth, headers, body });
  assert.equal(first.entry_node_id, null);
  assert.equal(first.subject_id, session.subject_id);
  assert.equal(first.session_sequence, '1');
  assert.deepEqual(await request('/v1/runs', 200, { ...auth, headers, body }), first);
  await request('/v1/runs', 409, { ...auth, headers, body: { ...body, input: 'other' } });
  const other = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  await request('/v1/runs', 409, { ...auth, headers, body: { ...body, session_id: other.id } });
  const second = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': 'second' },
    body,
  });
  assert.equal(second.session_sequence, '2');
  const page = await request(path + '/runs?limit=1', 200, auth);
  assert.equal(page.next_cursor, '1');
  assert.equal(page.items[0].entry_agent_id, null);
  assert.equal((await request(path + '/runs?after=1', 200, auth)).items[0].id, second.id);
  await request(path + '/runs?after=9223372036854775808', 400, auth);
  assert.deepEqual(await database.db.select().from(dispatch_outbox), []);
  await deps.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8);
  const detail = await request('/v1/runs/' + first.id, 200, auth);
  assert.equal(detail.entry_agent_version_id, local.default_version.id);
  assert.equal(detail.input, null);
  const fixture = new RuntimeFixture();
  const execution = new RunExecutor(deps.run_attempt_service, fixture.registry);
  await execution.executeRun(alpha.context, first.id, 'api', identity(randomUUID()), AbortSignal.timeout(5000));
  assert.deepEqual(fixture.invocations[0]?.request.graph.nodes.map((node) => node.instructions), ['Pinned', 'Pinned']);
  assert.equal(fixture.invocations[0]?.context.subject_id, session.subject_id);
  assert.equal((await request(path, 200, auth)).last_active_node_id, 'root');
  assert.equal((await request('/v1/runs/' + first.id, 200, auth)).output, null);
  assert.doesNotMatch(JSON.stringify(await request(path + '/runs', 200, auth)), /runtime_context|pinned_graph/);
  const [stored] = await database.db.select().from(runs).where(eq(runs.id, first.id));
  assert.equal(stored?.pinned_graph, null);
  assert.deepEqual(stored?.runtime_context, { fixture: null });
  await assert.rejects(database.db.update(sessions).set({ active_run_id: first.id }).where(eq(sessions.id, other.id)),
    (error) => PostgresError.isConstraint(error, '23503', 'sessions_owned_active_run'));
});

test('mixed origins serialize under independent replicas and terminal observations respect slot ownership', async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent, continuation_policy: 'last_active' } });
  const path = '/v1/sessions/' + session.id;
  const a = new RunDependencies(database, new ControlPlaneDependencies(database));
  const b = new RunDependencies(database, new ControlPlaneDependencies(database));
  const signal = AbortSignal.timeout(12000);
  const gate = createGate();
  const started = createGate();
  context.after(() => gate.resolve());
  const fixture = new RuntimeFixture(async (_context, call) => {
    if (call === 1) {
      started.resolve();
      await gate.promise;
    }
  });
  const worker = new RunExecutor(a.run_attempt_service, fixture.registry);
  const replacement = new RunExecutor(b.run_attempt_service, fixture.registry);
  const first_task = randomUUID();
  const first_input = { session_id: session.id, input: 'first' };
  const first = await a.run_service.admitExternalRun(alpha.context, first_input, first_task, 'workflow-one');
  assert.equal(first.waiting, false);
  const stale = worker.executeRun(alpha.context, first.run.id, 'el_capitan', identity(first_task), signal);
  await started.promise;
  const input = { session_id: session.id, input: 'permanent' };
  const [api, replay] = await Promise.all([
    a.run_service.createRun(alpha.context, input, 'second'),
    b.run_service.createRun(alpha.context, input, 'second'),
  ]);
  assert.equal(api.run.id, replay.run.id);
  assert.equal(api.run.session_sequence, '2');
  const waiting_task = randomUUID();
  const waiting_input = { session_id: session.id, input: 'expired' };
  const [waiting, duplicate] = await Promise.all([
    a.run_service.admitExternalRun(alpha.context, waiting_input, waiting_task, 'workflow-two'),
    b.run_service.admitExternalRun(alpha.context, waiting_input, waiting_task, 'workflow-two'),
  ]);
  assert.equal(waiting.waiting, true);
  assert.equal(duplicate.run.id, waiting.run.id);
  assert.equal(waiting.run.session_sequence, '3');
  await assert.rejects(a.run_service.admitExternalRun(alpha.context, {
    ...waiting_input,
    input: 'changed',
  }, waiting_task, 'workflow-two'), ConflictError);
  await assert.rejects(a.run_service.admitExternalRun(
    alpha.context, waiting_input, waiting_task, 'workflow-two', waiting.run.id,
  ), ConflictError);
  const independent = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const other_task = randomUUID();
  const other_run = await b.run_service.admitExternalRun(alpha.context, {
    session_id: independent.id,
    input: 'independent',
  }, other_task, undefined);
  assert.equal(other_run.waiting, false);
  await replacement.executeRun(alpha.context, other_run.run.id, 'el_capitan', identity(other_task), signal);
  await assert.rejects(worker.executeRun(alpha.context, api.run.id, 'api', identity(randomUUID()), signal), RunDeliveryRejected);
  assert.equal(fixture.invocations.length, 2);
  assert.deepEqual(await a.run_attempt_repository.listAttempts(alpha.tenant_id, waiting.run.id, { limit: 10 }), []);
  const observations = await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10);
  const expired = observations.find((row) => row.id === waiting.run.id);
  const old = observations.find((row) => row.id === first.run.id);
  assert.ok(expired && old);
  await a.run_dispatch_service.reconcile(expired, 'failed');
  assert.equal((await request(path, 200, auth)).active_run_id, first.run.id);
  assert.equal((await request(path, 200, auth)).status, 'OPEN');
  await replacement.executeRun(alpha.context, first.run.id, 'el_capitan', identity(first_task, 2n), signal);
  gate.resolve();
  await assert.rejects(stale, RunOwnershipLost);
  await Promise.all([a.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8), b.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8)]);
  assert.equal((await database.db.select().from(dispatch_outbox)).length, 1);
  assert.equal((await request(path, 200, auth)).active_run_id, api.run.id);
  await a.run_dispatch_service.reconcile(old, 'failed');
  await worker.executeRun(alpha.context, first.run.id, 'el_capitan', identity(first_task, 3n), signal);
  assert.equal((await request(path, 200, auth)).active_run_id, api.run.id);
  const current = (await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10)).find((row) => row.id === first.run.id);
  assert.ok(current);
  assert.equal(await a.run_dispatch_service.reconcile(current, 'failed'), 'terminal_divergence');
  assert.equal((await request(path, 200, auth)).active_run_id, api.run.id);
  await assert.rejects(worker.executeRun(alpha.context, api.run.id, 'api', identity(randomUUID()), signal), RunDeliveryRejected);
  const paused = await request(path, 200, auth);
  assert.equal(paused.status, 'PAUSED');
  assert.equal(paused.paused_by_run_id, api.run.id);
  const next = await a.run_service.createRun(alpha.context, { session_id: session.id, input: 'next' }, 'fourth');
  assert.equal(next.run.session_sequence, '4');
  const last = await b.run_service.admitExternalRun(alpha.context, { session_id: session.id, input: 'last' }, randomUUID(), undefined);
  assert.equal(last.waiting, true);
  await a.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8);
  assert.equal((await request(path, 200, auth)).active_run_id, null);
  const resumed = await request(path + '/resume', 200, { ...auth, method: 'POST' });
  assert.deepEqual(await request(path + '/resume', 200, { ...auth, method: 'POST' }), resumed);
  assert.equal(resumed.paused_by_run_id, null);
  const queued = (await b.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10)).find((row) => row.id === last.run.id);
  assert.ok(queued);
  assert.equal(await b.run_dispatch_service.reserveWaitingRun(queued), false);
  await a.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8);
  assert.equal((await request(path, 200, auth)).active_run_id, next.run.id);
  await worker.executeRun(alpha.context, next.run.id, 'api', identity(randomUUID()), signal);
  assert.deepEqual(fixture.invocations.at(-1)?.request.history, [
    { input: 'first', output: 'first', context: { fixture: 'first' } },
  ]);
  assert.deepEqual((await request(path + '/runs', 200, auth)).items.map((run: { status: string }) => run.status),
    ['SUCCEEDED', 'FAILED', 'FAILED', 'SUCCEEDED', 'QUEUED']);
});

test('a failed terminal write rolls back output, history, event and slot, and a retry retains its place', async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const deps = new RunDependencies(database, new ControlPlaneDependencies(database));
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const task = randomUUID();
  const input = { session_id: session.id, input: 'atomic' };
  const { run } = await deps.run_service.admitExternalRun(alpha.context, input, task, undefined);
  const worker = new RunExecutor(deps.run_attempt_service, new RuntimeFixture().registry);
  const signal = AbortSignal.timeout(8000);
  await database.db.execute(sql`ALTER TABLE run_events ADD CONSTRAINT reject_success CHECK (event_type <> 'run.succeeded')`);
  await assert.rejects(worker.executeRun(alpha.context, run.id, 'el_capitan', identity(task), signal));
  const [stored] = await database.db.select().from(runs).where(eq(runs.id, run.id));
  assert.equal(stored?.status, 'RUNNING');
  assert.equal(stored?.runtime_context, null);
  assert.equal(stored?.output, null);
  assert.equal((await deps.session_service.getSession(alpha.context, session.id)).active_run_id, run.id);
  await database.db.execute(sql`ALTER TABLE run_events DROP CONSTRAINT reject_success`);
  await worker.executeRun(alpha.context, run.id, 'el_capitan', identity(task, 2n), signal);
  assert.equal((await deps.session_service.getSession(alpha.context, session.id)).active_run_id, null);
  const queued = await deps.run_service.createRun(alpha.context, { session_id: session.id, input: 'api' }, 'api');
  await deps.run_dispatch_service.admitApiBatch(alpha.tenant_id, undefined, 8);
  const reservation = await deps.run_dispatch_service.reserve(alpha.tenant_id);
  assert.ok(reservation);
  assert.equal(await deps.run_dispatch_service.prepare(reservation), true);
  await deps.run_dispatch_service.finish(reservation, { kind: 'rejected' });
  assert.equal((await deps.session_service.getSession(alpha.context, session.id)).paused_by_run_id, queued.run.id);
});

test('history spans page boundaries and a missing turn fails before execution', async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const deps = new RunDependencies(database, new ControlPlaneDependencies(database));
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const fixture = new RuntimeFixture();
  const worker = new RunExecutor(deps.run_attempt_service, fixture.registry);
  const signal = AbortSignal.timeout(12_000);

  async function execute(input: string) {
    const task_id = randomUUID();
    const { run } = await deps.run_service.admitExternalRun(alpha.context, {
      session_id: session.id,
      input,
    }, task_id, undefined);
    return worker.executeRun(alpha.context, run.id, 'el_capitan', identity(task_id), signal);
  }
  const turns = Array.from({ length: 10 }, (_, index) => 'turn-' + index);
  for (const input of turns) {
    await execute(input);
  }
  assert.deepEqual(fixture.invocations.at(-1)?.request.history?.map((turn) => turn.input), turns.slice(0, -1));
  await database.db.update(runs).set({ session_sequence: 99n }).where(sql`
    ${runs.session_id} = ${session.id} AND ${runs.session_sequence} = 9
  `);
  await assert.rejects(execute('missing'), RunDeliveryRejected);
  assert.equal(fixture.invocations.length, turns.length);
  const page = await request('/v1/sessions/' + session.id + '/runs', 200, auth);
  assert.equal(page.items.find((run: { input: string }) => run.input === 'missing').error.code, 'invalid_runtime_result');
});

test('a reconciled active failure pauses its session even before the first reasoning attempt', async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const deps = new RunDependencies(database, new ControlPlaneDependencies(database));
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const task = randomUUID();
  const { run } = await deps.run_service.admitExternalRun(alpha.context, {
    session_id: session.id,
    input: 'timeout',
  }, task, undefined);
  const [bound] = await deps.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 8);
  assert.ok(bound);
  await deps.run_dispatch_service.reconcile(bound, 'task_timeout');
  const paused = await deps.session_service.getSession(alpha.context, session.id);
  assert.equal(paused.status, 'PAUSED');
  assert.equal(paused.active_run_id, null);
  assert.equal(paused.paused_by_run_id, run.id);
  const failed = await deps.run_service.getRun(alpha.context, run.id);
  assert.equal(failed.error?.code, 'task_timeout');
  assert.equal(failed.el_capitan_terminal_status, 'failed');
  assert.deepEqual(await deps.run_attempt_repository.listAttempts(alpha.tenant_id, run.id, { limit: 10 }), []);
  assert.deepEqual(await deps.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 8), []);
});

test('missing session results retire exactly once and preserve FIFO, ownership and prior context', async (context) => {
  const { database, provision, request } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const path = '/v1/sessions/' + session.id;
  const a = new RunDependencies(database, new ControlPlaneDependencies(database));
  const b = new RunDependencies(database, new ControlPlaneDependencies(database));
  const fixture = new RuntimeFixture();
  const worker = new RunExecutor(a.run_attempt_service, fixture.registry);
  const signal = AbortSignal.timeout(12_000);
  async function register(input: string) {
    const task = randomUUID();
    const { run } = await a.run_service.admitExternalRun(alpha.context, { session_id: session.id, input }, task, undefined);
    return { run, task };
  }
  async function snapshot(id: string) {
    const rows = await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10);
    const bound = rows.find((row) => row.id === id);
    assert.ok(bound);
    return bound;
  }
  async function resume() {
    const opened = await request(path + '/resume', 200, { ...auth, method: 'POST' });
    assert.equal(opened.status, 'OPEN');
    assert.deepEqual(await request(path + '/resume', 200, { ...auth, method: 'POST' }), opened);
  }
  const prior = await register('earlier');
  const stale = await snapshot(prior.run.id);
  await worker.executeRun(alpha.context, prior.run.id, 'el_capitan', identity(prior.task), signal);
  const owner = await register('owner');
  const queued = await register('queued');
  const next = await register('next');
  assert.equal(await a.run_dispatch_service.reconcile(stale, 'succeeded'), undefined);
  assert.equal(await a.run_dispatch_service.reconcile(await snapshot(queued.run.id), 'succeeded'), 'missing_local_result');
  assert.equal((await request(path, 200, auth)).active_run_id, owner.run.id);
  assert.equal((await request(path, 200, auth)).status, 'OPEN');
  const skipped = await a.run_service.getRun(alpha.context, queued.run.id);
  assert.equal(skipped.status, 'FAILED');
  assert.equal(skipped.entry_node_id, null);
  assert.equal(skipped.error?.code, 'missing_local_result');

  const admitted = await a.run_attempt_service.admitAttempt(alpha.tenant_id, owner.run.id, 'el_capitan', identity(owner.task), signal);
  assert.equal(admitted.kind, 'admitted');
  const current = await snapshot(owner.run.id);
  await database.db.execute(sql`ALTER TABLE run_events ADD CONSTRAINT reject_failure CHECK (event_type <> 'run.failed') NOT VALID`);
  await assert.rejects(a.run_dispatch_service.reconcile(current, 'succeeded'));
  assert.equal((await a.run_service.getRun(alpha.context, owner.run.id)).el_capitan_terminal_status, null);
  assert.equal((await request(path, 200, auth)).active_run_id, owner.run.id);
  assert.equal((await a.run_attempt_repository.listAttempts(alpha.tenant_id, owner.run.id, { limit: 2 }))[0]?.status, 'RUNNING');
  await database.db.execute(sql`ALTER TABLE run_events DROP CONSTRAINT reject_failure`);
  const results = await Promise.all([a.run_dispatch_service.reconcile(current, 'succeeded'), b.run_dispatch_service.reconcile(current, 'succeeded')]);
  assert.deepEqual(results.filter(Boolean), ['missing_local_result']);
  const paused = await request(path, 200, auth);
  assert.equal(paused.status, 'PAUSED');
  assert.equal(paused.active_run_id, null);
  assert.equal(paused.paused_by_run_id, owner.run.id);
  assert.equal(paused.last_active_node_id, 'root');
  const failed = await a.run_service.getRun(alpha.context, owner.run.id);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.el_capitan_terminal_status, 'succeeded');
  assert.equal(failed.error?.code, 'missing_local_result');
  assert.equal(failed.output, null);
  assert.equal((await a.run_attempt_repository.listAttempts(alpha.tenant_id, owner.run.id, { limit: 2 }))[0]?.status, 'ABANDONED');
  const events = await a.run_service.readEvents(alpha.context, owner.run.id, 0n);
  assert.deepEqual(events.events.map((event) => event.event_type), ['run.queued', 'attempt.started', 'attempt.abandoned', 'run.failed']);
  assert.deepEqual(events.events.at(-1)?.payload, { error_code: 'missing_local_result' });
  const head = await snapshot(next.run.id);
  assert.equal(await a.run_dispatch_service.reserveWaitingRun(head), false);
  await resume();
  assert.equal(await a.run_dispatch_service.reserveWaitingRun(head), true);
  assert.equal(await b.run_dispatch_service.reconcile(current, 'succeeded'), undefined);
  assert.equal((await request(path, 200, auth)).active_run_id, next.run.id);
  assert.equal(await a.run_dispatch_service.reconcile(head, 'succeeded'), 'missing_local_result');
  assert.equal((await request(path, 200, auth)).paused_by_run_id, next.run.id);
  const final = await register('final');
  await resume();
  assert.equal(await a.run_dispatch_service.reserveWaitingRun(await snapshot(final.run.id)), true);
  await worker.executeRun(alpha.context, final.run.id, 'el_capitan', identity(final.task), signal);
  assert.deepEqual(fixture.invocations.at(-1)?.request.history, [
    { input: 'earlier', output: 'earlier', context: { fixture: 'earlier' } },
  ]);
  const stored = await database.db.select().from(runs).where(eq(runs.session_id, session.id)).orderBy(runs.session_sequence);
  assert.deepEqual(stored.map((row) => row.runtime_context), [{ fixture: 'earlier' }, null, null, null, { fixture: 'final' }]);
  const outstanding = await a.run_dispatch_service.scanBoundRuns([alpha.tenant_id], undefined, 10);
  assert.deepEqual(outstanding.map((row) => row.id), [prior.run.id, final.run.id]);
});
