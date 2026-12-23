import dotenv from 'dotenv';

import { ElCapitanClient } from '../src/el_capitan/adapters/el_capitan_client.js';
import { ExecuteDefinition } from '../src/el_capitan/adapters/execute_definition.js';
import { ElCapitanConfig } from '../src/el_capitan/el_capitan.schemas.js';

try {
  dotenv.config({ quiet: true });
  const client = ElCapitanClient.create(ElCapitanConfig.parseSetup(process.env));
  const version = await ExecuteDefinition.provision(client.task_definitions);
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
