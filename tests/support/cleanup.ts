/** The part of a test context that fixtures need. A script can provide it too. */
export interface CleanupScope {
  after(cleanup: () => Promise<void> | void): void;
}

/** Runs cleanups in reverse order, so a dependency such as the database outlives what uses it. */
export class ReverseCleanup implements CleanupScope {
  private readonly cleanups: (() => Promise<void> | void)[] = [];

  after(cleanup: () => Promise<void> | void): void {
    this.cleanups.push(cleanup);
  }

  /** Attempts every cleanup, then reports the failures. */
  async run(): Promise<void> {
    const errors: unknown[] = [];
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, 'Fixture cleanup failed');
    }
  }
}
