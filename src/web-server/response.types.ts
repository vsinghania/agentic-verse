import type { Response } from 'express';

import type { TenantContext } from '../tenant/tenant.types.js';

export type TenantResponse<Validated> = Response<unknown, {
  tenant_context: TenantContext;
  validated: Validated;
}>;
