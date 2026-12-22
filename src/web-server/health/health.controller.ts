import { Router } from 'express';
import type { Request, Response } from 'express';

export interface DatabaseReadiness {
  checkReadiness(): Promise<boolean>;
}

export class HealthController {
  constructor(private readonly database: DatabaseReadiness) {}

  createRouter(): Router {
    const router = Router();

    router.get('/healthz', (request, response) => this.getLiveness(request, response));
    router.get('/readyz', (request, response) => this.getReadiness(request, response));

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

    response.status(503).json({
      error: {
        code: 'database_unavailable',
        message: 'Database is unavailable',
      },
    });
  }
}
