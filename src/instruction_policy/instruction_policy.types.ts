import { z } from 'zod';

const instruction_policy_fields = {
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(16_384),
  enabled: z.boolean(),
};

export const instruction_policy_input = z.strictObject({
  ...instruction_policy_fields,
  enabled: instruction_policy_fields.enabled.default(true),
});

export const instruction_policy_patch = z.strictObject(instruction_policy_fields).partial().refine(
  (value) => value.name !== undefined || value.instructions !== undefined || value.enabled !== undefined,
);

export type InstructionPolicyInput = z.output<typeof instruction_policy_input>;
export type InstructionPolicyPatch = z.output<typeof instruction_policy_patch>;
