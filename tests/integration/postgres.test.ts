import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

import 'dotenv/config';
import pg from 'pg';

import { launchApi } from '../support/api_process.js';

const execFileAsync = promisify(execFile);

async function createTestDatabase(context: TestContext) {
  const admin_url = process.env.TEST_DATABASE_URL;
  assert.ok(admin_url, 'Set TEST_DATABASE_URL to a PostgreSQL role that can create test databases');

  const database_name = `agenticverse_test_${randomUUID().replaceAll('-', '')}`;
  const database_url = new URL(admin_url);
  database_url.pathname = `/${database_name}`;
  const admin = new pg.Client({
    connectionString: admin_url,
    connectionTimeoutMillis: 3_000,
    query_timeout: 5_000,
  });

  let created = false;
  context.after(async () => {
    try {
      if (created) {
        await admin.query(`DROP DATABASE "${database_name}" WITH (FORCE)`);
      }
    } finally {
      await admin.end();
    }
  });

  await admin.connect();
  await admin.query(`CREATE DATABASE "${database_name}"`);
  created = true;

  return database_url.href;
}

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

async function migrate(database_url: string): Promise<void> {
  await execFileAsync('npm', ['run', 'db:migrate'], {
    env: { ...process.env, DATABASE_URL: database_url },
    timeout: 15_000,
  });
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

    await migrate(database_url);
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
    await migrate(database_url);

    const restarted = await startApi(context, database_url);
    await checkHealth(restarted);
    const stored = await client.query('SELECT * FROM tenants WHERE id = $1', [tenant_id]);
    assert.deepEqual(stored.rows, [tenant]);
    const history = await client.query('SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations');
    assert.deepEqual(history.rows, [{ count: 1 }]);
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
