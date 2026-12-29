import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type { NextFunction, Request, Response } from 'express';
import { context } from '@opentelemetry/api';

import { logger } from '../../platform/logging/logger.js';

export class RequestLogger {
  static handle(request: Request, response: Response, next: NextFunction): void {
    const request_id = randomUUID();
    const started_ms = performance.now();

    response.setHeader('X-Request-Id', request_id);
    response.once('close', context.bind(context.active(), () =>
      RequestLogger.logResponse(request, response, request_id, started_ms),
    ));
    next();
  }

  private static logResponse(
    request: Request,
    response: Response,
    request_id: string,
    started_ms: number,
  ): void {
    const fields = {
      request_id,
      method: request.method,
      // Set only after an operator authenticated, so administration can be attributed to a key.
      operator_key_id: response.locals.operator_context?.key_id,
      route: typeof request.route?.path === 'string' ? request.route.path : undefined,
      status_code: response.headersSent ? response.statusCode : undefined,
      response_time_ms: Math.round(performance.now() - started_ms),
    };
    const error: unknown = response.locals.request_error;

    if (error !== undefined || response.statusCode >= 500) {
      const level = response.statusCode === 503 ? 'warn' : 'error';
      logger[level]({ ...fields, err: error }, 'HTTP request failed');
      return;
    }

    if (!response.writableFinished) {
      logger.info(fields, 'HTTP request interrupted');
      return;
    }

    logger.info(fields, 'HTTP request completed');
  }
}
