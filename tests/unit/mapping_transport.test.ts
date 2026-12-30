import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { ConfigurationError } from 'el-capitan-sdk';

import { ElCapitanClientFactory } from '../../src/el_capitan/adapters/el_capitan_client_factory.js';
import { ElCapitanInput } from '../../src/el_capitan/el_capitan.schemas.js';
import { MappingTransport } from '../../src/el_capitan/mapping_transport.js';
import { InvalidConfigurationError } from '../../src/platform/config/config.js';

const COMPOSE_ENDPOINT = 'http://el-capitan:8080';
const COMPOSE_BROKER = 'amqp://worker:private-broker@el-capitan-rabbitmq:5672/';
const REMOTE_ENDPOINT = 'https://engine.example';
const REMOTE_BROKER = 'amqps://worker:private-broker@broker.example/';

function parse(endpoint: string, broker_url: string) {
  return ElCapitanInput.parseMapping(JSON.stringify({
    tenant_id: randomUUID(),
    el_capitan_tenant_id: 'engine',
    definition_version_id: 'definition',
    content_hash: 'a'.repeat(64),
    credentials: { endpoint, api_key: 'private-key' },
    broker_url,
  }));
}

test('the local Compose addresses need the opt-in and other addresses never do', () => {
  const closed = new MappingTransport(false);
  const open = new MappingTransport(true);
  const secure = [
    [REMOTE_ENDPOINT, REMOTE_BROKER],
    ['http://127.0.0.1:8080', 'amqp://worker:private-broker@localhost:56729/'],
    ['https://el-capitan:8080', 'amqps://worker:private-broker@el-capitan-rabbitmq:5672/'],
  ] as const;
  for (const [endpoint, broker_url] of secure) {
    parse(endpoint, broker_url);
    closed.requireAllowed({ endpoint, broker_url });
  }

  const compose = [
    [COMPOSE_ENDPOINT, COMPOSE_BROKER],
    [`${COMPOSE_ENDPOINT}/`, REMOTE_BROKER],
    [REMOTE_ENDPOINT, `${COMPOSE_BROKER}customer%2Fvhost`],
  ] as const;
  for (const [endpoint, broker_url] of compose) {
    parse(endpoint, broker_url);
    open.requireAllowed({ endpoint, broker_url });
    assert.equal(closed.isAllowed({ endpoint, broker_url }), false);
    assert.throws(() => closed.requireAllowed({ endpoint, broker_url }), (error: Error) => {
      assert.match(error.message, /ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT=true/);
      assert.doesNotMatch(error.message, /private-/);
      return true;
    });
  }
});

test('no other plaintext address is accepted, with or without the opt-in', () => {
  const endpoints = [
    'http://el-capitan',
    'http://el-capitan:80',
    'http://el-capitan:8081',
    'http://el-capitan:8080/v1',
    'http://el-capitan:8080?key=private',
    'http://user:private@el-capitan:8080',
    'http://el-capitan.:8080',
    'http://el-capitan.example:8080',
    'http://el-capitan-rabbitmq:8080',
    'http://my-el-capitan:8080',
    'http://agentic-verse:8080',
    'http://host.docker.internal:8080',
    'http://10.0.0.5:8080',
    'http://172.18.0.2:8080',
    'http://192.168.1.10:8080',
    'http://engine.example:8080',
  ];
  for (const endpoint of endpoints) {
    assert.throws(() => parse(endpoint, REMOTE_BROKER), { message: 'Invalid mapping input: credentials.endpoint' }, endpoint);
  }
  // The default endpoint comes from configuration, which does not know these rules.
  assert.throws(() => new MappingTransport(true).requireEndpointAllowed('http://engine.example:8080'), { message: /must use HTTPS/ });

  const broker_hosts = [
    'el-capitan-rabbitmq',
    'el-capitan-rabbitmq:5673',
    'el-capitan-rabbitmq.:5672',
    'el-capitan-rabbitmq.example:5672',
    'el-capitan:5672',
    'rabbitmq:5672',
    'el%2Dcapitan-rabbitmq:5672',
    '10.0.0.5:5672',
    '172.18.0.2:5672',
    'broker.example:5672',
  ];
  for (const host of broker_hosts) {
    assert.throws(() => parse(REMOTE_ENDPOINT, `amqp://worker:private-broker@${host}/`), {
      message: 'Invalid mapping input: broker_url',
    }, host);
  }
});

test('the SDK gets its plaintext exception only for the Compose endpoint and only with the opt-in', () => {
  const api_key = 'private-key';
  const closed = new MappingTransport(false);
  const open = new MappingTransport(true);
  for (const endpoint of [COMPOSE_ENDPOINT, `${COMPOSE_ENDPOINT}/`]) {
    const credentials = { endpoint, api_key };
    assert.deepEqual(open.resolveAccess(credentials), { ...credentials, insecure_http_origin: COMPOSE_ENDPOINT });
    ElCapitanClientFactory.create(open.resolveAccess(credentials));
    assert.deepEqual(closed.resolveAccess(credentials), credentials);
    assert.throws(() => ElCapitanClientFactory.create(closed.resolveAccess(credentials)), ConfigurationError);
  }
  for (const endpoint of [REMOTE_ENDPOINT, 'http://127.0.0.1:8080', 'https://el-capitan:8080']) {
    const credentials = { endpoint, api_key };
    assert.deepEqual(open.resolveAccess(credentials), credentials);
    ElCapitanClientFactory.create(open.resolveAccess(credentials));
  }
  const other = { endpoint: 'http://engine.example:8080', api_key };
  assert.throws(() => ElCapitanClientFactory.create(open.resolveAccess(other)), ConfigurationError);
});

test('definition setup applies the same opt-in', () => {
  const env = { EL_CAPITAN_ENDPOINT: COMPOSE_ENDPOINT, EL_CAPITAN_API_KEY: 'private-key' };
  const opt_in = { ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: 'true' };
  assert.deepEqual(ElCapitanInput.parseSetup({ ...env, ...opt_in }), {
    endpoint: COMPOSE_ENDPOINT, api_key: 'private-key', insecure_http_origin: COMPOSE_ENDPOINT,
  });
  assert.equal(ElCapitanInput.parseSetup({ ...env, EL_CAPITAN_ENDPOINT: REMOTE_ENDPOINT }).endpoint, REMOTE_ENDPOINT);
  for (const refused of [env, { ...env, ...opt_in, NODE_ENV: 'production' }]) {
    assert.throws(() => ElCapitanInput.parseSetup(refused), (error: unknown) => {
      assert.ok(error instanceof InvalidConfigurationError);
      assert.match(error.message, /ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT/);
      assert.doesNotMatch(error.message, /private-/);
      return true;
    });
  }
});
