export interface PageQuery {
  after?: string | undefined;
  limit: number;
}

export interface Page<Item, Cursor = string> {
  items: Item[];
  next_cursor: Cursor | null;
}

export class Pagination {
  static fromRows<Item extends { id: string }>(rows: Item[], limit: number): Page<Item> {
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? items.at(-1)?.id ?? null : null };
  }
}
