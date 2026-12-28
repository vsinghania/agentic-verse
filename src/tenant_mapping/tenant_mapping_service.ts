import type { CredentialCipher } from '../credential/credential_cipher.js';
import { ConflictError, ServiceUnavailableError } from '../lib/app_error.js';
import type { JsonValue } from '../lib/json.types.js';
import type {
  StoredTenantMappingChange, TenantMappingRepositoryInterface,
} from './repositories/tenant_mapping_repository_interface.js';
import type {
  NewTenantMapping, TargetProduct, TenantMappingChange, TenantMappingIdentity, TenantMappingRecord,
} from './tenant_mapping.types.js';
import type { TenantMappingServiceInterface } from './tenant_mapping_service_interface.js';

// Every reader loads the whole set, so the set stays small. Disabled mappings count because they are retained.
export const MAX_RETAINED_MAPPINGS = 256;

/** Stores mappings from local tenants to tenants of another product. The product's capability owns their meaning. */
export class TenantMappingService implements TenantMappingServiceInterface {
  constructor(
    private readonly tenant_mapping_repository: TenantMappingRepositoryInterface,
    private readonly cipher: CredentialCipher | undefined,
  ) {}

  lockProduct(product: TargetProduct) {
    return this.tenant_mapping_repository.lockProduct(product);
  }

  async listMappings(product: TargetProduct) {
    const records = await this.tenant_mapping_repository.listMappings(product, MAX_RETAINED_MAPPINGS + 1);
    if (records.length > MAX_RETAINED_MAPPINGS) {
      throw new Error('Retained tenant mappings exceed the supported limit');
    }
    return records;
  }

  findAuthority(product: TargetProduct, id: string) {
    return this.tenant_mapping_repository.findAuthority(product, id);
  }

  async createMapping(mapping: NewTenantMapping) {
    const { endpoint, credentials, configuration, ...identity } = mapping;
    await this.requireCapacity(identity.target_product);
    const created = await this.tenant_mapping_repository.createMapping({
      ...identity,
      configuration,
      ...this.sealCredentials(identity, endpoint, credentials),
    });
    if (!created) {
      throw new ConflictError('The local or target tenant is already mapped');
    }
    return created;
  }

  async updateMapping(mapping: TenantMappingRecord, change: TenantMappingChange) {
    const { credentials, ...fields } = change;
    const stored: StoredTenantMappingChange = { ...fields };
    if (credentials) {
      Object.assign(stored, this.sealCredentials(mapping, credentials.endpoint, credentials.value));
    }
    const updated = await this.tenant_mapping_repository.updateMapping(mapping, stored);
    if (!updated) {
      throw new ConflictError('The tenant mapping changed. List it and try again');
    }
    return updated;
  }

  openCredentials(mapping: TenantMappingRecord, endpoint: string): unknown {
    const plaintext = this.requireCipher().decrypt(
      mapping.encrypted_credentials,
      mapping.encryption_key_id,
      this.authenticatedIdentity(mapping, endpoint),
    );
    try {
      return JSON.parse(plaintext);
    } catch {
      // The parser's message quotes its input, which is a secret here.
      throw new ServiceUnavailableError('Tenant mapping credentials are unavailable');
    }
  }

  // One mapping too many would make every later read fail, so the limit holds here for every product and caller.
  private async requireCapacity(product: TargetProduct): Promise<void> {
    await this.tenant_mapping_repository.lockProduct(product);
    if (await this.tenant_mapping_repository.countMappings(product) >= MAX_RETAINED_MAPPINGS) {
      throw new ConflictError(`At most ${MAX_RETAINED_MAPPINGS} tenant mappings can be retained, including disabled ones`);
    }
  }

  private sealCredentials(identity: TenantMappingIdentity, endpoint: string, credentials: JsonValue) {
    const { encrypted_secret, encryption_key_id } = this.requireCipher().encrypt(
      JSON.stringify(credentials),
      this.authenticatedIdentity(identity, endpoint),
    );
    return { encrypted_credentials: encrypted_secret, encryption_key_id };
  }

  // A ciphertext moved to another mapping, tenant, product or endpoint no longer decrypts.
  private authenticatedIdentity(identity: TenantMappingIdentity, endpoint: string): string {
    return JSON.stringify([
      'agenticverse-tenant-mapping-v1',
      identity.id,
      identity.tenant_id,
      identity.target_product,
      identity.target_tenant_id,
      endpoint,
    ]);
  }

  private requireCipher(): CredentialCipher {
    if (!this.cipher) {
      throw new ServiceUnavailableError('Credential encryption is not configured');
    }
    return this.cipher;
  }
}
