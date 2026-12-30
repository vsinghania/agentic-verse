import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { eq, sql } from 'drizzle-orm';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { TaskGatewayDirectory } from '../../src/coordinator/task_gateway_directory.js';
import type { TaskSubmission } from '../../src/coordinator/task_gateway_interface.js';
import { CredentialCipher } from '../../src/credential/credential_cipher.js';
import { ElCapitanMappingCodec } from '../../src/el_capitan/el_capitan.schemas.js';
import { ElCapitanMappingService } from '../../src/el_capitan/el_capitan_mapping_service.js';
import type { ElCapitanMappingSettings } from '../../src/el_capitan/el_capitan.types.js';
import { EndpointPolicy } from '../../src/el_capitan/endpoint_policy.js';
import { MappingTransport } from '../../src/el_capitan/mapping_transport.js';
import { MappingUnavailableError } from '../../src/el_capitan/mapping_unavailable_error.js';
import { Id } from '../../src/lib/id.js';
import { tenants } from '../../src/tenant/repositories/tenant.schema.js';
import { TenantMappingRepository } from '../../src/tenant_mapping/repositories/tenant_mapping_repository.js';
import { tenant_mappings } from '../../src/tenant_mapping/repositories/tenant_mapping.schema.js';
import { TenantMappingService } from '../../src/tenant_mapping/tenant_mapping_service.js';
import { setupControlPlane } from '../support/control_plane.js';
import { CONTENT_HASHES, DEFINITION_IDS, EngineApi } from '../support/engine_api.js';
import { runMappingCli } from '../support/mapping_cli.js';

const signal = new AbortController().signal;
const conflict = { code: 'conflict' };

let next_mapping = 0;

/** Each call has its own engine tenant, key, broker user and definitions. */
function createSettings(tenant_id: string, overrides: Partial<ElCapitanMappingSettings> = {}): ElCapitanMappingSettings {
  const index = ++next_mapping;
  return {
    tenant_id,
    el_capitan_tenant_id: `engine-${index}`,
    definition_version_id: `definition-${index}`,
    content_hash: 'a'.repeat(64),
    credentials: { endpoint: 'https://engine.example', api_key: `private-key-${index}` },
    broker_url: `amqps://worker-${index}:private-broker-${index}@broker.example/`,
    concurrency_per_subscription: 1,
    ...overrides,
  };
}

async function setup(context: TestContext) {
  const plane = await setupControlPlane(context);
  const { database, env } = plane;
  const verified: ElCapitanMappingSettings[] = [];
  const verification: { before?: () => Promise<void> | void } = {};

  function createStorage(encoded_key = env.CREDENTIAL_ENCRYPTION_KEY, key_id = 'local-v1') {
    return new TenantMappingService(
      new TenantMappingRepository(database.transactions),
      encoded_key ? new CredentialCipher(encoded_key, key_id) : undefined,
    );
  }

  function createService(encoded_key?: string, key_id?: string, allow_local_compose = false) {
    const mapping_transport = new MappingTransport(allow_local_compose);
    return new ElCapitanMappingService(
      database.transactions,
      createStorage(encoded_key, key_id),
      new ControlPlaneDependencies(database).tenant_service,
      {
        async verifyMapping(settings) {
          verified.push(settings);
          await verification.before?.();
        },
      },
      mapping_transport,
      {
        async discoverTenant() { assert.fail('An operator-supplied change read credentials from the engine'); },
        async registerDefinitions() { assert.fail('Unexpected registration'); },
      },
      new EndpointPolicy([], mapping_transport),
    );
  }

  const service = createService();

  async function provisionTenants(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      ids.push((await plane.provision('customer', `Tenant ${index}`)).tenant_id);
    }
    return ids;
  }

  async function createMapping(settings: ElCapitanMappingSettings) {
    const [created] = await service.importMappings([settings], signal);
    assert.ok(created);
    return created;
  }

  async function countRows(): Promise<number> {
    return (await database.db.select({ id: tenant_mappings.id }).from(tenant_mappings)).length;
  }

  return {
    ...plane, service, tenant_mapping_service: createStorage(), createService, verified, verification, provisionTenants,
    createMapping, countRows,
  };
}

test('the table enforces ownership, identity, status, revision and document shape', async (context) => {
  const { database, provisionTenants, createMapping } = await setup(context);
  const [alpha, beta] = await provisionTenants(2);
  assert.ok(alpha && beta);
  const created = await createMapping(createSettings(alpha));
  assert.equal(created.revision, '1');
  assert.equal(created.status, 'active');
  assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);

  const [row] = await database.db.select().from(tenant_mappings);
  assert.ok(row);
  const valid = { ...row, id: randomUUID(), tenant_id: beta, target_tenant_id: 'engine-other' };
  const invalid: [Partial<typeof row>, string][] = [
    [{ tenant_id: randomUUID() }, 'tenant_mappings_tenant_id_tenants_id_fk'],
    [{ tenant_id: alpha }, 'tenant_mappings_tenant_product_unique'],
    [{ target_tenant_id: row.target_tenant_id }, 'tenant_mappings_product_target_unique'],
    [{ target_product: 'other' as 'el_capitan' }, 'tenant_mappings_product_valid'],
    [{ target_tenant_id: '' }, 'tenant_mappings_target_valid'],
    [{ status: 'deleted' as 'active' }, 'tenant_mappings_status_valid'],
    [{ revision: 0n }, 'tenant_mappings_revision_positive'],
    [{ configuration: [] }, 'tenant_mappings_configuration_valid'],
    [{ configuration: { padding: 'x'.repeat(8192) } }, 'tenant_mappings_configuration_valid'],
    [{ encrypted_credentials: '' }, 'tenant_mappings_credentials_valid'],
  ];
  for (const [change, constraint] of invalid) {
    await assert.rejects(database.db.insert(tenant_mappings).values({ ...valid, ...change }), (error: Error) => {
      assert.equal((error.cause as { constraint?: string }).constraint, constraint);
      return true;
    });
  }
});

test('credentials are encrypted, bound to their mapping and fail closed', async (context) => {
  const { database, output, service, createService, provisionTenants, createMapping } = await setup(context);
  const [alpha, beta] = await provisionTenants(2);
  assert.ok(alpha && beta);
  const settings = createSettings(alpha);
  const { id } = await createMapping(settings);
  const other = await createMapping(createSettings(beta));

  const dump = JSON.stringify((await database.db.execute(sql`SELECT row_to_json(m) FROM tenant_mappings m`)).rows);
  assert.doesNotMatch(dump, /private-|amqps|worker-\d/);
  assert.match(dump, /https:\/\/engine\.example/);
  assert.doesNotMatch(JSON.stringify(await service.listMappings()), /private-|amqps|encrypted/);
  assert.doesNotMatch(output(), /private-|amqps/);

  const loaded = (await service.loadMappings()).find((entry) => entry.id === id);
  assert.deepEqual(loaded, {
    id, tenant_id: alpha, revision: 1n, enabled: true, mapping: { ...settings, id, revision: 1n },
  });

  const replacement_key = randomBytes(32).toString('base64url');
  for (const unusable of [createService(replacement_key), createService(''), createService(replacement_key, 'other')]) {
    assert.deepEqual((await unusable.loadMappings()).map((entry) => entry.failure), [
      'credentials_unavailable', 'credentials_unavailable',
    ]);
  }

  async function readFailure(change: Partial<typeof tenant_mappings.$inferInsert>) {
    const [before] = await database.db.select().from(tenant_mappings).where(eq(tenant_mappings.id, id));
    assert.ok(before);
    await database.db.update(tenant_mappings).set(change).where(eq(tenant_mappings.id, id));
    const entries = await service.loadMappings();
    await database.db.update(tenant_mappings).set(before).where(eq(tenant_mappings.id, id));
    // One unusable mapping never hides another.
    assert.ok(entries.find((entry) => entry.id === other.id)?.mapping);
    return entries.find((entry) => entry.id === id)?.failure;
  }
  const [foreign] = await database.db.select().from(tenant_mappings).where(eq(tenant_mappings.id, other.id));
  assert.ok(foreign && loaded.mapping);
  assert.equal(await readFailure({ encrypted_credentials: foreign.encrypted_credentials }), 'credentials_unavailable');
  assert.equal(await readFailure({ target_tenant_id: 'engine-moved' }), 'credentials_unavailable');
  assert.equal(await readFailure({
    configuration: {
      endpoint: 'https://attacker.example', definition_version_id: 'd', content_hash: 'a'.repeat(64), concurrency_per_subscription: 1,
    },
  }), 'credentials_unavailable');
  assert.equal(await readFailure({ configuration: { endpoint: 'http://remote.example' } }), 'configuration_invalid');
});

test('a local Compose mapping works only while the deployment opts in', async (context) => {
  const { createService, env, provisionTenants, service: closed, countRows, verified } = await setup(context);
  const open = createService(env.CREDENTIAL_ENCRYPTION_KEY, undefined, true);
  const [alpha, beta] = await provisionTenants(2);
  assert.ok(alpha && beta);
  const endpoint = 'http://el-capitan:8080';
  const compose_broker = 'amqp://compose-worker:private-broker@el-capitan-rabbitmq:5672/';
  const settings = createSettings(alpha, {
    credentials: { endpoint, api_key: 'private-compose-key' }, broker_url: compose_broker,
  });
  const not_allowed = { code: 'invalid_input', message: /ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT/ };

  await assert.rejects(closed.importMappings([settings], signal), not_allowed);
  assert.equal(await countRows(), 0);
  assert.equal(verified.length, 0);

  const [created] = await open.importMappings([settings], signal);
  assert.ok(created);
  assert.equal((await open.loadMappings())[0]?.mapping?.broker_url, compose_broker);
  const { api_key } = settings.credentials;
  await open.rotateCredentials(created.id, { api_key, broker_url: compose_broker.replace('compose-', 'rotated-') }, signal);

  // Withdrawing the opt-in stops the stored mapping. It can still be disabled, but not changed or enabled.
  assert.equal((await closed.loadMappings())[0]?.failure, 'transport_not_allowed');
  const verified_count = verified.length;
  await assert.rejects(closed.rotateCredentials(created.id, { api_key, broker_url: compose_broker }, signal), not_allowed);
  await closed.disableMapping(created.id);
  await assert.rejects(closed.enableMapping(created.id, signal), not_allowed);
  await assert.rejects(closed.updateMapping(created.id, { concurrency_per_subscription: 2 }, signal), not_allowed);
  assert.equal(verified.length, verified_count);
  assert.equal((await open.enableMapping(created.id, signal)).status, 'active');

  const secure = createSettings(beta);
  await assert.rejects(closed.importMappings([{ ...secure, broker_url: compose_broker }], signal), not_allowed);
});

test('a Compose mapping without its opt-in does not block changes to other mappings', async (context) => {
  const { createService, env, provisionTenants, service: closed } = await setup(context);
  const open = createService(env.CREDENTIAL_ENCRYPTION_KEY, undefined, true);
  const [alpha, beta, gamma] = await provisionTenants(3);
  assert.ok(alpha && beta && gamma);
  const compose_settings = createSettings(alpha, {
    credentials: { endpoint: 'http://el-capitan:8080', api_key: 'private-compose-key' },
    broker_url: 'amqp://compose-worker:private-broker@el-capitan-rabbitmq:5672/',
  });
  const [compose_mapping] = await open.importMappings([compose_settings], signal);
  assert.ok(compose_mapping);

  // The mapping is unusable while it is active, and stays part of the set after it is disabled.
  const [secure] = await closed.importMappings([createSettings(beta)], signal);
  assert.ok(secure);
  await closed.disableMapping(compose_mapping.id);
  const updated = await closed.updateMapping(secure.id, { concurrency_per_subscription: 2 }, signal);
  assert.equal(updated.configuration?.concurrency_per_subscription, 2);
  await closed.disableMapping(secure.id);
  assert.equal((await closed.enableMapping(secure.id, signal)).status, 'active');

  // Its identities still count, because its tasks may still be running.
  const { api_key } = compose_settings.credentials;
  const duplicate = createSettings(gamma, { credentials: { endpoint: 'https://engine.example', api_key } });
  await assert.rejects(closed.importMappings([duplicate], signal), { ...conflict, message: /same API key/ });
  await closed.importMappings([createSettings(gamma)], signal);

  const entries = new Map((await closed.loadMappings()).map((entry) => [entry.tenant_id, entry]));
  assert.equal(entries.get(alpha)?.failure, 'transport_not_allowed');
  assert.ok(entries.get(beta)?.mapping && entries.get(gamma)?.mapping);
});

test('only an active customer tenant is mapped and nothing is stored before verification', async (context) => {
  const { service, verification, provision, provisionTenants, countRows, database } = await setup(context);
  const platform = await provision('platform', 'Platform');
  const [alpha, suspended, incomplete] = await provisionTenants(3);
  assert.ok(alpha && suspended && incomplete);
  await database.db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, suspended));
  await database.db.update(tenants).set({ status: 'provisioning' }).where(eq(tenants.id, incomplete));
  for (const tenant_id of [platform.tenant_id, suspended, incomplete, randomUUID()]) {
    await assert.rejects(service.importMappings([createSettings(tenant_id)], signal), conflict);
  }

  verification.before = async () => {
    // Verification calls the engine, so it must run outside the transaction that stores the result.
    assert.throws(() => database.transactions.requireTransaction(), /Active transaction required/);
    throw new MappingUnavailableError('definition_mismatch');
  };
  await assert.rejects(service.importMappings([createSettings(alpha)], signal), { reason: 'definition_mismatch' });

  // The tenant is checked again inside the transaction.
  verification.before = async () => {
    await database.db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, alpha));
  };
  await assert.rejects(service.importMappings([createSettings(alpha)], signal), conflict);
  assert.equal(await countRows(), 0);
});

test('identities stay unique across mappings, including disabled ones', async (context) => {
  const { service, createMapping, provisionTenants, countRows } = await setup(context);
  const [alpha, beta, gamma] = await provisionTenants(3);
  assert.ok(alpha && beta && gamma);
  const first = createSettings(alpha, {
    session_definition: { definition_version_id: 'session-first', content_hash: 'b'.repeat(64) },
  });
  const { id } = await createMapping(first);
  await service.disableMapping(id);

  const duplicates: Partial<ElCapitanMappingSettings>[] = [
    { el_capitan_tenant_id: first.el_capitan_tenant_id },
    { credentials: { endpoint: 'https://other.example', api_key: first.credentials.api_key } },
    { broker_url: first.broker_url.replace('private-broker', 'changed-password').replace('broker.example', 'BROKER.example:5671') },
    { definition_version_id: first.definition_version_id },
    { definition_version_id: 'session-first' },
    { session_definition: { definition_version_id: first.definition_version_id, content_hash: 'b'.repeat(64) } },
  ];
  for (const duplicate of duplicates) {
    await assert.rejects(service.importMappings([createSettings(beta, duplicate)], signal), conflict);
  }
  const same = createSettings(beta);
  await assert.rejects(service.importMappings([same, createSettings(gamma, { credentials: same.credentials })], signal), conflict);
  assert.equal(await countRows(), 1);

  const second = await createMapping(same);
  await assert.rejects(service.rotateCredentials(second.id, {
    api_key: first.credentials.api_key,
    broker_url: same.broker_url,
  }, signal), conflict);
});

test('capacity counts active mappings and holds under concurrent writers', async (context) => {
  const { service, createMapping, provisionTenants } = await setup(context);
  const tenant_ids = await provisionTenants(18);
  await service.importMappings(tenant_ids.slice(0, 14).map((id) => createSettings(id)), signal);

  // Two of these four fit. Each one alone would.
  const attempts = await Promise.allSettled(tenant_ids.slice(14).map((id) =>
    service.importMappings([createSettings(id)], signal)
  ));
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 2);
  for (const attempt of attempts) {
    if (attempt.status === 'rejected') {
      assert.equal(attempt.reason.code, 'conflict');
    }
  }
  const mappings = await service.listMappings();
  assert.equal(mappings.length, 16);

  // 16 mappings use 16 of 32. Two updates to 8 fit, and a third does not.
  const [first, second, third] = mappings;
  assert.ok(first && second && third);
  const updates = await Promise.allSettled([first, second, third].map(({ id }) =>
    service.updateMapping(id, { concurrency_per_subscription: 8 }, signal)
  ));
  assert.equal(updates.filter((update) => update.status === 'fulfilled').length, 2);

  await service.disableMapping(first.id);
  await service.disableMapping(second.id);
  const unmapped = tenant_ids.filter((id) => !mappings.some((mapping) => mapping.tenant_id === id));
  for (const id of unmapped) {
    await createMapping(createSettings(id));
  }
  await assert.rejects(service.enableMapping(first.id, signal), conflict);
});

test('each definition uses its own slots, and a change beyond the limit alters nothing', async (context) => {
  const { database, service, provisionTenants } = await setup(context);
  const tenant_ids = await provisionTenants(8);
  const createSession = () => ({ definition_version_id: `session-${++next_mapping}`, content_hash: 'b'.repeat(64) });
  const readRows = () => database.db.select().from(tenant_mappings).orderBy(tenant_mappings.id);
  function createBatch(ids: string[], concurrency_per_subscription: number, has_sessions: boolean) {
    return ids.map((id) => createSettings(id, {
      concurrency_per_subscription,
      ...(has_sessions ? { session_definition: createSession() } : {}),
    }));
  }

  // Three mappings with both definitions use 24 slots, and three with one definition use 6.
  await service.importMappings(createBatch(tenant_ids.slice(0, 3), 4, true), signal);
  const standalone = await service.importMappings(createBatch(tenant_ids.slice(3, 6), 2, false), signal);
  const [first] = standalone;
  assert.ok(first);
  const before = await readRows();
  const oversized = [
    () => service.importMappings(createBatch(tenant_ids.slice(6, 8), 1, true), signal),
    () => service.importMappings(createBatch(tenant_ids.slice(6, 7), 3, false), signal),
    () => service.updateMapping(first.id, { concurrency_per_subscription: 5 }, signal),
    () => service.updateMapping(first.id, { concurrency_per_subscription: 3, session_definition: createSession() }, signal),
  ];
  for (const change of oversized) {
    await assert.rejects(change(), conflict);
    assert.deepEqual(await readRows(), before);
  }

  // Adding sessions costs two more slots each. Only one of three concurrent changes fits.
  const updates = await Promise.allSettled(standalone.map(({ id }) =>
    service.updateMapping(id, { session_definition: createSession() }, signal)
  ));
  assert.equal(updates.filter((update) => update.status === 'fulfilled').length, 1);
  for (const update of updates) {
    if (update.status === 'rejected') {
      assert.equal(update.reason.code, 'conflict');
    }
  }

  // The set is full. A disabled mapping frees its slots and keeps its setting until they are free again.
  const extended = (await service.listMappings()).find((mapping) =>
    mapping.configuration?.session_definition && standalone.some(({ id }) => id === mapping.id)
  );
  assert.ok(extended);
  await service.disableMapping(extended.id);
  const [replacement] = await service.importMappings(createBatch(tenant_ids.slice(6, 7), 4, false), signal);
  assert.ok(replacement);
  await assert.rejects(service.enableMapping(extended.id, signal), conflict);
  await service.disableMapping(replacement.id);
  const enabled = await service.enableMapping(extended.id, signal);
  assert.equal(enabled.configuration?.concurrency_per_subscription, 2);
});

test('the retained limit holds for batches and concurrent writers and keeps the set readable', async (context) => {
  const { database, service, tenant_mapping_service, countRows } = await setup(context);
  const inserted = await database.db.execute<{ id: string }>(
    sql`INSERT INTO tenants (id, name) SELECT uuidv7(), 'Tenant ' || n FROM generate_series(1, 261) n RETURNING id`,
  );
  const settings = inserted.rows.map(({ id }) => createSettings(id));
  async function store(entry: ElCapitanMappingSettings) {
    return tenant_mapping_service.createMapping({
      id: Id.generate(),
      tenant_id: entry.tenant_id,
      target_product: 'el_capitan',
      target_tenant_id: entry.el_capitan_tenant_id,
      endpoint: entry.credentials.endpoint,
      configuration: ElCapitanMappingCodec.encodeConfiguration(entry),
      credentials: ElCapitanMappingCodec.encodeCredentials(entry),
    });
  }
  await database.transactions.execute(async () => {
    for (const entry of settings.slice(0, 254)) {
      await store(entry);
    }
  });
  await database.db.update(tenant_mappings).set({ status: 'disabled' });
  const [extra] = settings.slice(254);
  assert.ok(extra);
  await assert.rejects(store(extra), /Active transaction required/);

  // Two places are left. A batch of three takes neither, and only one of two pairs fits.
  await assert.rejects(service.importMappings(settings.slice(254, 257), signal), conflict);
  assert.equal(await countRows(), 254);
  const pairs = [settings.slice(257, 259), settings.slice(259, 261)];
  const attempts = await Promise.allSettled(pairs.map((pair) => service.importMappings(pair, signal)));
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(attempts.find((attempt) => attempt.status === 'rejected')?.reason.code, 'conflict');
  await assert.rejects(service.importMappings([extra], signal), conflict);

  // Repeating a stored mapping adds no row, so it still works at the limit.
  const stored = pairs[attempts.findIndex((attempt) => attempt.status === 'fulfilled')];
  assert.ok(stored);
  assert.equal((await service.importMappings(stored, signal)).length, 2);
  const loaded = await service.loadMappings();
  assert.equal(loaded.length, 256);
  assert.ok(loaded.every((entry) => entry.mapping));
});

test('changes keep the identity, increment the revision and reject stale writers', async (context) => {
  const { database, service, verified, verification, createMapping, provisionTenants } = await setup(context);
  const [alpha] = await provisionTenants(1);
  assert.ok(alpha);
  const settings = createSettings(alpha);
  const { id } = await createMapping(settings);

  const session_definition = { definition_version_id: 'session-v2', content_hash: 'b'.repeat(64) };
  const extended = await service.updateMapping(id, { session_definition, concurrency_per_subscription: 2 }, signal, 1n);
  assert.equal(extended.revision, '2');
  assert.deepEqual(extended.configuration, {
    endpoint: settings.credentials.endpoint,
    definition_version_id: settings.definition_version_id,
    content_hash: settings.content_hash,
    concurrency_per_subscription: 2,
    session_definition,
  });
  assert.equal((await service.updateMapping(id, { concurrency_per_subscription: 2 }, signal)).revision, '2');
  await assert.rejects(service.updateMapping(id, { concurrency_per_subscription: 3 }, signal, 1n), conflict);
  await assert.rejects(service.updateMapping(id, {
    session_definition: { ...session_definition, definition_version_id: 'session-other' },
  }, signal), conflict);

  const rotation = { api_key: 'private-rotated-key', broker_url: 'amqps://rotated:private-rotated@broker.example/' };
  const rotated = await service.rotateCredentials(id, rotation, signal);
  assert.equal(rotated.revision, '3');
  assert.deepEqual(verified.at(-1)?.credentials, { endpoint: settings.credentials.endpoint, api_key: rotation.api_key });
  const [entry] = await service.loadMappings();
  assert.equal(entry?.mapping?.broker_url, rotation.broker_url);

  assert.equal((await service.disableMapping(id)).revision, '4');
  assert.equal((await service.disableMapping(id)).revision, '4');
  const tenant = { tenant_id: alpha, kind: 'customer' };
  assert.deepEqual(await service.findAuthority(id), { mapping_active: false, tenant, revision: 4n });
  assert.equal((await service.enableMapping(id, signal)).revision, '5');
  assert.deepEqual(await service.findAuthority(id), { mapping_active: true, tenant, revision: 5n });
  // Suspension leaves the authority in place, so accepted work can finish.
  await database.db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, alpha));
  assert.deepEqual(await service.findAuthority(id), { mapping_active: true, tenant, revision: 5n });
  await database.db.update(tenants).set({ status: 'provisioning' }).where(eq(tenants.id, alpha));
  assert.deepEqual(await service.findAuthority(id), { mapping_active: true, tenant: undefined, revision: 5n });
  await database.db.update(tenants).set({ status: 'active' }).where(eq(tenants.id, alpha));
  assert.equal(await service.findAuthority(randomUUID()), undefined);

  // Another operator disables the mapping while this change is being verified.
  verification.before = async () => {
    delete verification.before;
    await service.disableMapping(id);
  };
  await assert.rejects(service.updateMapping(id, { concurrency_per_subscription: 4 }, signal), conflict);
  const [final] = await service.listMappings();
  assert.deepEqual([final?.status, final?.revision, final?.configuration?.concurrency_per_subscription], ['disabled', '6', 2]);
  await assert.rejects(service.enableMapping(randomUUID(), signal), { code: 'not_found' });

  // The write itself compares the revision, because disabling does not take the product lock.
  const repository = new TenantMappingRepository(database.transactions);
  const stale = { id, target_product: 'el_capitan', revision: 6n } as const;
  assert.equal((await repository.updateMapping(stale, { status: 'active' }))?.revision, 7n);
  assert.equal(await repository.updateMapping(stale, { status: 'disabled' }), undefined);
});

test('an import commits every mapping or none and never overwrites a stored one', async (context) => {
  const { service, provisionTenants, countRows } = await setup(context);
  const [alpha, beta, gamma] = await provisionTenants(3);
  assert.ok(alpha && beta && gamma);
  const batch = [createSettings(alpha, { concurrency_per_subscription: 2 }), createSettings(beta)];
  await assert.rejects(service.importMappings([...batch, createSettings(randomUUID())], signal), conflict);
  assert.equal(await countRows(), 0);

  const imported = await service.importMappings(batch, signal);
  assert.deepEqual(await service.importMappings(batch, signal), imported);
  const extended = await service.importMappings([...batch, createSettings(gamma)], signal);
  assert.deepEqual(extended.map((mapping) => mapping.revision), ['1', '1', '1']);

  // Importing the old document again must not undo a later change.
  const [first] = imported;
  assert.ok(first);
  await service.updateMapping(first.id, { concurrency_per_subscription: 3 }, signal);
  await assert.rejects(service.importMappings(batch, signal), conflict);
  const [current] = await service.listMappings();
  assert.equal(current?.configuration?.concurrency_per_subscription, 3);
});

test('an unreadable mapping can be disabled or rotated, and blocks changes to others', async (context) => {
  const { service, createService, createMapping, provisionTenants } = await setup(context);
  const [alpha, beta] = await provisionTenants(2);
  assert.ok(alpha && beta);
  const settings = createSettings(alpha);
  const { id } = await createMapping(settings);
  const replacement = createService(randomBytes(32).toString('base64url'), 'replacement');
  await assert.rejects(replacement.importMappings([createSettings(beta)], signal), { code: 'upstream_unavailable' });
  assert.equal((await replacement.disableMapping(id)).status, 'disabled');
  await assert.rejects(replacement.enableMapping(id, signal), { code: 'upstream_unavailable' });
  const rotated = await replacement.rotateCredentials(id, {
    api_key: settings.credentials.api_key, broker_url: settings.broker_url,
  }, signal);
  assert.deepEqual([rotated.status, rotated.revision, rotated.encryption_key_id], ['disabled', '3', 'replacement']);
  assert.equal((await service.loadMappings())[0]?.failure, 'credentials_unavailable');
});

test('an uncertain submission replays the same run after rotation and waits while disabled', async (context) => {
  const { database, service, request, provision } = await setup(context);
  const alpha = await provision('customer', 'Alpha');
  const settings = createSettings(alpha.tenant_id);
  await service.importMappings([settings], signal);
  const [mapping] = await service.listMappings();
  assert.ok(mapping);
  const { run_dispatch_service } = new RunDependencies(database, new ControlPlaneDependencies(database));

  const submissions: { api_key: string; run_id: string; policy: unknown }[] = [];
  const replies: TaskSubmission[] = [
    { outcome: { kind: 'unconfirmed' } },
    { outcome: { kind: 'accepted', task_id: 'engine-task' } },
  ];
  const coordinator = new Coordinator(run_dispatch_service, new TaskGatewayDirectory(service, {
    async createGateway({ credentials }) {
      return {
        async submitRun(run_id, _signal, policy) {
          submissions.push({ api_key: credentials.api_key, run_id, policy });
          const reply = replies.shift();
          assert.ok(reply);
          return reply;
        },
        async observeTask() { return 'nonterminal'; },
      };
    },
  }, 0));

  const auth = { api_key: alpha.api_key };
  const run = await request('/v1/runs', 202, {
    ...auth,
    headers: { 'Idempotency-Key': 'rotation' },
    body: {
      agent: {
        kind: 'inline',
        config: { runtime: { kind: 'openai_agents', model: 'fixture' }, instructions: 'Fixture' },
      },
      input: 'go',
    },
  });
  async function readRun() {
    await database.db.execute(sql`UPDATE dispatch_outbox SET next_attempt_at = now()`);
    await coordinator.poll(signal);
    return request(`/v1/runs/${run.id}`, 200, auth);
  }

  assert.equal((await readRun()).el_capitan_task_id, null);
  await service.disableMapping(mapping.id);
  const waiting = await readRun();
  assert.deepEqual([waiting.status, waiting.error, submissions.length], ['QUEUED', null, 1]);

  await service.rotateCredentials(mapping.id, {
    api_key: 'private-rotated-key', broker_url: settings.broker_url,
  }, signal);
  await service.enableMapping(mapping.id, signal);
  assert.equal((await readRun()).el_capitan_task_id, 'engine-task');
  const [first, replay] = submissions;
  assert.ok(first && replay);
  assert.deepEqual([first.api_key, replay.api_key], [settings.credentials.api_key, 'private-rotated-key']);
  assert.deepEqual([replay.run_id, replay.policy], [run.id, first.policy]);
  assert.equal(first.run_id, run.id);
});

test('the operator CLI manages the lifecycle without printing secrets', { timeout: 60_000 }, async (context) => {
  const { env, provision } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const engine = await EngineApi.start(context);
  const { id: _id, revision: _revision, ...settings } = engine.createMapping(alpha.tenant_id);
  // The retired variable can still be set while an operator imports its value.
  const cli_env = { ...env, EL_CAPITAN_TENANTS: 'private-legacy-value' };

  async function succeed(args: string[], input?: unknown) {
    const result = await runMappingCli(cli_env, args, input === undefined ? '' : JSON.stringify(input));
    assert.equal(result.stderr, '');
    assert.equal(result.code, 0);
    return JSON.parse(result.stdout);
  }
  async function fail(args: string[], input: string, message: RegExp) {
    const result = await runMappingCli(cli_env, args, input);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }

  assert.deepEqual(await succeed(['list']), []);
  const [created] = await succeed(['import'], [settings]);
  assert.deepEqual(await succeed(['create'], settings), created);
  assert.deepEqual([created.tenant_id, created.status, created.revision], [alpha.tenant_id, 'active', '1']);

  const directory = await mkdtemp(join(tmpdir(), 'agenticverse-mapping-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'credentials.json');
  await writeFile(file, JSON.stringify({ api_key: 'private-new-key', broker_url: settings.broker_url }), { mode: 0o600 });
  assert.equal((await succeed(['rotate', created.id, '--file', file, '--revision', '1'])).revision, '2');
  await chmod(file, 0o644);

  const session_definition = { definition_version_id: DEFINITION_IDS.v2, content_hash: CONTENT_HASHES.v2 };
  const updated = await succeed(['update', created.id], { concurrency_per_subscription: 4, session_definition });
  assert.deepEqual([updated.revision, updated.configuration.concurrency_per_subscription], ['3', 4]);
  assert.equal((await succeed(['disable', created.id])).status, 'disabled');
  assert.equal((await succeed(['enable', created.id])).revision, '5');

  const remote_http = { ...settings.credentials, endpoint: 'http://private-host.example' };
  await Promise.all([
    fail(['rotate', created.id, '--file', file], '', /only its owner can access/),
    fail(['create'], JSON.stringify({ ...settings, broker_url: 'amqp://worker:private-x@remote.example/' }), /broker_url/),
    fail(['create'], JSON.stringify({ ...settings, credentials: remote_http }), /credentials\.endpoint/),
    fail(['create'], '{"private-key": ', /JSON document/),
    fail(['create'], JSON.stringify({ ...settings, concurrency_per_subscription: 2 }), /different mapping/),
    fail(['update', created.id], '{"concurrency":2}', /replaced by concurrency_per_subscription/),
    fail(['disable', created.id, '--revision', '1'], '', /changed/),
    fail(['disable'], '', /Usage/),
    fail(['create', 'private-argument'], '', /Usage/),
  ]);

  engine.onLookup = () => ({ status: 401 });
  const rejected = JSON.stringify({ api_key: 'private-bad', broker_url: settings.broker_url });
  await fail(['rotate', created.id], rejected, /rejected the tenant API key/);
  const [listed] = await succeed(['list']);
  assert.equal(listed.revision, '5');
});
