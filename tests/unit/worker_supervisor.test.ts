import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import { MappingUnavailableError } from '../../src/el_capitan/mapping_unavailable_error.js';
import { DatabaseUnavailableError } from '../../src/lib/app_error.js';
import { Logging } from '../../src/platform/logging/logger.js';
import type { WorkerRunner } from '../../src/worker/worker_runner_interface.js';
import { WorkerSupervisor } from '../../src/worker/worker_supervisor.js';
import { until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { createMapping, MappingSource } from '../support/mappings.js';

const REFRESH_MS = 5;

/** Runs until it is stopped, then keeps draining until the test releases it. */
class DrainingWorker implements WorkerRunner {
  readonly released = createGate();
  readonly failure = createGate();
  error: Error | undefined;
  is_shutdown = false;
  state: 'created' | 'running' | 'draining' | 'finished' = 'created';

  constructor(readonly mapping: ElCapitanMapping) {}

  async run(shutdown_signal: AbortSignal, retirement_signal: AbortSignal): Promise<void> {
    this.state = 'running';
    shutdown_signal.addEventListener('abort', () => { this.is_shutdown = true; }, { once: true });
    const signal = AbortSignal.any([shutdown_signal, retirement_signal]);
    if (!signal.aborted) {
      await Promise.race([once(signal, 'abort'), this.failure.promise]);
    }
    if (this.error) {
      this.state = 'finished';
      throw this.error;
    }
    this.state = 'draining';
    await this.released.promise;
    this.state = 'finished';
  }

  fail(error: Error): void {
    this.error = error;
    this.failure.resolve();
  }
}

function setup(context: TestContext) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const source = new MappingSource();
  const workers: DrainingWorker[] = [];
  const hooks: { on_create?: (worker: DrainingWorker) => void } = {};
  const supervisor = new WorkerSupervisor(source, {
    createWorker(mapping) {
      const worker = new DrainingWorker(mapping);
      workers.push(worker);
      hooks.on_create?.(worker);
      return worker;
    },
  }, REFRESH_MS);
  const shutdown = new AbortController();
  const progress = { settled: false };

  function start(): Promise<void> {
    const running = supervisor.run(shutdown.signal).finally(() => { progress.settled = true; });
    // Each test inspects this promise itself.
    void running.catch(() => undefined);
    context.after(async () => {
      shutdown.abort();
      workers.forEach((worker) => worker.released.resolve());
      await running.catch(() => undefined);
    });
    return running;
  }

  async function waitForWorker(index: number, state: DrainingWorker['state'] = 'running'): Promise<DrainingWorker> {
    await until(async () => workers[index]?.state, (current) => current === state, 5000);
    const worker = workers[index];
    assert.ok(worker);
    return worker;
  }

  /** Proves that later refreshes changed nothing, without guessing how long a refresh takes. */
  async function waitForRefreshes(count = 3): Promise<void> {
    const target = source.load_count + count;
    await until(async () => source.load_count, (current) => current >= target, 5000);
  }

  return { source, workers, hooks, shutdown, progress, start, waitForWorker, waitForRefreshes, output: () => lines.join('') };
}

test('an empty worker picks up a new mapping and keeps an unchanged revision running', async (context) => {
  const { source, workers, shutdown, start, waitForWorker, waitForRefreshes } = setup(context);
  const running = start();
  await waitForRefreshes();
  assert.equal(workers.length, 0);

  source.set(createMapping(randomUUID()));
  const worker = await waitForWorker(0);
  await waitForRefreshes();
  assert.deepEqual(workers, [worker]);

  shutdown.abort();
  await waitForWorker(0, 'draining');
  assert.equal(worker.is_shutdown, true);
  worker.released.resolve();
  await running;
  assert.equal(worker.state, 'finished');
});

test('a new revision starts only after the previous worker drains, and uses the latest settings', async (context) => {
  const { source, workers, start, waitForWorker, waitForRefreshes } = setup(context);
  const mapping = createMapping(randomUUID());
  const other = createMapping(randomUUID());
  source.set(mapping);
  source.set(other);
  start();
  const previous = await waitForWorker(0);
  const unchanged = await waitForWorker(1);

  source.set({ ...mapping, revision: 2n, concurrency_per_subscription: 2 });
  await waitForWorker(0, 'draining');
  source.set({ ...mapping, revision: 3n, concurrency_per_subscription: 3 });
  await waitForRefreshes();
  assert.equal(workers.length, 2);
  // Only process shutdown may cut assigned work short.
  assert.equal(previous.is_shutdown, false);

  previous.released.resolve();
  const replacement = await waitForWorker(2);
  assert.deepEqual([replacement.mapping.revision, replacement.mapping.concurrency_per_subscription], [3n, 3]);
  assert.equal(unchanged.state, 'running');
});

test('disabling or removing a mapping stops its worker and enabling it starts another', async (context) => {
  const { source, workers, start, waitForWorker, waitForRefreshes } = setup(context);
  const mapping = createMapping(randomUUID());
  source.set(mapping);
  start();
  const first = await waitForWorker(0);

  source.set(mapping, false);
  await waitForWorker(0, 'draining');
  // Enabling again before the drain ends must not overlap the old worker.
  source.set({ ...mapping, revision: 3n });
  await waitForRefreshes();
  assert.equal(workers.length, 1);
  first.released.resolve();
  const second = await waitForWorker(1);

  source.remove(mapping.id);
  await waitForWorker(1, 'draining');
  second.released.resolve();
  await waitForWorker(1, 'finished');
  await waitForRefreshes();
  assert.equal(workers.length, 2);
});

test('an unavailable tenant is retried with backoff while the others keep running', async (context) => {
  const { source, workers, hooks, start, waitForWorker, output } = setup(context);
  const healthy = createMapping(randomUUID());
  const failing = createMapping(randomUUID());
  source.set(healthy);
  start();
  const sibling = await waitForWorker(0);
  hooks.on_create = (worker) => worker.fail(new MappingUnavailableError('authentication_rejected'));
  source.set(failing);
  await waitForWorker(3, 'finished');
  assert.equal(sibling.state, 'running');

  const failures = output().trim().split('\n').map((line) => JSON.parse(line))
    .filter((line) => line.msg === 'Tenant worker was unavailable');
  assert.deepEqual(failures.slice(0, 3).map((line) => [line.reason, line.failure_count, line.retry_delay_ms]), [
    ['authentication_rejected', 1, REFRESH_MS],
    ['authentication_rejected', 2, REFRESH_MS * 2],
    ['authentication_rejected', 3, REFRESH_MS * 4],
  ]);
  assert.doesNotMatch(output(), /private-|amqp:/);

  // A new revision is tried at once, whatever delay the previous one had reached.
  delete hooks.on_create;
  source.set({ ...failing, revision: 2n });
  await until(async () => workers.at(-1), (worker) => worker?.mapping.revision === 2n && worker.state === 'running', 5000);
});

test('an unreadable mapping stops its worker and is reported once per revision', async (context) => {
  const { source, workers, start, waitForWorker, waitForRefreshes, output } = setup(context);
  const mapping = createMapping(randomUUID());
  source.set(mapping);
  start();
  const worker = await waitForWorker(0);
  source.setUnreadable({ ...mapping, revision: 2n });
  await waitForWorker(0, 'draining');
  worker.released.resolve();
  await waitForRefreshes();
  assert.equal(workers.length, 1);
  assert.equal(output().match(/Tenant mapping could not be read/g)?.length, 1);

  source.set({ ...mapping, revision: 3n });
  await waitForWorker(1);
});

test('a failed refresh stops every worker and recovery starts them again', async (context) => {
  const { source, workers, start, waitForWorker, waitForRefreshes, output } = setup(context);
  source.set(createMapping(randomUUID()));
  start();
  const worker = await waitForWorker(0);
  source.before_load = () => { throw new DatabaseUnavailableError('Tenant mappings could not be read'); };
  await waitForWorker(0, 'draining');
  assert.equal(worker.is_shutdown, false);
  worker.released.resolve();
  await waitForRefreshes();
  assert.equal(workers.length, 1);
  assert.match(output(), /Tenant mappings were unavailable/);

  source.before_load = () => undefined;
  await waitForWorker(1);
});

test('nothing starts once shutdown begins, even when a refresh or a drain is in progress', async (context) => {
  const { source, workers, shutdown, progress, start, waitForWorker } = setup(context);
  const mapping = createMapping(randomUUID());
  source.set(mapping);
  const running = start();
  const worker = await waitForWorker(0);
  source.set({ ...mapping, revision: 2n });
  await waitForWorker(0, 'draining');

  const reading = createGate();
  const release_read = createGate();
  source.before_load = async () => {
    reading.resolve();
    await release_read.promise;
  };
  worker.released.resolve();
  await reading.promise;
  source.set(createMapping(randomUUID()));
  shutdown.abort();
  assert.equal(progress.settled, false);
  release_read.resolve();
  await running;
  assert.equal(workers.length, 1);
});

test('a defect stops the siblings and rejects only after they drain', async (context) => {
  const { source, shutdown, progress, start, waitForWorker } = setup(context);
  const failure = new Error('defect');
  source.set(createMapping(randomUUID()));
  source.set(createMapping(randomUUID()));
  source.set(createMapping(randomUUID()));
  const running = start();
  const rejected = assert.rejects(running, (error) => error === failure);
  const [first, failing, last] = [await waitForWorker(0), await waitForWorker(1), await waitForWorker(2)];

  failing.fail(failure);
  await waitForWorker(0, 'draining');
  await waitForWorker(2, 'draining');
  first.released.resolve();
  await waitForWorker(0, 'finished');
  assert.equal(progress.settled, false);
  last.released.resolve();
  await rejected;
  assert.equal(shutdown.signal.aborted, false);
});

test('a defect in the mapping source or during shutdown also fails after the drain', async (context) => {
  const { source, start, waitForWorker } = setup(context);
  source.set(createMapping(randomUUID()));
  const failure = new TypeError('defect');
  const running = start();
  const worker = await waitForWorker(0);
  source.before_load = () => { throw failure; };
  await waitForWorker(0, 'draining');
  worker.released.resolve();
  await assert.rejects(running, (error) => error === failure);

  const stopping = setup(context);
  stopping.source.set(createMapping(randomUUID()));
  const stopped = stopping.start();
  const draining = await stopping.waitForWorker(0);
  stopping.shutdown.abort();
  draining.error = failure;
  await assert.rejects(stopped, (error) => error === failure);
});
