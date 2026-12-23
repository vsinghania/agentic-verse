import express from 'express';
import type { Express, Router } from 'express';

import { HttpTracing } from '../platform/tracing/http_tracing.js';
import { HealthController } from './health/health.controller.js';
import type { DatabaseReadiness } from '../platform/database/database_readiness_interface.js';
import { ErrorHandler } from './middlewares/error_handler.js';
import { RequestLogger } from './middlewares/request_logger.js';

export class App {
  static create(database: DatabaseReadiness, control_plane?: Router): Express {
    const app = express();
    app.disable('x-powered-by');
    app.disable('etag');
    app.use(HttpTracing.handle);
    app.use(RequestLogger.handle);
    app.use(new HealthController(database).createRouter());
    if (control_plane) {
      app.use('/v1', control_plane);
    }
    app.use(ErrorHandler.notFound);
    app.use(ErrorHandler.handle);
    return app;
  }
}
