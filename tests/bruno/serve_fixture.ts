import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBrunoFixture } from '../support/bruno_fixture.js';
import { createBrunoWorkspace } from '../support/bruno_workspace.js';
import { ReverseCleanup } from '../support/cleanup.js';

// Runs the collection by hand, in the app or the CLI, against the same fixture as `npm run test:bruno`.
const cleanup = new ReverseCleanup();
// Ctrl+C arrives twice, because npm forwards it. A second signal must not interrupt the cleanup.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void cleanup.run());
}

try {
  const { base_url, environment, createCustomers, createEngineTenant } = await startBrunoFixture(cleanup);
  const directory = await mkdtemp(join(tmpdir(), 'agenticverse-bruno-'));
  cleanup.after(() => rm(directory, { recursive: true, force: true }));
  await createBrunoWorkspace(directory, base_url, {
    ...environment, ...await createCustomers(), ...createEngineTenant(), ...createEngineTenant('api'), ALLOW_DESTRUCTIVE_RUNS: 'true',
  });
  process.stdout.write(`The API fixture is ready at ${base_url}\n`);
  process.stdout.write(`Open this copy of the collection in Bruno, or run the CLI in it: ${directory}\n`);
  process.stdout.write('Ctrl+C deletes the copy and the database.\n');
} catch (error) {
  await cleanup.run();
  throw error;
}
