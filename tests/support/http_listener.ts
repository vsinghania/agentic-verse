import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';

import type { Express } from 'express';

export async function listenOnLoopback(context: TestContext, app: Express): Promise<string> {
  const listener = app.listen(0, '127.0.0.1');
  context.after(async () => {
    await new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections();
    });
  });
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}
