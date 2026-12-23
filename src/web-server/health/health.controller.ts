import { Router } from 'express';
import type { Request, Response } from 'express';

import { DatabaseUnavailableError } from '../../lib/app_error.js';
import type { DatabaseReadiness } from '../../platform/database/database_readiness_interface.js';

export class HealthController {
  constructor(private readonly database: DatabaseReadiness) {}

  createRouter(): Router {
    const router = Router();

    router.get('/healthz', this.getLiveness.bind(this));
    router.get('/readyz', this.getReadiness.bind(this));

    return router;
  }

  private getLiveness(_request: Request, response: Response): void {
    response.set('Cache-Control', 'no-store').json({ status: 'ok' });
  }

  private async getReadiness(_request: Request, response: Response): Promise<void> {
    response.set('Cache-Control', 'no-store');

    if (await this.database.checkReadiness()) {
      response.json({ status: 'ready' });
      return;
    }

    throw new DatabaseUnavailableError();
  }
}
