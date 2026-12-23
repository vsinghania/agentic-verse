import { z } from 'zod';

import type { PageQuery } from '../lib/pagination.js';

export const page_query = z.object({
  after: z.uuid().optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(100)).prefault('25'),
}).strict() satisfies z.ZodType<PageQuery>;
