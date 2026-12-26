import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ManagedMcp } from '../../src/mcp_server/adapters/managed_mcp.js';
import { McpEgressPolicy } from '../../src/mcp_server/adapters/mcp_egress_policy.js';
import type { McpServerRecord } from '../../src/mcp_server/mcp_server.types.js';
import type { McpServerRepositoryInterface } from '../../src/mcp_server/repositories/mcp_server_repository_interface.js';
import type { ToolRepositoryInterface } from '../../src/tool/repositories/tool_repository_interface.js';
import type { ToolWithServerStatus } from '../../src/tool/tool.types.js';

const tenant = { tenant_id: 'tenant', kind: 'customer' as const };
const input_schema = {
  type: 'object',
  properties: { input: { type: 'string', maxLength: 8 } },
  required: ['input'],
  additionalProperties: false,
};

function unexpected(): never {
  throw new Error('Unexpected repository call');
}

function setup(keyed_ids: string[] = []) {
  const now = new Date();
  const issued = new Set<object>();
  const tool: ToolWithServerStatus = {
    id: 'tool',
    tenant_id: tenant.tenant_id,
    type: 'mcp',
    mcp_server_id: 'server',
    native_name: 'write',
    description: null,
    input_schema,
    output_schema: null,
    retry_safety: 'unknown',
    available: true,
    enabled: true,
    server_status: 'active',
    created_at: now,
    updated_at: now,
  };
  const server: McpServerRecord = {
    id: 'server',
    tenant_id: tenant.tenant_id,
    name: 'server',
    endpoint_url: 'https://tools.example/mcp',
    auth: { scope: 'none' },
    status: 'active',
    transport: 'streamable_http',
    revision: 1,
    discovered_at: now,
    created_at: now,
    updated_at: now,
  };
  const tools: ToolRepositoryInterface = {
    findToolIds: unexpected,
    reconcileCatalogue: unexpected,
    listTools: unexpected,
    updateTool: unexpected,
    async findTool() {
      // PostgreSQL JSONB decodes to a new object on every read.
      const row = structuredClone(tool);
      issued.add(row.input_schema);
      return row;
    },
  };
  const servers: McpServerRepositoryInterface = {
    createServer: unexpected,
    replaceCatalogue: unexpected,
    updateMetadata: unexpected,
    listServers: unexpected,
    async findServer() {
      return structuredClone(server);
    },
  };
  const managed = new ManagedMcp(
    tools,
    servers,
    { resolveCredential: unexpected },
    new McpEgressPolicy(['https://tools.example'], false),
    1000,
    keyed_ids,
  );
  return { managed, tool, server, issued };
}

// Count issued schemas still reachable from the adapter. This covers any validator cache without relying on GC.
function countRetained(root: object, issued: ReadonlySet<object>): number {
  const seen = new Set<object>();
  const pending: unknown[] = [root];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' && typeof value !== 'function' || seen.has(value)) {
      continue;
    }
    seen.add(value);
    if (value instanceof Map) {
      pending.push(...value.keys(), ...value.values());
    } else if (value instanceof Set) {
      pending.push(...value);
    }
    for (const field of Object.values(Object.getOwnPropertyDescriptors(value))) {
      pending.push(field.value);
    }
  }
  return Array.from(issued).filter((schema) => seen.has(schema)).length;
}

test('repeated tool loads and preparations retain no compiled schemas', async () => {
  const { managed, issued } = setup();
  const definition = await managed.loadTool(tenant, 'tool');
  assert.ok(definition);
  for (let index = 0; index < 100; index++) {
    assert.equal((await managed.loadTool(tenant, 'tool'))?.definition_hash, definition.definition_hash);
  }
  for (let index = 0; index < 50; index++) {
    assert.ok(await managed.prepareTool(tenant, null, definition, { input: 'x' }));
  }
  assert.equal(issued.size, 151);
  assert.equal(countRetained(managed, issued), 0);
});

test('repeated schema failures retain nothing and leave later valid schemas usable', async () => {
  const { managed, tool, issued } = setup();
  const unsupported = [
    { type: 'object', properties: { input: { type: 'nope' } } },
    { type: 'object', properties: { input: { type: 'string', unknownKeyword: true } } },
    { type: 'object', properties: { input: { type: 'string', pattern: '(a+)+$' } } },
    { type: 'object', properties: { input: { $ref: '#' } } },
    { type: 'object' },
    { type: 'array', items: { type: 'string' } },
  ];
  for (const schema of unsupported) {
    tool.input_schema = schema;
    for (let index = 0; index < 20; index++) {
      assert.equal(await managed.loadTool(tenant, 'tool'), undefined, JSON.stringify(schema));
    }
  }
  assert.equal(issued.size, unsupported.length * 20);
  assert.equal(countRetained(managed, issued), 0);

  // A remote schema can claim any identifier, including one that Ajv or an earlier definition already uses.
  for (const maxLength of [8, 9]) {
    tool.input_schema = {
      ...input_schema,
      $id: 'http://json-schema.org/draft-07/schema',
      properties: { input: { type: 'string', maxLength } },
    };
    assert.deepEqual((await managed.loadTool(tenant, 'tool'))?.schema, tool.input_schema);
  }
  tool.input_schema = input_schema;
  assert.ok(await managed.loadTool(tenant, 'tool'));
});

test('preparation rejects changed definitions and revoked tool or server state', async () => {
  const { managed, tool, server } = setup();
  const definition = await managed.loadTool(tenant, 'tool');
  assert.ok(definition);
  const prepare = () => managed.prepareTool(tenant, null, definition, { input: 'x' });
  assert.ok(await prepare());
  assert.equal(await managed.prepareTool(tenant, null, definition, { input: 'x', idempotency_key: 'fake' }), undefined);

  tool.input_schema = { ...input_schema, properties: { input: { type: 'integer' } } };
  assert.equal(await prepare(), undefined);
  const changed = await managed.loadTool(tenant, 'tool');
  assert.deepEqual(changed?.schema, tool.input_schema);
  assert.notEqual(changed?.definition_hash, definition.definition_hash);
  tool.input_schema = { ...input_schema, properties: { input: { type: 'nope' } } };
  assert.equal(await prepare(), undefined);
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);
  tool.input_schema = input_schema;
  assert.ok(await prepare());

  const revocations = [
    () => { tool.enabled = false; },
    () => { tool.available = false; },
    () => { tool.server_status = 'disabled'; },
    () => { server.status = 'disabled'; },
    () => { server.endpoint_url = 'https://tools.example/other'; },
  ];
  const original = { tool: { ...tool }, server: { ...server } };
  for (const revoke of revocations) {
    revoke();
    assert.equal(await prepare(), undefined, revoke.toString());
    Object.assign(tool, original.tool);
    Object.assign(server, original.server);
    assert.ok(await prepare());
  }
});

test('keyed tools require an unambiguous idempotency key parameter', async () => {
  const { managed, tool } = setup(['tool']);
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);
  const properties = { ...input_schema.properties, idempotency_key: { type: 'string' } };
  const required = ['input', 'idempotency_key'];
  tool.input_schema = { ...input_schema, properties, required };
  assert.equal((await managed.loadTool(tenant, 'tool'))?.keyed, true);
  tool.input_schema = { ...input_schema, properties: { ...properties, retry_of: { type: 'string' } }, required };
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);
});
