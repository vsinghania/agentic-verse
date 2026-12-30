import { CredentialCipher } from '../credential/credential_cipher.js';
import { ElCapitanMappingVerifier } from '../el_capitan/adapters/el_capitan_mapping_verifier.js';
import { HttpElCapitanTenantGateway } from '../el_capitan/adapters/el_capitan_tenant_gateway.js';
import { ElCapitanMappingService } from '../el_capitan/el_capitan_mapping_service.js';
import { ElCapitanProvisioningService } from '../el_capitan/el_capitan_provisioning_service.js';
import { EndpointPolicy } from '../el_capitan/endpoint_policy.js';
import { MappingTransport } from '../el_capitan/mapping_transport.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import type { TenantIdentityLookup } from '../tenant/tenant_identity_interface.js';
import { TenantMappingRepository } from '../tenant_mapping/repositories/tenant_mapping_repository.js';
import { TenantMappingService } from '../tenant_mapping/tenant_mapping_service.js';

/** Assembles the mapping source that every process role and the operator CLI share. */
export class MappingDependencies {
  readonly mapping_transport: MappingTransport;
  readonly mapping_verifier: ElCapitanMappingVerifier;
  readonly mapping_service: ElCapitanMappingService;
  readonly el_capitan_provisioning_service: ElCapitanProvisioningService;

  constructor(database: Database, app_config: AppConfig, tenant_identity_lookup: TenantIdentityLookup) {
    const encryption = app_config.credential_encryption;
    this.mapping_transport = new MappingTransport(app_config.el_capitan.allow_local_compose_transport);
    this.mapping_verifier = new ElCapitanMappingVerifier(this.mapping_transport);
    const tenant_gateway = new HttpElCapitanTenantGateway(this.mapping_transport);
    const endpoint_policy = new EndpointPolicy(app_config.el_capitan.allowed_endpoints, this.mapping_transport);
    this.mapping_service = new ElCapitanMappingService(
      database.transactions,
      new TenantMappingService(
        new TenantMappingRepository(database.transactions),
        encryption && new CredentialCipher(encryption.key, encryption.key_id),
      ),
      tenant_identity_lookup,
      this.mapping_verifier,
      this.mapping_transport,
      tenant_gateway,
      endpoint_policy,
    );
    this.el_capitan_provisioning_service = new ElCapitanProvisioningService(
      tenant_gateway,
      this.mapping_service,
      endpoint_policy,
      app_config.el_capitan.default_endpoint,
    );
  }
}
