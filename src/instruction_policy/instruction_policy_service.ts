import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ServiceError } from '../lib/service_error.js';
import type { TenantContext } from '../tenant/types/tenant.types.js';
import type { InstructionPolicyInput, InstructionPolicyPatch } from './instruction_policy.types.js';
import type { InstructionPolicyRepository } from './repositories/instruction_policy_repository.js';

export class InstructionPolicyService {
  constructor(private readonly repository: InstructionPolicyRepository) {}

  createPolicy(context: TenantContext, input: InstructionPolicyInput) {
    return this.repository.createPolicy(context.tenant_id, input);
  }

  async listPolicies(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listPolicies(context.tenant_id, page), page.limit);
  }

  async getPolicy(context: TenantContext, id: string) {
    const policy = await this.repository.findPolicy(context.tenant_id, id);
    if (!policy) {
      throw new ServiceError('not_found');
    }
    return policy;
  }

  async updatePolicy(context: TenantContext, id: string, input: InstructionPolicyPatch) {
    const policy = await this.repository.updatePolicy(context.tenant_id, id, input);
    if (!policy) {
      throw new ServiceError('not_found');
    }
    return policy;
  }
}
