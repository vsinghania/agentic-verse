import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { NotFoundError } from '../lib/app_error.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { InstructionPolicyInput, InstructionPolicyPatch } from './instruction_policy.types.js';
import type { InstructionPolicyRepositoryInterface } from './repositories/instruction_policy_repository_interface.js';
import type { InstructionPolicyServiceInterface } from './instruction_policy_service_interface.js';

export class InstructionPolicyService implements InstructionPolicyServiceInterface {
  constructor(private readonly repository: InstructionPolicyRepositoryInterface) {}

  createPolicy(context: TenantContext, input: InstructionPolicyInput) {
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

  async updatePolicy(context: TenantContext, id: string, input: InstructionPolicyPatch) {
    const policy = await this.repository.updatePolicy(context.tenant_id, id, input);
    if (!policy) {
      throw new NotFoundError();
    }
    return policy;
  }
}
