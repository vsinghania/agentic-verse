import type { RuntimeExecutionContext, RuntimeRequest, RuntimeResult } from './runtime.types.js';

export interface RuntimeAdapter {
  execute(request: RuntimeRequest, context: RuntimeExecutionContext): Promise<RuntimeResult>;
}
