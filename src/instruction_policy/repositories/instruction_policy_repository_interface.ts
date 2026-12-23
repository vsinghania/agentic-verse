import type { PageQuery } from '../../lib/pagination.js';
import type { InstructionPolicyInput, InstructionPolicyPatch, InstructionPolicyRecord } from '../instruction_policy.types.js';

export interface InstructionPolicyLookup {
  findEnabledText(tenant_id: string, ids: string[]): Promise<Pick<InstructionPolicyRecord, 'id' | 'instructions'>[]>;
}

export interface InstructionPolicyRepositoryInterface extends InstructionPolicyLookup {
  createPolicy(tenant_id: string, input: InstructionPolicyInput): Promise<InstructionPolicyRecord>;
  listPolicies(tenant_id: string, page: PageQuery): Promise<InstructionPolicyRecord[]>;
  findPolicy(tenant_id: string, id: string): Promise<InstructionPolicyRecord | undefined>;
  updatePolicy(tenant_id: string, id: string, input: InstructionPolicyPatch): Promise<InstructionPolicyRecord | undefined>;
}
