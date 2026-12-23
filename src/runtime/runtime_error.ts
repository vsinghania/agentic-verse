import type { RunError } from '../run/run.types.js';

export class PermanentRuntimeError extends Error {
  constructor(readonly code: Extract<RunError['code'], 'runtime_unavailable' | 'runtime_failed' | 'invalid_runtime_result'>) {
    super(code);
    this.name = 'PermanentRuntimeError';
  }
}
