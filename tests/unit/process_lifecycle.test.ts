import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { InvalidConfigurationError } from '../../src/platform/config/config.js';
import type { CloseableResource } from '../../src/platform/lifecycle/closeable_interface.js';
import { ProcessLifecycle } from '../../src/platform/lifecycle/process_lifecycle.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { createGate } from '../support/gate.js';

const SHUTDOWN_TIMEOUT_MS = 5_000;

function setup(context: TestContext) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const exit = context.mock.method(process, 'exit', () => undefined);
  const exit_code = process.exitCode;
  const listeners = { SIGTERM: process.listenerCount('SIGTERM'), SIGINT: process.listenerCount('SIGINT') };
  context.after(() => { process.exitCode = exit_code; });

  function readExitCode() {
    const code = process.exitCode;
    process.exitCode = exit_code;
    return code;
  }

  function assertListenersRemoved() {
    assert.equal(process.listenerCount('SIGTERM'), listeners.SIGTERM);
    assert.equal(process.listenerCount('SIGINT'), listeners.SIGINT);
  }

  return {
    lifecycle: ProcessLifecycle.start('Test', SHUTDOWN_TIMEOUT_MS),
    timers: context.mock.timers,
    exits: () => exit.mock.calls.map((call) => call.arguments),
    output: () => lines.join(''),
    readExitCode,
    assertListenersRemoved,
  };
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`${signal} cancels the process once and its own reason is a normal stop`, async (context) => {
    const { lifecycle, timers, exits, output, readExitCode, assertListenersRemoved } = setup(context);
    assert.equal(lifecycle.signal.aborted, false);

    process.emit(signal);
    process.emit(signal);
    process.emit('SIGTERM');
    assert.equal(lifecycle.signal.aborted, true);
    lifecycle.recordFailure(lifecycle.signal.reason);
    await lifecycle.close();

    timers.tick(SHUTDOWN_TIMEOUT_MS);
    assert.deepEqual(exits(), []);
    assert.equal(readExitCode(), undefined);
    assert.equal(output().match(/Shutdown signal received/g)?.length, 1);
    assert.match(output(), /Test process stopped/);
    assertListenersRemoved();
  });
}

test('an unexpected failure during shutdown still fails the process without leaking its message', async (context) => {
  const { lifecycle, output, readExitCode } = setup(context);
  process.emit('SIGTERM');
  lifecycle.recordFailure(new Error('private-failure-marker'));
  await lifecycle.close();

  assert.equal(readExitCode(), 1);
  assert.match(output(), /Test process failed/);
  assert.doesNotMatch(output(), /private-failure-marker/);
});

test('one deadline spans repeated signals and cleanup, then force-closes the active stage', async (context) => {
  const { lifecycle, timers, exits, output } = setup(context);
  const stalled = createGate();
  const closed: string[] = [];
  const listener: CloseableResource = {
    close: () => stalled.promise,
    forceClose: () => { closed.push('forced'); },
  };
  const database: CloseableResource = { close: async () => { closed.push('database'); } };

  process.emit('SIGTERM');
  timers.tick(SHUTDOWN_TIMEOUT_MS - 1);
  process.emit('SIGINT');
  const closing = lifecycle.close([listener], [database]);
  assert.deepEqual(exits(), []);

  timers.tick(1);
  assert.deepEqual(exits(), [[1]]);
  assert.deepEqual(closed, ['forced']);
  assert.match(output(), /Test shutdown timed out/);
  stalled.resolve();
  await closing;
});

test('cleanup starts the deadline when the process ends without a signal', async (context) => {
  const { lifecycle, timers, exits } = setup(context);
  const stalled = createGate();
  timers.tick(SHUTDOWN_TIMEOUT_MS * 2);
  const closing = lifecycle.close([{ close: () => stalled.promise }]);
  timers.tick(SHUTDOWN_TIMEOUT_MS - 1);
  assert.deepEqual(exits(), []);
  timers.tick(1);
  assert.deepEqual(exits(), [[1]]);
  stalled.resolve();
  await closing;
});

test('stages close in order after a partial startup and every resource is attempted', async (context) => {
  const { lifecycle, timers, exits, output, readExitCode, assertListenersRemoved } = setup(context);
  const closed: string[] = [];
  const listener_closed = createGate();
  const listener: CloseableResource = {
    async close() {
      await listener_closed.promise;
      closed.push('listener');
      throw new Error('private-cleanup-marker');
    },
  };
  const tracing: CloseableResource = { close: async () => { closed.push('tracing'); } };

  lifecycle.recordFailure(new Error('startup failed'));
  // Startup stopped before the database existed.
  const closing = lifecycle.close([listener], [undefined, tracing]);
  await Promise.resolve();
  assert.deepEqual(closed, []);
  listener_closed.resolve();
  await closing;

  assert.deepEqual(closed, ['listener', 'tracing']);
  assert.equal(readExitCode(), 1);
  assert.match(output(), /Test cleanup failed/);
  assert.doesNotMatch(output(), /private-cleanup-marker/);
  timers.tick(SHUTDOWN_TIMEOUT_MS);
  assert.deepEqual(exits(), []);
  assertListenersRemoved();
});

test('configuration failures report field names only', (context) => {
  const { lifecycle, output, readExitCode } = setup(context);
  ProcessLifecycle.rejectConfiguration('Test', new InvalidConfigurationError(['DATABASE_URL'], 'Set it'));
  ProcessLifecycle.rejectConfiguration('Test', new Error('private-config-marker'));
  assert.equal(readExitCode(), 1);
  assert.match(output(), /Test configuration failed/);
  assert.match(output(), /DATABASE_URL/);
  assert.doesNotMatch(output(), /private-config-marker/);
  return lifecycle.close();
});
