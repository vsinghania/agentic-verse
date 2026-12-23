import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { InstructionPolicyInput, InstructionPolicyPatch, InstructionPolicyRecord } from './instruction_policy.types.js';

export interface InstructionPolicyServiceInterface {
  createPolicy(context: TenantContext, input: InstructionPolicyInput): Promise<InstructionPolicyRecord>;
  listPolicies(context: TenantContext, page: PageQuery): Promise<Page<InstructionPolicyRecord>>;
  getPolicy(context: TenantContext, id: string): Promise<InstructionPolicyRecord>;
  updatePolicy(context: TenantContext, id: string, input: InstructionPolicyPatch): Promise<InstructionPolicyRecord>;
}
