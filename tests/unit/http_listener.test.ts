import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import express from 'express';

import { Config } from '../../src/platform/config/config.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { HttpListener } from '../../src/web-server/http_listener.js';
import { createGate } from '../support/gate.js';

const DATABASE_URL = 'postgresql://agenticverse@127.0.0.1:1/agenticverse';

function readAddress(lines: string[]): string {
  const started = lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'HTTP server started');
  assert.ok(started);
  return `http://127.0.0.1:${started.port}`;
}

test('shutdown stops intake and close waits for the active request', { timeout: 10_000 }, async (context) => {
  const lines: string[] = [];
  const started = createGate();
  Logging.configure('info', {
    write(line) {
      lines.push(line);
      started.resolve();
    },
  });
  const entered = createGate();
  const release = createGate();
  const app = express().get('/', async (_request, response) => {
    entered.resolve();
    await release.promise;
    response.json({ done: true });
  });
  const listener = new HttpListener(app, Config.parse({ DATABASE_URL, PORT: '0' }));
  context.after(() => listener.forceClose());
  const shutdown = new AbortController();

  const serving = listener.serve(shutdown.signal);
  await started.promise;
  const url = readAddress(lines);
  const response = fetch(url);
  await entered.promise;
  shutdown.abort();
  await serving;

  let closed = false;
  const closing = listener.close().then(() => { closed = true; });
  await assert.rejects(fetch(url));
  assert.equal(closed, false);
  release.resolve();
  assert.deepEqual(await (await response).json(), { done: true });
  await closing;
});

test('a listen failure rejects and a stopped or failed listener closes cleanly', async (context) => {
  Logging.configure('silent');
  const occupied = createServer().listen(0, '127.0.0.1');
  context.after(() => occupied.close());
  await once(occupied, 'listening');
  const address = occupied.address();
  assert.ok(address && typeof address === 'object');

  const app = express();
  const failed = new HttpListener(app, Config.parse({ DATABASE_URL, PORT: String(address.port) }));
  await assert.rejects(failed.serve(new AbortController().signal), { code: 'EADDRINUSE' });
  await failed.close();

  const stopped = new HttpListener(app, Config.parse({ DATABASE_URL, PORT: String(address.port) }));
  await stopped.serve(AbortSignal.abort());
  await stopped.close();
});
