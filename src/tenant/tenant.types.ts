import { z } from 'zod';

export const tenant_kind = z.enum(['customer', 'platform']);
export const tenant_name = z.string().trim().min(1).max(120);
export const key_input = z.strictObject({
  label: z.string().trim().min(1).max(120),
  expires_at: z.iso.datetime().transform((value) => new Date(value)).optional(),
});

export type TenantKeyInput = z.output<typeof key_input>;

export interface TenantContext {
  tenant_id: string;
  key_id: string;
  kind: z.output<typeof tenant_kind>;
}
