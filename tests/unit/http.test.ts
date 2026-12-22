import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { Logging } from '../../src/platform/logging/logger.js';
import { App } from '../../src/web-server/app.js';

test('reports liveness, readiness and safe HTTP errors with one log per request', { timeout: 5_000 }, async (context) => {
  const lines: string[] = [];
  const logger = Logging.createLogger('info', { write: (line) => lines.push(line) });
  let checks = 0;
  const database = {
    async checkReadiness() {
      checks += 1;
      if (checks === 3) {
        throw new Error('Private SQL and db-secret');
      }

      return checks === 1;
    },
  };
  const server = createServer(App.create(database, logger));
  context.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base_url = `http://127.0.0.1:${address.port}`;
  const expected_logs: { status_code: number; request_id: string }[] = [];

  async function check(path: string, status_code: number, body: unknown): Promise<void> {
    const response = await fetch(base_url + path, {
      headers: { Authorization: 'Bearer header-secret', Cookie: 'auth=cookie-secret' },
      signal: AbortSignal.timeout(2_000),
    });
    const request_id = response.headers.get('x-request-id');
    assert.ok(request_id);
    assert.equal(response.status, status_code);
    assert.deepEqual(await response.json(), body);
    expected_logs.push({ status_code, request_id });
    if (path.startsWith('/healthz') || path === '/readyz') {
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }

  await check('/healthz?token=query-secret', 200, { status: 'ok' });
  assert.equal(checks, 0);
  await check('/readyz', 200, { status: 'ready' });
  await check('/readyz', 503, {
    error: { code: 'database_unavailable', message: 'Database is unavailable' },
  });
  await check('/readyz', 500, {
    error: { code: 'internal_error', message: 'Internal server error' },
  });
  await check('/missing', 404, { error: { code: 'not_found', message: 'Route not found' } });
  assert.equal(checks, 3);

  assert.equal(lines.length, expected_logs.length);
  for (const [index, line] of lines.entries()) {
    assert.doesNotMatch(line, /secret|stack|Private SQL/);
    const log = JSON.parse(line);
    assert.equal(log.status_code, expected_logs[index]?.status_code);
    assert.equal(log.request_id, expected_logs[index]?.request_id);
    assert.equal(log.method, 'GET');
    assert.ok(log.response_time_ms >= 0);
  }
});

test('redacts credential fields and strips error messages and stacks from logs', () => {
  const lines: string[] = [];
  const logger = Logging.createLogger('info', { write: (line) => lines.push(line) });
  logger.error(
    {
      headers: { authorization: 'secret-authorization', cookie: 'secret-cookie' },
      password: 'secret-password',
      api_key: 'secret-key',
      database_url: 'secret-url',
      err: Object.assign(new Error('secret-message'), { code: 'EADDRINUSE' }),
    },
    'Startup failed',
  );

  const log = lines.join('');
  assert.doesNotMatch(log, /secret|stack/);
  assert.deepEqual(JSON.parse(log).err, { type: 'Error', code: 'EADDRINUSE' });
});
