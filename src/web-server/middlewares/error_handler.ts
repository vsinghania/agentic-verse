import type { NextFunction, Request, Response } from 'express';

import { ServiceError } from '../../lib/service_error.js';

export class ErrorHandler {
  static notFound(_request: Request, response: Response): void {
    response.status(404).json({
      error: { code: 'not_found', message: 'Route not found' },
    });
  }

  static handle(error: unknown, _request: Request, response: Response, _next: NextFunction): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }

    if (error instanceof ServiceError) {
      if (error.status >= 500) {
        response.locals.request_error = error;
      }
      if (error.status === 401) {
        response.setHeader('WWW-Authenticate', 'Bearer');
      }
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof Error && 'type' in error) {
      if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large' ||
          error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
        response.status(400).json({ error: { code: 'invalid_input', message: 'Invalid request body' } });
        return;
      }
    }
    response.locals.request_error = new Error('Unexpected HTTP failure', { cause: error });
    response.status(500).json({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  }
}
