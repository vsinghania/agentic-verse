import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type { SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace';

import type { TracingConfig } from '../config/config.js';

export class Tracing {
  private constructor(private readonly provider: TracerProvider) {}

  static start(config: TracingConfig, test_exporter?: SpanExporter): Tracing {
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': config.service_name }),
      spanProcessors: Tracing.createProcessors(config, test_exporter),
    });
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(provider);
    return new Tracing(provider);
  }

  async close(): Promise<void> {
    try {
      await this.provider.shutdown();
    } finally {
      trace.disable();
      propagation.disable();
      context.disable();
    }
  }

  private static createProcessors(config: TracingConfig, test_exporter?: SpanExporter): SpanProcessor[] {
    if (test_exporter) {
      return [new SimpleSpanProcessor({ exporter: test_exporter })];
    }
    if (!config.endpoint) {
      return [];
    }
    const exporter = new OTLPTraceExporter({ url: config.endpoint, timeoutMillis: 3_000 });
    return [new BatchSpanProcessor({ exporter, exportTimeoutMillis: 3_000 })];
  }
}
