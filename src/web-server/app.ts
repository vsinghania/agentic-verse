import express from 'express';
import type { Express, Router } from 'express';
import type { Logger } from 'pino';

import { HealthController } from './health/health.controller.js';
import type { DatabaseReadiness } from './health/health.controller.js';
import { ErrorHandler } from './middlewares/error_handler.js';
import { RequestLogger } from './middlewares/request_logger.js';

export class App {
  static create(database: DatabaseReadiness, logger: Logger, control_plane?: Router): Express {
    const app = express();
    const request_logger = new RequestLogger(logger);

    app.disable('x-powered-by');
    app.disable('etag');
    app.use((request, response, next) => request_logger.handle(request, response, next));
    app.use(new HealthController(database).createRouter());
    if (control_plane) {
      app.use('/v1', control_plane);
    }
    app.use(ErrorHandler.notFound);
    app.use(ErrorHandler.handle);
    return app;
  }
}
