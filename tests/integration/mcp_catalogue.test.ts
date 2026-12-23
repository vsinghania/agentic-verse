import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';

import { version as uuidVersion } from 'uuid';

import { AgentService } from '../../src/agent/agent_service.js';
import { AgentRepository } from '../../src/agent/repositories/agent_repository.js';
import { setupControlPlane } from '../support/control_plane.js';
import { mockTool, startMockMcp } from '../support/mock_mcp.js';

test('discovers and reconciles a paginated MCP catalogue without granting new tool access', { timeout: 30_000 }, async (context) => {
  const remote = await startMockMcp(context);
  const { request, provision, database } = await setupControlPlane(context, {
    MCP_ALLOWED_ORIGINS: remote.origin,
    MCP_ALLOW_LOOPBACK: 'true',
  });
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const auth = { api_key: alpha.api_key };
  remote.useStreamedLists();
  remote.setList(({ cursor }) => cursor === 'second'
    ? { tools: [mockTool('two')] }
    : { tools: [mockTool('one')], nextCursor: 'second' });

  const server = await request('/v1/mcp-servers', 201, {
    ...auth, body: { name: 'Discovery fixture', endpoint_url: remote.endpoint },
  });
  const server_path = `/v1/mcp-servers/${server.id}`;
  const first = await request(`${server_path}/tools`, 200, auth);
  assert.equal(first.items.length, 2);
  const one = first.items.find((tool: { native_name: string }) => tool.native_name === 'one');
  const two = first.items.find((tool: { native_name: string }) => tool.native_name === 'two');
  assert.deepEqual([server.id, one.id, two.id].map(uuidVersion), [7, 7, 7]);
  assert.equal(one.retry_safety, 'unknown');
  assert.equal(one.status, 'available');
  await request(`${server_path}/tools`, 404, { api_key: beta.api_key });
  await request(`/v1/tools/${one.id}`, 404, { api_key: beta.api_key });
  await request(`/v1/tools/${one.id}`, 200, {
    ...auth, method: 'PATCH', body: { enabled: false, retry_safety: 'read_only' },
  });

  const config = { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Test',
    tools: [{ permission: 'allow', tool_id: one.id }] };
  await request('/v1/agents', 404, { ...auth, body: { name: 'Foreign ref', config: {
    ...config, edges: [{ kind: 'delegation', placement: 'missing', agent: { kind: 'registered', id: randomUUID() } }],
  } } });
  await request('/v1/agents', 400, { api_key: beta.api_key, body: { name: 'Foreign tool', config } });
  const agent = await request('/v1/agents', 201, { ...auth, body: { name: 'Agent', config } });

  remote.setList(() => ({
    tools: [
      { ...mockTool('one', 'Updated'), inputSchema: { type: 'object', properties: { number: { type: 'number' } } } },
      mockTool('three'),
    ],
  }));
  await request(`${server_path}/refresh`, 200, { ...auth, method: 'POST' });
  const updated = await request(`/v1/tools/${one.id}`, 200, auth);
  assert.equal(updated.description, 'Updated');
  assert.deepEqual(updated.input_schema.properties, { number: { type: 'number' } });
  assert.equal(updated.retry_safety, 'read_only');
  assert.equal(updated.status, 'disabled');
  const missing = await request(`/v1/tools/${two.id}`, 200, auth);
  assert.equal(missing.status, 'unavailable');

  const graph = await new AgentService(new AgentRepository(database.db)).resolveAgentGraph(alpha.context, {
    kind: 'registered', scope: 'local', id: agent.id, version: 1,
  });
  assert.deepEqual(graph.nodes[0]?.tools, [{ tool_id: one.id, permission: 'allow' }]);
  assert.ok(!JSON.stringify(graph).includes('input_schema'));

  remote.setList(() => ({ tools: [mockTool('one'), mockTool('two'), mockTool('three')] }));
  await request(`${server_path}/refresh`, 200, { ...auth, method: 'POST' });
  assert.equal((await request(`/v1/tools/${two.id}`, 200, auth)).status, 'available');
  assert.equal((await request(`/v1/tools/${one.id}`, 200, auth)).status, 'disabled');
  assert.equal((await request(`${server_path}/tools`, 200, auth)).items.length, 3);

  const gate = new EventEmitter();
  const started = once(gate, 'started');
  const release = once(gate, 'release');
  let held = false;
  remote.setList(async () => {
    if (!held) {
      held = true;
      gate.emit('started');
      await release;
      return { tools: [mockTool('stale')] };
    }
    return { tools: [mockTool('newest')] };
  });

  const in_flight = request(`${server_path}/refresh`, 409, { ...auth, method: 'POST' });
  try {
    await started;
    await request(server_path, 200, {
      ...auth, method: 'PATCH', body: { endpoint_url: remote.endpoint, name: 'New configuration' },
    });
  } finally {
    gate.emit('release');
  }
  await in_flight;
  const catalogue = await request(`${server_path}/tools`, 200, auth);
  assert.deepEqual(catalogue.items.filter((tool: { status: string }) => tool.status === 'available')
    .map((tool: { native_name: string }) => tool.native_name), ['newest']);
  const remote_calls = remote.requests;
  await request(server_path, 200, { ...auth, method: 'PATCH', body: { status: 'disabled' } });
  await request(`${server_path}/refresh`, 409, { ...auth, method: 'POST' });
  assert.equal(remote.requests, remote_calls);
  const disabled = await request(`${server_path}/tools`, 200, auth);
  assert.ok(disabled.items.every((tool: { status: string }) => tool.status === 'disabled'));
  await request(server_path, 200, { ...auth, method: 'PATCH', body: { status: 'active' } });
  assert.ok(remote.requests > remote_calls);

});

test('keeps discovery atomic across invalid snapshots, timeouts and credential egress failures', { timeout: 35_000 }, async (context) => {
  const remote = await startMockMcp(context);
  const other = await startMockMcp(context);
  const { request, provision, output } = await setupControlPlane(context, {
    MCP_ALLOWED_ORIGINS: [remote.origin, other.origin].join(','),
    MCP_ALLOW_LOOPBACK: 'true',
    MCP_DISCOVERY_TIMEOUT_MS: '650',
  });
  const alpha = await provision('customer', 'Alpha');
  const auth = { api_key: alpha.api_key };
  const secret = randomUUID();
  const credential = await request('/v1/credentials', 201, { ...auth, body: {
    binding_key: 'discovery', mechanism: 'api_key', allowed_origin: remote.origin, secret,
    subject_external_ref: 'operator',
  } });
  const binding = {
    scope: 'subject', mechanism: 'api_key', binding_key: 'discovery', discovery_subject_id: credential.subject_id,
  };
  const input = { name: 'Subject server', endpoint_url: remote.endpoint, auth: binding };
  await request('/v1/mcp-servers', 400, { ...auth, body: { ...input, auth: {
    scope: 'subject', mechanism: 'api_key', binding_key: 'discovery',
  } } });
  await request('/v1/mcp-servers', 400, { ...auth, body: { ...input, endpoint_url: other.endpoint } });
  await request('/v1/mcp-servers', 400, { ...auth, body: { ...input, endpoint_url: 'https://unapproved.example/mcp' } });
  assert.equal(remote.requests, 0);
  assert.equal(other.requests, 0);

  remote.setList(({ headers }) => {
    assert.ok(headers['x-api-key'] === secret);
    return { tools: [mockTool('original')] };
  });
  const server = await request('/v1/mcp-servers', 201, { ...auth, body: input });
  const path = `/v1/mcp-servers/${server.id}`;
  const first = await request(`${path}/tools`, 200, auth);

  remote.setList(({ cursor }) => cursor
    ? { tools: [{ name: 'broken', inputSchema: { type: 'array' } }] }
    : { tools: [mockTool('partial')], nextCursor: 'broken-page' });
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  await request('/v1/mcp-servers', 502, { ...auth, body: input });
  assert.equal((await request('/v1/mcp-servers', 200, auth)).items.length, 1);
  assert.deepEqual(await request(`${path}/tools`, 200, auth), first);

  remote.setList(() => ({ tools: [mockTool('reflected', `Credential: ${secret}`)] }));
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  remote.setList(() => ({ tools: [mockTool('invalid_text', 'Invalid\0text')] }));
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  remote.setList(() => ({ tools: [], nextCursor: 'repeated' }));
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  remote.setList(() => ({ tools: [mockTool('too_large', 'x'.repeat(1024 * 1024))] }));
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  remote.setList(() => null);
  await request(`${path}/refresh`, 503, { ...auth, method: 'POST' });
  remote.setList(({ response }) => {
    response.writeHead(307, { location: other.endpoint }).end();
    return null;
  });
  await request(`${path}/refresh`, 502, { ...auth, method: 'POST' });
  assert.equal(other.requests, 0);
  assert.deepEqual(await request(`${path}/tools`, 200, auth), first);

  await request(`/v1/credentials/${credential.id}/revoke`, 200, { ...auth, method: 'POST' });
  const requests_before_revoked_call = remote.requests;
  await request(`${path}/refresh`, 400, { ...auth, method: 'POST' });
  assert.equal(remote.requests, requests_before_revoked_call);
  assert.ok(!output().includes(secret));
});
