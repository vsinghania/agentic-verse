import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Config, InvalidConfigurationError } from '../../src/platform/config/config.js';

const DATABASE_URL = 'postgresql://agenticverse:local-only@127.0.0.1:55439/agenticverse';

test('parses startup defaults and explicit overrides', () => {
  const defaults = Config.parse({ DATABASE_URL });

  assert.deepEqual(defaults.tracing, { endpoint: undefined, service_name: 'agenticverse' });
  assert.equal(defaults.environment, 'development');
  assert.equal(defaults.http.host, '127.0.0.1');
  assert.equal(defaults.http.port, 3000);
  assert.equal(defaults.logging.level, 'info');
  assert.equal(defaults.process.shutdown_timeout_ms, 10_000);
  assert.equal(defaults.tenant_mappings.refresh_ms, 5_000);
  assert.deepEqual(defaults.database, {
    url: DATABASE_URL,
    pool_max: 5,
    connect_timeout_ms: 1_000,
    query_timeout_ms: 1_000,
  });

  const overrides = Config.parse({
    DATABASE_URL,
    NODE_ENV: 'production',
    HOST: ' 0.0.0.0 ',
    PORT: '4012',
    LOG_LEVEL: 'warn',
    DB_POOL_MAX: '2',
    DB_CONNECT_TIMEOUT_MS: '500',
    DB_QUERY_TIMEOUT_MS: '250',
    SHUTDOWN_TIMEOUT_MS: '2000',
  });

  assert.equal(overrides.environment, 'production');
  assert.equal(overrides.http.host, '0.0.0.0');
  assert.equal(overrides.http.port, 4012);
  assert.equal(overrides.logging.level, 'warn');
  assert.equal(overrides.process.shutdown_timeout_ms, 2_000);
  assert.equal(overrides.database.pool_max, 2);
  assert.equal(overrides.database.connect_timeout_ms, 500);
  assert.equal(overrides.database.query_timeout_ms, 250);
});

test('reports invalid field names without exposing their values', () => {
  assert.throws(() => Config.parse({}), { fields: ['DATABASE_URL'] });

  for (const [key, value] of Object.entries({
    DATABASE_URL: 'https://user:secret@127.0.0.1/db',
    NODE_ENV: 'invalid',
    HOST: '',
    PORT: '65536',
    LOG_LEVEL: 'verbose',
    DB_POOL_MAX: '1.5',
    DB_CONNECT_TIMEOUT_MS: '',
    DB_QUERY_TIMEOUT_MS: '0',
    SHUTDOWN_TIMEOUT_MS: '60001',
    TENANT_MAPPING_REFRESH_MS: '99',
    EL_CAPITAN_ALLOWED_ENDPOINTS: 'https://engine.example,https://operator:secret@engine.example,ftp://engine.example',
    EL_CAPITAN_ENDPOINT: 'https://operator:secret@engine.example',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://test-secret@localhost/v1/traces',
  })) {
    assert.throws(
      () => Config.parse({ DATABASE_URL, [key]: value }),
      (error: unknown) => {
        assert.ok(error instanceof InvalidConfigurationError);
        assert.deepEqual(error.fields, [key]);
        assert.equal(error.message, `Invalid environment settings: ${key}`);
        return true;
      },
    );
  }
});

test('bounds MCP timeouts and never enables loopback in production', () => {
  assert.deepEqual(Config.parse({ DATABASE_URL }).mcp, {
    allow_loopback: false,
    discovery_timeout_ms: 5_000,
    tool_timeout_ms: 10_000,
  });
  const settings = { DATABASE_URL, MCP_ALLOW_LOOPBACK: 'true', MCP_DISCOVERY_TIMEOUT_MS: '100', MCP_TOOL_TIMEOUT_MS: '60000' };
  assert.deepEqual(Config.parse(settings).mcp, {
    allow_loopback: true,
    discovery_timeout_ms: 100,
    tool_timeout_ms: 60_000,
  });
  assert.equal(Config.parse({ ...settings, NODE_ENV: 'production' }).mcp.allow_loopback, false);
  for (const [key, value] of [
    ['MCP_DISCOVERY_TIMEOUT_MS', '99'],
    ['MCP_DISCOVERY_TIMEOUT_MS', '10001'],
    ['MCP_TOOL_TIMEOUT_MS', '99'],
    ['MCP_TOOL_TIMEOUT_MS', '60001'],
  ] as const) {
    assert.throws(() => Config.parse({ DATABASE_URL, [key]: value }), { fields: [key] });
  }
});

test('lists the engines that tenants may be connected to', () => {
  assert.deepEqual(Config.parse({ DATABASE_URL }).el_capitan.allowed_endpoints, []);
  const parse = (value: string) => Config.parse({ DATABASE_URL, EL_CAPITAN_ALLOWED_ENDPOINTS: value }).el_capitan.allowed_endpoints;
  assert.deepEqual(parse(' https://one.example , http://127.0.0.1:8080/, '), ['https://one.example', 'http://127.0.0.1:8080/']);
  const endpoints = Array.from({ length: 17 }, (_value, index) => `https://engine-${index}.example`);
  assert.equal(parse(endpoints.slice(1).join(',')).length, 16);
  assert.throws(() => parse(endpoints.join(',')), { fields: ['EL_CAPITAN_ALLOWED_ENDPOINTS'] });

  const parseDefault = (env: NodeJS.ProcessEnv) => Config.parse({ DATABASE_URL, ...env }).el_capitan.default_endpoint;
  assert.equal(parseDefault({}), undefined);
  assert.equal(parseDefault({ EL_CAPITAN_ENDPOINT: 'https://one.example' }), 'https://one.example');
});

test('the local Compose transport is off by default and refused in production', () => {
  const parse = (env: NodeJS.ProcessEnv) => Config.parse({ DATABASE_URL, ...env }).el_capitan.allow_local_compose_transport;
  assert.equal(parse({}), false);
  assert.equal(parse({ NODE_ENV: 'production' }), false);
  assert.equal(parse({ ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: 'false' }), false);
  assert.equal(parse({ ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: 'true' }), true);

  const fields = ['ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT'];
  assert.throws(() => parse({ ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: '1' }), { fields });
  assert.throws(() => parse({ ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: 'true', NODE_ENV: 'production' }), {
    fields, message: /cannot be used with NODE_ENV=production/,
  });
});

test('retired settings stop startup by name and point to their replacement', () => {
  const retired = { MCP_ALLOWED_ORIGINS: 'https://private.example', MCP_IDEMPOTENT_TOOL_IDS: 'private-tool' };
  assert.throws(() => Config.parse({ DATABASE_URL, ...retired }), (error: unknown) => {
    assert.ok(error instanceof InvalidConfigurationError);
    assert.deepEqual(error.fields, Object.keys(retired));
    assert.match(error.message, /through the API/);
    assert.doesNotMatch(`${error.message} ${error.guidance}`, /private/);
    return true;
  });
  assert.throws(() => Config.parse({ DATABASE_URL, EL_CAPITAN_TENANTS: 'private-mapping' }), (error: unknown) => {
    assert.ok(error instanceof InvalidConfigurationError);
    assert.deepEqual(error.fields, ['EL_CAPITAN_TENANTS']);
    assert.match(error.message, /tenant-mapping command/);
    assert.doesNotMatch(error.message, /private-mapping/);
    return true;
  });

  const empty = Config.parse({ DATABASE_URL, MCP_ALLOWED_ORIGINS: '', MCP_IDEMPOTENT_TOOL_IDS: ' ', EL_CAPITAN_TENANTS: '' });
  assert.deepEqual(empty, Config.parse({ DATABASE_URL }));
});
