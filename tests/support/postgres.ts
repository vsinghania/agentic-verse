import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

import 'dotenv/config';
import pg from 'pg';

const execFileAsync = promisify(execFile);

export async function createTestDatabase(context: TestContext) {
  const admin_url = process.env.TEST_DATABASE_URL;
  assert.ok(admin_url, 'Set TEST_DATABASE_URL to a PostgreSQL role that can create test databases');

  const database_name = `agenticverse_test_${randomUUID().replaceAll('-', '')}`;
  const database_url = new URL(admin_url);
  database_url.pathname = `/${database_name}`;
  const admin = new pg.Client({
    connectionString: admin_url,
    connectionTimeoutMillis: 3_000,
    query_timeout: 5_000,
  });

  let created = false;
  context.after(async () => {
    try {
      if (created) {
        await admin.query(`DROP DATABASE "${database_name}" WITH (FORCE)`);
      }
    } finally {
      await admin.end();
    }
  });

  await admin.connect();
  await admin.query(`CREATE DATABASE "${database_name}"`);
  created = true;

  return database_url.href;
}

export async function migrate(database_url: string): Promise<void> {
  await execFileAsync('npm', ['run', 'db:migrate'], {
    env: { ...process.env, DATABASE_URL: database_url },
    timeout: 15_000,
  });
}
