import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { and, eq } from 'drizzle-orm';
import { version as uuidVersion } from 'uuid';

import { AgentService } from '../../src/agent/agent_service.js';
import { agents, agent_versions } from '../../src/agent/repositories/agent.schema.js';
import { AgentRepository } from '../../src/agent/repositories/agent_repository.js';
import { agent_config } from '../../src/agent/agent.schemas.js';
import type { AgentConfig, AgentSelector, RegisteredSelector } from '../../src/agent/agent.types.js';
import { PostgresError } from '../../src/platform/database/postgres_error.js';
import { setupControlPlane } from '../support/control_plane.js';

function config(instructions: string, patch: Partial<AgentConfig> = {}): AgentConfig {
  return agent_config.parse({ runtime: { kind: 'openai_agents', model: 'fixture' }, instructions, ...patch });
}

function registered(id: string, version?: number, scope: 'local' | 'global' = 'local'): RegisteredSelector {
  return { kind: 'registered', scope, id, version };
}

function inline(instructions: string, patch: Partial<AgentConfig> = {}): AgentSelector {
  return { kind: 'inline', config: config(instructions, patch) };
}

test('publishes immutable versions and pins bounded typed graphs with tenant-owned references', { timeout: 30_000 }, async (context) => {
  const { provision, request, database, output } = await setupControlPlane(context);
  const db = database.db;
  const service = new AgentService(new AgentRepository(db));
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const auth = { api_key: alpha.api_key };
  const foreign = { api_key: beta.api_key };
  const policy = await request('/v1/instruction-policies', 201, {
    ...auth, body: { name: 'Style', instructions: 'Original policy' },
  });

  const leaf = await request('/v1/agents', 201, {
    ...auth, body: { name: 'Leaf', config: config('Leaf v1', { instruction_policy_ids: [policy.id] }) },
  });
  const leaf_path = `/v1/agents/${leaf.id}`;
  await request(leaf_path, 404, foreign);
  await request(`${leaf_path}/versions/1`, 404, foreign);
  await request('/v1/agents', 400, {
    ...foreign, body: { name: 'Foreign policy', config: config('Invalid', { instruction_policy_ids: [policy.id] }) },
  });
  await request('/v1/agents', 404, {
    ...foreign, body: { name: 'Foreign agent', config: config('Invalid', {
      edges: [{ placement: 'foreign', kind: 'delegation', agent: registered(leaf.id) }],
    }) },
  });
  assert.deepEqual((await request('/v1/agents', 200, foreign)).items, []);

  await request(leaf_path, 200, { ...auth, method: 'PATCH', body: { description: 'Changed metadata' } });
  assert.equal((await request(`${leaf_path}/versions`, 200, auth)).items.length, 1);
  const concurrent = await Promise.all(Array.from({ length: 5 }, (_, index) => request(
    `${leaf_path}/versions`, 201, { ...auth, body: { config: config(`Published ${index}`) } },
  )));
  assert.deepEqual(concurrent.map((version) => version.version).sort(), [2, 3, 4, 5, 6]);
  const leaf_record = await request(leaf_path, 200, auth);
  assert.equal(leaf_record.default_version.version, 6);
  const page = await request(`${leaf_path}/versions?limit=2`, 200, auth);
  assert.equal(page.next_cursor, 2);
  const next = await request(`${leaf_path}/versions?limit=2&after=${page.next_cursor}`, 200, auth);
  assert.deepEqual(next.items.map((item: { version: number }) => item.version), [3, 4]);
  assert.equal((await request(`${leaf_path}/versions/1`, 200, auth)).config.instructions, 'Leaf v1');
  await assert.rejects(
    db.update(agent_versions).set({ config: config('Mutation attempt') }).where(eq(agent_versions.id, leaf.default_version_id)),
    (error) => PostgresError.isConstraint(error, '23514', 'agent_versions_immutable'),
  );
  const foreign_agent = await service.createAgent(beta.context, { name: 'Foreign', description: null, config: config('B') });
  await assert.rejects(
    db.update(agents).set({ default_version_id: foreign_agent.default_version_id }).where(eq(agents.id, leaf.id)),
    (error) => PostgresError.isConstraint(error, '23503', 'agents_default_version_fk'),
  );

  const root = inline('Entry', {
    edges: [
      { placement: 'first', kind: 'handoff', agent: registered(leaf.id, 1) },
      { placement: 'second', kind: 'delegation', agent: registered(leaf.id, 1) },
      { placement: 'codex', kind: 'delegation', agent: inline('Other runtime', {
        runtime: { kind: 'codex', model: 'fixture', reasoning_effort: 'low' },
      }) },
    ],
  });
  const pinned = await service.resolveAgentGraph(alpha.context, root);
  assert.equal(pinned.entry_node_id, 'root');
  assert.deepEqual(pinned.nodes.map((node) => [node.node_id, node.agent_version_id]), [
    ['root', null], ['root/first', leaf.default_version_id], ['root/second', leaf.default_version_id], ['root/codex', null],
  ]);
  assert.deepEqual(pinned.edges.map((edge) => edge.kind), ['handoff', 'delegation', 'delegation']);
  assert.equal(pinned.nodes[1]?.instruction_policies[0]?.instructions, 'Original policy');

  const policy_path = `/v1/instruction-policies/${policy.id}`;
  await request(policy_path, 200, { ...auth, method: 'PATCH', body: { instructions: 'Revised policy' } });
  const repinned = await service.resolveAgentGraph(alpha.context, root);
  assert.equal(repinned.nodes[1]?.instruction_policies[0]?.instructions, 'Revised policy');
  assert.equal(pinned.nodes[1]?.instruction_policies[0]?.instructions, 'Original policy');
  await request(policy_path, 200, { ...auth, method: 'PATCH', body: { enabled: false } });
  await assert.rejects(service.resolveAgentGraph(alpha.context, root), { code: 'invalid_input' });
  await assert.rejects(service.resolveAgentGraph(alpha.context, inline('Cross-runtime', {
    edges: [{ placement: 'bad', kind: 'handoff', agent: inline('Codex', { runtime: { kind: 'codex', model: 'fixture' } }) }],
  })), { code: 'invalid_input' });

  const branch = await service.createAgent(alpha.context, {
    name: 'Branch', description: null, config: config('Branch', {
      edges: [{ placement: 'return', kind: 'handoff', agent: registered(leaf.id) }],
    }),
  });
  await service.publishVersion(alpha.context, leaf.id, config('Native cycle', {
    edges: [{ placement: 'forward', kind: 'handoff', agent: registered(branch.id) }],
  }));
  const cycle = await service.resolveAgentGraph(alpha.context, registered(leaf.id));
  assert.equal(cycle.nodes.length, 2);
  assert.equal(cycle.edges.at(-1)?.to_node_id, 'root');
  await assert.rejects(service.publishVersion(alpha.context, leaf.id, config('Delegation cycle', {
    edges: [{ placement: 'invalid', kind: 'delegation', agent: registered(branch.id) }],
  })), { code: 'invalid_input' });
  assert.equal((await request(leaf_path, 200, auth)).default_version.version, 7);

  let wide = inline('Leaf placement');
  for (let layer = 0; layer < 3; layer++) {
    wide = inline('Too many placements', {
      edges: Array.from({ length: 5 }, (_, index) => ({ placement: `child-${index}`, kind: 'delegation', agent: wide })),
    });
  }
  await assert.rejects(service.resolveAgentGraph(alpha.context, wide), { code: 'invalid_input' });

  await context.test('decodes raw selectors and rejects malformed persisted configuration safely', async () => {
    const selected = await service.resolveAgentGraph(alpha.context, { kind: 'registered', id: leaf.id });
    assert.equal(selected.nodes[0]?.agent_id, leaf.id);
    assert.throws(() => service.resolveAgentGraph(alpha.context, { kind: 'registered', id: 'invalid' }), {
      code: 'invalid_input',
    });
    await request('/v1/agents', 400, {
      ...auth, body: { name: 'Invalid', config: { ...config('valid'), unexpected: true } },
    });

    const agent_id = randomUUID();
    const version_id = randomUUID();
    await db.transaction(async (transaction) => {
      await transaction.insert(agents).values({
        id: agent_id,
        tenant_id: alpha.tenant_id,
        name: 'Corrupt record',
        default_version_id: version_id,
      });
      await transaction.insert(agent_versions).values({
        id: version_id,
        tenant_id: alpha.tenant_id,
        agent_id,
        version: 1,
        config: { instructions: 'persisted-config-marker' },
      });
    });

    await assert.rejects(service.resolveAgentGraph(alpha.context, registered(agent_id)), {
      message: 'Invalid stored agent configuration',
    });
    const failure = await request(`/v1/agents/${agent_id}/versions/1`, 500, auth);
    assert.deepEqual(failure, { error: { code: 'internal_error', message: 'Internal server error' } });
    assert.doesNotMatch(output(), /persisted-config-marker|Invalid stored agent configuration/);
  });
});

test('imports portable global graphs once per tenant and upgrades without moving dependency defaults', { timeout: 30_000 }, async (context) => {
  const { provision, request, database } = await setupControlPlane(context);
  const db = database.db;
  const service = new AgentService(new AgentRepository(db));
  const platform = await provision('platform', 'Registry');
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');
  const platform_auth = { api_key: platform.api_key };
  const auth = { api_key: alpha.api_key };

  const platform_policy = await request('/v1/instruction-policies', 201, {
    ...platform_auth, body: { name: 'Private policy', instructions: 'Private platform text' },
  });
  await request('/v1/agents', 400, {
    ...platform_auth, body: { name: 'Nonportable', config: config('Requires policy', {
      instruction_policy_ids: [platform_policy.id],
    }) },
  });
  const leaf = await request('/v1/agents', 201, {
    ...platform_auth, body: { name: 'Global leaf', config: config('Global dependency v1') },
  });
  const root = await request('/v1/agents', 201, {
    ...platform_auth, body: { name: 'Global root', config: config('Global root v1', {
      edges: [{ placement: 'leaf', kind: 'delegation', agent: registered(leaf.id, 1) }],
    }) },
  });
  const browse = await request('/v1/global-agents', 200, auth);
  assert.equal(browse.items.length, 2);
  await request(`/v1/global-agents/${root.id}`, 200, auth);
  await request(`/v1/global-agents/${root.id}`, 404, { ...auth, method: 'PATCH', body: { name: 'Forbidden rename' } });
  await request(`/v1/agents/${root.id}/versions`, 404, { ...auth, body: { config: config('Foreign publication') } });
  assert.deepEqual((await request('/v1/agents', 200, auth)).items, []);

  const global_ref = registered(root.id, undefined, 'global');
  const preview = await service.createAgent(beta.context, {
    name: 'Preview', description: null, config: config('Preview only', {
      edges: [{ placement: 'global', kind: 'delegation', agent: global_ref }],
    }),
  });
  const before_pin = await db.select({ id: agents.id }).from(agents).where(eq(agents.tenant_id, beta.tenant_id));
  assert.deepEqual(before_pin, [{ id: preview.id }]);
  const first = await Promise.all(Array.from({ length: 6 }, () => service.resolveAgentGraph(alpha.context, global_ref)));
  const initial = first[0];
  assert.ok(initial);
  assert.ok(first.every((graph) => graph.nodes[0]?.agent_version_id === initial.nodes[0]?.agent_version_id));
  const [alpha_root, alpha_leaf] = initial.nodes;
  assert.ok(alpha_root?.agent_id && alpha_leaf?.agent_id);
  assert.deepEqual([root.id, root.default_version_id, alpha_root.agent_id, alpha_root.agent_version_id].map((id) => {
    assert.ok(id);
    return uuidVersion(id);
  }), [7, 7, 7, 7]);
  assert.notEqual(alpha_root.agent_id, root.id);
  assert.notEqual(alpha_leaf.agent_id, leaf.id);
  const alpha_copies = await db.select().from(agents).where(eq(agents.tenant_id, alpha.tenant_id));
  assert.equal(alpha_copies.length, 2);
  const alpha_versions = await db.select().from(agent_versions).where(eq(agent_versions.tenant_id, alpha.tenant_id));
  assert.equal(alpha_versions.length, 2);
  assert.equal(alpha_versions.find((row) => row.agent_id === alpha_root.agent_id)?.source_agent_version_id, root.default_version_id);
  assert.equal(alpha_copies.find((row) => row.id === alpha_leaf.agent_id)?.source_agent_id, leaf.id);

  const separate = await service.resolveAgentGraph(beta.context, global_ref);
  assert.notEqual(separate.nodes[0]?.agent_id, alpha_root.agent_id);
  const leaf_v2 = await request(`/v1/agents/${leaf.id}/versions`, 201, {
    ...platform_auth, body: { config: config('Global dependency v2') },
  });
  await request(`/v1/agents/${root.id}/versions`, 201, {
    ...platform_auth, body: { config: config('Global root v2', {
      edges: [{ placement: 'leaf', kind: 'delegation', agent: registered(leaf.id, leaf_v2.version) }],
    }) },
  });

  assert.deepEqual(await service.resolveAgentGraph(alpha.context, global_ref), initial);
  await assert.rejects(service.resolveAgentGraph(alpha.context, registered(root.id, 2, 'global')), { code: 'conflict' });
  const upgraded = await request(`/v1/agents/${alpha_root.agent_id}/upgrade`, 200, {
    ...auth, body: { source_version: 2 },
  });
  assert.equal(upgraded.version, 2);
  await request(`/v1/agents/${alpha_root.agent_id}/upgrade`, 409, {
    ...auth, body: { source_version: 2 },
  });
  const after = await service.resolveAgentGraph(alpha.context, global_ref);
  assert.equal(after.nodes[0]?.instructions, 'Global root v2');
  assert.equal(after.nodes[1]?.instructions, 'Global dependency v2');
  assert.equal(after.nodes[1]?.agent_id, alpha_leaf.agent_id);

  const leaf_default = await request(`/v1/agents/${alpha_leaf.agent_id}`, 200, auth);
  assert.equal(leaf_default.default_version_id, alpha_leaf.agent_version_id);
  const exact = await service.resolveAgentGraph(alpha.context, registered(alpha_root.agent_id, 1));
  assert.deepEqual(exact, initial);
  const old_local = await db.select().from(agent_versions).where(and(
    eq(agent_versions.tenant_id, alpha.tenant_id), eq(agent_versions.agent_id, alpha_root.agent_id),
  ));
  assert.equal(old_local.length, 2);
  await request('/v1/global-agents/import', 404, { ...auth, method: 'POST' });
});
