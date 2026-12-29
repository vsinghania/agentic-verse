import type { NextFunction, Request, Response } from 'express';

import type { OperatorContext } from '../../operator/operator.types.js';
import type { OperatorAuthentication } from '../../operator/operator_service_interface.js';

export class OperatorAuth {
  constructor(private readonly operators: OperatorAuthentication) {}

  async authenticate(
    request: Request,
    response: Response<unknown, { operator_context?: OperatorContext }>,
    next: NextFunction,
  ): Promise<void> {
    const values = request.headersDistinct.authorization;
    const authorization = values?.length === 1 ? values[0] : undefined;
    response.setHeader('Cache-Control', 'no-store');
    response.locals.operator_context = await this.operators.authenticate(authorization);
    next();
  }
}
