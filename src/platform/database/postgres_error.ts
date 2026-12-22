import pg from 'pg';

export class PostgresError {
  static isConstraint(error: unknown, code: string, constraint: string): boolean {
    const cause = error instanceof Error && !(error instanceof pg.DatabaseError) ? error.cause : error;
    return cause instanceof pg.DatabaseError && cause.code === code && cause.constraint === constraint;
  }
}
