import { cp, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { BrunoEnvironment } from './bruno_fixture.js';

const COLLECTION = new URL('../../api/bruno', import.meta.url).pathname;
const LOCAL_BASE_URL = 'http://127.0.0.1:3000';
const PLACEHOLDER_MCP_ORIGIN = 'https://mcp.example.com';
const FILES_WITH_MCP_ORIGIN = [
  'MCP Servers/folder.yml', 'MCP Egress Origins/Approve origin.yml', 'Credentials/Create bearer credential.yml',
  'Credentials/Create subject API key credential.yml',
];

/** Copies the collection and points it at a fixture. The developer's own .env is neither read nor changed. */
export async function createBrunoWorkspace(directory: string, base_url: string, environment: BrunoEnvironment): Promise<void> {
  await cp(COLLECTION, directory, { recursive: true, filter: (source) => !isPrivate(source) });
  const { FIXTURE_API_TENANT_ID, FIXTURE_API_ENDPOINT, ...private_environment } = environment;
  const lines = Object.entries(private_environment).map(([name, value]) => `${name}=${value}\n`);
  await writeFile(join(directory, '.env'), lines.join(''), { mode: 0o600 });
  await replaceInFile(join(directory, 'environments/Local.yml'), LOCAL_BASE_URL, base_url);

  // The manual provisioning request has request-local non-secret inputs.
  if (FIXTURE_API_TENANT_ID && FIXTURE_API_ENDPOINT) {
    const path = join(directory, 'API/Tenant Administration/Provision tenant.yml');
    await replaceInFile(path, '01900000-0000-7000-8000-000000000001', FIXTURE_API_TENANT_ID);
    await replaceInFile(path, 'http://el-capitan:8080', FIXTURE_API_ENDPOINT);
  }

  // A tester would type the address of the MCP server into the same places.
  const { MCP_FIXTURE_ORIGIN } = environment;
  for (const path of MCP_FIXTURE_ORIGIN ? FILES_WITH_MCP_ORIGIN : []) {
    await replaceInFile(join(directory, 'API', path), PLACEHOLDER_MCP_ORIGIN, MCP_FIXTURE_ORIGIN ?? '');
  }
}

function isPrivate(source: string): boolean {
  const name = basename(source);
  return name === 'reports' || (name.startsWith('.env') && name !== '.env.example');
}

async function replaceInFile(file: string, search: string, replacement: string): Promise<void> {
  const source = await readFile(file, 'utf8');
  if (!source.includes(search)) {
    throw new Error(`${file} does not contain ${search}`);
  }
  await writeFile(file, source.replace(search, replacement));
}
