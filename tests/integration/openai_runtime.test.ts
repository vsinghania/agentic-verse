import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { eq } from 'drizzle-orm';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { Config } from '../../src/platform/config/config.js';
import { model_invocations } from '../../src/run/repositories/invocation.schema.js';
import { raw_run_events, runs } from '../../src/run/repositories/run.schema.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { RunDeliveryRejected, RunOwnershipLost } from '../../src/run/run_execution_error.js';
import { OpenAiRuntime } from '../../src/runtime/adapters/openai_runtime.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import type { ManagedToolInterface } from '../../src/tool/managed_tool_interface.js';
import { setupControlPlane } from '../support/control_plane.js';
import { createGate } from '../support/gate.js';
import { startMockMcp } from '../support/mock_mcp.js';
import { OpenAiFixture } from '../support/openai.js';

const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Return a result' };
const schema = {
  type: 'object',
  properties: { count: { type: 'integer' } },
  required: ['count'],
  additionalProperties: false,
};

async function setup(context: TestContext, env: NodeJS.ProcessEnv = {}) {
  const plane = await setupControlPlane(context, env);
  const { database, provision, request } = plane;
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const auth = { api_key: alpha.api_key };
  const dependencies = new RunDependencies(database, new ControlPlaneDependencies(database));
  const attempts = dependencies.run_attempt_service;
  const dispatch = dependencies.run_dispatch_service;
  // One long-lived adapter, created before any approval or opt-in, stands in for a running worker.
  const managed = new WorkerBootstrap(database, Config.parse(plane.env)).createToolProvider();
  // Runs after preparation and the durable start, immediately before the real invocation.
  const dispatch_hook: { run?: () => Promise<void> } = {};
  const tools: ManagedToolInterface = {
    loadTool: (tenant, id) => managed.loadTool(tenant, id),
    async prepareTool(...args) {
      const prepared = await managed.prepareTool(...args);
      return prepared && {
        binding_hash: prepared.binding_hash,
        async invoke(operation_id, signal) {
          await dispatch_hook.run?.();
          return prepared.invoke(operation_id, signal);
        },
      };
    },
  };
  async function submit(settings: object, subject_external_ref?: string) {
    return request('/v1/runs', 202, {
      ...auth,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        input: { question: 'go' },
        agent: { kind: 'inline', config: { ...config, ...settings } },
        subject_external_ref,
      },
    });
  }
  async function execute(id: string, fixture: OpenAiFixture, fence = 1n, signal = AbortSignal.timeout(8000)) {
    const adapter = new OpenAiRuntime(fixture.provider, tools);
    const execution = new RunExecutor(attempts, new RuntimeRegistry([{ kind: 'openai_agents', adapter }]));
    return execution.executeRun(alpha.context, id, 'api', {
      el_capitan_task_id: id,
      worker_id: randomUUID(),
      el_capitan_attempt_id: randomUUID(),
      fencing_token: fence,
    }, signal);
  }
  return { ...plane, alpha, beta, auth, submit, execute, dispatch, dependencies, dispatch_hook };
}

test('a replacement can start after admission with verified zero invocations', async (context) => {
  const { submit, execute, dependencies, alpha, request, auth } = await setup(context);
  const run = await submit({ instructions: 'Pinned instructions' });
  const signal = AbortSignal.timeout(8000);
  const state = dependencies.run_attempt_service;
  const first = await state.admitAttempt(alpha.tenant_id, run.id, 'api', {
    el_capitan_task_id: run.id,
    worker_id: randomUUID(),
    el_capitan_attempt_id: randomUUID(),
    fencing_token: 1n,
  }, signal);
  assert.equal(first.kind, 'admitted');
  const stale = state.createInvocationRecorder(first.owner, signal);
  assert.deepEqual(await stale.readInvocationHistory(), []);

  const fixture = new OpenAiFixture([{ text: 'recovered' }]);
  assert.equal((await execute(run.id, fixture, 2n)).output, 'recovered');
  assert.match(String(fixture.requests[0]?.instructions), /Pinned instructions.*Recovery attempt 2/s);
  assert.deepEqual(fixture.requests[0]?.input, [{
    role: 'user',
    content: JSON.stringify({ original_input: '{"question":"go"}', recovery_facts: [] }),
  }]);
  await assert.rejects(stale.recordStreamBatch({
    runtime: 'openai_agents',
    model_id: randomUUID(),
    text: 'stale',
    events: [],
  }), RunOwnershipLost);
  const path = '/v1/runs/' + run.id;
  const attempts = await request(path + '/attempts', 200, auth);
  assert.deepEqual(attempts.items.map((row: { status: string }) => row.status), ['ABANDONED', 'SUCCEEDED']);
  for (const kind of ['agent', 'model']) {
    const records = await request(path + '/' + kind + '-invocations', 200, auth);
    assert.equal(records.items.length, 1);
    assert.equal(records.items[0].attempt_id, attempts.items[1].id);
  }
  assert.deepEqual((await request(path + '/tool-invocations', 200, auth)).items, []);
});

test('a missing invocation with a durable start blocks recovery before provider dispatch', async (context) => {
  const { submit, execute, database, request, auth } = await setup(context);
  const run = await submit({});
  const first = new OpenAiFixture([{ before: async () => { throw new Error('interrupted'); } }]);
  await assert.rejects(execute(run.id, first));
  const missing = await database.db.delete(model_invocations).where(eq(model_invocations.run_id, run.id))
    .returning({ id: model_invocations.id });
  assert.equal(missing.length, 1);
  const replacement = new OpenAiFixture([]);
  await assert.rejects(execute(run.id, replacement, 2n), RunDeliveryRejected);
  assert.equal(replacement.requests.length, 0);
  assert.equal((await request('/v1/runs/' + run.id, 200, auth)).error.code, 'invalid_runtime_result');
});

test('real SDK delegates with scoped output, records intent and usage, and replays committed SSE', async (context) => {
  const { submit, execute, request, auth, beta, base_url, database } = await setup(context);
  const run = await submit({
    edges: [{
      kind: 'delegation',
      placement: 'child',
      description: 'Count the items',
      agent: { kind: 'inline', config: { ...config, output_schema: schema } },
    }],
    limits: { max_output_tokens: 128 },
  });
  const path = '/v1/runs/' + run.id;
  const fixture = new OpenAiFixture([
    {
      calls: [{ name: 'child', arguments: '{"input":"count"}', call_id: 'call_child' }],
      before: async () => {
        const models = await request(path + '/model-invocations', 200, auth);
        assert.equal(models.items[0].status, 'STARTED');
      },
    },
    { text: '{"count":2}' },
    { text: 'two' },
  ]);
  assert.deepEqual(await execute(run.id, fixture), { run_id: run.id, output: 'two' });
  assert.match(JSON.stringify(fixture.requests[0]?.input), /question/);
  assert.match(JSON.stringify(fixture.requests[0]?.tools), /Count the items/);
  assert.equal(fixture.requests[0]?.max_output_tokens, 128);
  assert.equal(fixture.requests[2]?.max_output_tokens, 124);
  const observations = await database.db.select().from(raw_run_events)
    .where(eq(raw_run_events.attempt_id, (await request(path + '/attempts', 200, auth)).items[0].id))
    .orderBy(raw_run_events.sequence);
  const completed = observations.filter((row) => row.event_type === 'response_done');
  assert.deepEqual(completed[0]?.payload, {
    model_id: (await request(path + '/model-invocations', 200, auth)).items[0].id,
    response_id: 'resp_1',
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    items: [{
      type: 'function_call',
      id: 'resp_1_0',
      call_id: 'call_child',
      name: 'child',
      status: 'completed',
      argument_bytes: Buffer.byteLength('{"input":"count"}'),
    }],
  });
  const delta = observations.find((row) => row.event_type === 'output_text_delta');
  assert.match(JSON.stringify(delta?.payload), /resp_3_message/);
  assert.doesNotMatch(JSON.stringify(observations.map((row) => row.payload)), /private-fixture-metadata|authorization|providerData|arguments/);
  assert.ok(observations.some((row) => row.event_type === 'model' &&
    JSON.stringify(row.payload).includes('"sequence_number":1')));
  assert.equal(completed.length, 2);
  assert.deepEqual(observations.map((row) => row.sequence), observations.map((_row, index) => BigInt(index + 1)));
  const agents = await request(path + '/agent-invocations', 200, auth);
  const tools = await request(path + '/tool-invocations', 200, auth);
  const models = await request(path + '/model-invocations', 200, auth);
  assert.equal(agents.items.length, 2);
  assert.deepEqual(agents.items[1].output, { count: 2 });
  assert.equal(agents.items[1].origin_tool_id, tools.items[0].id);
  assert.equal(tools.items[0].call_id, 'call_child');
  assert.equal(models.items[1].parent_id, agents.items[1].id);
  assert.equal(models.items[2].parent_id, agents.items[0].id);
  assert.equal(models.items[1].usage.total_tokens, 7);
  assert.equal(models.items[2].response_id, 'resp_3');
  const page = await request(path + '/model-invocations?limit=1', 200, auth);
  const rest = await request(path + '/model-invocations?after=' + page.next_cursor, 200, auth);
  assert.equal(rest.items.length, 2);
  await request(path + '/agent-invocations', 404, { api_key: beta.api_key });
  const headers = { authorization: 'Bearer ' + auth.api_key };
  const stream = await fetch(base_url + path + '/events', { headers });
  const frames = await stream.text();
  assert.match(frames, /event: text.delta/);
  assert.match(frames, /event: text.final/);
  assert.match(frames, /event: run.succeeded/);
  const resumed = await fetch(base_url + path + '/events', { headers: { ...headers, 'last-event-id': '3' } });
  assert.equal(await resumed.text(), frames.slice(frames.indexOf('id: 4\n')));
  assert.equal((await fetch(base_url + path + '/events', {
    headers: { authorization: 'Bearer ' + beta.api_key },
  })).status, 404);
  assert.deepEqual(await execute(run.id, fixture, 2n), { run_id: run.id, output: 'two' });
  assert.equal(fixture.requests.length, 3);
});

test('structured result validation and unsupported graphs fail permanently before any prohibited call', async (context) => {
  const { submit, execute, request, auth } = await setup(context);
  const fixture = new OpenAiFixture([{ text: '{"count":"wrong"}' }, { text: '{"count":7}' }]);
  const bad = await submit({ output_schema: schema });
  await assert.rejects(execute(bad.id, fixture), RunDeliveryRejected);
  const good = await submit({ output_schema: schema });
  assert.deepEqual((await execute(good.id, fixture)).output, { count: 7 });
  const codex = await submit({ runtime: { kind: 'codex', model: 'fixture' } });
  await assert.rejects(execute(codex.id, fixture), RunDeliveryRejected);
  const handoff = await submit({ edges: [{ kind: 'handoff', placement: 'child', agent: { kind: 'inline', config } }] });
  await assert.rejects(execute(handoff.id, fixture), RunDeliveryRejected);
  const mixed = await submit({
    edges: [{
      kind: 'delegation',
      placement: 'child',
      agent: { kind: 'inline', config: { ...config, runtime: { kind: 'codex', model: 'fixture' } } },
    }],
  });
  await assert.rejects(execute(mixed.id, fixture), RunDeliveryRejected);
  assert.equal(fixture.requests.length, 2);
  assert.equal((await request('/v1/runs/' + codex.id, 200, auth)).error.code, 'runtime_unavailable');
  assert.equal((await request('/v1/runs/' + mixed.id, 200, auth)).error.code, 'unsupported_graph');
  assert.equal((await request('/v1/runs/' + handoff.id, 200, auth)).error.code, 'unsupported_graph');
});

test('a replaced worker cannot commit usage, deltas or a result. Recovery sees the unknown model outcome', async (context) => {
  const { submit, execute, request, auth } = await setup(context);
  const run = await submit({});
  const started = createGate();
  const release = createGate();
  const old = new OpenAiFixture([{ text: 'stale', before: async () => {
    started.resolve();
    await release.promise;
  } }]);
  const stale = execute(run.id, old);
  await started.promise;
  const next = new OpenAiFixture([{ text: 'recovered' }]);
  try {
    assert.equal((await execute(run.id, next, 2n)).output, 'recovered');
  } finally {
    release.resolve();
  }
  await assert.rejects(stale);
  assert.match(String(next.requests[0]?.instructions), /Recovery attempt 2/);
  assert.match(JSON.stringify(next.requests[0]?.input), /UNKNOWN/);
  const models = await request('/v1/runs/' + run.id + '/model-invocations', 200, auth);
  assert.deepEqual(models.items.map((row: { status: string }) => row.status), ['UNKNOWN', 'COMPLETED']);
  assert.equal(models.items[0].usage, null);
  assert.equal(models.items[0].output, null);
});

test('MCP calls use real transport, validate before dispatch and reuse only explicitly selected keys', async (context) => {
  const remote = await startMockMcp(context);
  remote.setList(() => ({
    tools: [{
      name: 'write',
      inputSchema: {
        type: 'object',
        properties: { input: { type: 'string' }, idempotency_key: { type: 'string' } },
        required: ['input', 'idempotency_key'],
        additionalProperties: false,
      },
    }],
  }));
  const keys: unknown[] = [];
  const effects = new Set<unknown>();
  remote.setCall((args) => {
    keys.push(args.idempotency_key);
    effects.add(args.idempotency_key);
    return { content: [{ type: 'text', text: 'written' }] };
  });
  const { submit, execute, request, auth, approveOrigin } = await setup(context, { MCP_ALLOW_LOOPBACK: 'true' });
  await approveOrigin(remote.origin);
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: { name: 'write', endpoint_url: remote.endpoint } });
  const tool = (await request('/v1/mcp-servers/' + server.id + '/tools', 200, auth)).items[0];
  const settings = { edges: [{
    kind: 'delegation',
    placement: 'writer',
    agent: { kind: 'inline', config: { ...config, tools: [{ tool_id: tool.id, permission: 'allow' }] } },
  }] };
  await request('/v1/tools/' + tool.id, 200, { ...auth, method: 'PATCH', body: { retry_safety: 'idempotent' } });
  const classified = await submit(settings);
  const unsupported = new OpenAiFixture([]);
  await assert.rejects(execute(classified.id, unsupported), RunDeliveryRejected);
  assert.equal(unsupported.requests.length, 0);
  assert.equal((await request('/v1/runs/' + classified.id, 200, auth)).error.code, 'unsupported_graph');
  await request('/v1/tools/' + tool.id, 200, { ...auth, method: 'PATCH', body: { idempotency_key_supported: true } });

  const run = await submit(settings);
  const name = 'tool_' + tool.id.replaceAll('-', '');
  const delegate = { name: 'writer', arguments: '{"input":"write"}', call_id: 'writer' };
  const first = new OpenAiFixture([
    { calls: [delegate] },
    { calls: [
      { name, arguments: '{"input":1}', call_id: 'bad' },
      { name, arguments: '{"input":"x","idempotency_key":"fake"}', call_id: 'spoof' },
      { name, arguments: '{"input":"x"}', call_id: 'first' },
    ] },
    { text: 'child done' },
    { before: async () => { throw new Error('provider unavailable'); } },
  ]);
  await assert.rejects(execute(run.id, first));
  assert.equal(keys.length, 1);
  assert.doesNotMatch(JSON.stringify(first.requests[0]?.tools), new RegExp(name));
  assert.match(JSON.stringify(first.requests[1]?.tools), new RegExp(name));
  assert.doesNotMatch(JSON.stringify(first.requests[1]?.tools), /idempotency_key/);
  const prior = (await request('/v1/runs/' + run.id + '/tool-invocations', 200, auth)).items[1];
  assert.equal(prior.id, keys[0]);
  const retry = new OpenAiFixture([
    { calls: [delegate] },
    { calls: [
      { name, arguments: JSON.stringify({ input: 'x', retry_of: prior.id }), call_id: 'retry' },
      { name, arguments: '{"input":"x"}', call_id: 'fresh' },
    ] },
    { text: 'child done' },
    { text: 'done' },
  ]);
  await execute(run.id, retry, 2n);
  assert.equal(keys.length, 3);
  assert.equal(keys.filter((key) => key === prior.id).length, 2);
  assert.equal(effects.size, 2);
  assert.match(JSON.stringify(retry.requests[1]?.input), /written/);
  assert.doesNotMatch(JSON.stringify(retry.requests[0]?.input), /written/);
});

test('keyed recovery rejects foreign, altered, rebound and revoked operations before remote dispatch', async (context) => {
  const remote = await startMockMcp(context);
  remote.setList(() => ({ tools: [{
    name: 'write',
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string' }, idempotency_key: { type: 'string' } },
      required: ['input', 'idempotency_key'],
    },
  }] }));
  const keys: unknown[] = [];
  remote.setCall((args) => {
    keys.push(args.idempotency_key);
    return { content: [{ type: 'text', text: 'written' }] };
  });
  const { submit, execute, request, auth, approveOrigin } = await setup(context, { MCP_ALLOW_LOOPBACK: 'true' });
  await approveOrigin(remote.origin);
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: { name: 'write', endpoint_url: remote.endpoint } });
  const tool = (await request('/v1/mcp-servers/' + server.id + '/tools', 200, auth)).items[0];
  const setSupport = (idempotency_key_supported: boolean) => request('/v1/tools/' + tool.id, 200, {
    ...auth,
    method: 'PATCH',
    body: { idempotency_key_supported },
  });
  await setSupport(true);
  const settings = { tools: [{ tool_id: tool.id, permission: 'allow' }] };
  const name = 'tool_' + tool.id.replaceAll('-', '');
  const call = (input: object) => [{ name, arguments: JSON.stringify(input), call_id: randomUUID() }];
  const listInvocations = async (id: string) => (await request('/v1/runs/' + id + '/tool-invocations', 200, auth)).items;
  async function interruptAfterWrite() {
    const run = await submit(settings);
    await assert.rejects(execute(run.id, new OpenAiFixture([
      { calls: call({ input: 'x' }) },
      { before: async () => { throw new Error('provider unavailable'); } },
    ])));
    const [prior] = await listInvocations(run.id);
    assert.equal(prior.operation_id, prior.id);
    return { run, prior };
  }

  const first = await interruptAfterWrite();
  const second = await interruptAfterWrite();
  assert.deepEqual(keys, [first.prior.id, second.prior.id]);
  const invalid = new OpenAiFixture([
    { calls: call({ input: 'x', retry_of: second.prior.id }) },
    { calls: call({ input: 'changed', retry_of: first.prior.id }) },
    { calls: call({ input: 'x', retry_of: randomUUID() }) },
    { text: 'done' },
  ]);
  await execute(first.run.id, invalid, 2n);
  assert.equal(JSON.stringify(invalid.requests[3]?.input).match(/invalid_retry/g)?.length, 3);
  assert.equal(keys.length, 2);

  // The capability is withdrawn between loading the definition and the retry.
  const revoked = new OpenAiFixture([
    { calls: call({ input: 'x', retry_of: second.prior.id }), before: async () => { await setSupport(false); } },
    { before: async () => { throw new Error('provider unavailable'); } },
  ]);
  await assert.rejects(execute(second.run.id, revoked, 2n));
  assert.match(JSON.stringify(revoked.requests[1]?.input), /tool_unavailable/);
  assert.equal(keys.length, 2);

  // A new binding clears the attestation, and restoring it cannot revive an operation from the old binding.
  await setSupport(true);
  const credential = await request('/v1/credentials', 201, { ...auth, body: {
    binding_key: 'write', mechanism: 'bearer', allowed_origin: remote.origin, secret: randomUUID(),
  } });
  await request('/v1/mcp-servers/' + server.id, 200, { ...auth, method: 'PATCH', body: {
    auth: { scope: 'tenant', credential_id: credential.id, mechanism: 'bearer' },
  } });
  assert.equal((await request('/v1/tools/' + tool.id, 200, auth)).idempotency_key_supported, false);
  await setSupport(true);
  const rebound = new OpenAiFixture([{ calls: call({ input: 'x', retry_of: second.prior.id }) }, { text: 'done' }]);
  await execute(second.run.id, rebound, 3n);
  assert.match(JSON.stringify(rebound.requests[1]?.input), /tool_unavailable/);
  assert.equal(keys.length, 2);
  assert.deepEqual((await listInvocations(second.run.id)).map((row: { id: string }) => row.id), [second.prior.id]);
});

test('a contract changed after the durable start is recorded as failed without contacting the server', async (context) => {
  const remote = await startMockMcp(context);
  const listTool = (input: object) => remote.setList(() => ({ tools: [{
    name: 'write',
    inputSchema: {
      type: 'object',
      properties: { input, idempotency_key: { type: 'string' } },
      required: ['input', 'idempotency_key'],
    },
  }] }));
  listTool({ type: 'string' });
  const keys: unknown[] = [];
  remote.setCall((args) => {
    keys.push(args.idempotency_key);
    return { content: [{ type: 'text', text: 'written' }] };
  });
  const { submit, execute, request, auth, approveOrigin, dispatch_hook } = await setup(context, { MCP_ALLOW_LOOPBACK: 'true' });
  await approveOrigin(remote.origin);
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: { name: 'write', endpoint_url: remote.endpoint } });
  const server_path = '/v1/mcp-servers/' + server.id;
  const tool = (await request(server_path + '/tools', 200, auth)).items[0];
  const tool_path = '/v1/tools/' + tool.id;
  const patch = (path: string, body: object) => request(path, 200, { ...auth, method: 'PATCH', body });
  await patch(tool_path, { idempotency_key_supported: true });
  const credential = await request('/v1/credentials', 201, { ...auth, body: {
    binding_key: 'write', mechanism: 'bearer', allowed_origin: remote.origin, secret: randomUUID(),
  } });
  // Every interrupted model call charges a conservative input allowance, so repeated recovery needs a larger budget.
  const run = await submit({
    tools: [{ tool_id: tool.id, permission: 'allow' }],
    limits: { max_input_tokens: 500_000, max_total_tokens: 500_000 },
  });
  const listInvocations = async () => (await request('/v1/runs/' + run.id + '/tool-invocations', 200, auth)).items;
  const call = (input: object) => [{
    name: 'tool_' + tool.id.replaceAll('-', ''), arguments: JSON.stringify(input), call_id: randomUUID(),
  }];
  const interrupted = { before: async () => { throw new Error('provider unavailable'); } };

  await assert.rejects(execute(run.id, new OpenAiFixture([{ calls: call({ input: 'x' }) }, interrupted])));
  const [prior] = await listInvocations();
  assert.equal(prior.status, 'COMPLETED');
  assert.deepEqual(keys, [prior.id]);

  const changes = [
    () => patch(tool_path, { idempotency_key_supported: false }),
    async () => {
      listTool({ type: 'string', maxLength: 8 });
      await request(server_path + '/refresh', 200, { ...auth, method: 'POST' });
    },
    () => patch(server_path, { auth: { scope: 'tenant', credential_id: credential.id, mechanism: 'bearer' } }),
  ];
  let fence = 2n;
  for (const change of changes) {
    let contacts = 0;
    dispatch_hook.run = async () => {
      assert.equal((await listInvocations()).at(-1).status, 'STARTED');
      await change();
      contacts = remote.requests;
    };
    const retry = new OpenAiFixture([{ calls: call({ input: 'x', retry_of: prior.id }) }, interrupted]);
    await assert.rejects(execute(run.id, retry, fence++), { message: 'Runtime attempt failed' });
    assert.ok(contacts > 0);
    assert.equal(remote.requests, contacts);
    assert.match(JSON.stringify(retry.requests[1]?.input), /tool_unavailable/);
    const rejected = (await listInvocations()).at(-1);
    assert.deepEqual(
      [rejected.status, rejected.error, rejected.output, rejected.operation_id, rejected.retry_of],
      ['FAILED', 'tool_unavailable', { error: 'tool_unavailable' }, prior.id, prior.id],
    );

    // Restore the contract that the original operation was bound to.
    delete dispatch_hook.run;
    listTool({ type: 'string' });
    await patch(server_path, { auth: { scope: 'none' } });
    await patch(tool_path, { idempotency_key_supported: true });
  }
  assert.deepEqual(keys, [prior.id]);

  const unchanged = new OpenAiFixture([{ calls: call({ input: 'x', retry_of: prior.id }) }, { text: 'done' }]);
  await execute(run.id, unchanged, fence);
  assert.deepEqual(keys, [prior.id, prior.id]);
  assert.deepEqual((await listInvocations()).map((row: { status: string }) => row.status), [
    'COMPLETED', 'FAILED', 'FAILED', 'FAILED', 'COMPLETED',
  ]);
});

test('dispatch uses the credential that is active after the durable start', async (context) => {
  const remote = await startMockMcp(context);
  const { submit, execute, request, auth, output, approveOrigin, dispatch_hook } = await setup(context, {
    MCP_ALLOW_LOOPBACK: 'true',
  });
  await approveOrigin(remote.origin);
  const [original_secret, rotated_secret] = [randomUUID(), randomUUID()];
  const used: unknown[] = [];
  remote.setCall((_args, headers) => {
    used.push(headers.authorization);
    return { content: [{ type: 'text', text: 'done' }] };
  });

  for (const scope of ['tenant', 'subject']) {
    const credential = await request('/v1/credentials', 201, { ...auth, body: {
      binding_key: 'dispatch', mechanism: 'bearer', allowed_origin: remote.origin, secret: original_secret,
      ...(scope === 'subject' ? { subject_external_ref: 'worker' } : {}),
    } });
    const binding = scope === 'subject'
      ? { scope, discovery_subject_id: credential.subject_id, binding_key: 'dispatch', mechanism: 'bearer' }
      : { scope, credential_id: credential.id, mechanism: 'bearer' };
    const server = await request('/v1/mcp-servers', 201, {
      ...auth,
      body: { name: scope, endpoint_url: remote.endpoint, auth: binding },
    });
    const tool = (await request('/v1/mcp-servers/' + server.id + '/tools', 200, auth)).items[0];
    const name = 'tool_' + tool.id.replaceAll('-', '');
    const credential_path = '/v1/credentials/' + credential.id;
    const callOnce = async (change: () => Promise<unknown>) => {
      const run = await submit({ tools: [{ tool_id: tool.id, permission: 'allow' }] }, 'worker');
      const path = '/v1/runs/' + run.id + '/tool-invocations';
      let contacts = 0;
      dispatch_hook.run = async () => {
        assert.equal((await request(path, 200, auth)).items[0].status, 'STARTED');
        await change();
        contacts = remote.requests;
      };
      await execute(run.id, new OpenAiFixture([
        { calls: [{ name, arguments: '{"input":"x"}', call_id: 'one' }] },
        { text: 'done' },
      ]));
      const [invocation] = (await request(path, 200, auth)).items;
      return { invocation, contacts: remote.requests - contacts };
    };

    used.length = 0;
    const rotated = await callOnce(() => request(credential_path, 200, {
      ...auth, method: 'PATCH', body: { secret: rotated_secret },
    }));
    assert.equal(rotated.invocation.status, 'COMPLETED');
    assert.deepEqual(used, ['Bearer ' + rotated_secret]);

    const revoked = await callOnce(() => request(credential_path + '/revoke', 200, { ...auth, method: 'POST' }));
    assert.deepEqual([revoked.invocation.status, revoked.invocation.error], ['FAILED', 'tool_unavailable']);
    assert.equal(revoked.contacts, 0);
    assert.equal(used.length, 1);
  }
  assert.ok(!output().includes(original_secret) && !output().includes(rotated_secret));
});

test('model preflight reserves input and clamps output before sending a request', async (context) => {
  const { submit, execute, request, auth } = await setup(context);
  for (const limits of [{ max_input_tokens: 100 }, { max_total_tokens: 100 }]) {
    const run = await submit({ instructions: 'x'.repeat(512), limits });
    const fixture = new OpenAiFixture([]);
    await assert.rejects(execute(run.id, fixture), RunDeliveryRejected);
    assert.equal(fixture.requests.length, 0);
    assert.equal((await request('/v1/runs/' + run.id, 200, auth)).error.code, 'runtime_limit_exceeded');
    assert.deepEqual((await request('/v1/runs/' + run.id + '/model-invocations', 200, auth)).items, []);
  }

  const run = await submit({ output_schema: schema, limits: { max_total_tokens: 1000 } });
  const fixture = new OpenAiFixture([{ text: '{"count":2}' }]);
  await execute(run.id, fixture);
  const [model] = (await request('/v1/runs/' + run.id + '/model-invocations', 200, auth)).items;
  const { max_output_tokens, estimated_input_tokens, instructions, input, tools, output } = model.input;
  const projection = { instructions, input, tools, output };
  assert.equal(estimated_input_tokens, Buffer.byteLength(JSON.stringify(projection)) + 32);
  assert.equal(max_output_tokens, 1000 - estimated_input_tokens);
  assert.equal(fixture.requests[0]?.max_output_tokens, max_output_tokens);
  assert.equal(model.usage.input_tokens, 5);
});

test('sibling model calls share outstanding input reservations', async (context) => {
  const { submit, execute, request, auth, dependencies, alpha } = await setup(context);
  const run = await submit({
    limits: { max_input_tokens: 1100 },
    edges: [{ kind: 'delegation', placement: 'child', agent: { kind: 'inline', config } }],
  });
  const args = JSON.stringify({ input: 'x'.repeat(700) });
  const fixture = new OpenAiFixture([
    { calls: [
      { name: 'child', call_id: 'a', arguments: args },
      { name: 'child', call_id: 'b', arguments: args },
    ] },
    {
      text: 'one',
      before: async (signal) => {
        // Keep the first request in flight until the other child has made its reservation decision.
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        while (true) {
          deadline.throwIfAborted();
          const events = await dependencies.run_repository.listEvents(alpha.tenant_id, run.id, 0n, 32);
          if (events.some((event) => event.event_type === 'tool.failed')) {
            return;
          }
          await delay(10, undefined, { signal: deadline });
        }
      },
    },
    { text: 'two' },
  ]);
  await assert.rejects(execute(run.id, fixture), RunDeliveryRejected);
  assert.equal((await request('/v1/runs/' + run.id, 200, auth)).error.code, 'runtime_limit_exceeded');
  const rows = (await request('/v1/runs/' + run.id + '/model-invocations', 200, auth)).items;
  assert.equal(rows.length, 2);
  assert.ok(rows[1].input.estimated_input_tokens > 550);
  assert.ok(fixture.requests.length <= 2);
  const events = await dependencies.run_repository.listEvents(alpha.tenant_id, run.id, 0n, 32);
  const denied = events.findIndex((event) => event.event_type === 'tool.failed');
  assert.ok(denied > 0);
  assert.ok(events.slice(denied + 1).some((event) => event.event_type.startsWith('model.')));
});

test('cumulative limits guard simultaneous delegated calls, provider usage and native turns', async (context) => {
  const { submit, execute, request, auth } = await setup(context);
  const edge = { kind: 'delegation', placement: 'child', agent: { kind: 'inline', config } };
  const call = { name: 'child', call_id: 'a', arguments: '{"input":"count"}' };
  const cases = [
    { limits: { max_turns: 1 }, steps: [{ calls: [call] }, { text: 'child' }], calls: 2 },
    { limits: { max_model_invocations: 1 }, steps: [{ calls: [call] }], calls: 1 },
    { limits: { max_tool_invocations: 1 }, steps: [
      { calls: [call, { ...call, call_id: 'b' }] }, { text: 'child' },
    ], calls: 1 },
    {
      limits: { max_total_tokens: 1000 },
      steps: [{ text: 'overshoot', usage: { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 } }],
      calls: 1,
    },
    { limits: {}, steps: [{ calls: [call], missing_usage: true }], calls: 1 },
  ];
  for (const example of cases) {
    const run = await submit({ edges: [edge], limits: example.limits });
    const fixture = new OpenAiFixture(example.steps);
    await assert.rejects(execute(run.id, fixture), RunDeliveryRejected);
    const detail = await request('/v1/runs/' + run.id, 200, auth);
    assert.equal(detail.error.code, 'runtime_limit_exceeded');
    assert.ok(fixture.requests.length <= example.calls);
    const models = await request('/v1/runs/' + run.id + '/model-invocations', 200, auth);
    if (example.steps[0] && 'missing_usage' in example.steps[0]) {
      assert.equal(models.items[0].usage.total_tokens, null);
    }
  }
  const local = await submit({
    edges: [{ ...edge, agent: { kind: 'inline', config: { ...config, limits: { max_model_invocations: 1 } } } }],
  });
  const fixture = new OpenAiFixture([
    { calls: [call] },
    { text: 'child' },
    { calls: [{ ...call, call_id: 'b' }] },
    { text: 'parent done' },
  ]);
  assert.equal((await execute(local.id, fixture)).output, 'parent done');
  assert.match(JSON.stringify(fixture.requests[3]?.input), /delegation_limit_exceeded/);

  const retry = await submit({ limits: { max_model_invocations: 1 } });
  const interrupted = new OpenAiFixture([{ before: async () => { throw new Error('transient'); } }]);
  await assert.rejects(execute(retry.id, interrupted));
  await assert.rejects(execute(retry.id, interrupted, 2n), RunDeliveryRejected);
  assert.equal(interrupted.requests.length, 1);
});

test('a failed or cancelled delegate ends its attempt with correlated records', async (context) => {
  const { submit, execute, request, auth, dependencies, alpha } = await setup(context);
  const edges = [{ kind: 'delegation', placement: 'child', agent: { kind: 'inline', config } }];
  const call = { name: 'child', call_id: 'call_child', arguments: '{"input":"count"}' };
  const failed = await submit({ edges });
  const broken = new OpenAiFixture([{ calls: [call] }, { before: async () => { throw new Error('lost'); } }]);
  await assert.rejects(execute(failed.id, broken));
  assert.equal(broken.requests.length, 2);
  const path = '/v1/runs/' + failed.id;
  const agents = (await request(path + '/agent-invocations', 200, auth)).items;
  const [tool] = (await request(path + '/tool-invocations', 200, auth)).items;
  assert.equal(tool.status, 'FAILED');
  assert.equal(tool.error, 'delegation_failed');
  assert.deepEqual(tool.output, { error: 'delegation_failed' });
  assert.equal(tool.call_id, 'call_child');
  assert.equal(tool.parent_id, agents[0].id);
  assert.equal(agents[1].parent_id, agents[0].id);
  assert.equal(agents[1].origin_tool_id, tool.id);
  assert.equal(agents[1].error, 'delegation_failed');
  const events = await dependencies.run_repository.listEvents(alpha.tenant_id, failed.id, 0n, 50);
  assert.deepEqual(events.map((event) => event.event_type), [
    'run.queued', 'attempt.started', 'agent.started', 'model.started', 'model.completed', 'tool.started',
    'agent.started', 'model.started', 'model.unknown', 'agent.failed', 'tool.failed', 'agent.failed', 'attempt.failed',
  ]);

  const cancelled = await submit({ edges });
  const controller = new AbortController();
  const slow = new OpenAiFixture([{ calls: [call] }, { before: async (signal) => {
    controller.abort();
    signal.throwIfAborted();
  } }]);
  await assert.rejects(execute(cancelled.id, slow, 1n, controller.signal));
  assert.equal(slow.requests.length, 2);
  assert.equal((await request('/v1/runs/' + cancelled.id, 200, auth)).status, 'RUNNING');
  const [pending] = (await request('/v1/runs/' + cancelled.id + '/tool-invocations', 200, auth)).items;
  assert.equal(pending.status, 'STARTED');
});

test('bounded diagnostics mark long deltas and preserve the committed result', async (context) => {
  const { submit, execute, database, request, auth } = await setup(context);
  const run = await submit({});
  const text = 'a'.repeat(2048);
  const result = await execute(run.id, new OpenAiFixture([{ text }]));
  assert.equal(result.output, text);
  const attempt = (await request('/v1/runs/' + run.id + '/attempts', 200, auth)).items[0];
  const observations = await database.db.select().from(raw_run_events).where(eq(raw_run_events.attempt_id, attempt.id));
  const delta = observations.find((row) => row.event_type === 'output_text_delta');
  assert.deepEqual(delta?.payload, {
    model_id: (await request('/v1/runs/' + run.id + '/model-invocations', 200, auth)).items[0].id,
    item_id: 'resp_1_message',
    delta: text.slice(0, 1024),
    truncated: true,
  });
});

test('a stream beyond the raw event limit keeps its text, usage, output and session context', async (context) => {
  const { alpha, auth, request, dispatch, execute, database, dependencies } = await setup(context);
  const session = await request('/v1/sessions', 201, { ...auth, body: { agent: { kind: 'inline', config } } });
  const run = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { session_id: session.id, input: 'Stream a long answer' },
  });
  await dispatch.admitApiBatch(alpha.tenant_id, undefined, 8);
  const text = Array.from({ length: 300 }, (_, index) => String(index).padStart(4, '0')).join('');
  const usage = { input_tokens: 40, output_tokens: 300, total_tokens: 340 };
  const result = await execute(run.id, new OpenAiFixture([{ text, chunk_size: 4, usage }]));
  assert.equal(result.output, text);

  const raw = await database.db.select().from(raw_run_events).orderBy(raw_run_events.sequence);
  assert.deepEqual(raw.map((row) => row.sequence), Array.from({ length: 256 }, (_, index) => BigInt(index + 1)));
  assert.ok(raw.every((row) => row.event_type !== 'response_done'));

  const events = await dependencies.run_repository.listEvents(alpha.tenant_id, run.id, 0n, 500);
  const deltas = events.filter((event) => event.event_type === 'text.delta')
    .map((event) => (event.payload as { text: string }).text);
  assert.equal(deltas.join(''), text);
  assert.deepEqual(events.slice(-5).map((event) => event.event_type), [
    'model.completed', 'agent.completed', 'text.final', 'attempt.succeeded', 'run.succeeded',
  ]);
  const [model] = (await request('/v1/runs/' + run.id + '/model-invocations', 200, auth)).items;
  assert.equal(model.status, 'COMPLETED');
  assert.deepEqual(model.usage, usage);
  assert.match(JSON.stringify(model.output), new RegExp(text));
  const [stored] = await database.db.select().from(runs).where(eq(runs.id, run.id));
  assert.equal(stored?.status, 'SUCCEEDED');
  assert.match(JSON.stringify(stored?.runtime_context), new RegExp(text));
  assert.equal((await request('/v1/sessions/' + session.id, 200, auth)).active_run_id, null);
});

test('failed-attempt provisional text stays separate from the replacement result', async (context) => {
  const { submit, execute, dependencies, alpha } = await setup(context);
  const run = await submit({});
  const first = new OpenAiFixture([{ text: 'partial', interrupted: true }]);
  await assert.rejects(execute(run.id, first));
  const replacement = new OpenAiFixture([{ text: 'complete' }]);
  const result = await execute(run.id, replacement, 2n);
  assert.equal(result.output, 'complete');
  const events = await dependencies.run_repository.listEvents(alpha.tenant_id, run.id, 0n, 50);
  const provisional = events.filter((event) => event.event_type === 'text.delta');
  assert.equal(provisional.length, 2);
  assert.notEqual(provisional[0]?.attempt_id, provisional[1]?.attempt_id);
  assert.match(JSON.stringify(provisional[0]?.payload), /partial/);
  assert.match(JSON.stringify(provisional[1]?.payload), /complete/);
  assert.equal(events.filter((event) => event.event_type === 'text.final').length, 1);
});

test('a cancelled provider request stops before result commit and disconnect leaves execution active', async (context) => {
  const { submit, execute, request, auth, base_url } = await setup(context);
  const run = await submit({});
  const controller = new AbortController();
  const reached = createGate();
  const provider = new OpenAiFixture([{ before: async (signal) => {
    reached.resolve();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted();
  } }]);
  const execution = execute(run.id, provider, 1n, controller.signal);
  await reached.promise;
  const response = await fetch(base_url + '/v1/runs/' + run.id + '/events', {
    headers: { authorization: 'Bearer ' + auth.api_key },
  });
  await response.body?.cancel();
  assert.equal((await request('/v1/runs/' + run.id, 200, auth)).status, 'RUNNING');
  controller.abort();
  await assert.rejects(execution);
  assert.equal((await request('/v1/runs/' + run.id, 200, auth)).status, 'RUNNING');
  const replacement = new OpenAiFixture([{ text: 'replacement' }]);
  await execute(run.id, replacement, 2n);
  const models = await request('/v1/runs/' + run.id + '/model-invocations', 200, auth);
  assert.equal(models.items[0].status, 'UNKNOWN');
});

test('subject credentials, live catalogue checks and MCP errors are enforced at dispatch', async (context) => {
  const remote = await startMockMcp(context);
  const { submit, execute, request, auth, output, alpha, dispatch, approveOrigin } = await setup(context, {
    MCP_ALLOW_LOOPBACK: 'true',
    MCP_TOOL_TIMEOUT_MS: '500',
  });
  await approveOrigin(remote.origin);
  const discovery_secret = randomUUID();
  const subject_secret = randomUUID();
  const credentials = { binding_key: 'tools', mechanism: 'bearer', allowed_origin: remote.origin };
  const discovery = await request('/v1/credentials', 201, {
    ...auth,
    body: { ...credentials, subject_external_ref: 'discovery', secret: discovery_secret },
  });
  const subject = await request('/v1/credentials', 201, {
    ...auth,
    body: { ...credentials, subject_external_ref: 'worker', secret: subject_secret },
  });
  const server = await request('/v1/mcp-servers', 201, {
    ...auth,
    body: {
      name: 'subject',
      endpoint_url: remote.endpoint,
      auth: { scope: 'subject', discovery_subject_id: discovery.subject_id, binding_key: 'tools', mechanism: 'bearer' },
    },
  });
  const tool = (await request('/v1/mcp-servers/' + server.id + '/tools', 200, auth)).items[0];
  const settings = { tools: [{ tool_id: tool.id, permission: 'allow' }] };
  const name = 'tool_' + tool.id.replaceAll('-', '');
  const calls = [{ name, arguments: '{"input":"x"}', call_id: 'one' }];
  let count = 0;
  remote.setCall((args, headers) => {
    count++;
    assert.equal(headers.authorization, 'Bearer ' + subject_secret);
    assert.equal(args.idempotency_key, undefined);
    if (count === 1) {
      return { isError: true, content: [{ type: 'text', text: subject_secret }] };
    }
    if (count === 2) {
      return { content: [{ type: 'text', text: subject_secret }] };
    }
    return null;
  });
  const session = await request('/v1/sessions', 201, {
    ...auth,
    body: { agent: { kind: 'inline', config: { ...config, ...settings } }, subject_external_ref: 'worker' },
  });
  async function submitTurn(input: string) {
    const turn = await request('/v1/runs', 202, {
      ...auth,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { session_id: session.id, input },
    });
    await dispatch.admitApiBatch(alpha.tenant_id, undefined, 8);
    return turn;
  }
  const run = await submitTurn('First turn');
  const provider = new OpenAiFixture([
    { calls },
    { calls: [{ ...calls[0]!, call_id: 'two' }] },
    { calls: [{ ...calls[0]!, call_id: 'three' }] },
    { text: 'done' },
  ]);
  await execute(run.id, provider);
  const rows = await request('/v1/runs/' + run.id + '/tool-invocations', 200, auth);
  assert.deepEqual(rows.items.map((row: { status: string }) => row.status), ['FAILED', 'UNKNOWN', 'UNKNOWN']);
  assert.equal(count, 3);
  assert.ok(!JSON.stringify([provider.requests, rows, output()]).includes(subject_secret));
  for (const identity of ['missing', 'worker']) {
    const denied = identity === 'worker' ? await submitTurn('Second turn') : await submit(settings, identity);
    const fixture = new OpenAiFixture([{
      calls,
      before: async () => {
        if (identity === 'worker') {
          await request('/v1/credentials/' + subject.id + '/revoke', 200, { ...auth, method: 'POST' });
        }
      },
    }, { text: 'denied' }]);
    await execute(denied.id, fixture);
    assert.match(JSON.stringify(fixture.requests[1]?.input), /tool_unavailable/);
  }
  assert.equal(count, 3);
  await request('/v1/tools/' + tool.id, 200, { ...auth, method: 'PATCH', body: { enabled: false } });
  const disabled_turn = await submitTurn('Disabled tool');
  const unavailable = new OpenAiFixture([]);
  await assert.rejects(execute(disabled_turn.id, unavailable), RunDeliveryRejected);
  assert.equal(unavailable.requests.length, 0);
  assert.equal((await request('/v1/runs/' + disabled_turn.id, 200, auth)).error.code, 'unsupported_graph');
  await request('/v1/tools/' + tool.id, 200, { ...auth, method: 'PATCH', body: { enabled: true } });
  const stale = await submit(settings, 'discovery');
  const changed = new OpenAiFixture([{
    calls,
    before: async () => {
      remote.setList(() => ({ tools: [{ name: 'one', inputSchema: {
        type: 'object', properties: { input: { type: 'integer' } }, required: ['input'],
      } }] }));
      await request('/v1/mcp-servers/' + server.id + '/refresh', 200, { ...auth, method: 'POST' });
    },
  }, { text: 'stale' }]);
  await execute(stale.id, changed);
  assert.match(JSON.stringify(changed.requests[1]?.input), /tool_unavailable/);
  assert.equal(count, 3);
  const disabled = await submit(settings);
  await request('/v1/tools/' + tool.id, 200, { ...auth, method: 'PATCH', body: { enabled: false } });
  const blocked = new OpenAiFixture([]);
  await assert.rejects(execute(disabled.id, blocked), RunDeliveryRejected);
  assert.equal(blocked.requests.length, 0);
});

test('API policy pins the optional task deadline and preserves the legacy per-attempt timeout', async (context) => {
  const { submit, request, auth, dispatch, alpha } = await setup(context);
  const run = await submit({ limits: { timeout_ms: 10_000, max_attempts: 5 } });
  const reservation = await dispatch.reserve(alpha.tenant_id);
  assert.equal(reservation?.run_id, run.id);
  assert.equal(reservation?.policy.attempt_timeout_ms, 10_000);
  assert.equal(reservation?.policy.max_attempts, 5);
  assert.ok(reservation);
  assert.equal(Object.hasOwn(reservation.policy, 'task_timeout_ms'), false);
  assert.equal(await dispatch.prepare(reservation), true);
  await dispatch.finish(reservation, { kind: 'accepted', task_id: randomUUID() });
  const timed = await submit({ limits: { run_timeout_ms: 30_000, attempt_timeout_ms: 45_000 } });
  const prepared = await dispatch.reserve(alpha.tenant_id);
  assert.ok(prepared);
  assert.equal(prepared.run_id, timed.id);
  assert.deepEqual(prepared.policy, {
    max_attempts: 3,
    max_suspensions: 0,
    attempt_timeout_ms: 45_000,
    task_timeout_ms: 30_000,
    retry_base_ms: 250,
    retry_cap_ms: 2000,
  });
  for (const limits of [
    { run_timeout_ms: 0 },
    { run_timeout_ms: 3_600_001 },
    { timeout_ms: 1000, attempt_timeout_ms: 2000 },
  ]) {
    await request('/v1/runs', 400, {
      ...auth,
      headers: { 'idempotency-key': randomUUID() },
      body: { agent: { kind: 'inline', config: { ...config, limits } }, input: 'test' },
    });
  }
  await request('/v1/agents', 400, {
    ...auth,
    body: { name: 'invalid', config: { ...config, output_schema: { ...schema, required: [] } } },
  });
});

test('session turns restore native child results and structured output across workers and retries', async (context) => {
  const { alpha, auth, request, dispatch, execute, database } = await setup(context);
  const session = await request('/v1/sessions', 201, {
    ...auth,
    body: {
      agent: {
        kind: 'inline',
        config: {
          ...config,
          output_schema: schema,
          edges: [{
            kind: 'delegation',
            placement: 'child',
            description: 'Count the items',
            agent: { kind: 'inline', config: { ...config, instructions: 'Private child instruction' } },
          }],
        },
      },
    },
  });
  async function submit(input: unknown) {
    const run = await request('/v1/runs', 202, {
      ...auth,
      body: { session_id: session.id, input },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    await dispatch.admitApiBatch(alpha.tenant_id, undefined, 8);
    return run.id;
  }

  const first = await submit('First question');
  const initial = new OpenAiFixture([
    { calls: [{ name: 'child', arguments: '{"input":"count"}', call_id: 'call_child' }] },
    { text: 'Child answer' },
    { text: '{"count":2}' },
  ]);
  assert.deepEqual((await execute(first, initial)).output, { count: 2 });
  const second = await submit({ question: 'Second question' });
  const failed = new OpenAiFixture([{ before: async () => { throw new Error('Lost response'); } }]);
  await assert.rejects(execute(second, failed));
  assert.equal((await request('/v1/sessions/' + session.id, 200, auth)).active_run_id, second);
  const retried = new OpenAiFixture([{ text: '{"count":3}' }]);
  await execute(second, retried, 2n);
  const third = await submit('Third question');
  const next = new OpenAiFixture([{ text: '{"count":4}' }]);
  await execute(third, next);
  const history = next.requests[0]?.input;
  assert.ok(Array.isArray(history));
  assert.equal(history[0].content, 'First question');
  assert.equal(history[1].arguments, '{"input":"count"}');
  assert.equal(history[3].content[0].text, '{"count":2}');
  assert.deepEqual(history.map((item) => item.role ?? item.type), [
    'user', 'function_call', 'function_call_output', 'assistant', 'user', 'assistant', 'user',
  ]);
  assert.equal(history[1].call_id, history[2].call_id);
  assert.match(JSON.stringify(history[2]), /Child answer/);
  assert.equal(history[4].content, '{"question":"Second question"}');
  const retry_input = retried.requests[0]?.input;
  assert.ok(Array.isArray(retry_input));
  assert.deepEqual(retry_input.slice(0, 4), history.slice(0, 4));
  assert.match(JSON.stringify(retried.requests[0]?.input), /recovery_facts/);
  assert.doesNotMatch(JSON.stringify(history), /Private child instruction|private-fixture-metadata|recovery_facts/);
  assert.equal(next.requests[0]?.store, false);
  const stored = await database.db.select().from(runs).where(eq(runs.session_id, session.id)).orderBy(runs.session_sequence);
  assert.equal(stored.length, 3);
  assert.doesNotMatch(JSON.stringify(stored[1]?.runtime_context), /First question|Child answer|recovery_facts/);
  assert.doesNotMatch(JSON.stringify(stored[2]?.runtime_context), /First question|Second question|Child answer/);
  assert.equal(initial.requests.length, 3);
  assert.equal(next.requests.length, 1);
});

test('complete history must fit before provider dispatch and corrupt turns fail closed', async (context) => {
  const { alpha, auth, request, dispatch, execute, database } = await setup(context);
  const session = await request('/v1/sessions', 201, {
    ...auth,
    body: { agent: { kind: 'inline', config: { ...config, limits: { max_input_tokens: 1600 } } } },
  });
  const path = '/v1/sessions/' + session.id;
  async function submit(input: string) {
    const run = await request('/v1/runs', 202, {
      ...auth,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { session_id: session.id, input },
    });
    await dispatch.admitApiBatch(alpha.tenant_id, undefined, 8);
    return run.id;
  }
  const first = await submit('first');
  await execute(first, new OpenAiFixture([{ text: 'x'.repeat(1400) }]));
  const [committed] = await database.db.select().from(runs).where(eq(runs.id, first));
  const blocked = await submit('second');
  const fixture = new OpenAiFixture([]);
  await assert.rejects(execute(blocked, fixture), RunDeliveryRejected);
  assert.equal(fixture.requests.length, 0);
  assert.equal((await request('/v1/runs/' + blocked, 200, auth)).error.code, 'runtime_limit_exceeded');
  const [after] = await database.db.select().from(runs).where(eq(runs.id, first));
  assert.deepEqual(after?.runtime_context, committed?.runtime_context);
  await request(path + '/resume', 200, { ...auth, method: 'POST' });
  await database.db.update(runs).set({ runtime_context: { format: 'unsupported' } }).where(eq(runs.id, first));
  const corrupt = await submit('third');
  await assert.rejects(execute(corrupt, fixture), RunDeliveryRejected);
  assert.equal(fixture.requests.length, 0);
  assert.equal((await request('/v1/runs/' + corrupt, 200, auth)).error.code, 'invalid_runtime_result');
  assert.equal((await request(path, 200, auth)).paused_by_run_id, corrupt);
});

test('stateless reasoning survives worker replacement without replaying a managed MCP call', async (context) => {
  const remote = await startMockMcp(context);
  let calls = 0;
  remote.setCall(() => {
    calls++;
    return { content: [{ type: 'text', text: 'recorded once' }] };
  });
  const { alpha, auth, request, dispatch, execute, database, output, approveOrigin } = await setup(context, {
    MCP_ALLOW_LOOPBACK: 'true',
  });
  await approveOrigin(remote.origin);
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: { name: 'writer', endpoint_url: remote.endpoint } });
  const tool = (await request('/v1/mcp-servers/' + server.id + '/tools', 200, auth)).items[0];
  const session = await request('/v1/sessions', 201, {
    ...auth,
    body: {
      agent: {
        kind: 'inline',
        config: {
          ...config,
          runtime: { kind: 'openai_agents', model: 'o4-mini' },
          tools: [{ tool_id: tool.id, permission: 'allow' }],
        },
      },
    },
  });
  async function submit(input: string) {
    const run = await request('/v1/runs', 202, {
      ...auth,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { session_id: session.id, input },
    });
    await dispatch.admitApiBatch(alpha.tenant_id, undefined, 8);
    return run.id;
  }

  const first = await submit('Write once');
  const initial = new OpenAiFixture([
    {
      reasoning: 'opaque-first-token',
      calls: [{ name: 'tool_' + tool.id.replaceAll('-', ''), arguments: '{"input":"one"}', call_id: 'write-one' }],
    },
    { reasoning: 'opaque-reply-token', text: 'Written' },
  ]);
  assert.equal((await execute(first, initial)).output, 'Written');
  assert.deepEqual(initial.requests[0]?.include, ['reasoning.encrypted_content']);
  const same_turn = initial.requests[1]?.input;
  assert.ok(Array.isArray(same_turn));
  assert.equal(same_turn[1].encrypted_content, 'opaque-first-token');
  assert.equal(same_turn[1].id, undefined);
  const path = '/v1/sessions/' + session.id;
  const state = await request(path, 200, auth);
  assert.equal(state.status, 'OPEN');
  assert.equal(state.active_run_id, null);
  const tools = await request('/v1/runs/' + first + '/tool-invocations', 200, auth);
  assert.equal(tools.items.length, 1);
  assert.equal(tools.items[0].status, 'COMPLETED');

  const second = await submit('What happened?');
  const next = new OpenAiFixture([{ text: 'It was written' }]);
  assert.equal((await execute(second, next)).output, 'It was written');
  const body = next.requests[0];
  assert.ok(body && Array.isArray(body.input));
  assert.equal(body.store, false);
  assert.equal(body.conversation, undefined);
  assert.equal(body.previous_response_id, undefined);
  assert.deepEqual(body.input.map((item) => item.role ?? item.type), [
    'user', 'reasoning', 'function_call', 'function_call_output', 'reasoning', 'assistant', 'user',
  ]);
  assert.deepEqual(body.input[1], { type: 'reasoning', summary: [], encrypted_content: 'opaque-first-token' });
  assert.deepEqual(body.input[4], { type: 'reasoning', summary: [], encrypted_content: 'opaque-reply-token' });
  assert.equal(body.input[0].content, 'Write once');
  assert.equal(body.input[2].call_id, 'write-one');
  assert.equal(body.input[3].call_id, 'write-one');
  assert.deepEqual(body.input[3].output, [{ type: 'input_text', text: 'recorded once' }]);
  assert.equal(body.input[5].content[0].text, 'Written');
  assert.equal(body.input[6].content, 'What happened?');
  assert.equal(calls, 1);
  const stored = await database.db.select().from(runs).where(eq(runs.session_id, session.id)).orderBy(runs.session_sequence);
  assert.equal(stored.length, 2);
  assert.doesNotMatch(JSON.stringify(stored.map((row) => row.runtime_context)), /private-reasoning|private-fixture-metadata/);
  assert.doesNotMatch(JSON.stringify(stored[1]?.runtime_context), /opaque-|Write once|recorded once/);
  const models = await database.db.select().from(model_invocations);
  const events = await database.db.select().from(raw_run_events);
  assert.match(JSON.stringify(events.map((event) => event.payload)), /"type":"reasoning"/);
  const views = await request(path + '/runs', 200, auth);
  const inspection = await request('/v1/runs/' + first + '/model-invocations', 200, auth);
  assert.doesNotMatch(JSON.stringify([models, events.map((event) => event.payload), views, inspection, output()]), /opaque-|private-reasoning/);

  const first_context = stored[0]?.runtime_context;
  assert.ok(first_context && typeof first_context === 'object' && !Array.isArray(first_context));
  assert.ok('items' in first_context && Array.isArray(first_context.items));
  const orphan = { ...first_context, items: first_context.items.filter((_item: unknown, index: number) => index !== 2) };
  await database.db.update(runs).set({ runtime_context: orphan }).where(eq(runs.id, first));
  const blocked = await submit('Corrupt history');
  const rejected = new OpenAiFixture([]);
  await assert.rejects(execute(blocked, rejected), RunDeliveryRejected);
  assert.equal(rejected.requests.length, 0);
  assert.equal((await request('/v1/runs/' + blocked, 200, auth)).error.code, 'invalid_runtime_result');
});
