import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import dotenv from 'dotenv';
import { z } from 'zod';

import { ControlPlaneDependencies } from '../src/bootstrap/control_plane_dependencies.js';
import { MappingDependencies } from '../src/bootstrap/mapping_dependencies.js';
import { ElCapitanInput, MAX_MAPPING_INPUT_BYTES } from '../src/el_capitan/el_capitan.schemas.js';
import type { ElCapitanMappingServiceInterface } from '../src/el_capitan/el_capitan_mapping_service_interface.js';
import { AppError, ValidationError } from '../src/lib/app_error.js';
import { Config, InvalidConfigurationError } from '../src/platform/config/config.js';
import { Database } from '../src/platform/database/database.js';
import { Logging } from '../src/platform/logging/logger.js';

const USAGE = `Usage: npm --silent run tenant-mapping -- <command>

  list
  create  [--file <path>]
  import  [--file <path>]
  rotate  <mapping_id> [--file <path>] [--revision <number>]
  update  <mapping_id> [--file <path>] [--revision <number>]
  enable  <mapping_id> [--revision <number>]
  disable <mapping_id> [--revision <number>]

create, import, rotate and update read JSON from standard input or from a file that only its owner can access.
`;
// Up to 16 mappings are verified in sequence, with two bounded requests each.
const COMMAND_TIMEOUT_MS = 120_000;

const command_name = z.enum(['list', 'create', 'import', 'rotate', 'update', 'enable', 'disable']);
type CommandName = z.infer<typeof command_name>;

interface Command {
  name: CommandName;
  id: string | undefined;
  file: string | undefined;
  revision: bigint | undefined;
}

const NEEDS_ID: ReadonlySet<CommandName> = new Set(['rotate', 'update', 'enable', 'disable']);
const NEEDS_INPUT: ReadonlySet<CommandName> = new Set(['create', 'import', 'rotate', 'update']);

function parseCommand(args: string[]): Command {
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { file: { type: 'string' }, revision: { type: 'string' } },
    });
    const name = command_name.parse(positionals[0]);
    const needs_id = NEEDS_ID.has(name);
    if (positionals.length !== (needs_id ? 2 : 1) || values.file !== undefined && !NEEDS_INPUT.has(name) ||
        values.revision !== undefined && !needs_id) {
      throw new Error('Unexpected arguments');
    }
    return {
      name,
      id: needs_id ? z.uuid().parse(positionals[1]) : undefined,
      file: values.file,
      revision: values.revision === undefined ? undefined : BigInt(z.string().regex(/^\d{1,19}$/).parse(values.revision)),
    };
  } catch {
    // The arguments themselves are not echoed, in case a secret was typed there by mistake.
    throw new ValidationError(USAGE.trimEnd());
  }
}

async function readInput(file: string | undefined): Promise<string> {
  if (file === undefined) {
    if (process.stdin.isTTY) {
      throw new ValidationError('Pipe the JSON input, or pass --file. A terminal would display what you type');
    }
    return readStream(process.stdin);
  }

  const handle = await open(file, 'r').catch(() => {
    throw new ValidationError('The input file could not be opened');
  });
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0) {
      throw new ValidationError('The input must be a regular file that only its owner can access (chmod 600)');
    }
    return await readStream(handle.createReadStream({ autoClose: false }));
  } finally {
    await handle.close();
  }
}

async function readStream(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  let byte_count = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    byte_count += bytes.length;
    if (byte_count > MAX_MAPPING_INPUT_BYTES) {
      throw new ValidationError('Mapping input must be a JSON document of at most 48 KiB');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function execute(command: Command, mapping_service: ElCapitanMappingServiceInterface): Promise<unknown> {
  const { name, revision } = command;
  const id = command.id ?? '';
  const signal = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
  const input = NEEDS_INPUT.has(name) ? await readInput(command.file) : '';
  switch (name) {
    case 'list':
      return mapping_service.listMappings();
    case 'create': {
      const [created] = await mapping_service.importMappings([ElCapitanInput.parseMapping(input)], signal);
      return created;
    }
    case 'import':
      return mapping_service.importMappings(ElCapitanInput.parseMappings(input), signal);
    case 'rotate':
      return mapping_service.rotateCredentials(id, ElCapitanInput.parseCredentials(input), signal, revision);
    case 'update':
      return mapping_service.updateMapping(id, ElCapitanInput.parseUpdate(input), signal, revision);
    case 'enable':
      return mapping_service.enableMapping(id, signal, revision);
    case 'disable':
      return mapping_service.disableMapping(id, revision);
  }
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2));
  dotenv.config({ quiet: true });
  // Operators run the import while the retired variable is still set. Only its piped copy is read.
  const config = Config.parse({ ...process.env, EL_CAPITAN_TENANTS: undefined });
  Logging.configure('silent');
  const database = Database.create(config.database);
  try {
    const { tenant_service } = new ControlPlaneDependencies(database);
    const { mapping_service } = new MappingDependencies(database, config, tenant_service);
    process.stdout.write(`${JSON.stringify(await execute(command, mapping_service))}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  // Other errors can contain a query, its parameters or connection details.
  const is_safe = error instanceof AppError || error instanceof InvalidConfigurationError;
  process.stderr.write(is_safe ? `${error.message}\n` : 'Tenant mapping command failed\n');
  process.exitCode = 1;
});
