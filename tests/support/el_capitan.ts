import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

export const fixture_schema = z.array(z.strictObject({
  el_capitan_tenant_id: z.string(),
  credentials: z.strictObject({ endpoint: z.string(), api_key: z.string() }),
  broker_url: z.string(),
  definition_version_id: z.string(),
  content_hash: z.string(),
  session_definition: z.strictObject({
    definition_version_id: z.string(),
    content_hash: z.string(),
    suspension_timeout_ms: z.int().positive().optional(),
  }).optional(),
})).length(2);
export async function until<Result>(read: () => Promise<Result>, done: (result: Result) => boolean, timeout_ms = 30_000): Promise<Result> {
  const deadline = performance.now() + timeout_ms;
  while (performance.now() < deadline) {
    const result = await read();
    if (done(result)) {
      return result;
    }
    await delay(80);
  }
  throw new Error('Expected durable state did not become visible');
}
