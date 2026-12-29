import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import pg from 'pg';

import { CredentialCipher } from '../../src/credential/credential_cipher.js';
import { ElCapitanMappingCodec } from '../../src/el_capitan/el_capitan.schemas.js';
import { Id } from '../../src/lib/id.js';
import type { JsonValue } from '../../src/lib/json.types.js';
import { Config } from '../../src/platform/config/config.js';
import { Database } from '../../src/platform/database/database.js';
import { TenantMappingRepository } from '../../src/tenant_mapping/repositories/tenant_mapping_repository.js';
import { TenantMappingService } from '../../src/tenant_mapping/tenant_mapping_service.js';
import { until } from '../support/el_capitan.js';
import { runMappingCli } from '../support/mapping_cli.js';
import { createMappingService } from '../support/mappings.js';
import { createTestDatabase, migrate, migrateThrough } from '../support/postgres.js';

const MIGRATION = '0013_subscription_concurrency';
// Undecodable endpoints, by rule: syntax, scheme, host, port, user, query, fragment and length.
const MALFORMED_ENDPOINTS = [
  '', 'not-a-url', 'engine.example', 'https://', 'https://a b.example', 'https://[::g]', 'https://[1::2::3]',
  'https://[1.2.3.4]', 'https://1.2.3.999', 'https://1.2.3.4.5', 'https://engine.1', 'https://engine.0x1',
  'http://engine.example', 'http://localhost.example', 'http://127.0.0.2', 'http://[::2]', 'ftp://engine.example',
  'amqps://engine.example', 'https://engine.example:65536', 'https://engine.example:port',
  'https://user:private-secret@engine.example', 'https://user@engine.example', 'https://engine.example/?key=private-secret',
  'https://engine.example/#private-secret', `https://engine.example/${'x'.repeat(2048)}`,
];
const DECODABLE_ENDPOINTS = [
  'https://engine.example', 'https://engine.example/', 'HTTPS://Engine.Example:8443/base/path', 'https://engine',
  'https://engine_1.internal-net.example.', 'https://xn--bcher-kva.example', 'https://10.0.0.255:443', 'https://3com.example',
  'https://[2001:db8::1]:8443/v1', 'https://[::ffff:10.0.0.1]', 'https://engine.example:65535', 'https://engine.example/a%20b/@c:d',
  'http://localhost:8080', 'http://LOCALHOST', 'http://127.0.0.1:8080/', 'http://[::1]:8080',
  `https://engine.example/${'x'.repeat(2025)}`,
];
const SESSION = { definition_version_id: 'session', content_hash: 'b'.repeat(64) };

interface Row {
  id: string;
  configuration: Record<string, unknown>;
  revision: string;
  updated_at: Date;
}

async function connect(context: TestContext, database_url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: database_url, query_timeout: 10_000 });
  // The database is dropped before this client closes, because cleanup runs in registration order.
  client.on('error', () => undefined);
  await client.connect();
  context.after(() => client.end());
  return client;
}

function requireDatabaseMessage(error: Error): string {
  return ((error.cause ?? error) as Error).message;
}

/** A database of the previous release. Its mappings are stored as that release wrote them. */
async function setup(context: TestContext) {
  const database_url = await createTestDatabase(context);
  const client = await connect(context, database_url);
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: database_url,
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  };
  const database = Database.create(Config.parse(env).database);
  context.after(() => database.close());
  await migrateThrough(client, '0012_tenant_mappings');

  const storage = new TenantMappingService(
    new TenantMappingRepository(database.transactions),
    new CredentialCipher(env.CREDENTIAL_ENCRYPTION_KEY, 'local-v1'),
  );
  let mapping_count = 0;

  async function store(fields: Record<string, JsonValue>, status: 'active' | 'disabled' = 'active'): Promise<string> {
    const index = ++mapping_count;
    const id = Id.generate();
    const tenant_id = randomUUID();
    const endpoint = 'https://engine.example';
    await client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenant_id, `Tenant ${index}`]);
    await database.transactions.execute(() => storage.createMapping({
      id,
      tenant_id,
      target_product: 'el_capitan',
      target_tenant_id: `engine-${index}`,
      endpoint,
      configuration: { endpoint, definition_version_id: `v1-${index}`, content_hash: 'a'.repeat(64), ...fields },
      credentials: { api_key: `private-key-${index}`, broker_url: `amqps://worker-${index}:private-b@broker.example/` },
    }));
    if (status === 'disabled') {
      await client.query("UPDATE tenant_mappings SET status = 'disabled' WHERE id = $1", [id]);
    }
    return id;
  }

  async function readRows(): Promise<Row[]> {
    return (await client.query<Row>('SELECT * FROM tenant_mappings ORDER BY id')).rows;
  }

  async function requireRow(id: string): Promise<Row> {
    const row = (await readRows()).find((candidate) => candidate.id === id);
    assert.ok(row);
    return row;
  }

  async function countMigrations(): Promise<number> {
    const { rows } = await client.query('SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations');
    return rows[0].count;
  }

  /** Runs the documented query and returns the slots and the result of each line. */
  async function runPreflight(): Promise<Record<string, unknown>> {
    const query = await readFile('scripts/subscription_concurrency_preflight.sql', 'utf8');
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query(query);
    await client.query('COMMIT');
    assert.doesNotMatch(JSON.stringify(rows), /private-|amqps|engine\.example/);
    return Object.fromEntries(rows.map((row) => [row.mapping_id, [Number(row.slots_now), Number(row.slots_after), row.result]]));
  }

  return {
    client, env, database, database_url, store, readRows, requireRow, countMigrations, runPreflight,
    mapping_service: createMappingService(database, env),
    upgrade: () => migrateThrough(client, MIGRATION),
    rollBack: async () => client.query(await readFile('scripts/subscription_concurrency_rollback.sql', 'utf8')),
  };
}

function rename(row: Row, from: string, to: string): Row {
  const { [from]: value, ...configuration } = row.configuration;
  return { ...row, configuration: { ...configuration, [to]: value }, revision: String(BigInt(row.revision) + 1n) };
}

const withoutTime = ({ updated_at: _updated_at, ...row }: Row) => row;

test('the upgrade renames the setting once, keeps everything else and can be rolled back', { timeout: 60_000 }, async (context) => {
  const {
    client, env, database_url, store, readRows, requireRow, countMigrations, runPreflight, mapping_service, upgrade, rollBack,
  } = await setup(context);
  // Exactly 32 slots after the upgrade. The previous release counted 18.
  const standalone = await store({ concurrency: 4 });
  const both = await store({ concurrency: 8, session_definition: SESSION });
  const bounded = await store({
    concurrency: 6, session_definition: { ...SESSION, definition_version_id: 'bounded', suspension_timeout_ms: 1500 },
  });
  const disabled = await store({ concurrency: 7, session_definition: { ...SESSION, definition_version_id: 'off' } }, 'disabled');
  const { rows: [tenant] } = await client.query('SELECT tenant_id FROM tenant_mappings WHERE id = $1', [standalone]);
  const run_id = randomUUID();
  await client.query(`
    INSERT INTO runs (id, tenant_id, source, pinned_graph, entry_node_id, input, idempotency_key, request_hash)
    VALUES ($1, $2, 'api', '{}', 'root', 'null', 'key', 'fingerprint')
  `, [run_id, tenant.tenant_id]);
  await client.query('INSERT INTO dispatch_outbox (tenant_id, run_id) VALUES ($1, $2)', [tenant.tenant_id, run_id]);
  const readRuns = async () => (await client.query(
    'SELECT row_to_json(r) AS run, row_to_json(d) AS dispatch FROM runs r JOIN dispatch_outbox d ON d.run_id = r.id ORDER BY r.id',
  )).rows;
  const runs = await readRuns();
  const before = await readRows();

  assert.deepEqual(await runPreflight(), {
    [standalone]: [4, 4, 'slots unchanged'],
    [both]: [8, 16, 'slots double'],
    [bounded]: [6, 12, 'slots double'],
    [disabled]: [7, 14, 'slots double'],
    'total active': [18, 32, 'ready'],
  });
  assert.deepEqual(await readRows(), before);
  assert.ok((await mapping_service.loadMappings()).every((entry) => entry.failure === 'configuration_invalid'));

  await upgrade();
  const after = await readRows();
  assert.deepEqual(after.map(withoutTime), before.map((row) =>
    withoutTime(rename(row, 'concurrency', 'concurrency_per_subscription'))
  ));
  assert.ok(after.every((row, index) => row.updated_at > (before[index]?.updated_at ?? row.updated_at)));
  assert.deepEqual(await readRuns(), runs);

  // The new release reads every row, including its untouched credentials.
  const loaded = await mapping_service.loadMappings();
  assert.deepEqual(loaded.map((entry) => [entry.mapping?.concurrency_per_subscription, entry.enabled]), [
    [4, true], [8, true], [6, true], [7, false],
  ]);
  assert.equal(loaded[0]?.mapping?.credentials.api_key, 'private-key-1');
  const listed = await runMappingCli(env, ['list']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout)[2].configuration.concurrency_per_subscription, 6);

  // Neither the migration command nor the statement itself changes a migrated database again.
  await upgrade();
  await client.query(await readFile(`drizzle/${MIGRATION}.sql`, 'utf8'));
  assert.deepEqual(await readRows(), after);
  assert.equal(await countMigrations(), 14);

  // Work and settings that arrive after the upgrade survive the rollback.
  await mapping_service.disableMapping(both);
  await client.query(`UPDATE tenant_mappings SET configuration = configuration || '{"concurrency_per_subscription": 2}'
    WHERE id = $1`, [standalone]);
  await client.query("UPDATE runs SET request_hash = 'later' WHERE id = $1", [run_id]);
  const later_runs = await readRuns();
  const later = await readRows();
  await rollBack();
  assert.deepEqual((await readRows()).map(withoutTime), later.map((row) =>
    withoutTime(rename(row, 'concurrency_per_subscription', 'concurrency'))
  ));
  assert.deepEqual([(await requireRow(standalone)).configuration.concurrency, await countMigrations()], [2, 13]);
  assert.deepEqual(await readRuns(), later_runs);
  await assert.rejects(rollBack(), /not the latest applied migration/);

  await upgrade();
  assert.equal(await countMigrations(), 14);
  assert.equal((await requireRow(standalone)).configuration.concurrency_per_subscription, 2);
  assert.ok((await mapping_service.loadMappings()).every((entry) => entry.mapping));

  // Later migrations build on this one, so it can no longer be reversed on its own.
  await migrate(database_url);
  await assert.rejects(rollBack(), /not the latest applied migration/);
});

test('the upgrade refuses more than 32 slots until the previous release frees some', { timeout: 60_000 }, async (context) => {
  const { client, database_url, store, readRows, countMigrations, runPreflight, upgrade } = await setup(context);
  const ids: string[] = [];
  for (let index = 0; index < 4; index++) {
    ids.push(await store({ concurrency: 4, session_definition: { ...SESSION, definition_version_id: `session-${index}` } }));
  }
  const extra = await store({ concurrency: 1 });
  const before = await readRows();
  assert.deepEqual((await runPreflight())['total active'], [17, 33, 'blocked: more than 32 slots']);

  await assert.rejects(upgrade(), (error: Error) => {
    const message = requireDatabaseMessage(error);
    assert.match(message, /^Nothing was migrated.*would use 33 execution slots and the limit is 32/);
    for (const id of ids) {
      assert.ok(message.includes(`${id} (8)`));
    }
    return true;
  });
  // The documented command fails too. It does not print the reason, so operators read it from the preflight.
  await assert.rejects(migrate(database_url), { code: 1 });
  assert.deepEqual(await readRows(), before);
  assert.equal(await countMigrations(), 13);

  await client.query("UPDATE tenant_mappings SET status = 'disabled' WHERE id = $1", [extra]);
  assert.deepEqual((await runPreflight())['total active'], [16, 32, 'ready']);
  await migrate(database_url);
  assert.deepEqual((await readRows()).map((row) => row.revision), ['2', '2', '2', '2', '2']);
});

test('a malformed active mapping blocks the upgrade and a disabled one stays as it is', { timeout: 60_000 }, async (context) => {
  const { client, store, readRows, requireRow, runPreflight, mapping_service, upgrade } = await setup(context);
  const healthy = await store({ concurrency: 2 });
  const malformed = await store({ concurrency: 2 });
  const base = (await requireRow(malformed)).configuration;
  const configurations = [
    { ...base, concurrency: 9 },
    { ...base, concurrency: 1.5 },
    { ...base, concurrency: '2' },
    { ...base, concurrency: [2] },
    { ...base, concurrency: null },
    { ...base, concurrency_per_subscription: 2 },
    { ...base, other: true },
    { ...base, content_hash: 'short' },
    { ...base, session_definition: null },
    { ...base, session_definition: [] },
    { ...base, session_definition: { definition_version_id: 'session' } },
    { ...base, session_definition: { ...SESSION, suspension_timeout_ms: 0 } },
    { ...base, session_definition: { ...SESSION, other: true } },
    { definition_version_id: 'only' },
    { ...base, endpoint: 5 },
    ...MALFORMED_ENDPOINTS.map((endpoint) => ({ ...base, endpoint })),
  ];
  for (const configuration of configurations) {
    await client.query("UPDATE tenant_mappings SET configuration = $2, status = 'active' WHERE id = $1", [
      malformed, JSON.stringify(configuration),
    ]);
    const before = await readRows();
    const preflight = await runPreflight();
    assert.equal((preflight[malformed] as unknown[])[2], 'blocks the migration: malformed configuration');
    assert.equal((preflight['total active'] as unknown[])[2], 'blocked: malformed active mapping');
    await assert.rejects(upgrade(), (error: Error) => {
      const message = requireDatabaseMessage(error);
      assert.ok(message.includes('malformed configuration') && message.includes(malformed), message);
      assert.doesNotMatch(message, /private-|engine\.example/);
      return !message.includes(healthy);
    });
    assert.deepEqual(await readRows(), before);
  }

  await client.query("UPDATE tenant_mappings SET status = 'disabled' WHERE id = $1", [malformed]);
  assert.equal((await runPreflight())[malformed]?.toString().endsWith('left unchanged: malformed configuration'), true);
  const kept = await requireRow(malformed);
  await upgrade();
  assert.deepEqual(await requireRow(malformed), kept);
  assert.equal((await requireRow(healthy)).configuration.concurrency_per_subscription, 2);
  assert.deepEqual((await mapping_service.loadMappings()).map((entry) => entry.failure), [undefined, 'configuration_invalid']);
});

test('the upgrade and the stored decoder agree on endpoints', { timeout: 60_000 }, async (context) => {
  const { client, store, requireRow, runPreflight, upgrade } = await setup(context);
  const id = await store({ concurrency: 2 });
  const { concurrency, ...base } = (await requireRow(id)).configuration;
  const isDecodable = (endpoint: string) => ElCapitanMappingCodec.decodeConfiguration({
    ...base, endpoint, concurrency_per_subscription: concurrency,
  }) !== undefined;
  assert.deepEqual(MALFORMED_ENDPOINTS.filter(isDecodable), []);
  assert.deepEqual(DECODABLE_ENDPOINTS.filter((endpoint) => !isDecodable(endpoint)), []);

  for (const endpoint of DECODABLE_ENDPOINTS) {
    await client.query("UPDATE tenant_mappings SET configuration = configuration || jsonb_build_object('endpoint', $2::text) WHERE id = $1", [
      id, endpoint,
    ]);
    assert.deepEqual((await runPreflight())['total active'], [2, 2, 'ready'], endpoint);
    await client.query('BEGIN');
    await client.query(await readFile(`drizzle/${MIGRATION}.sql`, 'utf8'));
    assert.equal((await requireRow(id)).configuration.concurrency_per_subscription, 2);
    await client.query('ROLLBACK');
  }
  await upgrade();
  assert.equal((await requireRow(id)).revision, '2');
});

test('the upgrade waits for a mapping change in progress and counts its result', { timeout: 60_000 }, async (context) => {
  const { database_url, store, readRows, upgrade } = await setup(context);
  await store({ concurrency: 8, session_definition: SESSION });
  const changed = await store({ concurrency: 8 });
  await store({ concurrency: 1 });
  const writer = await connect(context, database_url);

  // The stored mappings need 25 slots. The change that holds the product lock raises that to 33.
  await writer.query('BEGIN');
  await writer.query("SELECT pg_advisory_xact_lock(hashtextextended('agenticverse.tenant_mappings:el_capitan', 0))");
  await writer.query('UPDATE tenant_mappings SET configuration = configuration || $2, revision = revision + 1 WHERE id = $1', [
    changed, JSON.stringify({ session_definition: { ...SESSION, definition_version_id: 'added' } }),
  ]);
  const upgrading = assert.rejects(upgrade(), (error: Error) => {
    assert.match(requireDatabaseMessage(error), /would use 33 execution slots/);
    return true;
  });
  await until(
    async () => (await writer.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rowCount,
    (count) => count === 1,
  );
  await writer.query('COMMIT');
  await upgrading;
  assert.deepEqual((await readRows()).map((row) => [Object.hasOwn(row.configuration, 'concurrency'), row.revision]), [
    [true, '1'], [true, '2'], [true, '1'],
  ]);
});
