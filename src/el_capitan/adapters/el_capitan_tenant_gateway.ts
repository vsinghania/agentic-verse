import { APIError } from 'el-capitan-sdk';
import type { CurrentTenant, ElCapitanClient } from 'el-capitan-sdk';

import type { DefinitionPins, ElCapitanCredentials } from '../el_capitan.types.js';
import type { ElCapitanTenantGateway } from '../el_capitan_provisioning_interface.js';
import type { MappingTransport } from '../mapping_transport.js';
import { MappingUnavailableError } from '../mapping_unavailable_error.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { ElCapitanClientFactory } from './el_capitan_client_factory.js';
import { ElCapitanMappingVerifier } from './el_capitan_mapping_verifier.js';

/** Reaches the engine through the SDK, which bounds each request and follows no redirect with the tenant's key. */
export class HttpElCapitanTenantGateway implements ElCapitanTenantGateway {
  constructor(private readonly mapping_transport: MappingTransport) {}

  async verifyTenant(credentials: ElCapitanCredentials, el_capitan_tenant_id: string, signal: AbortSignal): Promise<void> {
    const tenant = await this.readCurrentTenant(credentials, signal);
    if (tenant.id !== el_capitan_tenant_id) {
      throw new MappingUnavailableError('tenant_mismatch');
    }
    if (tenant.status !== 'active') {
      throw new MappingUnavailableError('tenant_suspended');
    }
  }

  async registerDefinitions(credentials: ElCapitanCredentials, signal: AbortSignal): Promise<DefinitionPins> {
    try {
      const { task_definitions } = this.createClient(credentials);
      const standalone = await AgentRunTaskDefinition.provision(task_definitions, 1n, signal);
      const session = await AgentRunTaskDefinition.provision(task_definitions, 2n, signal);
      return {
        definition_version_id: standalone.id,
        content_hash: standalone.content_hash,
        session_definition: { definition_version_id: session.id, content_hash: session.content_hash },
      };
    } catch (error) {
      signal.throwIfAborted();
      throw ElCapitanMappingVerifier.translateError(error);
    }
  }

  private createClient(credentials: ElCapitanCredentials): ElCapitanClient {
    return ElCapitanClientFactory.create(this.mapping_transport.resolveAccess(credentials));
  }

  private async readCurrentTenant(credentials: ElCapitanCredentials, signal: AbortSignal): Promise<CurrentTenant> {
    try {
      return await this.createClient(credentials).tenants.current({ signal });
    } catch (error) {
      signal.throwIfAborted();
      // Engines before schema 15 do not have this route.
      if (error instanceof APIError && error.status === 404) {
        throw new MappingUnavailableError('identity_unsupported', { cause: error });
      }
      throw ElCapitanMappingVerifier.translateError(error);
    }
  }
}
