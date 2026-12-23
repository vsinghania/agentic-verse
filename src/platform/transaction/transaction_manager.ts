import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  ConnectionProviderInterface, TransactionDriverInterface, TransactionManagerInterface,
} from './transaction_interface.js';

interface TransactionScope<Connection> {
  connection: Connection;
  closed: boolean;
  failure?: { cause: unknown };
}

export class TransactionManager<Connection> implements
  TransactionManagerInterface, ConnectionProviderInterface<Connection> {
  private readonly storage = new AsyncLocalStorage<TransactionScope<Connection>>();

  constructor(private readonly driver: TransactionDriverInterface<Connection>) {}

  getConnection(): Connection {
    const scope = this.getScope();
    return scope ? scope.connection : this.driver.getConnection();
  }

  requireTransaction(): Connection {
    const scope = this.getScope();
    if (!scope) {
      throw new Error('Active transaction required');
    }
    return scope.connection;
  }

  async execute<Result>(operation: () => Promise<Result>): Promise<Result> {
    const scope = this.getScope();
    if (scope) {
      try {
        return await operation();
      } catch (cause) {
        scope.failure ??= { cause };
        throw cause;
      }
    }

    return this.driver.transaction((connection) => this.executeInScope(connection, operation));
  }

  private async executeInScope<Result>(connection: Connection, operation: () => Promise<Result>): Promise<Result> {
    const scope: TransactionScope<Connection> = { connection, closed: false };
    try {
      const result = await this.storage.run(scope, operation);
      if (scope.failure) {
        throw new Error('Transaction is rollback-only', scope.failure);
      }
      return result;
    } finally {
      scope.closed = true;
    }
  }

  private getScope(): TransactionScope<Connection> | undefined {
    const scope = this.storage.getStore();
    if (scope?.closed) {
      throw new Error('Transaction scope has closed');
    }
    return scope;
  }
}
