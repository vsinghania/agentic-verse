import { ApiKey } from '../lib/api_key.js';
import {
  ConflictError, NotFoundError, TenantSuspendedError, UnauthenticatedError, ValidationError,
} from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantRepositoryInterface } from './repositories/tenant_repository_interface.js';
import type { TenantAdministrationInterface, TenantReservation } from './tenant_administration_interface.js';
import type { TenantIdentityLookup } from './tenant_identity_interface.js';
import type {
  TenantContext, TenantIdentity, TenantKeyInput, TenantPatch, TenantRecord, TenantStatus,
} from './tenant.types.js';
import type { TenantServiceInterface } from './tenant_service_interface.js';

export class TenantService implements
  TenantServiceInterface, TenantIdentityLookup, TenantAdministrationInterface, TenantReservation {
  private readonly tenant_key = new ApiKey('avk');

  constructor(
    private readonly repository: TenantRepositoryInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  async provisionTenant(name: string, kind: TenantContext['kind']) {
    const tenant_id = Id.generate();
    const { api_key, key_digest } = this.tenant_key.generate();
    const key = await this.repository.provisionTenant(
      { id: tenant_id, name: this.requireName(name), kind },
      { label: 'Initial key', key_digest },
    );
    if (!key) {
      throw new ConflictError('A platform tenant already exists');
    }
    return { tenant_id, key_id: key.id, api_key };
  }

  async reserveTenant(name: string) {
    const tenant_id = Id.generate();
    await this.repository.reserveTenant({ id: tenant_id, name: this.requireName(name), kind: 'customer' });
    return tenant_id;
  }

  @Transactional((service: TenantService) => service.transactions)
  async activateTenant(tenant_id: string, key_label: string) {
    if (!await this.repository.activateTenant(tenant_id)) {
      throw new ConflictError('Only a provisioning tenant can be activated');
    }
    return this.createKey(tenant_id, { label: key_label });
  }

  async authenticate(authorization: string | undefined): Promise<TenantContext> {
    const key_digest = this.tenant_key.digestBearer(authorization);
    const found = key_digest && await this.repository.findActiveKey(key_digest);
    if (!found || found.status === 'provisioning') {
      throw new UnauthenticatedError();
    }
    if (found.status === 'suspended') {
      throw new TenantSuspendedError();
    }
    return found.context;
  }

  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined> {
    return this.repository.findActiveTenant(tenant_id);
  }

  @Transactional((service: TenantService) => service.transactions)
  async issueKey(context: TenantContext, input: TenantKeyInput) {
    this.requireStatus(await this.lockTenant(context.tenant_id), ['active']);
    return this.createKey(context.tenant_id, input);
  }

  async listKeys(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listKeys(context.tenant_id, page), page.limit);
  }

  @Transactional((service: TenantService) => service.transactions)
  async revokeKey(context: TenantContext, key_id: string) {
    this.requireStatus(await this.lockTenant(context.tenant_id), ['active']);
    return this.revokeTenantKey(context.tenant_id, key_id);
  }

  async listTenants(page: PageQuery) {
    return Pagination.fromRows(await this.repository.listTenants(page), page.limit);
  }

  async getTenant(tenant_id: string) {
    const tenant = await this.repository.findTenant(tenant_id);
    if (!tenant) {
      throw new NotFoundError('Tenant not found');
    }
    return tenant;
  }

  @Transactional((service: TenantService) => service.transactions)
  async updateTenant(tenant_id: string, patch: TenantPatch) {
    const tenant = await this.lockTenant(tenant_id);
    this.requireStatus(tenant, ['active', 'suspended']);
    // Every tenant reads the global registry, so the tenant that owns it cannot be suspended.
    if (tenant.kind === 'platform' && patch.status === 'suspended') {
      throw new ConflictError('The platform tenant cannot be suspended');
    }
    const name = patch.name === undefined ? tenant.name : this.requireName(patch.name);
    const status = patch.status ?? tenant.status;
    if (name === tenant.name && status === tenant.status) {
      return tenant;
    }
    const updated = await this.repository.updateTenant(tenant_id, { name, status });
    if (!updated) {
      throw new Error('Tenant update returned no row');
    }
    return updated;
  }

  @Transactional((service: TenantService) => service.transactions)
  async issueTenantKey(tenant_id: string, input: TenantKeyInput) {
    this.requireStatus(await this.lockTenant(tenant_id), ['active', 'suspended']);
    return this.createKey(tenant_id, input);
  }

  async listTenantKeys(tenant_id: string, page: PageQuery) {
    await this.getTenant(tenant_id);
    return Pagination.fromRows(await this.repository.listKeys(tenant_id, page), page.limit);
  }

  async revokeTenantKey(tenant_id: string, key_id: string) {
    const revoked = await this.repository.revokeKey(tenant_id, key_id);
    if (!revoked) {
      throw new NotFoundError();
    }
    return revoked;
  }

  private async createKey(tenant_id: string, input: TenantKeyInput) {
    if (input.expires_at && input.expires_at.getTime() <= Date.now()) {
      throw new ValidationError('Key expiration must be in the future');
    }
    const { api_key, key_digest } = this.tenant_key.generate();
    const key = await this.repository.issueKey(tenant_id, {
      label: input.label,
      expires_at: input.expires_at,
      key_digest,
    });
    return { ...key, api_key };
  }

  private async lockTenant(tenant_id: string): Promise<TenantRecord> {
    const tenant = await this.repository.lockTenant(tenant_id);
    if (!tenant) {
      throw new NotFoundError('Tenant not found');
    }
    return tenant;
  }

  private requireStatus(tenant: TenantRecord, allowed: readonly TenantStatus[]): void {
    if (allowed.includes(tenant.status)) {
      return;
    }
    if (tenant.status === 'suspended') {
      throw new TenantSuspendedError();
    }
    throw new ConflictError('Tenant provisioning is not complete. Repeat the original request');
  }

  private requireName(name: string): string {
    const canonical_name = name.trim();
    if (canonical_name.length === 0 || canonical_name.length > 120) {
      throw new ValidationError();
    }
    return canonical_name;
  }
}
