import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { NotFoundError } from '../lib/app_error.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { InstructionPolicyInput, InstructionPolicyPatch } from './instruction_policy.types.js';
import type { InstructionPolicyRepositoryInterface } from './repositories/instruction_policy_repository_interface.js';
import type { InstructionPolicyServiceInterface } from './instruction_policy_service_interface.js';

export class InstructionPolicyService implements InstructionPolicyServiceInterface {
  constructor(
    private readonly repository: InstructionPolicyRepositoryInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  @Transactional((service: InstructionPolicyService) => service.transactions)
  async createPolicy(context: TenantContext, input: InstructionPolicyInput) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    return this.repository.createPolicy(context.tenant_id, input);
  }

  async listPolicies(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listPolicies(context.tenant_id, page), page.limit);
  }

  async getPolicy(context: TenantContext, id: string) {
    const policy = await this.repository.findPolicy(context.tenant_id, id);
    if (!policy) {
      throw new NotFoundError();
    }
    return policy;
  }

  @Transactional((service: InstructionPolicyService) => service.transactions)
  async updatePolicy(context: TenantContext, id: string, input: InstructionPolicyPatch) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const policy = await this.repository.updatePolicy(context.tenant_id, id, input);
    if (!policy) {
      throw new NotFoundError();
    }
    return policy;
  }
}
