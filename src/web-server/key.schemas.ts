import { z } from 'zod';

import type { TenantKeyInput } from '../tenant/tenant.types.js';

export const key_input = z.strictObject({
  label: z.string().trim().min(1).max(120),
  expires_at: z.iso.datetime().transform((value) => new Date(value)).optional(),
}) satisfies z.ZodType<TenantKeyInput>;
