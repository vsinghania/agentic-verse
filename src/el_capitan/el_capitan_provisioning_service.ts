import { ValidationError } from '../lib/app_error.js';
import type { ElCapitanConnection, ElCapitanConnectionInput, ElCapitanMappingSettings } from './el_capitan.types.js';
import type {
  ElCapitanMappingStorage, ElCapitanProvisioningInterface, ElCapitanTenantGateway,
} from './el_capitan_provisioning_interface.js';
import type { EndpointPolicy } from './endpoint_policy.js';

export class ElCapitanProvisioningService implements ElCapitanProvisioningInterface {
  constructor(
    private readonly tenant_gateway: ElCapitanTenantGateway,
    private readonly mapping_storage: ElCapitanMappingStorage,
    private readonly endpoint_policy: EndpointPolicy,
    private readonly default_endpoint: string | undefined,
  ) {}

  resolveConnection(input: ElCapitanConnectionInput): ElCapitanConnection {
    const endpoint = input.endpoint ?? this.default_endpoint;
    if (endpoint === undefined) {
      throw new ValidationError('el_capitan.endpoint is required, because EL_CAPITAN_ENDPOINT is not configured');
    }
    return { ...input, endpoint };
  }

  requireAcceptable(connection: ElCapitanConnection): void {
    this.endpoint_policy.requireAllowed(connection.endpoint);
  }

  async prepareMapping(
    tenant_id: string,
    connection: ElCapitanConnection,
    signal: AbortSignal,
  ): Promise<ElCapitanMappingSettings> {
    const credentials = { endpoint: connection.endpoint, api_key: connection.api_key };
    // Discovery comes first, so a key that cannot complete a mapping registers no definitions.
    const { el_capitan_tenant_id, broker_url } = await this.tenant_gateway.discoverTenant(credentials, signal);
    const definitions = await this.tenant_gateway.registerDefinitions(credentials, signal);
    return {
      ...definitions,
      tenant_id,
      el_capitan_tenant_id,
      credentials,
      broker_url,
      concurrency_per_subscription: connection.concurrency_per_subscription,
    };
  }

  storeVerified(settings: ElCapitanMappingSettings) {
    return this.mapping_storage.storeVerified(settings);
  }
}
