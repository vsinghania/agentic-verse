import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { PermanentTaskError } from 'el-capitan-sdk';
import type { TaskClientInterface, TaskExecution, WorkerTask } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { AgentRunTaskHandler } from '../../src/el_capitan/adapters/agent_run_task_handler.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';
import type { MappingSubscription } from '../../src/el_capitan/mapping_subscriptions.js';
import { ConflictError, ForbiddenError, NotFoundError, TenantSuspendedError } from '../../src/lib/app_error.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { Tracing } from '../../src/platform/tracing/tracing.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import { run_create } from '../../src/run/run.schemas.js';
import type { RunView } from '../../src/run/run.types.js';
import type { TenantIdentity } from '../../src/tenant/tenant.types.js';
import { createGate } from '../support/gate.js';
import { createMapping } from '../support/mappings.js';

const V1 = 'definition-v1';
const V2 = 'definition-v2';
const run_id = randomUUID();
const session_id = randomUUID();
const marker = { kind: 'session_admission', session_id, run_id };
const existing_run = { kind: 'existing_run', run_id };
const agent = {
  kind: 'agent',
  agent: { kind: 'inline', config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Fixture' } },
  input: 'go',
} as const;
const session = { kind: 'session', session_id, input: 'go' } as const;
const v1 = { definition: AgentRunTaskDefinition.reference, definition_version_id: V1 };
const v2 = { definition: AgentRunTaskDefinition.session_reference, definition_version_id: V2 };

function setup(context: TestContext) {
  const exporter = new InMemorySpanExporter();
  const tracing = Tracing.start({ service_name: 'test-handler', endpoint: undefined }, exporter);
  context.after(() => tracing.close());
  Logging.configure('info', { write: () => undefined });

  const calls: string[] = [];
  const executions: unknown[][] = [];
  const admissions: unknown[][] = [];
  const behavior: {
    tenant: TenantIdentity | undefined;
    mapping_active: boolean;
    revision: bigint;
    waiting: boolean;
    metadata: Partial<TaskExecution>;
    admission_error?: Error;
    execution_error?: Error;
    onExecute?: (run_id: string, signal: AbortSignal) => Promise<void>;
  } = {
    tenant: { tenant_id: randomUUID(), kind: 'customer' },
    mapping_active: true,
    revision: 1n,
    waiting: false,
    metadata: {},
  };
  let current: WorkerTask | undefined;

  const tasks: TaskClientInterface = {
    async get(id) {
      calls.push('metadata');
      assert.ok(current);
      return {
        id,
        definition: current.definition,
        definition_version_id: current.definition_version_id,
        status: 'running',
        input: current.input,
        workflow_run_id: 'workflow-run',
        ...behavior.metadata,
      } as TaskExecution;
    },
    async submit() { assert.fail('Unexpected submission'); },
    async list() { assert.fail('Unexpected task list'); },
    async listAttempts() { assert.fail('Unexpected attempt list'); },
  };
  const mapping = createMapping(randomUUID(), {
    definition_version_id: V1,
    session_definition: { definition_version_id: V2, content_hash: 'b'.repeat(64), suspension_timeout_ms: 1500 },
  });
  const drain_limit = new AbortController();
  const createHandler = (subscription: MappingSubscription) => new AgentRunTaskHandler(
    mapping,
    subscription,
    'test-worker',
    {
      async loadMappings() { assert.fail('Unexpected mapping refresh'); },
      async findAuthority(id) {
        calls.push('tenant');
        assert.equal(id, mapping.id);
        return { tenant: behavior.tenant, mapping_active: behavior.mapping_active, revision: behavior.revision };
      },
    },
    tasks,
    {
      async admitExternalRun(...args) {
        calls.push('admit');
        admissions.push(args);
        if (behavior.admission_error) {
          throw behavior.admission_error;
        }
        return { run: { id: run_id } as RunView, waiting: behavior.waiting };
      },
    },
    {
      async executeRun(...args) {
        calls.push('execute');
        executions.push(args);
        await behavior.onExecute?.(args[1], args[4]);
        if (behavior.execution_error) {
          throw behavior.execution_error;
        }
        return { run_id: args[1], output: 'done' };
      },
    },
    drain_limit.signal,
    () => { calls.push('retire'); },
  );
  const [v1_handler, v2_handler] = MappingSubscriptions.list(mapping).map(createHandler);
  assert.ok(v1_handler && v2_handler);

  function createTask(overrides: Partial<WorkerTask>): WorkerTask {
    return {
      ...v1,
      task_id: 'task',
      attempt_id: 'attempt',
      correlation_id: 'correlation',
      input: existing_run,
      fencing_token: 7n,
      deadline_at: new Date().toISOString(),
      lease_expires_at: new Date().toISOString(),
      checkpoint_revision: 0n,
      failure_count: 0,
      max_attempts: 3,
      suspension_count: 0,
      max_suspensions: 1,
      async checkpoint(request) {
        calls.push('acknowledge');
        assert.deepEqual(request, { state: marker, consume_resume_input: true });
      },
      ...overrides,
    };
  }

  /** Delivers to the instance registered for the task's version, as the SDK does. */
  async function handle(
    overrides: Partial<WorkerTask>,
    signal = new AbortController().signal,
    handler = overrides.definition?.version === 2n ? v2_handler : v1_handler,
  ) {
    calls.length = 0;
    executions.length = 0;
    admissions.length = 0;
    current = createTask(overrides);
    assert.ok(handler);
    return handler.execute(current, signal);
  }

  async function rejectPermanently(
    overrides: Partial<WorkerTask>,
    expected_calls: string[],
    cause?: Error,
    handler?: AgentRunTaskHandler,
  ) {
    await assert.rejects(handle(overrides, undefined, handler), (error) => {
      assert.ok(error instanceof PermanentTaskError);
      if (cause) {
        assert.equal(error.cause, cause);
      }
      return true;
    });
    assert.deepEqual(calls, expected_calls);
  }

  return {
    exporter, behavior, calls, executions, admissions, drain_limit, v1_handler, v2_handler, createTask, handle, rejectPermanently,
  };
}

test('an API run executes without an engine round trip or external admission', async (context) => {
  const { behavior, calls, executions, handle } = setup(context);
  assert.deepEqual(await handle({}), { kind: 'success', output: { run_id, output: 'done' } });
  assert.deepEqual(calls, ['tenant', 'execute']);
  assert.deepEqual(executions.map((args) => args.slice(0, 4)), [[
    behavior.tenant,
    run_id,
    'api',
    { el_capitan_task_id: 'task', el_capitan_attempt_id: 'attempt', fencing_token: 7n, worker_id: 'test-worker' },
  ]]);
});

test('each instance exposes one pinned subscription and refuses the other version', async (context) => {
  const { v1_handler, v2_handler, rejectPermanently } = setup(context);
  assert.deepEqual(v1_handler.definition, { scope: 'tenant', name: 'agenticverse.execute', version: 1n });
  assert.deepEqual(v2_handler.definition, { scope: 'tenant', name: 'agenticverse.execute', version: 2n });
  assert.equal(v1_handler.expected_content_hash, 'a'.repeat(64));
  assert.equal(v2_handler.expected_content_hash, 'b'.repeat(64));
  // Both versions are mapped and accept this input, so only the instance's own pin refuses it.
  await rejectPermanently({ ...v2, input: agent }, [], undefined, v1_handler);
  await rejectPermanently({ ...v1, input: agent }, [], undefined, v2_handler);
});

test('overlapping calls on one instance stay separate until the drain limit aborts them all', async (context) => {
  const { behavior, drain_limit, v1_handler, createTask } = setup(context);
  const signals = new Map<string, AbortSignal>();
  const all_started = createGate();
  const finish = createGate();
  const finishing_run_id = randomUUID();
  behavior.onExecute = async (id, signal) => {
    signals.set(id, signal);
    if (signals.size === 3) {
      all_started.resolve();
    }
    const aborted = createGate();
    signal.addEventListener('abort', () => aborted.resolve(), { once: true });
    await Promise.race([aborted.promise, ...(id === finishing_run_id ? [finish.promise] : [])]);
    signal.throwIfAborted();
  };
  function start(id: string) {
    const assignment = new AbortController();
    const task = createTask({ task_id: `task-${id}`, input: { kind: 'existing_run', run_id: id } });
    const outcome = v1_handler.execute(task, assignment.signal);
    // Each rejection is asserted below, possibly after it happened.
    outcome.catch(() => undefined);
    return { id, assignment, outcome };
  }
  const lost = start(randomUUID());
  const finishing = start(finishing_run_id);
  const draining = start(randomUUID());
  await all_started.promise;

  const lease_lost = new Error('lease lost');
  lost.assignment.abort(lease_lost);
  await assert.rejects(lost.outcome, (error) => error === lease_lost);
  assert.equal(signals.get(finishing.id)?.aborted, false);
  assert.equal(signals.get(draining.id)?.aborted, false);

  finish.resolve();
  assert.deepEqual(await finishing.outcome, { kind: 'success', output: { run_id: finishing.id, output: 'done' } });

  const drained = new Error('drain limit reached');
  drain_limit.abort(drained);
  await assert.rejects(draining.outcome, (error) => error === drained);
  assert.equal(draining.assignment.signal.aborted, false);
});

test('an external agent is admitted with its origin under either definition', async (context) => {
  const { behavior, calls, executions, admissions, handle } = setup(context);
  for (const definition of [v1, v2]) {
    assert.equal((await handle({ ...definition, input: agent })).kind, 'success');
    assert.deepEqual(calls, ['tenant', 'metadata', 'admit', 'execute']);
    const { kind: _kind, ...create } = agent;
    assert.deepEqual(admissions, [[behavior.tenant, run_create.parse(create), 'task', 'workflow-run', undefined]]);
    assert.equal(executions[0]?.[2], 'el_capitan');
  }
});

test('a waiting session turn suspends without executing and a resumed turn acknowledges first', async (context) => {
  const { behavior, calls, admissions, handle } = setup(context);
  behavior.waiting = true;
  assert.deepEqual(await handle({ ...v2, input: session }), {
    kind: 'suspension',
    suspension: { checkpoint: marker, request: marker, timeout_ms: 1500 },
  });
  assert.deepEqual(calls, ['tenant', 'metadata', 'admit']);

  behavior.waiting = false;
  const resumed = { ...v2, input: session, suspension_count: 1, checkpoint_state: marker };
  await handle({ ...resumed, pending_resume: { suspension_id: 'suspension', input: marker } });
  assert.deepEqual(calls, ['tenant', 'metadata', 'admit', 'acknowledge', 'execute']);
  assert.equal(admissions[0]?.[4], run_id);

  // An earlier attempt already acknowledged this resume.
  await handle(resumed);
  assert.deepEqual(calls, ['tenant', 'metadata', 'admit', 'execute']);
});

test('invalid assignments, inputs and versions fail before any lookup', async (context) => {
  const { rejectPermanently } = setup(context);
  const invalid: Partial<WorkerTask>[] = [
    { task_id: 'unsafe id' },
    { attempt_id: '' },
    { fencing_token: 0n },
    { fencing_token: 9_223_372_036_854_775_808n },
    { definition_version_id: 'other-version' },
    { definition_version_id: V2 },
    { definition: { ...v1.definition, name: 'other.execute' } },
    { input: { kind: 'existing_run', run_id: 'not-a-uuid' } },
    { input: { ...existing_run, tenant_id: randomUUID() } },
    { input: { ...existing_run, padding: 'x'.repeat(64 * 1024) } },
    { ...v2, input: existing_run },
    { input: session },
    { input: agent, checkpoint_state: marker },
    { pending_resume: { suspension_id: 'suspension', input: marker } },
  ];
  for (const overrides of invalid) {
    await rejectPermanently(overrides, []);
  }
});

test('unexpected metadata fails before admission', async (context) => {
  const { behavior, rejectPermanently } = setup(context);
  const mismatches: Partial<TaskExecution>[] = [
    { id: 'other-task' },
    { definition_version_id: V2 },
    { definition: v2.definition },
    { status: 'succeeded' },
    { input: { ...agent, input: 'changed' } },
    { workflow_run_id: 'unsafe id' },
  ];
  for (const metadata of mismatches) {
    behavior.metadata = metadata;
    await rejectPermanently({ input: agent }, ['tenant', 'metadata']);
  }
  behavior.metadata = {};
  await rejectPermanently({
    ...v2, input: session, suspension_count: 1, checkpoint_state: { ...marker, session_id: randomUUID() },
  }, ['tenant', 'metadata']);
});

test('a newer revision retires the worker but still runs the assignment', async (context) => {
  const { behavior, calls, handle } = setup(context);
  behavior.revision = 2n;
  assert.equal((await handle({})).kind, 'success');
  assert.deepEqual(calls, ['tenant', 'retire', 'execute']);
});

test('a disabled mapping retires the worker but still runs the last allowed attempt', async (context) => {
  const { behavior, calls, handle } = setup(context);
  behavior.mapping_active = false;
  behavior.revision = 2n;
  const last_attempt = { max_attempts: 1 };
  assert.equal((await handle(last_attempt)).kind, 'success');
  assert.deepEqual(calls, ['tenant', 'retire', 'execute']);
  assert.equal((await handle({ ...last_attempt, input: agent })).kind, 'success');
  assert.deepEqual(calls, ['tenant', 'retire', 'metadata', 'admit', 'execute']);
  behavior.waiting = true;
  assert.equal((await handle({ ...v2, ...last_attempt, input: session })).kind, 'suspension');
});

test('a tenant without a usable mapping is refused, whether or not that mapping is active', async (context) => {
  const { behavior, rejectPermanently } = setup(context);
  behavior.tenant = undefined;
  for (const mapping_active of [true, false]) {
    behavior.mapping_active = mapping_active;
    await rejectPermanently({ input: agent }, ['tenant', 'retire']);
  }
});

test('only definitive domain errors become permanent and every span ends', async (context) => {
  const { exporter, behavior, calls, handle, rejectPermanently } = setup(context);
  for (const error of [
    new ConflictError('conflict'), new NotFoundError(), new ForbiddenError('forbidden'), new TenantSuspendedError(),
  ]) {
    behavior.admission_error = error;
    await rejectPermanently({ input: agent }, ['tenant', 'metadata', 'admit'], error);
  }
  behavior.admission_error = new Error('database unavailable');
  await assert.rejects(handle({ input: agent }), (error) => error === behavior.admission_error);
  delete behavior.admission_error;

  for (const error of [new RunDeliveryRejected(), new ConflictError('conflict')]) {
    behavior.execution_error = error;
    await rejectPermanently({}, ['tenant', 'execute'], error);
  }
  // A missing run is permanent during admission only.
  for (const error of [new RunOwnershipLost(), new NotFoundError(), new Error('runtime failed')]) {
    behavior.execution_error = error;
    await assert.rejects(handle({}), (thrown) => thrown === error);
  }

  const reason = new Error('lease lost');
  await assert.rejects(handle({}, AbortSignal.abort(reason)), (error) => error === reason);
  assert.deepEqual(calls, []);

  const statuses = exporter.getFinishedSpans().map((span) => span.status.code);
  assert.equal(statuses.length, 11);
  assert.ok(statuses.slice(0, 10).every((status) => status === SpanStatusCode.ERROR));
  assert.equal(statuses[10], SpanStatusCode.UNSET);
});
