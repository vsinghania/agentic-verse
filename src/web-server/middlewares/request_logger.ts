import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';

export class RequestLogger {
  constructor(private readonly logger: Logger) {}

  handle(request: Request, response: Response, next: NextFunction): void {
    const request_id = randomUUID();
    const started_ms = performance.now();

    response.setHeader('X-Request-Id', request_id);
    response.once('close', () => this.logResponse(request, response, request_id, started_ms));
    next();
  }

  private logResponse(
    request: Request,
    response: Response,
    request_id: string,
    started_ms: number,
  ): void {
    const fields = {
      request_id,
      method: request.method,
      status_code: response.headersSent ? response.statusCode : undefined,
      response_time_ms: Math.round(performance.now() - started_ms),
    };
    const error: unknown = response.locals.request_error;

    if (error !== undefined || response.statusCode >= 500) {
      const level = response.statusCode === 503 ? 'warn' : 'error';
      this.logger[level]({ ...fields, err: error }, 'HTTP request failed');
      return;
    }

    if (!response.writableFinished) {
      this.logger.info(fields, 'HTTP request interrupted');
      return;
    }

    this.logger.info(fields, 'HTTP request completed');
  }
}
