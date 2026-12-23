export interface InstructionPolicyInput {
  name: string;
  instructions: string;
  enabled: boolean;
}

export interface InstructionPolicyPatch {
  name?: string | undefined;
  instructions?: string | undefined;
  enabled?: boolean | undefined;
}

export interface InstructionPolicyRecord extends InstructionPolicyInput {
  id: string;
  tenant_id: string;
  created_at: Date;
  updated_at: Date;
}
