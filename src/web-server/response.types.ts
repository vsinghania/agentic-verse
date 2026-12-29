import type { Response } from 'express';

import type { OperatorContext } from '../operator/operator.types.js';
import type { TenantContext } from '../tenant/tenant.types.js';

export type TenantResponse<Validated> = Response<unknown, {
  tenant_context: TenantContext;
  validated: Validated;
}>;

export type OperatorResponse<Validated> = Response<unknown, {
  operator_context: OperatorContext;
  validated: Validated;
}>;
