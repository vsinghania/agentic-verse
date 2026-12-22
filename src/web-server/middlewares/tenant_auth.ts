import type { NextFunction, Request, Response } from 'express';

import { ServiceError } from '../../lib/service_error.js';
import type { TenantService } from '../../tenant/tenant_service.js';
import type { TenantContext } from '../../tenant/types/tenant.types.js';

export class TenantAuth {
  private readonly contexts = new WeakMap<Response, TenantContext>();

  constructor(private readonly tenants: TenantService) {}

  async authenticate(request: Request, response: Response, next: NextFunction): Promise<void> {
    const values = request.headersDistinct.authorization;
    const authorization = values?.length === 1 ? values[0] : undefined;
    this.contexts.set(response, await this.tenants.authenticate(authorization));
    response.setHeader('Cache-Control', 'no-store');
    next();
  }

  requireContext(response: Response): TenantContext {
    const context = this.contexts.get(response);
    if (!context) {
      throw new ServiceError('unauthenticated');
    }
    return context;
  }
}
