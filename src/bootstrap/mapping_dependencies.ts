import { CredentialCipher } from '../credential/credential_cipher.js';
import { ElCapitanMappingVerifier } from '../el_capitan/adapters/el_capitan_mapping_verifier.js';
import { ElCapitanMappingService } from '../el_capitan/el_capitan_mapping_service.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import type { TenantIdentityLookup } from '../tenant/tenant_identity_interface.js';
import { TenantMappingRepository } from '../tenant_mapping/repositories/tenant_mapping_repository.js';
import { TenantMappingService } from '../tenant_mapping/tenant_mapping_service.js';

/** Assembles the mapping source that the worker, the coordinator and the operator CLI share. */
export class MappingDependencies {
  readonly mapping_verifier = new ElCapitanMappingVerifier();
  readonly mapping_service: ElCapitanMappingService;

  constructor(database: Database, app_config: AppConfig, tenant_identity_lookup: TenantIdentityLookup) {
    const encryption = app_config.credential_encryption;
    this.mapping_service = new ElCapitanMappingService(
      database.transactions,
      new TenantMappingService(
        new TenantMappingRepository(database.transactions),
        encryption && new CredentialCipher(encryption.key, encryption.key_id),
      ),
      tenant_identity_lookup,
      this.mapping_verifier,
    );
  }
}
