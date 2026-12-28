import { DrizzleQueryError } from 'drizzle-orm/errors';
import pg from 'pg';

// Connection, rollback, resource, lock and operator intervention classes. Other codes report a defect in the statement.
const TRANSIENT_CODE = /^(08|40|53|55|57)/;

export class PostgresError {
  static isConstraint(error: unknown, code: string, constraint: string): boolean {
    const cause = error instanceof Error && !(error instanceof pg.DatabaseError) ? error.cause : error;
    return cause instanceof pg.DatabaseError && cause.code === code && cause.constraint === constraint;
  }

  /** Recognizes a query that failed because the database was unreachable, overloaded or stopping. */
  static isUnavailable(error: unknown): boolean {
    if (!(error instanceof DrizzleQueryError)) {
      return false;
    }
    return !(error.cause instanceof pg.DatabaseError) || TRANSIENT_CODE.test(error.cause.code ?? '');
  }
}
