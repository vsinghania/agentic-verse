import assert from 'node:assert/strict';
import { once } from 'node:events';

import type { Express } from 'express';

import type { CleanupScope } from './cleanup.js';

export async function listenOnLoopback(context: CleanupScope, app: Express): Promise<string> {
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
