import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';

export class HttpTracing {
  static handle(request: Request, response: Response, next: NextFunction): void {
    if (/^\/(?:healthz|readyz)\/?$/i.test(request.path)) {
      next();
      return;
    }

    const parent = propagation.extract(ROOT_CONTEXT, request.headers);
    const tracer = trace.getTracer('agenticverse.http');
    // Instrument the HTTP boundary with an explicit attribute allowlist. Request targets,
    // headers, bodies and exception payloads can contain secrets.
    const span = tracer.startSpan(request.method, {
      kind: SpanKind.SERVER,
      attributes: { 'http.request.method': request.method },
    }, parent);
    response.once('close', () => HttpTracing.finish(request, response, span));
    context.with(trace.setSpan(parent, span), next);
  }

  private static finish(request: Request, response: Response, span: Span): void {
    const route: unknown = request.route?.path;
    if (typeof route === 'string') {
      span.setAttribute('http.route', route);
      span.updateName(`${request.method} ${route}`);
    }
    if (response.headersSent) {
      span.setAttribute('http.response.status_code', response.statusCode);
    }
    if (!response.writableFinished || response.statusCode >= 500) {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  }
}
