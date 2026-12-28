import type { RuntimeAdapter } from './runtime_interface.js';
import type { RuntimeKind } from './runtime.types.js';

export interface RuntimeRegistryInterface {
  /** Fails permanently with `runtime_unavailable` when this process has no adapter for the kind. */
  requireAdapter(kind: RuntimeKind): RuntimeAdapter;
}
