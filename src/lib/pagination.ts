import { z } from 'zod';

export const page_query = z.object({
  after: z.uuid().optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(100)).prefault('25'),
}).strict();

export type PageQuery = z.output<typeof page_query>;

export class Pagination {
  static fromRows<Item extends { id: string }>(rows: Item[], limit: number) {
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? items.at(-1)?.id ?? null : null };
  }
}
