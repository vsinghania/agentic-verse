import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { performance } from 'node:perf_hooks';

import pg from 'pg';

import { launchApi } from '../support/api_process.js';

import { createTestDatabase, migrate, migrateThrough } from '../support/postgres.js';

async function startApi(context: TestContext, database_url: string, env: NodeJS.ProcessEnv = {}) {
  const api = launchApi(context, { DATABASE_URL: database_url, ...env });
  const port = await api.waitForListening();

  return {
    ...api,
    fetch: (path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(4_000) }),
  };
}

async function stopApi(api: ReturnType<typeof launchApi>): Promise<void> {
  api.child.kill('SIGTERM');
  assert.deepEqual(await api.exited, { code: 0, signal: null }, api.output());
  assert.match(api.output(), /API process stopped/);
}

async function checkHealth(api: Awaited<ReturnType<typeof startApi>>): Promise<void> {
  const health = await api.fetch('/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  const ready = await api.fetch('/readyz');
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready' });
}

test('applies and reapplies the tenant migration and preserves data across API restart', { timeout: 45_000 }, async (context) => {
  const database_url = await createTestDatabase(context);
  const client = new pg.Client({
    connectionString: database_url,
    connectionTimeoutMillis: 3_000,
    query_timeout: 5_000,
  });
  const tenant_id = randomUUID();

  await client.connect();
  try {
    const before_migration = await startApi(context, database_url);
    await checkHealth(before_migration);
    const unmigrated = await client.query(
      "SELECT to_regclass('public.tenants') AS tenants, to_regnamespace('drizzle') AS migrations",
    );
    assert.deepEqual(unmigrated.rows, [{ tenants: null, migrations: null }]);
    await stopApi(before_migration);

    await migrateThrough(client, '0000_tenants');

    const columns = await client.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'tenants'
       ORDER BY ordinal_position`,
    );
    assert.deepEqual(
      columns.rows.map((column) => [column.column_name, column.data_type, column.is_nullable]),
      [
        ['id', 'uuid', 'NO'],
        ['name', 'text', 'NO'],
        ['status', 'text', 'NO'],
        ['limits', 'jsonb', 'NO'],
        ['retention_policy', 'jsonb', 'NO'],
        ['created_at', 'timestamp with time zone', 'NO'],
        ['updated_at', 'timestamp with time zone', 'NO'],
      ],
    );

    const api = await startApi(context, database_url);
    await checkHealth(api);
    const inserted = await client.query('INSERT INTO tenants (id, name) VALUES ($1, $2) RETURNING *', [
      tenant_id,
      'Test tenant',
    ]);
    const tenant = inserted.rows[0];
    assert.ok(tenant);
    assert.equal(tenant.status, 'active');
    assert.deepEqual(tenant.limits, {});
    assert.deepEqual(tenant.retention_policy, {});
    assert.ok(tenant.created_at instanceof Date);
    assert.deepEqual(tenant.updated_at, tenant.created_at);

    await assert.rejects(
      client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenant_id, 'Duplicate']),
      { code: '23505', constraint: 'tenants_pkey' },
    );
    await assert.rejects(
      client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [randomUUID(), ' \t\n']),
      { code: '23514', constraint: 'tenants_name_nonempty' },
    );
    await assert.rejects(
      client.query("INSERT INTO tenants (id, name, status) VALUES ($1, 'Test', 'pending')", [randomUUID()]),
      { code: '23514', constraint: 'tenants_status_valid' },
    );
    await assert.rejects(
      client.query("UPDATE tenants SET limits = '[]' WHERE id = $1", [tenant_id]),
      { code: '23514', constraint: 'tenants_limits_object' },
    );
    await assert.rejects(
      client.query("UPDATE tenants SET retention_policy = 'null' WHERE id = $1", [tenant_id]),
      { code: '23514', constraint: 'tenants_retention_policy_object' },
    );
    await client.query("INSERT INTO tenants (id, name, status) VALUES ($1, $2, 'disabled')", [
      randomUUID(),
      tenant.name,
    ]);

    await stopApi(api);
    await migrateThrough(client, '0006_m1_identity_constraints');
    await migrateThrough(client, '0007_m2_execution');
    const run_id = randomUUID();
    await client.query(`
      INSERT INTO runs (id, tenant_id, source, pinned_graph, entry_node_id, input, idempotency_key, request_hash,
        el_capitan_task_id)
      VALUES ($1, $2, 'api', '{}', 'root', 'null', 'prior-m2-key', 'prior-m2-fingerprint', 'prior-m2-task')
    `, [run_id, tenant_id]);
    await client.query(`
      INSERT INTO dispatch_outbox (tenant_id, run_id, status, attempt_count)
      VALUES ($1, $2, 'DISPATCHED', 2)
    `, [tenant_id, run_id]);

    await migrateThrough(client, '0008_m2_terminal_observation');
    await migrateThrough(client, '0009_m3_invocations');
    await migrate(database_url);
    await migrate(database_url);
    const run = await client.query(`
      SELECT r.id, r.el_capitan_task_id, r.el_capitan_terminal_status, d.attempt_count, d.policy
      FROM runs r JOIN dispatch_outbox d ON d.tenant_id = r.tenant_id AND d.run_id = r.id
      WHERE r.tenant_id = $1
    `, [tenant_id]);
    assert.deepEqual(run.rows, [{
      id: run_id, el_capitan_task_id: 'prior-m2-task', el_capitan_terminal_status: null, attempt_count: 2,
      policy: { max_attempts: 3, max_suspensions: 0, attempt_timeout_ms: 30_000, retry_base_ms: 250, retry_cap_ms: 2000 },
    }]);
    const scan_index = await client.query(`
      SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'runs_unconfirmed_bound_scan'
    `);
    assert.match(scan_index.rows[0]?.indexdef, /el_capitan_task_id IS NOT NULL.*el_capitan_terminal_status IS NULL/);
    const restarted = await startApi(context, database_url);
    await checkHealth(restarted);
    const stored = await client.query('SELECT * FROM tenants WHERE id = $1', [tenant_id]);
    assert.deepEqual(stored.rows, [{ ...tenant, kind: 'customer' }]);
    const history = await client.query('SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations');
    assert.deepEqual(history.rows, [{ count: 15 }]);
    const tables = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    assert.deepEqual(tables.rows.map((row) => row.tablename), [
      'agent_invocations', 'agent_versions', 'agents', 'credentials', 'dispatch_outbox', 'instruction_policies',
      'mcp_egress_origins', 'mcp_servers', 'model_invocations', 'operator_api_keys',
      'raw_run_events', 'run_attempts', 'run_events', 'runs', 'sessions', 'subjects', 'tenant_api_keys',
      'tenant_mappings', 'tenant_provisionings', 'tenants', 'tool_invocations', 'tools',
    ]);
    await stopApi(restarted);
  } finally {
    await client.end();
  }
});

async function startUnresponsiveSocket(context: TestContext) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  context.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return {
    server,
    database_url: `postgresql://user:private-db-credential@127.0.0.1:${address.port}/unavailable`,
  };
}

test('keeps liveness independent and bounds readiness on a stalled connection', { timeout: 10_000 }, async (context) => {
  const { database_url } = await startUnresponsiveSocket(context);
  const api = await startApi(context, database_url, { DB_CONNECT_TIMEOUT_MS: '200' });

  const health = await api.fetch('/healthz');
  assert.equal(health.status, 200);
  await health.json();

  const start_ms = performance.now();
  const response = await api.fetch('/readyz');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: { code: 'database_unavailable', message: 'Database is unavailable' },
  });
  assert.ok(performance.now() - start_ms < 2_000);
  assert.doesNotMatch(api.output(), /private-db-credential|stack/);
  await stopApi(api);
});

test('enforces the shutdown deadline while a readiness request is in flight', { timeout: 10_000 }, async (context) => {
  const { server, database_url } = await startUnresponsiveSocket(context);
  const api = await startApi(context, database_url, {
    DB_CONNECT_TIMEOUT_MS: '5000',
    SHUTDOWN_TIMEOUT_MS: '150',
  });
  const connected = once(server, 'connection', { signal: AbortSignal.timeout(3_000) });
  const request = api.fetch('/readyz').catch(() => undefined);
  await connected;
  api.child.kill('SIGTERM');

  assert.deepEqual(await api.exited, { code: 1, signal: null });
  assert.match(api.output(), /API shutdown timed out/);
  assert.equal(await request, undefined);
});

test('upgrades an existing M1 database while preserving UUIDv4 records and provenance', { timeout: 30_000 }, async (context) => {
  const database_url = await createTestDatabase(context);
  const client = new pg.Client({ connectionString: database_url });
  await client.connect();
  try {
    await migrateThrough(client, '0005_mcp_server_state');
    const platform = randomUUID();
    const tenant = randomUUID();
    const source_agent = randomUUID();
    const source_version = randomUUID();
    const local_agent = randomUUID();
    const local_version = randomUUID();
    await client.query(
      "INSERT INTO tenants (id, name, kind) VALUES ($1, 'Registry', 'platform'), ($2, 'Customer', 'customer')",
      [platform, tenant],
    );
    await client.query('BEGIN');
    await client.query(
      "INSERT INTO agents (id, tenant_id, name, default_version_id) VALUES ($1, $2, 'Source', $3)",
      [source_agent, platform, source_version],
    );
    await client.query(
      "INSERT INTO agent_versions (id, tenant_id, agent_id, version, config) VALUES ($1, $2, $3, 1, '{}')",
      [source_version, platform, source_agent],
    );
    await client.query(
      "INSERT INTO agents (id, tenant_id, name, default_version_id, source_agent_id) VALUES ($1, $2, 'Local', $3, $4)",
      [local_agent, tenant, local_version, source_agent],
    );
    await client.query(
      `INSERT INTO agent_versions (id, tenant_id, agent_id, version, config, source_agent_version_id)
       VALUES ($1, $2, $3, 1, '{}', $4)`,
      [local_version, tenant, local_agent, source_version],
    );
    await client.query('COMMIT');

    const old_subject = await client.query(
      "INSERT INTO subjects (tenant_id, external_ref) VALUES ($1, 'legacy') RETURNING id, uuid_extract_version(id) AS version",
      [tenant],
    );
    assert.equal(old_subject.rows[0].version, 4);
    const stored_credential = await client.query(
      `INSERT INTO credentials
        (id, tenant_id, binding_key, mechanism, allowed_origin, encryption_key_id, encrypted_secret, revoked_at)
       VALUES ($1, $2, 'legacy', 'bearer', 'https://example.test', 'fixture', 'opaque-fixture', now())
       RETURNING id, subject_id, binding_key, revoked_at`,
      [randomUUID(), tenant],
    );

    await migrate(database_url);
    await migrate(database_url);

    const imported = await client.query(
      `SELECT a.id, a.default_version_id, a.source_agent_id, v.source_agent_version_id,
              uuid_extract_version(a.id) AS uuid_version
       FROM agents a JOIN agent_versions v ON a.default_version_id = v.id WHERE a.id = $1`,
      [local_agent],
    );
    assert.deepEqual(imported.rows, [{
      id: local_agent, default_version_id: local_version, source_agent_id: source_agent,
      source_agent_version_id: source_version, uuid_version: 4,
    }]);
    const credentials = await client.query('SELECT id, subject_id, binding_key, revoked_at FROM credentials');
    assert.deepEqual(credentials.rows, stored_credential.rows);
    assert.deepEqual((await client.query('SELECT id FROM subjects WHERE id = $1', [old_subject.rows[0].id])).rows, [
      { id: old_subject.rows[0].id },
    ]);
    const new_subject = await client.query(
      "INSERT INTO subjects (tenant_id, external_ref) VALUES ($1, 'new') RETURNING uuid_extract_version(id) AS version",
      [tenant],
    );
    assert.deepEqual(new_subject.rows, [{ version: 7 }]);

    const indexes = await client.query(
      'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = ANY($2::text[])',
      ['public', ['agents', 'credentials', 'mcp_servers']],
    );
    const names = indexes.rows.map((row) => row.indexname);
    assert.ok(!names.some((name) => ['agents_list', 'credentials_list', 'mcp_servers_list',
      'credentials_tenant_binding', 'credentials_subject_binding'].includes(name)));
    for (const constraint of [
      'agents_tenant_identity', 'mcp_servers_tenant_identity', 'credentials_tenant_identity',
      'credentials_scope_binding_unique',
    ]) {
      assert.ok(names.includes(constraint));
    }
    await assert.rejects(client.query(
      `INSERT INTO credentials (id, tenant_id, binding_key, mechanism, allowed_origin, encryption_key_id, encrypted_secret)
       VALUES ($1, $2, 'legacy', 'bearer', 'https://example.test', 'fixture', 'opaque-fixture')`,
      [randomUUID(), tenant],
    ), { code: '23505', constraint: 'credentials_scope_binding_unique' });
    await assert.rejects(client.query('UPDATE agent_versions SET config = $1 WHERE id = $2', ['{}', local_version]), {
      code: '23514', constraint: 'agent_versions_immutable',
    });
  } finally {
    await client.end();
  }
});

test('adds MCP configuration with safe defaults and preserves catalogue and invocation history', { timeout: 30_000 }, async (context) => {
  const database_url = await createTestDatabase(context);
  const client = new pg.Client({ connectionString: database_url });
  await client.connect();
  try {
    await migrateThrough(client, '0010_m4_sessions');
    const [tenant, server, tool, run, attempt, agent, operation, retry] = Array.from({ length: 8 }, () => randomUUID());
    await client.query("INSERT INTO tenants (id, name) VALUES ($1, 'Existing')", [tenant]);
    await client.query(
      `INSERT INTO mcp_servers (id, tenant_id, name, endpoint_url, auth_scope)
       VALUES ($1, $2, 'Existing', 'https://mcp.example.com/mcp', 'none')`,
      [server, tenant],
    );
    await client.query(
      `INSERT INTO tools (id, tenant_id, type, mcp_server_id, native_name, input_schema, retry_safety, enabled)
       VALUES ($1, $2, 'mcp', $3, 'write', $4, 'idempotent', false)`,
      [tool, tenant, server, JSON.stringify({
        type: 'object', properties: { idempotency_key: { type: 'string' } }, required: ['idempotency_key'],
      })],
    );
    await client.query(
      `INSERT INTO runs (id, tenant_id, source, pinned_graph, entry_node_id, input, idempotency_key, request_hash)
       VALUES ($1, $2, 'api', '{}', 'root', 'null', 'existing', 'fingerprint')`,
      [run, tenant],
    );
    await client.query(
      `INSERT INTO run_attempts (id, tenant_id, run_id, attempt_number, el_capitan_attempt_id, fencing_token, worker_id)
       VALUES ($1, $2, $3, 1, 'existing', 1, 'worker')`,
      [attempt, tenant, run],
    );
    await client.query(
      `INSERT INTO agent_invocations (id, tenant_id, run_id, attempt_id, node_id, input, kind)
       VALUES ($1, $2, $3, $4, 'root', 'null', 'entry')`,
      [agent, tenant, run, attempt],
    );
    for (const [id, retry_of] of [[operation, null], [retry, operation]]) {
      await client.query(
        `INSERT INTO tool_invocations (id, tenant_id, run_id, attempt_id, node_id, input, status, completed_at,
           parent_id, tool_id, server_id, name, retry_safety, operation_id, retry_of, binding_hash)
         VALUES ($1, $2, $3, $4, 'root', '{"input":"x"}', 'UNKNOWN', now(), $5, $6, $7, 'write', 'idempotent', $8, $9, 'hash')`,
        [id, tenant, run, attempt, agent, tool, server, operation, retry_of],
      );
    }
    const readRows = async (table: string) =>
      (await client.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY id`)).rows.map(({ row }) => row);
    const retained = ['mcp_servers', 'runs', 'run_attempts', 'agent_invocations', 'tool_invocations'];
    const before = new Map<string, unknown>();
    for (const table of retained) {
      before.set(table, await readRows(table));
    }
    const tools = await readRows('tools');

    await migrate(database_url);
    await migrate(database_url);

    for (const table of retained) {
      assert.deepEqual(await readRows(table), before.get(table), table);
    }
    assert.deepEqual(await readRows('tools'), tools.map((row) => ({ ...row, idempotency_key_supported: false })));
    // Existing servers are not evidence of approval.
    assert.deepEqual(await readRows('mcp_egress_origins'), []);
    await assert.rejects(client.query(
      `INSERT INTO tools (tenant_id, type, native_name, input_schema, idempotency_key_supported)
       VALUES ($1, 'built_in', 'local', '{}', true)`,
      [tenant],
    ), { code: '23514', constraint: 'tools_idempotency_key_valid' });
  } finally {
    await client.end();
  }
});

test('the tenant mapping migration leaves existing M4 runs, sessions and dispatch unchanged', { timeout: 30_000 }, async (context) => {
  const database_url = await createTestDatabase(context);
  const client = new pg.Client({ connectionString: database_url });
  await client.connect();
  try {
    await migrateThrough(client, '0011_mcp_registry_config');
    const [tenant, session, active, queued, standalone] = [
      randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
    ];
    await client.query("INSERT INTO tenants (id, name) VALUES ($1, 'Customer')", [tenant]);
    await client.query(
      "INSERT INTO sessions (id, tenant_id, pinned_graph, entry_node_id, next_run_sequence) VALUES ($1, $2, '{}', 'root', 3)",
      [session, tenant],
    );
    await client.query(`
      INSERT INTO runs (id, tenant_id, source, session_id, session_sequence, entry_node_id, input, idempotency_key,
        request_hash, el_capitan_task_id, status)
      VALUES ($1, $3, 'el_capitan', $4, 1, 'root', '"active"', NULL, NULL, 'bound-task', 'QUEUED'),
             ($2, $3, 'api', $4, 2, NULL, '"queued"', 'queued-key', 'queued-hash', NULL, 'QUEUED')
    `, [active, queued, tenant, session]);
    await client.query(`
      INSERT INTO runs (id, tenant_id, source, pinned_graph, entry_node_id, input, idempotency_key, request_hash)
      VALUES ($1, $2, 'api', '{}', 'root', 'null', 'standalone-key', 'standalone-hash')
    `, [standalone, tenant]);
    await client.query('UPDATE sessions SET active_run_id = $1 WHERE id = $2', [active, session]);
    await client.query(`
      INSERT INTO dispatch_outbox (tenant_id, run_id, status, attempt_count) VALUES ($1, $2, 'PENDING', 0), ($1, $3, 'PENDING', 1)
    `, [tenant, queued, standalone]);

    const tables = ['tenants', 'sessions', 'runs', 'dispatch_outbox'];
    async function readRows() {
      return Promise.all(tables.map(async (table) => (await client.query(`SELECT * FROM ${table} ORDER BY id`)).rows));
    }
    const before = await readRows();
    await migrate(database_url);
    await migrate(database_url);
    assert.deepEqual(await readRows(), before);
    assert.deepEqual((await client.query('SELECT * FROM tenant_mappings')).rows, []);
  } finally {
    await client.end();
  }
});
