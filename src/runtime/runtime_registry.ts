import { PermanentRuntimeError } from './runtime_error.js';
import type { RuntimeAdapter } from './runtime_interface.js';
import type { RuntimeRegistryInterface } from './runtime_registry_interface.js';
import type { RuntimeKind } from './runtime.types.js';

export interface RuntimeRegistration {
  kind: RuntimeKind;
  adapter: RuntimeAdapter;
}

/** Holds the runtime adapters that this process can run. Composition fixes the set, and nothing falls back to another kind. */
export class RuntimeRegistry implements RuntimeRegistryInterface {
  private readonly adapters = new Map<RuntimeKind, RuntimeAdapter>();

  constructor(registrations: readonly RuntimeRegistration[]) {
    for (const { kind, adapter } of registrations) {
      if (this.adapters.has(kind)) {
        throw new Error(`Runtime ${kind} is registered more than once`);
      }
      this.adapters.set(kind, adapter);
    }
  }

  requireAdapter(kind: RuntimeKind): RuntimeAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) {
      throw new PermanentRuntimeError('runtime_unavailable');
    }
    return adapter;
  }
}
