export type RuntimeErrorCode = 'runtime_unavailable' | 'runtime_failed' | 'invalid_runtime_result';

export class PermanentRuntimeError extends Error {
  constructor(readonly code: RuntimeErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'PermanentRuntimeError';
  }
}
