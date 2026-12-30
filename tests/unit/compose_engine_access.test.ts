import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { ElCapitanWorker } from 'el-capitan-sdk';

import { ElCapitanGatewayFactory } from '../../src/el_capitan/adapters/el_capitan_gateway_factory.js';
import { ElCapitanMappingVerifier } from '../../src/el_capitan/adapters/el_capitan_mapping_verifier.js';
import { HttpElCapitanTenantGateway } from '../../src/el_capitan/adapters/el_capitan_tenant_gateway.js';
import { ElCapitanWorkerFactory } from '../../src/el_capitan/adapters/el_capitan_worker_factory.js';
import { MappingTransport } from '../../src/el_capitan/mapping_transport.js';
import { EngineApi } from '../support/engine_api.js';
import { MappingSource } from '../support/mappings.js';

const COMPOSE_ORIGIN = 'http://el-capitan:8080';
const TENANT_KEY = 'private-tenant-key';

/** Every operation that opens an SDK client or worker, against an engine at its Compose address. */
async function setup(context: TestContext, allow_local_compose: boolean) {
  const engine = await EngineApi.start(context);
  engine.tenants.set(TENANT_KEY, { id: 'engine', status: 'active' });
  engine.brokerUrls.set(TENANT_KEY, 'amqp://worker:private-broker@el-capitan-rabbitmq:5672/');
  const requested = engine.routeOrigin(context, COMPOSE_ORIGIN);
  const credentials = { endpoint: COMPOSE_ORIGIN, api_key: TENANT_KEY };
  const mapping = engine.createMapping(randomUUID(), {
    credentials: { endpoint: COMPOSE_ORIGIN, api_key: 'private-mapping-key' },
    broker_url: 'amqp://worker:private-broker@el-capitan-rabbitmq:5672/',
  });
  const source = new MappingSource();
  source.set(mapping);

  const transport = new MappingTransport(allow_local_compose);
  const verifier = new ElCapitanMappingVerifier(transport);
  const tenant_gateway = new HttpElCapitanTenantGateway(transport);
  const worker_factory = new ElCapitanWorkerFactory(
    source,
    transport,
    { async admitExternalRun() { assert.fail('Unexpected admission'); } },
    { async executeRun() { assert.fail('Unexpected execution'); } },
    100,
  );
  const { signal } = new AbortController();
  const operations: Record<string, () => Promise<unknown>> = {
    'verify a mapping': () => verifier.verifyMapping(mapping, signal),
    'discover a tenant': () => tenant_gateway.discoverTenant(credentials, signal),
    'register definitions': () => tenant_gateway.registerDefinitions(credentials, signal),
    'open a dispatch gateway': () => new ElCapitanGatewayFactory(verifier, transport).createGateway(mapping, signal),
    'run a worker': () => worker_factory.createWorker(mapping).run(signal, signal),
  };
  return { operations, requested };
}

test('every SDK client and worker reaches the Compose engine when the deployment opts in', async (context) => {
  const { operations, requested } = await setup(context, true);
  const createWorker = ElCapitanWorker.create.bind(ElCapitanWorker);
  const origins: unknown[] = [];
  context.mock.method(ElCapitanWorker, 'create', (options: Parameters<typeof ElCapitanWorker.create>[0]) => {
    // The SDK validates the options. Only the broker connection is left out.
    createWorker(options);
    origins.push(options.insecure_http_origin);
    return { async run() {} };
  });
  for (const [name, operation] of Object.entries(operations)) {
    requested.length = 0;
    await operation();
    assert.ok(requested.length > 0, name);
  }
  assert.deepEqual(origins, [COMPOSE_ORIGIN]);
});

test('without the opt-in the SDK sends nothing to the Compose engine', async (context) => {
  const { operations, requested } = await setup(context, false);
  for (const [name, operation] of Object.entries(operations)) {
    await assert.rejects(operation(), { reason: 'configuration_rejected' }, name);
  }
  assert.deepEqual(requested, []);
});
