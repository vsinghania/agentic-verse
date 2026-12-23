import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import { logger } from '../logging/logger.js';
import type { DatabaseConfig } from '../config/config.js';
import type { DatabaseReadiness } from './database_readiness_interface.js';

import { TransactionManager } from '../transaction/transaction_manager.js';
import { DrizzleTransactionDriver } from './drizzle_transaction_driver.js';

export class Database implements DatabaseReadiness {
  readonly db: NodePgDatabase;
  readonly transactions: TransactionManager<NodePgDatabase>;
  private readiness_check: Promise<boolean> | undefined;

  private constructor(
    private readonly pool: pg.Pool,
  ) {
    this.db = drizzle({ client: pool });
    this.transactions = new TransactionManager(new DrizzleTransactionDriver(this.db));
    pool.on('error', (error) => logger.warn({ err: error }, 'Idle database connection failed'));
  }

  static create(config: DatabaseConfig): Database {
    const url = new URL(config.url);
    // pg gives URI parameters precedence over connection options for these settings.
    url.searchParams.set('query_timeout', String(config.query_timeout_ms));
    url.searchParams.set('statement_timeout', String(config.query_timeout_ms));

    const pool = new pg.Pool({
      connectionString: url.href,
      max: config.pool_max,
      connectionTimeoutMillis: config.connect_timeout_ms,
    });

    return new Database(pool);
  }

  checkReadiness(): Promise<boolean> {
    this.readiness_check ??= this.probeDatabase().finally(() => {
      this.readiness_check = undefined;
    });
    return this.readiness_check;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async probeDatabase(): Promise<boolean> {
    try {
      await this.db.execute(sql`SELECT 1`);
      return true;
    } catch (error) {
      logger.debug({ err: error }, 'Database readiness query failed');
      return false;
    }
  }
}
