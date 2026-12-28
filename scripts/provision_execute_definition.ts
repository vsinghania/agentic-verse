import dotenv from 'dotenv';

import { ElCapitanClient } from '../src/el_capitan/adapters/el_capitan_client.js';
import { AgentRunTaskDefinition } from '../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanConfig } from '../src/el_capitan/el_capitan.schemas.js';

try {
  dotenv.config({ quiet: true });
  const client = ElCapitanClient.create(ElCapitanConfig.parseSetup(process.env));
  const session = process.argv[2] === '--sessions';
  if (process.argv.length > 2 && (!session || process.argv.length > 3)) {
    throw new Error('Expected --sessions or no arguments');
  }
  const version = await AgentRunTaskDefinition.provision(client.task_definitions, session ? 2n : 1n);
  process.stdout.write(JSON.stringify({
    definition_version_id: version.id,
    content_hash: version.content_hash,
    version: version.version.toString(),
  }) + '\n');
} catch (error) {
  // Errors and causes from SDK configuration and transport can contain connection details.
  const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
    ? ` (HTTP ${error.status})` : '';
  process.stderr.write(`El Capitan execute definition setup failed${status}\n`);
  process.exitCode = 1;
}
