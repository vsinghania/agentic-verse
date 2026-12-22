import type { Response } from 'express';
import { z } from 'zod';

import type { TenantContext } from '../tenant/tenant.types.js';

export const id_params = z.object({ id: z.uuid() });

export type TenantResponse<Validated> = Response<unknown, {
  tenant_context: TenantContext;
  validated: Validated;
}>;
