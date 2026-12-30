import {
  APIError, ConfigurationError, ProtocolError, TransportError, WorkerAuthenticationError, WorkerProtocolError,
} from 'el-capitan-sdk';

import type { ElCapitanMappingSettings } from '../el_capitan.types.js';
import type { MappingTransport } from '../mapping_transport.js';
import { MappingUnavailableError } from '../mapping_unavailable_error.js';
import type { MappingVerifierInterface } from '../mapping_verifier_interface.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { ElCapitanClientFactory } from './el_capitan_client_factory.js';

export class ElCapitanMappingVerifier implements MappingVerifierInterface {
  constructor(private readonly mapping_transport: MappingTransport) {}

  async verifyMapping(settings: ElCapitanMappingSettings, signal: AbortSignal): Promise<void> {
    try {
      const client = ElCapitanClientFactory.create(this.mapping_transport.resolveAccess(settings.credentials));
      await AgentRunTaskDefinition.verifyMapping(client.task_definitions, settings, signal);
    } catch (error) {
      throw ElCapitanMappingVerifier.translateError(error);
    }
  }

  /** Names the SDK failures that belong to one tenant. Any other error is returned unchanged, as a defect. */
  static translateError(error: unknown): unknown {
    if (error instanceof WorkerAuthenticationError || error instanceof APIError && error.status === 401) {
      return new MappingUnavailableError('authentication_rejected', { cause: error });
    }
    if (error instanceof APIError && error.code === 'tenant_suspended') {
      return new MappingUnavailableError('tenant_suspended', { cause: error });
    }
    if (error instanceof ConfigurationError) {
      return new MappingUnavailableError('configuration_rejected', { cause: error });
    }
    if (error instanceof APIError || error instanceof TransportError || error instanceof ProtocolError ||
        error instanceof WorkerProtocolError) {
      return new MappingUnavailableError('engine_unavailable', { cause: error });
    }
    return error;
  }
}
