import { parseArgs } from 'node:util';

import dotenv from 'dotenv';
import { z } from 'zod';

import { OperatorDependencies } from '../src/bootstrap/operator_dependencies.js';
import { AppError, ValidationError } from '../src/lib/app_error.js';
import type { OperatorServiceInterface } from '../src/operator/operator_service_interface.js';
import { Config, InvalidConfigurationError } from '../src/platform/config/config.js';
import { Database } from '../src/platform/database/database.js';
import { Logging } from '../src/platform/logging/logger.js';

const USAGE = `Usage: npm --silent run operator-key -- <command>

  create --label <label> [--expires-at <UTC timestamp>]
  list   [--after <key_id>]
  revoke <key_id>

create prints the new key once. Store it before you close the terminal.`;
const PAGE_LIMIT = 100;

const command = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('create'),
    label: z.string(),
    expires_at: z.iso.datetime().transform((value) => new Date(value)).optional(),
  }),
  z.strictObject({ name: z.literal('list'), after: z.uuid().optional() }),
  z.strictObject({ name: z.literal('revoke'), key_id: z.uuid() }),
]);
type Command = z.infer<typeof command>;

function parseCommand(args: string[]): Command {
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { 'label': { type: 'string' }, 'expires-at': { type: 'string' }, 'after': { type: 'string' } },
    });
    const [name, key_id, ...extra] = positionals;
    if (extra.length > 0) {
      throw new Error('Unexpected arguments');
    }
    const { label, after, 'expires-at': expires_at } = values;
    const fields = Object.entries({ name, key_id, label, after, expires_at }).filter(([, value]) => value !== undefined);
    return command.parse(Object.fromEntries(fields));
  } catch {
    throw new ValidationError(USAGE);
  }
}

async function execute(input: Command, operator_service: OperatorServiceInterface): Promise<unknown> {
  switch (input.name) {
    case 'create':
      return operator_service.issueKey({ label: input.label, expires_at: input.expires_at });
    case 'list':
      return operator_service.listKeys({ after: input.after, limit: PAGE_LIMIT });
    case 'revoke':
      return operator_service.revokeKey(input.key_id);
  }
}

async function main(): Promise<void> {
  const input = parseCommand(process.argv.slice(2));
  dotenv.config({ quiet: true });
  const config = Config.parse(process.env);
  Logging.configure('silent');
  const database = Database.create(config.database);
  try {
    const { operator_service } = new OperatorDependencies(database);
    process.stdout.write(`${JSON.stringify(await execute(input, operator_service))}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  const is_safe = error instanceof AppError || error instanceof InvalidConfigurationError;
  process.stderr.write(is_safe ? `${error.message}\n` : 'Operator key command failed\n');
  process.exitCode = 1;
});
