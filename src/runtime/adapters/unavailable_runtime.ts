import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeAdapter } from '../runtime_interface.js';
import type { RuntimeResult } from '../runtime.types.js';

export class UnavailableRuntime implements RuntimeAdapter {
  async execute(): Promise<RuntimeResult> {
    throw new PermanentRuntimeError('runtime_unavailable');
  }
}
