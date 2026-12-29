import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';

import type { AgentConfig, AgentCreate, AgentLimits, AgentPatch } from '../../src/agent/agent.types.js';
import type { InstructionPolicyPatch } from '../../src/instruction_policy/instruction_policy.types.js';
import type { McpServerInput, McpServerPatch } from '../../src/mcp_server/mcp_server.types.js';
import { Logging } from '../../src/platform/logging/logger.js';
import type { SessionRunCreate, StandaloneRunCreate } from '../../src/run/run.types.js';
import type { SessionCreate } from '../../src/session/session.types.js';
import type { TenantKeyInput, TenantPatch } from '../../src/tenant/tenant.types.js';
import type { TenantProvisioningInput } from '../../src/tenant_provisioning/tenant_provisioning.types.js';
import type { ToolPatch } from '../../src/tool/tool.types.js';
import { BrunoCollection } from '../support/bruno_collection.js';
import type { BrunoRequest } from '../support/bruno_collection.js';
import { ContractApi } from '../support/contract_api.js';
import { listenOnLoopback } from '../support/http_listener.js';

type Fields<T> = Record<keyof T, true>;
type CredentialFields = Record<
  'binding_key' | 'mechanism' | 'header_name' | 'allowed_origin' | 'secret' | 'expires_at' | 'subject_external_ref', true
>;

const ROOT = new URL('../../api/bruno', import.meta.url).pathname;
const SAMPLE_UUID = '01900000-0000-7000-8000-000000000001';
// The service refuses these after the request passed the HTTP contract.
const SERVICE_STATUSES = new Set([403, 404, 409]);
const SERVICE_REFUSALS = new Set([
  'Tests/MCP Lifecycle/Reject invalid origin', 'Tests/MCP Lifecycle/Reject server at disabled origin',
  'Tests/MCP Lifecycle/Reject unsupported key opt-in', 'Tests/API Key Lifecycle/Reject past expiry',
  'Tests/API Key Lifecycle/Reject revoked key',
]);

// The compiler reports a field that is added to a contract, and the test then reports the missing example.
const AGENT_CONFIG_FIELDS = {
  runtime: true, instructions: true, tools: true, instruction_policy_ids: true, limits: true, output_schema: true, edges: true,
} satisfies Fields<AgentConfig>;
const AGENT_LIMIT_FIELDS = {
  run_timeout_ms: true, attempt_timeout_ms: true, max_attempts: true, max_input_tokens: true, max_output_tokens: true,
  max_total_tokens: true, max_model_invocations: true, max_agent_invocations: true, max_tool_invocations: true, max_turns: true,
} satisfies Omit<Fields<AgentLimits>, 'timeout_ms'>;
const POLICY_FIELDS = { name: true, instructions: true, enabled: true } satisfies Fields<InstructionPolicyPatch>;
const KEY_FIELDS = { label: true, expires_at: true } satisfies Fields<TenantKeyInput>;
const BODY_FIELDS: Record<string, Record<string, true>> = {
  'POST /v1/agents': { name: true, description: true, config: true } satisfies Fields<AgentCreate>,
  'PATCH /v1/agents/:id': { name: true, description: true } satisfies Fields<AgentPatch>,
  'POST /v1/instruction-policies': POLICY_FIELDS,
  'PATCH /v1/instruction-policies/:id': POLICY_FIELDS,
  'POST /v1/mcp-servers': { name: true, endpoint_url: true, auth: true } satisfies Fields<McpServerInput>,
  'PATCH /v1/mcp-servers/:id': { name: true, endpoint_url: true, auth: true, status: true } satisfies Fields<McpServerPatch>,
  'PATCH /v1/tools/:id': { retry_safety: true, idempotency_key_supported: true, enabled: true } satisfies Fields<ToolPatch>,
  'POST /v1/credentials': {
    binding_key: true, mechanism: true, header_name: true, allowed_origin: true, secret: true, expires_at: true,
    subject_external_ref: true,
  } satisfies CredentialFields,
  'PATCH /v1/credentials/:id': { secret: true, expires_at: true },
  'POST /v1/api-keys': KEY_FIELDS,
  'POST /v1/admin/tenants/:id/api-keys': KEY_FIELDS,
  'POST /v1/admin/tenants': { name: true, initial_api_key: true, el_capitan: true } satisfies Fields<TenantProvisioningInput>,
  'PATCH /v1/admin/tenants/:id': { name: true, status: true } satisfies Fields<TenantPatch>,
  'POST /v1/runs': {
    agent: true, subject_external_ref: true, session_id: true, input: true,
  } satisfies Fields<StandaloneRunCreate & SessionRunCreate>,
  'POST /v1/sessions': { agent: true, subject_external_ref: true, continuation_policy: true } satisfies Fields<SessionCreate>,
};

const collection = new BrunoCollection(ROOT);
const api_requests = collection.requests.filter(({ path }) => path.startsWith('API/'));
const test_requests = collection.requests.filter(({ path }) => path.startsWith('Tests/'));
const contract = new ContractApi();

void test('files and folders have matching names and a unique order', () => {
  assert.deepEqual(collection.sections.sort(), ['API', 'Tests']);
  const sequences = new Map<string, number[]>();
  for (const { path, name, seq } of [...collection.folders.values(), ...collection.requests]) {
    assert.equal(basename(path), name);
    assert.notEqual(name, 'Manual');
    sequences.set(dirname(path), [...sequences.get(dirname(path)) ?? [], seq]);
  }
  for (const [folder, sequence] of sequences) {
    const expected = Array.from({ length: sequence.length }, (_, index) => index + 1);
    assert.deepEqual(sequence.sort((left, right) => left - right), expected, folder);
  }
});

void test('the API section has a request for every registered operation', () => {
  assert.ok(contract.operations.length > 0);
  const covered = new Set(api_requests.map(({ operation }) => operation));
  assert.deepEqual(contract.operations.filter((operation) => !covered.has(operation)), []);

  const operations = new Set(contract.operations);
  assert.deepEqual(collection.requests.filter(({ operation }) => !operations.has(operation)).map(({ path }) => path), []);
});

void test('every request matches the HTTP contract and its declared status', async (context) => {
  Logging.configure('silent');
  const base_url = await listenOnLoopback(context, contract.app);

  for (const request of collection.requests) {
    contract.is_created = request.statuses[0] !== 200;
    const status = await sendRequest(base_url, request);
    const passed_contract = status < 300;
    const is_expected = request.statuses.includes(status) ||
      (passed_contract && (SERVICE_REFUSALS.has(request.path) || request.statuses.some((code) => SERVICE_STATUSES.has(code))));
    assert.ok(is_expected, `${request.path} declares ${request.statuses.join(' or ')} and the contract returns ${status}`);
  }
});

void test('every paginated operation offers a page size and a cursor, and a scenario reads its next page', async (context) => {
  Logging.configure('silent');
  const base_url = await listenOnLoopback(context, contract.app);
  let paginated = 0;

  for (const operation of contract.operations.filter((name) => name.startsWith('GET '))) {
    const requests = api_requests.filter((request) => request.operation === operation);
    const [request] = requests;
    assert.ok(request);
    // Only an operation that validates its page refuses this limit.
    if (await sendRequest(base_url, request, '?limit=0') !== 400) {
      continue;
    }
    paginated += 1;
    const limit = request.params.find(({ name }) => name === 'limit');
    const cursor = request.params.find(({ name }) => name === 'after');
    assert.ok(limit && !limit.disabled && cursor?.disabled, `${request.path} needs a limit and an optional cursor`);
    const [valid, invalid] = cursor.description?.startsWith('UUID') ? [SAMPLE_UUID, '2'] : ['2', SAMPLE_UUID];
    assert.equal(await sendRequest(base_url, request, `?after=${valid}`), 200, request.path);
    assert.equal(await sendRequest(base_url, request, `?after=${invalid}`), 400, request.path);

    const next_page = test_requests.find((candidate) => candidate.operation === operation && candidate.url.includes('after={{'));
    const cursor_variable = /after=\{\{(\w+)\}\}/.exec(next_page?.url ?? '')?.[1];
    assert.ok(next_page && cursor_variable, `No scenario reads the next page of ${operation}`);
    const capture = `bru.setVar("${cursor_variable}", res.getBody().next_cursor)`;
    assert.ok(test_requests.some((candidate) => candidate.operation === operation && candidate.source.includes(capture)));
  }
  assert.ok(paginated > 0);
});

void test('API requests show every optional body field', () => {
  for (const [operation, fields] of Object.entries(BODY_FIELDS)) {
    assert.ok(contract.operations.includes(operation), operation);
    const bodies = api_requests.filter((request) => request.operation === operation).map(readBody);
    const shown = new Set(bodies.flatMap(Object.keys));
    assert.deepEqual(Object.keys(fields).filter((field) => !shown.has(field)), [], operation);
  }
  const sources = api_requests.filter(({ operation }) => operation === 'POST /v1/agents').map(({ source }) => source).join('\n');
  for (const field of [...Object.keys(AGENT_CONFIG_FIELDS), ...Object.keys(AGENT_LIMIT_FIELDS), 'temperature']) {
    assert.ok(sources.includes(`"${field}":`), field);
  }
});

void test('interactive requests keep their inputs and mark destructive effects', () => {
  const keys: string[] = [];
  for (const { path, operation, headers, scripts, body, tags } of api_requests) {
    assert.deepEqual(scripts.filter(({ type }) => type !== 'after-response'), [], `${path} may only capture values`);
    keys.push(...headers.filter(({ name }) => name === 'Idempotency-Key').map(({ value }) => value));

    const removes_access = /"(status|enabled)": ("disabled"|"suspended"|false)/.test(body?.data ?? '') ||
      /\/(revoke|disable|rotate)$/.test(operation) || operation === 'PATCH /v1/credentials/:id';
    if (removes_access) {
      assert.ok(tags.includes('destructive'), `${path} needs the destructive tag`);
    }
  }
  assert.ok(keys.every((key) => !key.includes('{{')));
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(collection.folders.get('API')?.scripts[0]?.code.includes('ALLOW_DESTRUCTIVE_RUNS'));
});

void test('variables have a producer, a consumer and a narrow scope', () => {
  assert.deepEqual(collection.environment.map(({ name, value }) => [name, value]), [
    ['baseUrl', 'http://127.0.0.1:3000'],
    ['tenantApiKey', '{{process.env.TENANT_API_KEY}}'],
    ['operatorApiKey', '{{process.env.OPERATOR_API_KEY}}'],
  ]);

  const scenarios = [...collection.folders.keys()].filter((path) => dirname(path) === 'Tests');
  for (const scope of ['API', ...scenarios]) {
    const requests = collection.requests.filter(({ path }) => path.startsWith(`${scope}/`));
    const captured = new Set(requests.flatMap(findCaptures));
    const available = new Set(collection.environment.map(({ name }) => name));
    if (scope === 'API') {
      // Any request of the section can be sent first, so the order says nothing here.
      captured.forEach((name) => available.add(name));
    }
    const used = new Set<string>();
    for (const request of requests) {
      const folder_variables = new Set(collection.findFolderVariables(request).map(({ name }) => name));
      for (const name of findReferences(request)) {
        const is_captured_here = request.source.includes(`bru.setVar("${name}"`);
        assert.ok(available.has(name) || folder_variables.has(name) || is_captured_here, `${request.path} uses ${name} before it is set`);
        used.add(name);
      }
      findCaptures(request).forEach((name) => available.add(name));
    }
    assert.deepEqual([...captured].filter((name) => !used.has(name)), [], `${scope} captures unused values`);
  }

  // Runtime variables are shared by the whole run, so a prefix keeps scenarios apart.
  const owners = new Map<string, string>();
  for (const request of collection.requests) {
    const owner = request.path.startsWith('API/') ? 'API' : request.folder;
    for (const name of findCaptures(request)) {
      assert.equal(owners.get(name) ?? owner, owner, `${name} is set by two scenarios`);
      owners.set(name, owner);
    }
  }
});

void test('each scenario starts with a reset of the values that it captures', () => {
  const scenarios = [...collection.folders.keys()].filter((path) => dirname(path) === 'Tests');
  for (const scenario of scenarios) {
    const requests = test_requests.filter(({ folder }) => folder === scenario);
    const [first] = requests;
    const reset = first?.scripts.find(({ type }) => type === 'before-request')?.code ?? '';
    for (const name of new Set(requests.flatMap(findCaptures))) {
      const is_reset = reset.includes(`"${name}",`) || reset.includes(`bru.setVar("${name}"`);
      assert.ok(is_reset, `${scenario} does not reset ${name}`);
    }
  }
});

void test('scripts compile, capture only from a success and keep secrets out of messages', () => {
  const scripts = [...collection.folders.values(), ...collection.requests]
    .flatMap(({ path, scripts: owned }) => owned.map((script) => ({ path, ...script })));
  for (const { path, type, code } of scripts) {
    assert.doesNotThrow(() => new Script(`(async function () {${code}\n})`), path);
    assert.doesNotMatch(code, /console\./, path);
    assert.doesNotMatch(code, /expect\(bru\.getProcessEnv/, path);
    if (type === 'after-response') {
      assert.match(code, /^if \(res\.getStatus\(\) === \d+/, `${path} captures from a failed response`);
    }
  }
  for (const { path, statuses, scripts: owned } of collection.requests) {
    assert.ok(statuses.length > 0, `${path} declares no status`);
    const assertions = owned.filter(({ type, code }) => type === 'tests' && code.includes('expect('));
    const has_named_test = assertions.length > 0 || path.endsWith('/Approve fixture origin');
    assert.ok(path.startsWith('API/') || has_named_test, `${path} asserts nothing`);
  }
});

void test('malformed JSON is sent as text, so that Bruno does not rewrite it', () => {
  for (const request of collection.requests.filter(({ body }) => body?.type === 'text')) {
    assert.equal(request.headers.find(({ name }) => name === 'Content-Type')?.value, 'Application/json', request.path);
  }
});

void test('.env.example lists exactly the private values that the collection reads', () => {
  const example = readFileSync(join(ROOT, '.env.example'), 'utf8');
  const listed = [...example.matchAll(/^([A-Z_]+)=/gm)].map(([, name]) => name);
  const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.yml'));
  const sources = files.map((file) => readFileSync(join(ROOT, file), 'utf8')).join('\n');
  const used = [...sources.matchAll(/process\.env\.([A-Z_]+)|getProcessEnv\("([A-Z_]+)"\)/g)].map(([, inline, script]) => inline ?? script);

  assert.deepEqual(listed.sort(), [...new Set(used)].sort());
  // Only defaults that are not secret are filled in.
  assert.deepEqual([...example.matchAll(/^([A-Z_]+)=.+$/gm)].map(([line]) => line), [
    'ALLOW_DESTRUCTIVE_RUNS=false', 'EL_CAPITAN_ENDPOINT=http://el-capitan:8080',
  ]);
});

function findCaptures({ scripts }: BrunoRequest): string[] {
  return scripts.flatMap(({ code }) => [...code.matchAll(/bru\.setVar\("(\w+)"/g)].map(([, name]) => name ?? ''));
}

function findReferences({ source }: BrunoRequest): string[] {
  const names = [...source.matchAll(/\{\{(\w+)\}\}|bru\.getVar\("(\w+)"\)/g)].map(([, template, script]) => template ?? script ?? '');
  // The docs of the API folder explain the notation with this name.
  return names.filter((name) => name !== 'name');
}

function readBody(request: BrunoRequest): Record<string, unknown> {
  return JSON.parse(render(request, request.body?.data ?? '{}')) as Record<string, unknown>;
}

/** Replaces templates with values of the right format. Bruno would send captured or private ones. */
function render(request: BrunoRequest, template: string): string {
  const variables = collection.findFolderVariables(request);
  return template.replaceAll(/\{\{([\w.]+)\}\}/g, (_match, name: string) =>
    variables.find((variable) => variable.name === name)?.value ?? sampleValue(name));
}

function sampleValue(name: string): string {
  if (name.endsWith('_ENDPOINT')) {
    return 'http://el-capitan:8080';
  }
  if (name.endsWith('_BROKER_URL')) {
    return `amqps://wfe-tenant-${SAMPLE_UUID}.a1:password@broker.example/`;
  }
  if (name.endsWith('_ORIGIN')) {
    return 'https://mcp.example.com';
  }
  const is_number = /(Version|Attempt|Turn)Cursor$|Version$|Revision$|EventId$/.test(name);
  return is_number ? '2' : SAMPLE_UUID;
}

function sampleToken({ token }: BrunoRequest): string | undefined {
  if (!token?.includes('{{')) {
    return token;
  }
  return /operator/i.test(token) ? ContractApi.OPERATOR_KEY : ContractApi.TENANT_KEY;
}

async function sendRequest(base_url: string, request: BrunoRequest, query?: string): Promise<number> {
  let path = request.url.replace('{{baseUrl}}', '');
  for (const { name, value, type } of request.params) {
    path = type === 'path' ? path.replace(`:${name}`, value) : path;
  }
  assert.doesNotMatch(path, /\/:/, `${request.path} has no value for a path parameter`);
  if (query !== undefined) {
    path = path.replace(/\?.*/, '') + query;
  }
  const headers = new Headers();
  for (const { name, value, disabled } of request.headers) {
    if (!disabled) {
      headers.set(name, render(request, value));
    }
  }
  const token = sampleToken(request);
  if (token !== undefined) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const response = await fetch(base_url + render(request, path), {
    method: request.operation.split(' ')[0] ?? '',
    headers,
    body: request.body ? render(request, request.body.data) : null,
  });
  await response.arrayBuffer();
  return response.status;
}
