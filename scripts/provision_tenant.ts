import dotenv from 'dotenv';

import { Config } from '../src/platform/config/config.js';
import { Database } from '../src/platform/database/database.js';
import { Logging } from '../src/platform/logging/logger.js';
import { TenantRepository } from '../src/tenant/repositories/tenant_repository.js';
import { TenantService } from '../src/tenant/tenant_service.js';
import { tenant_kind } from '../src/tenant/types/tenant.types.js';
import { ServiceError } from '../src/lib/service_error.js';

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
  const database = Database.create(config.database, Logging.createLogger('silent'));
  try {
    const tenants = new TenantService(new TenantRepository(database.db));
    const result = await tenants.provisionTenant(name, parsed.data);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(error instanceof ServiceError ? `${error.message}\n` : 'Tenant provisioning failed\n');
  process.exitCode = 1;
});
