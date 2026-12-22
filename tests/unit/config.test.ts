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
  assert.equal(defaults.http.shutdown_timeout_ms, 10_000);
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
  assert.equal(overrides.http.shutdown_timeout_ms, 2_000);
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
