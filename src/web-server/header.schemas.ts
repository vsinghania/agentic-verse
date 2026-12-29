import { z } from 'zod';

export const idempotency_headers = z.object({
  'idempotency-key': z.string().trim().min(1).max(128).regex(/^[!-~]+$/),
});
