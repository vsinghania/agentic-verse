import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import 'dotenv/config';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate as applyMigrations } from 'drizzle-orm/node-postgres/migrator';
import { z } from 'zod';

import type { CleanupScope } from './cleanup.js';

const execFileAsync = promisify(execFile);

export async function createTestDatabase(context: CleanupScope) {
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

export async function migrateThrough(client: pg.Client, migration_tag: string): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'agenticverse-migrations-'));
  try {
    await mkdir(join(folder, 'meta'));
    const journal = z.looseObject({ entries: z.array(z.looseObject({ tag: z.string() })) })
      .parse(JSON.parse(await readFile('drizzle/meta/_journal.json', 'utf8')));
    const end_index = journal.entries.findIndex((entry) => entry.tag === migration_tag);
    assert.ok(end_index >= 0, migration_tag);
    const entries = journal.entries.slice(0, end_index + 1);
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) {
      await cp(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    }
    await applyMigrations(drizzle(client), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
