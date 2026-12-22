import type { NextFunction, Request, Response } from 'express';

export class ErrorHandler {
  static notFound(_request: Request, response: Response): void {
    response.status(404).json({
      error: { code: 'not_found', message: 'Route not found' },
    });
  }

  static handle(error: unknown, _request: Request, response: Response, _next: NextFunction): void {
    response.locals.request_error = error instanceof Error ? error : new Error('Unexpected HTTP failure');

    if (response.headersSent) {
      response.destroy();
      return;
    }

    response.status(500).json({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  }
}
