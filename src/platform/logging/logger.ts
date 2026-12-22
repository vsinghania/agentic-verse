import { context, isSpanContextValid, trace } from '@opentelemetry/api';
import pino from 'pino';
import type { DestinationStream, LevelWithSilent, Logger } from 'pino';

export class Logging {
  static configure(level: LevelWithSilent, destination?: DestinationStream): void {
    if (destination) {
      logger = Logging.create(level, destination);
      return;
    }
    logger.level = level;
  }

  static create(level: LevelWithSilent, destination?: DestinationStream): Logger {
    return pino(
      {
        level,
        base: { service: 'agenticverse' },
        serializers: { err: Logging.serializeError },
        mixin: Logging.traceFields,
        redact: {
          paths: [
            'authorization',
            'cookie',
            'password',
            'token',
            'api_key',
            'database_url',
            'headers.authorization',
            'headers.cookie',
            'headers["set-cookie"]',
            'req.headers.authorization',
            'req.headers.cookie',
            'res.headers["set-cookie"]',
          ],
          remove: true,
        },
      },
      destination,
    );
  }

  private static traceFields(): Record<string, string> {
    const span = trace.getSpanContext(context.active());
    if (span && isSpanContextValid(span)) {
      return { trace_id: span.traceId, span_id: span.spanId };
    }
    return {};
  }

  static serializeError(error: unknown): { type: string; code?: string } {
    if (!(error instanceof Error)) {
      return { type: 'Error' };
    }

    const type = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'Error';
    const code = 'code' in error ? error.code : undefined;
    if (typeof code === 'string' && /^[a-zA-Z0-9_]{1,32}$/.test(code)) {
      return { type, code };
    }
    return { type };
  }
}

export let logger = Logging.create('error');
