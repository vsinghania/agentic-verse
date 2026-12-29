import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TenantService } from '../../src/tenant/tenant_service.js';
import type { TenantRepositoryInterface } from '../../src/tenant/repositories/tenant_repository_interface.js';
import type { ToolRepositoryInterface } from '../../src/tool/repositories/tool_repository_interface.js';
import type { ToolWithServerStatus } from '../../src/tool/tool.types.js';
import { ToolService } from '../../src/tool/tool_service.js';

const tenant = { tenant_id: 'tenant', kind: 'customer' as const };

const transactions = { execute: unexpected, requireTransaction: unexpected };

function unexpected(): never {
  throw new Error('Unexpected repository call');
}

test('the tenant service reports current identity and preserves lookup failures', async () => {
  const failure = new Error('connection lost');
  const repository: TenantRepositoryInterface = {
    provisionTenant: unexpected,
    reserveTenant: unexpected,
    activateTenant: unexpected,
    findTenant: unexpected,
    listTenants: unexpected,
    lockTenant: unexpected,
    updateTenant: unexpected,
    findActiveKey: unexpected,
    listKeys: unexpected,
    issueKey: unexpected,
    revokeKey: unexpected,
    findActiveTenant: async (tenant_id) => {
      if (tenant_id === 'broken') {
        throw failure;
      }
      return tenant_id === tenant.tenant_id ? tenant : undefined;
    },
  };
  const service = new TenantService(repository, transactions);

  assert.deepEqual(await service.findActiveTenant('tenant'), tenant);
  assert.equal(await service.findActiveTenant('suspended'), undefined);
  await assert.rejects(service.findActiveTenant('broken'), (error) => error === failure);
});

test('only an enabled, available tool with an executable schema and active server is executable', async () => {
  const input_schema = {
    type: 'object',
    properties: { input: { type: 'string', maxLength: 8 } },
    required: ['input'],
    additionalProperties: false,
  };
  const stored: ToolWithServerStatus = {
    id: 'tool',
    tenant_id: tenant.tenant_id,
    type: 'mcp',
    mcp_server_id: 'server',
    native_name: 'write',
    description: null,
    input_schema,
    output_schema: null,
    retry_safety: 'non_idempotent',
    idempotency_key_supported: false,
    available: true,
    enabled: true,
    server_status: 'active',
    server_revision: 3,
    created_at: new Date(0),
    updated_at: new Date(0),
  };
  let row: ToolWithServerStatus | undefined = stored;
  const scopes: string[] = [];
  const repository: ToolRepositoryInterface = {
    findToolIds: unexpected,
    reconcileCatalogue: unexpected,
    listTools: unexpected,
    updateTool: unexpected,
    updateToolAtRevision: unexpected,
    resetIdempotencySupport: unexpected,
    findTool: async (tenant_id) => {
      scopes.push(tenant_id);
      return row;
    },
  };
  const service = new ToolService(repository, { acquire: unexpected, acquireActive: unexpected }, transactions);

  assert.deepEqual(await service.findExecutableTool(tenant, 'tool'), {
    id: 'tool',
    mcp_server_id: 'server',
    native_name: 'write',
    description: null,
    input_schema,
    retry_safety: 'non_idempotent',
    idempotency_key_supported: false,
  });
  const unusable: (Partial<ToolWithServerStatus> | undefined)[] = [
    undefined,
    { enabled: false },
    { available: false },
    { server_status: 'disabled' },
    { mcp_server_id: null },
    // Keyed execution needs a schema that accepts the key.
    { idempotency_key_supported: true },
  ];
  for (const change of unusable) {
    row = change && { ...stored, ...change };
    assert.equal(await service.findExecutableTool(tenant, 'tool'), undefined, JSON.stringify(change));
  }
  assert.deepEqual(new Set(scopes), new Set([tenant.tenant_id]));
});
