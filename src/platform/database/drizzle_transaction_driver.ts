import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { TransactionDriverInterface } from '../transaction/transaction_interface.js';

export class DrizzleTransactionDriver implements TransactionDriverInterface<NodePgDatabase> {
  constructor(private readonly db: NodePgDatabase) {}

  getConnection(): NodePgDatabase {
    return this.db;
  }

  transaction<Result>(operation: (connection: NodePgDatabase) => Promise<Result>): Promise<Result> {
    return this.db.transaction(operation);
  }
}
