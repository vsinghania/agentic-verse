import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import type { WorkerRunner } from '../../src/worker/worker_runner_interface.js';
import { WorkerSupervisor } from '../../src/worker/worker_supervisor.js';
import { createGate } from '../support/gate.js';

class DrainingWorker implements WorkerRunner {
  readonly drained = createGate();
  readonly stopping = createGate();
  runs = 0;
  finished = false;

  async run(signal: AbortSignal): Promise<void> {
    this.runs++;
    if (!signal.aborted) {
      await once(signal, 'abort');
    }
    this.stopping.resolve();
    await this.drained.promise;
    this.finished = true;
  }
}

test('a fatal worker stops its siblings and rejects only after they drain', async () => {
  const failure = new Error('fatal');
  const fail = createGate();
  const siblings = [new DrainingWorker(), new DrainingWorker()] as const;
  const failing: WorkerRunner = {
    async run() {
      await fail.promise;
      throw failure;
    },
  };
  const shutdown = new AbortController();
  let settled = false;
  const running = new WorkerSupervisor([siblings[0], failing, siblings[1]]).run(shutdown.signal)
    .finally(() => { settled = true; });
  const rejected = assert.rejects(running, (error) => error === failure);

  fail.resolve();
  await Promise.all(siblings.map((worker) => worker.stopping.promise));
  siblings[0].drained.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  siblings[1].drained.resolve();
  await rejected;
  assert.deepEqual(siblings.map((worker) => [worker.runs, worker.finished]), [[1, true], [1, true]]);
  assert.equal(shutdown.signal.aborted, false);
});

test('a failure during shutdown rejects after the remaining workers drain', async () => {
  const failure = new Error('failed while draining');
  const sibling = new DrainingWorker();
  const failing: WorkerRunner = {
    async run(signal) {
      await once(signal, 'abort');
      throw failure;
    },
  };
  const shutdown = new AbortController();
  const running = new WorkerSupervisor([failing, sibling]).run(shutdown.signal);
  const rejected = assert.rejects(running, (error) => error === failure);
  shutdown.abort();
  await sibling.stopping.promise;
  assert.equal(sibling.finished, false);
  sibling.drained.resolve();
  await rejected;
  assert.equal(sibling.finished, true);
});

test('shutdown drains every worker and completes normally', async () => {
  const workers = [new DrainingWorker(), new DrainingWorker()];
  const shutdown = new AbortController();
  const running = new WorkerSupervisor(workers).run(shutdown.signal);
  shutdown.abort();
  for (const worker of workers) {
    worker.drained.resolve();
  }
  await running;
  assert.ok(workers.every((worker) => worker.runs === 1 && worker.finished));
});
