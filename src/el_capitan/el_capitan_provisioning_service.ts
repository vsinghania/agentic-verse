import { ServiceUnavailableError, ValidationError } from '../lib/app_error.js';
import type { ElCapitanConnection, ElCapitanMappingSettings } from './el_capitan.types.js';
import type {
  ElCapitanMappingStorage, ElCapitanProvisioningInterface, ElCapitanTenantGateway,
} from './el_capitan_provisioning_interface.js';
import { MappingBroker } from './mapping_broker.js';
import type { MappingTransport } from './mapping_transport.js';

export class ElCapitanProvisioningService implements ElCapitanProvisioningInterface {
  private readonly allowed_endpoints: ReadonlySet<string>;

  constructor(
    private readonly tenant_gateway: ElCapitanTenantGateway,
    private readonly mapping_storage: ElCapitanMappingStorage,
    private readonly mapping_transport: MappingTransport,
    allowed_endpoints: readonly string[],
  ) {
    this.allowed_endpoints = new Set(allowed_endpoints.map((endpoint) => this.normalize(endpoint)));
  }

  requireAcceptable(connection: ElCapitanConnection): void {
    // The supplied key is sent to this address, so the deployment and not the request decides where it may go.
    if (this.allowed_endpoints.size === 0) {
      throw new ServiceUnavailableError('EL_CAPITAN_ALLOWED_ENDPOINTS is not configured');
    }
    if (!this.allowed_endpoints.has(this.normalize(connection.endpoint))) {
      throw new ValidationError('The El Capitan endpoint is not in EL_CAPITAN_ALLOWED_ENDPOINTS');
    }
    this.mapping_transport.requireAllowed(connection);
    MappingBroker.requireTenant(connection.broker_url, connection.tenant_id);
  }

  async prepareMapping(
    tenant_id: string,
    connection: ElCapitanConnection,
    signal: AbortSignal,
  ): Promise<ElCapitanMappingSettings> {
    const credentials = { endpoint: connection.endpoint, api_key: connection.api_key };
    // The tenant is confirmed first, so a wrong key never registers definitions in another tenant.
    await this.tenant_gateway.verifyTenant(credentials, connection.tenant_id, signal);
    const definitions = await this.tenant_gateway.registerDefinitions(credentials, signal);
    return {
      ...definitions,
      tenant_id,
      el_capitan_tenant_id: connection.tenant_id,
      credentials,
      broker_url: connection.broker_url,
      concurrency_per_subscription: connection.concurrency_per_subscription,
    };
  }

  storeVerified(settings: ElCapitanMappingSettings) {
    return this.mapping_storage.storeVerified(settings);
  }

  private normalize(endpoint: string): string {
    return new URL(endpoint).href.replace(/\/+$/, '');
  }
}
