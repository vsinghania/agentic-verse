import type { CredentialCipher } from '../credential/credential_cipher.js';
import type { ElCapitanConnection, ElCapitanMappingSettings, ElCapitanMappingView } from '../el_capitan/el_capitan.types.js';
import type { ElCapitanMappingServiceInterface } from '../el_capitan/el_capitan_mapping_service_interface.js';
import type { ElCapitanProvisioningInterface } from '../el_capitan/el_capitan_provisioning_interface.js';
import { ConflictError, ServiceUnavailableError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { JsonData } from '../lib/json_data.js';
import type { PageQuery } from '../lib/pagination.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantAdministrationInterface, TenantReservation } from '../tenant/tenant_administration_interface.js';
import type { TenantPatch } from '../tenant/tenant.types.js';
import type { TenantProvisioningRepositoryInterface } from './repositories/tenant_provisioning_repository_interface.js';
import type {
  ProvisioningReservation, RequestFingerprint, TenantMappingSummary, TenantProvisioningInput, TenantProvisioningResult,
} from './tenant_provisioning.types.js';
import type { TenantProvisioningServiceInterface } from './tenant_provisioning_service_interface.js';

const FINGERPRINT_PURPOSE = 'agenticverse-tenant-provisioning-v1';

/**
 * Provisions a customer tenant in three steps: a committed reservation, idempotent El Capitan requests outside any
 * transaction, and one commit that makes the tenant usable. A failure leaves the tenant provisioning, and the same
 * request resumes it. Concurrent requests may repeat the middle step, but only one of them commits.
 */
export class TenantProvisioningService implements TenantProvisioningServiceInterface {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly provisioning_repository: TenantProvisioningRepositoryInterface,
    private readonly tenants: TenantAdministrationInterface & TenantReservation,
    private readonly el_capitan_provisioning: ElCapitanProvisioningInterface,
    private readonly mapping_service: Pick<ElCapitanMappingServiceInterface, 'listMappings' | 'findTenantMapping'>,
    private readonly cipher: CredentialCipher | undefined,
  ) {}

  async provisionTenant(input: TenantProvisioningInput, idempotency_key: string, signal: AbortSignal) {
    const connection = this.el_capitan_provisioning.resolveConnection(input.el_capitan);
    const fingerprint = this.fingerprintRequest(input, connection);
    const known = await this.provisioning_repository.findReservation(idempotency_key);
    if (known) {
      this.requireSameRequest(known, fingerprint);
    }
    if (!known?.initial_key_id) {
      // A resumed request is checked again, because the deployment may have stopped allowing its endpoint.
      this.el_capitan_provisioning.requireAcceptable(connection);
    }

    const reservation = known ?? await this.reserveTenant(input.name, idempotency_key, fingerprint);
    if (reservation.initial_key_id !== null) {
      return { result: await this.describeCompleted(reservation.tenant_id, reservation.initial_key_id), created: false };
    }

    const settings = await this.el_capitan_provisioning.prepareMapping(reservation.tenant_id, connection, signal);
    // The key is shown once, so nothing is committed for a caller that is already gone.
    signal.throwIfAborted();
    return this.commitTenant(input, idempotency_key, settings);
  }

  async listTenants(page: PageQuery) {
    const { items, next_cursor } = await this.tenants.listTenants(page);
    const mappings = new Map((await this.mapping_service.listMappings()).map((mapping) => [mapping.tenant_id, mapping]));
    return {
      items: items.map((tenant) => ({ ...tenant, tenant_mapping: this.summarize(mappings.get(tenant.id)) })),
      next_cursor,
    };
  }

  async getTenant(tenant_id: string) {
    const tenant = await this.tenants.getTenant(tenant_id);
    return { ...tenant, tenant_mapping: this.summarize(await this.mapping_service.findTenantMapping(tenant_id)) };
  }

  async updateTenant(tenant_id: string, patch: TenantPatch) {
    const tenant = await this.tenants.updateTenant(tenant_id, patch);
    return { ...tenant, tenant_mapping: this.summarize(await this.mapping_service.findTenantMapping(tenant_id)) };
  }

  @Transactional((service: TenantProvisioningService) => service.transactions)
  private async reserveTenant(
    name: string,
    idempotency_key: string,
    fingerprint: RequestFingerprint,
  ): Promise<ProvisioningReservation> {
    await this.provisioning_repository.lockKey(idempotency_key);
    const existing = await this.provisioning_repository.findReservation(idempotency_key);
    if (existing) {
      this.requireSameRequest(existing, fingerprint);
      return existing;
    }
    const tenant_id = await this.tenants.reserveTenant(name);
    const reservation = { idempotency_key, tenant_id, fingerprint };
    await this.provisioning_repository.createReservation(reservation);
    return { ...reservation, initial_key_id: null };
  }

  /** Makes the tenant, its first key and its mapping visible together. A slower duplicate finds them and adds nothing. */
  @Transactional((service: TenantProvisioningService) => service.transactions)
  private async commitTenant(
    input: TenantProvisioningInput,
    idempotency_key: string,
    settings: ElCapitanMappingSettings,
  ): Promise<{ result: TenantProvisioningResult; created: boolean }> {
    await this.provisioning_repository.lockKey(idempotency_key);
    const reservation = await this.provisioning_repository.findReservation(idempotency_key);
    if (!reservation) {
      throw new Error('Tenant provisioning lost its reservation');
    }
    const { tenant_id, initial_key_id } = reservation;
    if (initial_key_id !== null) {
      return { result: await this.describeCompleted(tenant_id, initial_key_id), created: false };
    }

    const { id, api_key } = await this.tenants.activateTenant(tenant_id, input.initial_api_key.label);
    const mapping = await this.el_capitan_provisioning.storeVerified(settings);
    await this.provisioning_repository.completeReservation(idempotency_key, id);
    return {
      result: {
        tenant: await this.tenants.getTenant(tenant_id),
        api_key: { id, key: api_key },
        tenant_mapping: this.summarize(mapping),
      },
      created: true,
    };
  }

  private async describeCompleted(tenant_id: string, initial_key_id: string): Promise<TenantProvisioningResult> {
    const { tenant_mapping, ...tenant } = await this.getTenant(tenant_id);
    return { tenant, api_key: { id: initial_key_id }, tenant_mapping };
  }

  // The input includes credentials, so a plain hash of it could be tested against guesses. It covers the resolved
  // connection, so naming the default endpoint and omitting it are the same request.
  private fingerprintRequest(input: TenantProvisioningInput, connection: ElCapitanConnection): RequestFingerprint {
    if (!this.cipher) {
      throw new ServiceUnavailableError('Credential encryption is not configured');
    }
    const { name, initial_api_key } = input;
    return this.cipher.fingerprint(
      JsonData.canonical({ name, initial_api_key: { ...initial_api_key }, el_capitan: { ...connection } }),
      FINGERPRINT_PURPOSE,
    );
  }

  private requireSameRequest(reservation: ProvisioningReservation, fingerprint: RequestFingerprint): void {
    if (reservation.fingerprint.key_id !== fingerprint.key_id) {
      throw new ConflictError('The encryption key changed after this Idempotency-Key was used, so requests cannot be compared');
    }
    if (reservation.fingerprint.digest !== fingerprint.digest) {
      throw new ConflictError('Idempotency-Key has already been used for a different tenant request');
    }
  }

  private summarize(mapping: ElCapitanMappingView | undefined): TenantMappingSummary | null {
    return mapping ? {
      id: mapping.id,
      target_product: 'el_capitan',
      target_tenant_id: mapping.el_capitan_tenant_id,
      status: mapping.status,
      revision: mapping.revision,
    } : null;
  }
}
