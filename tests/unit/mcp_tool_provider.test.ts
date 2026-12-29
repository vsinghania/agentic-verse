import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ValidationError } from '../../src/lib/app_error.js';
import { McpToolProvider } from '../../src/mcp_server/adapters/mcp_tool_provider.js';
import { McpEgressPolicy } from '../../src/mcp_server/adapters/mcp_egress_policy.js';
import type { McpServerRecord } from '../../src/mcp_server/mcp_server.types.js';
import type { McpServerRepositoryInterface } from '../../src/mcp_server/repositories/mcp_server_repository_interface.js';
import type { ToolRepositoryInterface } from '../../src/tool/repositories/tool_repository_interface.js';
import { ToolService } from '../../src/tool/tool_service.js';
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

function setup() {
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
    idempotency_key_supported: false,
    available: true,
    enabled: true,
    server_status: 'active',
    server_revision: 1,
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
    updateToolAtRevision: unexpected,
    resetIdempotencySupport: unexpected,
    async findTool() {
      if (failures.tool) {
        throw failures.tool;
      }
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
      if (failures.server) {
        throw failures.server;
      }
      return structuredClone(server);
    },
  };
  const failures: { tool?: Error; server?: Error; credential?: Error } = {};
  const approval = { check: async (origin: string) => origin === 'https://tools.example' };
  const managed = new McpToolProvider(
    new ToolService(tools, { acquire: unexpected, acquireActive: unexpected }, { execute: unexpected }),
    servers,
    {
      async resolveCredential() {
        if (failures.credential) {
          throw failures.credential;
        }
        return new Headers({ authorization: 'Bearer fixture' });
      },
    },
    new McpEgressPolicy({ isOriginEnabled: (origin) => approval.check(origin) }, false),
    1000,
  );
  return { managed, tool, server, issued, approval, failures };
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
    () => { tool.idempotency_key_supported = true; },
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
  const { managed, tool } = setup();
  tool.idempotency_key_supported = true;
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);
  const properties = { ...input_schema.properties, idempotency_key: { type: 'string' } };
  const required = ['input', 'idempotency_key'];
  tool.input_schema = { ...input_schema, properties, required };
  assert.equal((await managed.loadTool(tenant, 'tool'))?.keyed, true);
  tool.input_schema = { ...input_schema, properties: { ...properties, retry_of: { type: 'string' } }, required };
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);

  const unsupported = [
    { ...input_schema, properties, required: ['input'] },
    { ...input_schema, required },
    { ...input_schema, properties: { ...properties, idempotency_key: { type: 'integer' } }, required },
    { ...input_schema, properties: { ...properties, idempotency_key: { type: ['string', 'null'] } }, required },
  ];
  for (const schema of unsupported) {
    tool.input_schema = schema;
    assert.equal(await managed.loadTool(tenant, 'tool'), undefined, JSON.stringify(schema));
  }

  // Classification is no evidence of a key contract, and a required key is never left for the model to choose.
  tool.idempotency_key_supported = false;
  tool.retry_safety = 'idempotent';
  tool.input_schema = { ...input_schema, properties, required };
  assert.equal(await managed.loadTool(tenant, 'tool'), undefined);
  tool.input_schema = { ...input_schema, properties, required: ['input'] };
  assert.equal((await managed.loadTool(tenant, 'tool'))?.keyed, false);
});

test('origin approval is read again after preparation and an unavailable registry fails closed', async () => {
  const { managed, approval } = setup();
  const definition = await managed.loadTool(tenant, 'tool');
  assert.ok(definition);
  const prepare = () => managed.prepareTool(tenant, null, definition, { input: 'x' });
  const approve = approval.check;
  const denials = [
    async () => false,
    async () => { throw new Error('registry connection lost'); },
  ];
  for (const deny of denials) {
    approval.check = approve;
    const prepared = await prepare();
    assert.ok(prepared);
    approval.check = deny;
    assert.equal(await prepare(), undefined);
    // Any connection attempt would report connection_failed instead.
    assert.deepEqual(await prepared.invoke(null, AbortSignal.timeout(1000)), {
      status: 'FAILED',
      output: { error: 'tool_unavailable' },
      error: 'tool_unavailable',
    });
  }
});

test('a prepared call confirms the live contract before connecting and fails closed', async () => {
  const { managed, tool, server, failures } = setup();
  tool.input_schema = {
    ...input_schema,
    properties: { ...input_schema.properties, idempotency_key: { type: 'string' } },
    required: ['input', 'idempotency_key'],
  };
  tool.idempotency_key_supported = true;
  server.auth = { scope: 'tenant', credential_id: 'original', mechanism: 'bearer' };
  const definition = await managed.loadTool(tenant, 'tool');
  assert.ok(definition);
  const original = { tool: { ...tool }, server: { ...server } };
  const changes = [
    () => { tool.idempotency_key_supported = false; },
    () => { tool.enabled = false; },
    () => { tool.available = false; },
    () => { tool.server_status = 'disabled'; },
    () => { tool.input_schema = { ...tool.input_schema, additionalProperties: true }; },
    () => { tool.retry_safety = 'read_only'; },
    () => { server.status = 'disabled'; },
    () => { server.endpoint_url = 'https://tools.example/other'; },
    () => { server.auth = { scope: 'tenant', credential_id: 'credential', mechanism: 'bearer' }; },
    () => { failures.tool = new Error('tool store unavailable'); },
    () => { failures.server = new Error('server store unavailable'); },
    () => { failures.credential = new ValidationError('No active credential'); },
    () => { failures.credential = new Error('credential store unavailable'); },
  ];
  for (const change of changes) {
    const prepared = await managed.prepareTool(tenant, null, definition, { input: 'x' });
    assert.ok(prepared);
    change();
    // Any connection attempt would report connection_failed instead.
    assert.deepEqual(await prepared.invoke('operation', AbortSignal.timeout(1000)), {
      status: 'FAILED',
      output: { error: 'tool_unavailable' },
      error: 'tool_unavailable',
    }, change.toString());
    Object.assign(tool, original.tool);
    Object.assign(server, original.server);
    delete failures.tool;
    delete failures.server;
    delete failures.credential;
  }
});
