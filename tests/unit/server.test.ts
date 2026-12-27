import assert from 'node:assert/strict';
import { test } from 'node:test';

import { launchApi } from '../support/api_process.js';

test('exits safely on configuration failure', { timeout: 10_000 }, async (context) => {
  const api = launchApi(context, { DATABASE_URL: 'invalid-secret' });

  assert.deepEqual(await api.exited, { code: 1, signal: null });
  assert.match(api.output(), /API configuration failed/);
  assert.match(api.output(), /DATABASE_URL/);
  assert.doesNotMatch(api.output(), /invalid-secret|HTTP server started|stack/);

  const retired = launchApi(context, { MCP_ALLOWED_ORIGINS: 'https://private.example' });
  assert.deepEqual(await retired.exited, { code: 1, signal: null });
  assert.match(retired.output(), /MCP_ALLOWED_ORIGINS.*through the API/);
  assert.doesNotMatch(retired.output(), /private\.example|HTTP server started/);
});

test('cleans up after a listen failure and handles SIGTERM', { timeout: 15_000 }, async (context) => {
  const api = launchApi(context);
  const port = await api.waitForListening();
  const duplicate = launchApi(context, { PORT: String(port) });

  assert.deepEqual(await duplicate.exited, { code: 1, signal: null });
  assert.match(duplicate.output(), /EADDRINUSE/);
  assert.match(duplicate.output(), /API process stopped/);
  assert.doesNotMatch(duplicate.output(), /stack|API shutdown timed out/);

  api.child.kill('SIGTERM');
  assert.deepEqual(await api.exited, { code: 0, signal: null });
  assert.match(api.output(), /Shutdown signal received/);
  assert.match(api.output(), /API process stopped/);
});

test('handles SIGINT and closes an idle keep-alive connection', { timeout: 10_000 }, async (context) => {
  const api = launchApi(context);
  const port = await api.waitForListening();
  const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
    signal: AbortSignal.timeout(2_000),
  });
  await response.json();

  api.child.kill('SIGINT');
  assert.deepEqual(await api.exited, { code: 0, signal: null });
  assert.match(api.output(), /API process stopped/);
});
