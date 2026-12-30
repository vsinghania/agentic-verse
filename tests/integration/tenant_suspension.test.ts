import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { eq, sql } from 'drizzle-orm';
import { PermanentTaskError } from 'el-capitan-sdk';
import type { TaskClientInterface, WorkerTask } from 'el-capitan-sdk';
import pg from 'pg';

import { agent_config } from '../../src/agent/agent.schemas.js';
import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import type { TaskObservation } from '../../src/coordinator/task_gateway_interface.js';
import { TaskGatewayDirectory } from '../../src/coordinator/task_gateway_directory.js';
import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { AgentRunTaskHandler } from '../../src/el_capitan/adapters/agent_run_task_handler.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';
import { runs } from '../../src/run/repositories/run.schema.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { sessions } from '../../src/session/repositories/session.schema.js';
import { tenants } from '../../src/tenant/repositories/tenant.schema.js';
import { tenant_mappings } from '../../src/tenant_mapping/repositories/tenant_mapping.schema.js';
import { createGate } from '../support/gate.js';
import { createMappingService } from '../support/mappings.js';
import { createTestDatabase, migrate, migrateThrough } from '../support/postgres.js';
import { setupProvisioning } from '../support/provisioning.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Pinned' };
const agent = { kind: 'inline' as const, config: agent_config.parse(config) };
const agent_task = { kind: 'agent', agent: { kind: 'inline', config }, input: 'go' };
const suspended = { code: 'tenant_suspended' };

/** A provisioned tenant with the real admission, dispatch and execution services over a fixture runtime. */
async function setup(context: TestContext, beforeResult?: ConstructorParameters<typeof RuntimeFixture>[0]) {
  const plane = await setupProvisioning(context);
  const { administer, createRequest, database, env, provisionOverHttp } = plane;
  const { tenant, api_key } = await provisionOverHttp(createRequest('Acme'), 'acme', 201);
  const identity = { tenant_id: tenant.id as string, kind: 'customer' as const };
  const services = new RunDependencies(database, new ControlPlaneDependencies(database));
  const mapping_service = createMappingService(database, env);
  const [entry] = await mapping_service.loadMappings();
  assert.ok(entry?.mapping);
  const mapping = entry.mapping;
  const runtime = new RuntimeFixture(beforeResult);

  const tasks = {
    async get(id: string) {
      return {
        id,
        input: agent_task,
        definition: AgentRunTaskDefinition.reference,
        definition_version_id: mapping.definition_version_id,
        status: 'running',
      };
    },
  } as unknown as TaskClientInterface;
  const [subscription] = MappingSubscriptions.list(mapping);
  assert.ok(subscription);
  const handler = new AgentRunTaskHandler(
    mapping,
    subscription,
    'suspension-worker',
    mapping_service,
    tasks,
    services.run_service,
    new RunExecutor(services.run_attempt_service, runtime.registry),
    new AbortController().signal,
    () => assert.fail('Suspension retired the worker'),
  );

  /** Delivers one engine task to the worker, as a new attempt of the task. */
  function deliver(task_id: string, input: WorkerTask['input'], fencing_token = 1n) {
    return handler.execute({
      definition: AgentRunTaskDefinition.reference,
      definition_version_id: mapping.definition_version_id,
      task_id,
      attempt_id: randomUUID(),
      correlation_id: 'correlation',
      input,
      fencing_token,
      deadline_at: new Date(Date.now() + 60_000).toISOString(),
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      checkpoint_revision: 0n,
      failure_count: 0,
      max_attempts: 3,
      suspension_count: 0,
      max_suspensions: 1,
      checkpoint: async () => assert.fail('Unexpected checkpoint'),
    }, new AbortController().signal);
  }

  const setStatus = (status: 'active' | 'suspended') =>
    administer(`/tenants/${tenant.id}`, 200, { method: 'PATCH', body: { status } });

  async function readRun(id: string) {
    const [run] = await database.db.select().from(runs).where(eq(runs.id, id));
    assert.ok(run);
    return run;
  }

  return { ...plane, ...services, mapping_service, runtime, identity, auth: { api_key: api_key.key }, deliver, setStatus, readRun };
}

test('suspension closes every tenant operation and leaves the mapping alone', { timeout: 30_000 }, async (context) => {
  const fixture = await setup(context);
  const { administer, auth, database, identity, request, setStatus } = fixture;
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const stored_agent = await request('/v1/agents', 201, { ...auth, body: { name: 'Agent', config: agent.config } });
  const headers = (key: string) => ({ 'Idempotency-Key': key });
  const turn = await request('/v1/runs', 202, { ...auth, headers: headers('turn'), body: { session_id: session.id, input: 'go' } });
  await database.db.update(sessions).set({ status: 'PAUSED', paused_by_run_id: turn.id }).where(eq(sessions.id, session.id));
  const readMapping = () => database.db.select().from(tenant_mappings);
  const mapping = await readMapping();

  const status = await setStatus('suspended');
  assert.deepEqual([status.status, status.tenant_mapping.status, status.tenant_mapping.revision], ['suspended', 'active', '1']);
  await setStatus('suspended');

  const operations: [string, Parameters<typeof request>[2]][] = [
    ['/v1/runs', { headers: headers('refused'), body: { agent, input: 'go' } }],
    ['/v1/runs', {}],
    ['/v1/sessions', { body: { agent } }],
    ['/v1/runs', { headers: headers('refused-turn'), body: { session_id: session.id, input: 'go' } }],
    ['/v1/runs', { headers: headers('turn'), body: { session_id: session.id, input: 'go' } }],
    [`/v1/sessions/${session.id}/resume`, { method: 'POST' }],
    ['/v1/agents', { body: { name: 'New', config: agent.config } }],
    [`/v1/agents/${stored_agent.id}`, { method: 'PATCH', body: { name: 'Changed' } }],
    ['/v1/credentials', { body: {} }],
    ['/v1/instruction-policies', { body: { name: 'Policy', instructions: 'Text' } }],
    ['/v1/mcp-servers', { body: {} }],
    ['/v1/api-keys', { body: { label: 'New' } }],
  ];
  for (const [path, options] of operations) {
    assert.equal((await request(path, 403, { ...auth, ...options })).error.code, 'tenant_suspended', path);
  }
  assert.equal(await database.db.$count(runs), 1);
  assert.deepEqual(await readMapping(), mapping);

  // An operator can still prepare the tenant's return.
  const key = await administer(`/tenants/${identity.tenant_id}/api-keys`, 201, { body: { label: 'After suspension' } });
  await request('/v1/runs', 403, { api_key: key.api_key });

  // Reactivation needs no provisioning, and the tenant's keys and data are as they were.
  await setStatus('active');
  await request('/v1/runs', 202, { ...auth, headers: headers('refused'), body: { agent, input: 'go' } });
  await request('/v1/runs', 200, { api_key: key.api_key });
  assert.equal((await request(`/v1/sessions/${session.id}/resume`, 200, { ...auth, method: 'POST' })).status, 'OPEN');
  assert.deepEqual(await readMapping(), mapping);
});

test('a request that was authenticated before suspension is refused in its own transaction', { timeout: 30_000 }, async (context) => {
  const { database, identity, run_service, session_service, setStatus, tenants: tenant_service } = await setup(context);
  const plane = new ControlPlaneDependencies(database);
  const session = await session_service.createSession(identity, { agent, continuation_policy: 'entry_agent' });
  await setStatus('suspended');

  // These calls stand for requests that passed authentication a moment earlier.
  const context_before = { ...identity, key_id: randomUUID() };
  const attempts = [
    () => run_service.createRun(identity, { agent, input: 'go' }, 'late'),
    () => run_service.createRun(identity, { session_id: session.id, input: 'go' }, 'late-turn'),
    () => session_service.createSession(identity, { agent, continuation_policy: 'entry_agent' }),
    () => session_service.resumeSession(identity, session.id),
    () => plane.agent_service.createAgent(context_before, { name: 'Late', description: null, config: agent.config }),
    () => plane.tool_service.updateTool(context_before, randomUUID(), { enabled: false }),
    () => tenant_service.issueKey(context_before, { label: 'Late' }),
  ];
  for (const attempt of attempts) {
    await assert.rejects(async () => attempt(), suspended);
  }
  assert.equal(await database.db.$count(runs), 0);
});

test('suspension and admission are ordered by the tenant lock', { timeout: 30_000 }, async (context) => {
  const { database, env, identity, run_service, setStatus } = await setup(context);
  const operator = new pg.Client({ connectionString: env.DATABASE_URL });
  operator.on('error', () => undefined);
  await operator.connect();
  context.after(() => operator.end());

  // The operator's change is written but not committed when the run arrives.
  await operator.query('BEGIN');
  await operator.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [identity.tenant_id]);
  const refused = assert.rejects(run_service.createRun(identity, { agent, input: 'go' }, 'raced'), suspended);
  let blocked = 0;
  while (blocked === 0) {
    const { rows } = await operator.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `);
    blocked = rows[0].count;
  }
  await operator.query('COMMIT');
  await refused;
  assert.equal(await database.db.$count(runs), 0);

  // Whatever the order, each accepted run exists and each refused one does not.
  await setStatus('active');
  const outcomes = await Promise.allSettled([
    ...Array.from({ length: 6 }, (_value, index) => run_service.createRun(identity, { agent, input: 'go' }, `race-${index}`)),
    setStatus('suspended'),
  ]);
  const accepted = outcomes.slice(0, 6).filter((outcome) => outcome.status === 'fulfilled');
  for (const outcome of outcomes.slice(0, 6)) {
    assert.ok(outcome.status === 'fulfilled' || outcome.reason.code === 'tenant_suspended');
  }
  assert.equal(await database.db.$count(runs), accepted.length);
});

test('accepted runs still dispatch, execute, retry and reconcile while the tenant is suspended', { timeout: 30_000 }, async (context) => {
  const fixture = await setup(context, async (_context, call) => {
    if (call === 1) {
      throw new Error('First attempt fails');
    }
  });
  const { auth, deliver, mapping_service, readRun, request, run_dispatch_service, runtime, setStatus } = fixture;
  const headers = (key: string) => ({ 'Idempotency-Key': key });
  const standalone = await request('/v1/runs', 202, { ...auth, headers: headers('standalone'), body: { agent, input: 'go' } });
  const lost = await request('/v1/runs', 202, { ...auth, headers: headers('lost'), body: { agent, input: 'go' } });
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent } });
  const turns = [];
  for (const key of ['first', 'second']) {
    turns.push(await request('/v1/runs', 202, {
      ...auth, headers: headers(key), body: { session_id: session.id, input: key },
    }));
  }
  await setStatus('suspended');

  const submitted: string[] = [];
  const observations = new Map<string, TaskObservation>();
  const coordinator = new Coordinator(run_dispatch_service, new TaskGatewayDirectory(mapping_service, {
    async createGateway() {
      return {
        async submitRun(run_id) {
          submitted.push(run_id);
          return { outcome: { kind: 'accepted', task_id: `task-${run_id}` } };
        },
        async observeTask(task_id) { return observations.get(task_id) ?? 'nonterminal'; },
      };
    },
  }, 0));
  const poll = () => coordinator.poll(AbortSignal.timeout(5000));
  // One poll dispatches at most one run.
  for (let count = 0; count < 4; count++) {
    await poll();
  }
  assert.deepEqual(submitted.toSorted(), [standalone.id, lost.id, turns[0].id].toSorted());

  const input = (run_id: string) => ({ kind: 'existing_run', run_id });
  const execute = (run_id: string, fence?: bigint) => deliver(`task-${run_id}`, input(run_id), fence);
  await assert.rejects(execute(standalone.id));
  assert.equal((await readRun(standalone.id)).status, 'RETRYING');
  await execute(standalone.id, 2n);
  await execute(turns[0].id);
  // The next turn was accepted before the suspension, so it follows.
  await poll();
  await execute(turns[1].id);
  for (const run of [standalone, ...turns]) {
    assert.equal((await readRun(run.id)).status, 'SUCCEEDED');
  }
  assert.equal(runtime.invocations.length, 4);

  observations.set(`task-${lost.id}`, 'failed');
  await poll();
  assert.equal((await readRun(lost.id)).status, 'FAILED');
});

test('a waiting external session turn takes its place while the tenant is suspended', { timeout: 30_000 }, async (context) => {
  const { identity, run_attempt_service, run_dispatch_service, run_service, runtime, session_service, setStatus } = await setup(context);
  const session = await session_service.createSession(identity, { agent, continuation_policy: 'entry_agent' });
  const turns = ['first', 'second'].map((input) => ({ task_id: randomUUID(), input: { session_id: session.id, input } }));
  const [first, second] = turns;
  assert.ok(first && second);
  const admit = (turn: typeof first, resumed_run_id?: string) =>
    run_service.admitExternalRun(identity, turn.input, turn.task_id, undefined, resumed_run_id);
  const active = await admit(first);
  const queued = await admit(second);
  assert.deepEqual([active.waiting, queued.waiting], [false, true]);
  await setStatus('suspended');

  await assert.rejects(admit({ ...second, task_id: randomUUID() }), suspended);
  const executor = new RunExecutor(run_attempt_service, runtime.registry);
  const execute = (turn: typeof first, run_id: string) => executor.executeRun(identity, run_id, 'el_capitan', {
    el_capitan_task_id: turn.task_id, el_capitan_attempt_id: randomUUID(), worker_id: 'suspension-worker', fencing_token: 1n,
  }, AbortSignal.timeout(10_000));
  await execute(first, active.run.id);
  const bound = (await run_dispatch_service.scanBoundRuns([identity.tenant_id], undefined, 10))
    .find((run) => run.id === queued.run.id);
  assert.ok(bound);
  assert.equal(await run_dispatch_service.reserveWaitingRun(bound), true);
  assert.equal((await admit(second, queued.run.id)).waiting, false);
  assert.equal((await execute(second, queued.run.id)).output, 'second');
});

test('an external task is refused for good after suspension unless its run was accepted before', { timeout: 30_000 }, async (context) => {
  const { database, deliver, output, readRun, runtime, setStatus } = await setup(context, async (_context, call) => {
    if (call === 1) {
      throw new Error('First attempt fails');
    }
  });
  const bound_task = randomUUID();
  await assert.rejects(deliver(bound_task, agent_task));
  assert.equal(runtime.invocations.length, 1);
  await setStatus('suspended');

  // The engine does not retry a permanent failure. No run, attempt or runtime call exists for the task.
  const new_task = randomUUID();
  for (let delivery = 0; delivery < 2; delivery++) {
    await assert.rejects(deliver(new_task, agent_task), (error) => {
      assert.ok(error instanceof PermanentTaskError);
      assert.equal((error.cause as { code?: string }).code, 'tenant_suspended');
      return true;
    });
  }
  assert.equal(runtime.invocations.length, 1);
  assert.equal(await database.db.$count(runs), 1);
  assert.match(output(), /"outcome":"permanent_failure","reason":"tenant_suspended"/);

  await deliver(bound_task, agent_task, 2n);
  const [run] = await database.db.select().from(runs);
  assert.ok(run);
  assert.equal((await readRun(run.id)).status, 'SUCCEEDED');

  await setStatus('active');
  await deliver(randomUUID(), agent_task);
  assert.equal(await database.db.$count(runs), 2);
});

test('a run that is executing during suspension commits its result', { timeout: 30_000 }, async (context) => {
  const started = createGate();
  const release = createGate();
  context.after(() => release.resolve());
  const { database, deliver, setStatus } = await setup(context, async () => {
    started.resolve();
    await release.promise;
  });
  const execution = deliver(randomUUID(), agent_task);
  await started.promise;
  await setStatus('suspended');
  release.resolve();
  await execution;
  const [run] = await database.db.select().from(runs);
  assert.equal(run?.status, 'SUCCEEDED');
});

test('the upgrade turns disabled tenants into suspended ones and changes nothing else', { timeout: 30_000 }, async (context) => {
  const database_url = await createTestDatabase(context);
  const client = new pg.Client({ connectionString: database_url });
  await client.connect();
  try {
    await migrateThrough(client, '0013_subscription_concurrency');
    const [active, disabled] = [randomUUID(), randomUUID()];
    await client.query("INSERT INTO tenants (id, name, status) VALUES ($1, 'Active', 'active'), ($2, 'Disabled', 'disabled')", [active, disabled]);
    await client.query("INSERT INTO tenants (id, name, kind) VALUES ($1, 'Platform', 'platform')", [randomUUID()]);
    for (const [index, tenant_id] of [active, disabled].entries()) {
      await client.query("INSERT INTO tenant_api_keys (id, tenant_id, label, key_digest) VALUES ($1, $2, 'Key', $3)", [
        randomUUID(), tenant_id, String(index).repeat(64),
      ]);
      await client.query(`
        INSERT INTO tenant_mappings (id, tenant_id, target_product, target_tenant_id, configuration, encrypted_credentials,
          encryption_key_id, revision)
        VALUES ($1, $2, 'el_capitan', $3, '{"endpoint":"https://engine.example"}', 'ciphertext', 'local-v1', 7)
      `, [randomUUID(), tenant_id, `engine-${index}`]);
      await client.query(`
        INSERT INTO runs (id, tenant_id, source, pinned_graph, entry_node_id, input, idempotency_key, request_hash)
        VALUES ($1, $2, 'api', '{}', 'root', 'null', 'key', 'hash')
      `, [randomUUID(), tenant_id]);
    }

    const tables = ['tenants', 'tenant_api_keys', 'tenant_mappings', 'runs'];
    const readRows = () => Promise.all(tables.map(async (table) =>
      (await client.query(`SELECT * FROM ${table} ORDER BY id`)).rows
    ));
    const [before_tenants, ...before] = await readRows();
    await migrate(database_url);
    const [after_tenants, ...after] = await readRows();
    assert.deepEqual(after, before);
    const settled = after_tenants?.find((row) => row.id === disabled);
    assert.equal(settled?.status, 'suspended');
    assert.deepEqual(after_tenants, before_tenants?.map((row) =>
      row.id === disabled ? { ...row, status: 'suspended', updated_at: settled?.updated_at } : row
    ));

    await assert.rejects(client.query("UPDATE tenants SET status = 'disabled'"), { constraint: 'tenants_status_valid' });
    await migrate(database_url);
    assert.deepEqual((await readRows())[0], after_tenants);
    assert.deepEqual((await client.query('SELECT * FROM operator_api_keys')).rows, []);
    assert.deepEqual((await client.query('SELECT * FROM tenant_provisionings')).rows, []);
  } finally {
    await client.end();
  }
});
