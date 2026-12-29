import type { NextFunction, Request, Response } from 'express';

import { AppError, InternalServerError, NotFoundError, ValidationError } from '../../lib/app_error.js';
import type { AppErrorCode } from '../../lib/app_error.js';

const HTTP_STATUS: Record<AppErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  tenant_suspended: 403,
  not_found: 404,
  conflict: 409,
  upstream_failure: 502,
  upstream_unavailable: 503,
  internal_error: 500,
  database_unavailable: 503,
};

const BODY_ERRORS = new Set<unknown>([
  'entity.parse.failed', 'entity.too.large', 'encoding.unsupported', 'charset.unsupported',
]);

export class ErrorHandler {
  static notFound(_request: Request, response: Response): void {
    ErrorHandler.respond(response, new NotFoundError('Route not found'));
  }

  static handle(error: unknown, _request: Request, response: Response, _next: NextFunction): void {
    const failure = ErrorHandler.normalize(error);
    if (response.headersSent) {
      response.locals.request_error = failure;
      response.destroy();
      return;
    }
    ErrorHandler.respond(response, failure);
  }

  private static respond(response: Response, error: AppError): void {
    const status = HTTP_STATUS[error.code];
    if (status >= 500) {
      response.locals.request_error = error;
    }
    if (status === 401) {
      response.setHeader('WWW-Authenticate', 'Bearer');
    }
    response.status(status).json({ error: { code: error.code, message: error.message } });
  }

  private static normalize(error: unknown): AppError {
    if (error instanceof AppError) {
      return error;
    }
    if (error instanceof Error && 'type' in error && BODY_ERRORS.has(error.type)) {
      return new ValidationError('Invalid request body', { cause: error });
    }
    return new InternalServerError(undefined, { cause: error });
  }
}
