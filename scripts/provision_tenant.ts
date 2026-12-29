import dotenv from 'dotenv';
import { z } from 'zod';

import { Config, InvalidConfigurationError } from '../src/platform/config/config.js';
import { Database } from '../src/platform/database/database.js';
import { Logging } from '../src/platform/logging/logger.js';
import { TenantRepository } from '../src/tenant/repositories/tenant_repository.js';
import { TenantService } from '../src/tenant/tenant_service.js';
import type { TenantKind } from '../src/tenant/tenant.types.js';
import { AppError } from '../src/lib/app_error.js';

const tenant_kind = z.enum(['customer', 'platform']) satisfies z.ZodType<TenantKind>;

async function main(): Promise<void> {
  dotenv.config({ quiet: true });
  const [kind, name, ...extra] = process.argv.slice(2);
  const parsed = tenant_kind.safeParse(kind);
  if (!parsed.success || !name || extra.length) {
    process.stderr.write('Usage: npm --silent run tenant:provision -- <customer|platform> <name>\n');
    process.exitCode = 1;
    return;
  }

  const config = Config.parse(process.env);
  Logging.configure('silent');
  const database = Database.create(config.database);
  try {
    const tenants = new TenantService(
      new TenantRepository(database.transactions, database.transactions),
      database.transactions,
    );
    const result = await tenants.provisionTenant(name, parsed.data);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  const safe = error instanceof AppError || error instanceof InvalidConfigurationError;
  process.stderr.write(safe ? `${error.message}\n` : 'Tenant provisioning failed\n');
  process.exitCode = 1;
});
