import { APIError } from 'el-capitan-sdk';
import type { CurrentTenant, ElCapitanClient, TenantBrokerCredentials } from 'el-capitan-sdk';

import { broker_url as broker_url_schema } from '../el_capitan.schemas.js';
import type { DefinitionPins, DiscoveredTenant, ElCapitanCredentials } from '../el_capitan.types.js';
import type { ElCapitanTenantGateway } from '../el_capitan_provisioning_interface.js';
import { MappingBroker } from '../mapping_broker.js';
import type { MappingTransport } from '../mapping_transport.js';
import { MappingUnavailableError } from '../mapping_unavailable_error.js';
import type { MappingUnavailableReason } from '../mapping_unavailable_error.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { ElCapitanClientFactory } from './el_capitan_client_factory.js';
import { ElCapitanMappingVerifier } from './el_capitan_mapping_verifier.js';

const BROKER_CREDENTIAL_FAILURES: ReadonlyMap<string | undefined, MappingUnavailableReason> = new Map([
  ['permission_denied', 'broker_credentials_forbidden'],
  ['broker_credentials_not_stored', 'broker_credentials_not_stored'],
  ['broker_credentials_pending', 'broker_credentials_pending'],
  ['broker_not_configured', 'broker_not_configured'],
]);

/** Reaches the engine through the SDK, which bounds each request and follows no redirect with the tenant's key. */
export class HttpElCapitanTenantGateway implements ElCapitanTenantGateway {
  constructor(private readonly mapping_transport: MappingTransport) {}

  async discoverTenant(
    credentials: ElCapitanCredentials,
    signal: AbortSignal,
    expected_tenant_id?: string,
  ): Promise<DiscoveredTenant> {
    const tenant = await this.readCurrentTenant(credentials, signal);
    if (expected_tenant_id !== undefined && tenant.id !== expected_tenant_id) {
      throw new MappingUnavailableError('tenant_mismatch');
    }
    if (tenant.status !== 'active') {
      throw new MappingUnavailableError('tenant_suspended');
    }

    const issued = await this.readBrokerCredentials(credentials, signal);
    const broker_url = this.requireUsableBroker(issued.broker_credentials.url, credentials.endpoint);
    if (issued.tenant_id !== tenant.id || MappingBroker.isForeign(broker_url, tenant.id)) {
      throw new MappingUnavailableError('broker_credentials_mismatch');
    }
    return { el_capitan_tenant_id: tenant.id, broker_url };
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
      throw this.translateDiscoveryError(error);
    }
  }

  private async readBrokerCredentials(credentials: ElCapitanCredentials, signal: AbortSignal): Promise<TenantBrokerCredentials> {
    try {
      return await this.createClient(credentials).tenants.getBrokerCredentials({ signal });
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof APIError ? BROKER_CREDENTIAL_FAILURES.get(error.code) : undefined;
      throw reason ? new MappingUnavailableError(reason, { cause: error }) : this.translateDiscoveryError(error);
    }
  }

  // Engines before v0.5.0 do not have the identity route, and those before v0.7.0 do not have the credential route.
  private translateDiscoveryError(error: unknown): unknown {
    return error instanceof APIError && error.status === 404
      ? new MappingUnavailableError('discovery_unsupported', { cause: error })
      : ElCapitanMappingVerifier.translateError(error);
  }

  /** The engine's own configuration decides this address, so it gets the same checks as an operator's input. */
  private requireUsableBroker(url: string, endpoint: string): string {
    const parsed = broker_url_schema.safeParse(url);
    if (!parsed.success || !this.mapping_transport.isAllowed({ endpoint, broker_url: parsed.data })) {
      throw new MappingUnavailableError('broker_address_rejected');
    }
    return parsed.data;
  }
}
