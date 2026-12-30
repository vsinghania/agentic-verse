import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

import express from 'express';

import { startBrunoFixture } from '../support/bruno_fixture.js';
import type { BrunoEnvironment } from '../support/bruno_fixture.js';
import { createBrunoWorkspace } from '../support/bruno_workspace.js';
import { listenOnLoopback } from '../support/http_listener.js';

const BRUNO_CLI = '@usebruno/cli@4.3.0';
const TENANT_SCENARIOS = ['Smoke', 'Validation', 'Idempotency', 'Pagination', 'API Key Lifecycle', 'Credential Lifecycle'];
const SHARED_STATE_SCENARIOS = ['MCP Lifecycle', 'Global Agent Lifecycle', 'Tenant Isolation', 'Execution', 'Session Lifecycle'];
const API_FOLDERS = [
  'Service', 'Tenant Administration', 'MCP Egress Origins', 'API Keys', 'Credentials', 'Instruction Policies', 'MCP Servers',
  'Tools', 'Agents', 'Global Agents', 'Runs', 'Sessions',
];
// Folders with destructive requests. A credential is revoked last, because the MCP servers use it.
const DESTRUCTIVE_API_PATHS = [
  'Tenant Administration', 'MCP Egress Origins', 'API Keys', 'Credentials/Create bearer credential.yml',
  'Credentials/Create subject API key credential.yml', 'Instruction Policies', 'MCP Servers', 'Tools', 'Agents',
  'Credentials/Rotate credential secret.yml', 'Credentials/Revoke credential.yml',
];

const RAW_JSON_PATHS = ['Tests/Validation/Malformed JSON.yml', 'Tests/Validation/Duplicate JSON key.yml'];

type Target = Pick<Awaited<ReturnType<typeof startBrunoFixture>>, 'base_url' | 'environment'>;

interface Summary {
  totalRequests: number;
  passedRequests: number;
  skippedRequests: number;
  failedRequests: number;
  errorRequests: number;
  totalAssertions: number;
  failedAssertions: number;
  totalTests: number;
  failedTests: number;
}

const execute = promisify(execFile);

// Every test has its own API and database, so the tests can run at the same time.
void describe('Bruno collection', { concurrency: 4 }, () => {
  for (const scenario of [...TENANT_SCENARIOS, ...SHARED_STATE_SCENARIOS]) {
    void test(`${scenario} passes and can be repeated`, async (context) => {
      const fixture = await startBrunoFixture(context);
      const environment = { ...await fixture.createCustomers(), ALLOW_DESTRUCTIVE_RUNS: 'true' };

      for (let iteration = 0; iteration < 2; iteration += 1) {
        const summary = await runCollection(context, fixture, [`Tests/${scenario}`], environment);
        assert.equal(summary.skippedRequests, 0);
        assert.ok(summary.totalTests > 0);
      }
    });
  }

  void test('Tenant Lifecycle rotates credentials and executes with them', async (context) => {
    const fixture = await startBrunoFixture(context);
    for (let iteration = 0; iteration < 2; iteration += 1) {
      const environment = { ...fixture.createEngineTenant(), ALLOW_DESTRUCTIVE_RUNS: 'true' };
      const summary = await runCollection(context, fixture, ['Tests/Tenant Lifecycle'], environment);
      assert.equal(summary.skippedRequests, 0);
    }
  });

  void test('A run without opt-in skips every scenario that changes shared state', async (context) => {
    const fixture = await startBrunoFixture(context);
    const paths = [...SHARED_STATE_SCENARIOS, 'Tenant Lifecycle'].map((scenario) => `Tests/${scenario}`);

    const summary = await runCollection(context, fixture, paths, await fixture.createCustomers());

    assert.equal(summary.skippedRequests, summary.totalRequests);
  });

  void test('Run scenarios require the disposable fixture opt-in', async (context) => {
    const fixture = await startBrunoFixture(context);
    const paths = ['Smoke', 'Validation', 'Idempotency', 'Pagination', 'Tenant Isolation', 'Execution', 'Session Lifecycle']
      .map((scenario) => `Tests/${scenario}`);
    const summary = await runCollection(context, fixture, paths, {
      ...await fixture.createCustomers(), BRUNO_ADMISSION_FIXTURE: 'false', ALLOW_DESTRUCTIVE_RUNS: 'true',
    });
    assert.equal(summary.skippedRequests, summary.totalRequests);
  });

  void test('The API section works in order and leaves out destructive requests', async (context) => {
    const fixture = await startBrunoFixture(context);
    const environment = {
      ...fixture.createEngineTenant('api'),
      TENANT_API_KEY: fixture.environment.EXECUTION_TENANT_API_KEY ?? '',
    };

    const summary = await runCollection(context, fixture, API_FOLDERS.map((folder) => `API/${folder}`), environment);

    assert.ok(summary.skippedRequests > 0);
  });

  void test('The destructive API requests work after an opt-in', async (context) => {
    const fixture = await startBrunoFixture(context);
    const environment = {
      ...await fixture.createCustomers(), ...fixture.createEngineTenant('api'), ALLOW_DESTRUCTIVE_RUNS: 'true',
    };

    const summary = await runCollection(context, fixture, DESTRUCTIVE_API_PATHS.map((path) => `API/${path}`), environment);

    assert.equal(summary.skippedRequests, 0);
  });

  void test('Raw JSON reaches the server unchanged', async (context) => {
    const bodies: unknown[] = [];
    const recorder = express();
    recorder.use(express.text({ type: 'application/json' }));
    recorder.use((request, response) => {
      bodies.push(request.body);
      response.status(400).json({ error: { code: 'invalid_input', message: 'Recorded' } });
    });
    const target = { base_url: await listenOnLoopback(context, recorder), environment: {} };

    await runCollection(context, target, RAW_JSON_PATHS, { TEST_TENANT_API_KEY: 'unused', BRUNO_ADMISSION_FIXTURE: 'true' });

    assert.deepEqual(bodies, ['{"input": ', '{"name": "Validation", "instructions": "Validation", "name": ""}']);
  });
});

/** Runs a private copy, so neither the developer's .env nor a report with response bodies can leak. */
async function runCollection(
  context: TestContext,
  target: Target,
  paths: string[],
  overrides: BrunoEnvironment,
): Promise<Summary> {
  const environment = { ...target.environment, ...overrides };
  const directory = await mkdtemp(join(tmpdir(), 'agenticverse-bruno-'));
  context.after(() => rm(directory, { recursive: true }));
  await createBrunoWorkspace(directory, target.base_url, environment);

  const report = join(directory, 'report.json');
  const { output, succeeded } = await executeBruno(directory, [
    'run', ...paths, '--env', 'Local', '--reporter-json', report, '--reporter-skip-body', '--reporter-skip-all-headers',
  ]);
  // Neither CLI output nor report bodies may appear in assertion failure messages.
  assert.equal(findSecret(output, environment), undefined, 'The CLI output contains a secret');
  let results: { summary: Summary }[];
  try {
    results = JSON.parse(await readFile(report, 'utf8')) as { summary: Summary }[];
  } catch {
    throw new Error('Bruno did not produce a readable report');
  }
  const result = results[0];
  assert.ok(result, 'Bruno did not produce a result');
  const { summary } = result;
  assert.ok(summary.totalRequests > 0);
  assert.deepEqual([summary.failedRequests, summary.errorRequests, summary.failedAssertions, summary.failedTests], [0, 0, 0, 0],
    'Bruno reported failed requests, assertions or tests');
  assert.ok(succeeded, 'Bruno CLI exited unsuccessfully');
  return summary;
}

async function executeBruno(directory: string, args: string[]): Promise<{ output: string; succeeded: boolean }> {
  const { BRUNO_CLI_PATH } = process.env;
  const [command, prefix] = BRUNO_CLI_PATH ? [BRUNO_CLI_PATH, []] : ['npx', ['--yes', '--package', BRUNO_CLI, 'bru']];
  try {
    const { stdout, stderr } = await execute(command, [...prefix, ...args], { cwd: directory, timeout: 300_000, maxBuffer: 32 * 1024 * 1024 });
    return { output: stdout + stderr, succeeded: true };
  } catch (error) {
    // Never propagate the exec error: its stdout/stderr may include newly issued secrets.
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return { output: (stdout ?? '') + (stderr ?? ''), succeeded: false };
  }
}

function findSecret(output: string, environment: BrunoEnvironment): string | undefined {
  const is_public = /ORIGIN$|ENDPOINT$|_TENANT_ID$|^ALLOW_|^BRUNO_ADMISSION_FIXTURE$/;
  return Object.entries(environment).find(([name, value]) => value.length > 0 && !is_public.test(name) && output.includes(value))?.[0];
}
