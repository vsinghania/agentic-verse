import type { NextFunction, Request, Response } from 'express';

import type { TenantService } from '../../tenant/tenant_service.js';
import type { TenantContext } from '../../tenant/tenant.types.js';

export class TenantAuth {
  constructor(private readonly tenants: TenantService) {}

  async authenticate(
    request: Request,
    response: Response<unknown, { tenant_context?: TenantContext }>,
    next: NextFunction,
  ): Promise<void> {
    const values = request.headersDistinct.authorization;
    const authorization = values?.length === 1 ? values[0] : undefined;
    response.locals.tenant_context = await this.tenants.authenticate(authorization);
    response.setHeader('Cache-Control', 'no-store');
    next();
  }
}
