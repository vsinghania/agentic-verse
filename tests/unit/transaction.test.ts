import { createGate } from '../support/gate.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Transactional } from '../../src/lib/decorators/transaction_decorators.js';
import type { TransactionDriverInterface } from '../../src/platform/transaction/transaction_interface.js';
import { TransactionManager } from '../../src/platform/transaction/transaction_manager.js';

class Driver implements TransactionDriverInterface<string> {
  opened = 0;
  committed: string[] = [];
  rolled_back: string[] = [];
  commit_error: Error | undefined;

  getConnection(): string {
    return 'default';
  }

  async transaction<Result>(operation: (connection: string) => Promise<Result>): Promise<Result> {
    const connection = `transaction-${++this.opened}`;
    try {
      const result = await operation(connection);
      if (this.commit_error) {
        throw this.commit_error;
      }
      this.committed.push(connection);
      return result;
    } catch (error) {
      this.rolled_back.push(connection);
      throw error;
    }
  }
}

class Operations {
  calls = 0;

  constructor(readonly manager: TransactionManager<string>) {}

  @Transactional((receiver: Operations) => receiver.manager)
  async readValue(value: string, signal?: AbortSignal): Promise<{ connection: string; value: string }> {
    this.calls++;
    signal?.throwIfAborted();
    return { connection: this.manager.requireTransaction(), value };
  }

  @Transactional((receiver: Operations) => receiver.manager)
  async catchNestedFailure(signal: AbortSignal): Promise<void> {
    await this.readValue('nested', signal).catch(() => undefined);
  }
}

test('separate transaction contexts survive awaits and reject escaped access', async () => {
  const driver = new Driver();
  const manager = new TransactionManager(driver);
  const separate = new TransactionManager(new Driver());
  assert.equal(manager.getConnection(), 'default');
  assert.throws(() => manager.requireTransaction(), /required/);

  const gate = createGate();
  const first_started = createGate();
  let escaped: Promise<string> | undefined;
  const release_escape = createGate();
  const first = manager.execute(async () => {
    assert.equal(manager.getConnection(), 'transaction-1');
    assert.equal(separate.getConnection(), 'default');
    escaped = release_escape.promise.then(() => manager.getConnection());
    first_started.resolve();
    await gate.promise;
    assert.equal(manager.requireTransaction(), 'transaction-1');
  });
  await first_started.promise;
  await manager.execute(async () => {
    assert.equal(manager.getConnection(), 'transaction-2');
    await separate.execute(async () => {
      assert.equal(separate.requireTransaction(), 'transaction-1');
      assert.equal(manager.getConnection(), 'transaction-2');
    });
  });
  assert.equal(manager.getConnection(), 'default');
  gate.resolve();
  await first;
  assert.ok(escaped);
  const rejected = assert.rejects(escaped, /closed/);
  release_escape.resolve();
  await rejected;
  assert.deepEqual(driver.committed, ['transaction-2', 'transaction-1']);
});

test('decorated methods join once, preserve receiver and abort, and force rollback after a caught inner error', async () => {
  const driver = new Driver();
  const manager = new TransactionManager(driver);
  const service = new Operations(manager);
  assert.deepEqual(await manager.execute(() => service.readValue('outer')), {
    connection: 'transaction-1', value: 'outer',
  });
  const failure = new Error('abort identity');
  const signal = AbortSignal.abort(failure);
  await assert.rejects(service.readValue('abort', signal), (error) => error === failure);
  await assert.rejects(service.catchNestedFailure(signal), { message: 'Transaction is rollback-only', cause: failure });
  driver.commit_error = new Error('commit failed');
  await assert.rejects(service.readValue('commit'), (error) => error === driver.commit_error);
  assert.deepEqual(driver.committed, ['transaction-1']);
  assert.deepEqual(driver.rolled_back, ['transaction-2', 'transaction-3', 'transaction-4']);
  assert.equal(service.calls, 4);
});
