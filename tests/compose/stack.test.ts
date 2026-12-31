import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

import { z } from 'zod';

const execFileAsync = promisify(execFile);

const ROLES = ['agentic-verse', 'agentic-verse-coordinator', 'agentic-verse-worker'];

// Fails after ten seconds. A server that refuses GET with 405 is ready.
const WAIT_FOR_FIXTURE = `
  const deadline = Date.now() + 10_000;
  (async function check() {
    const status = await fetch("http://127.0.0.1:4100/mcp").then((response) => response.status, () => 0);
    if (status === 405) return;
    if (Date.now() > deadline) process.exit(1);
    setTimeout(check, 100);
  })();`;

const container_schema = z.object({
  Config: z.object({ User: z.string(), Env: z.array(z.string()), Labels: z.record(z.string(), z.string()) }),
  HostConfig: z.object({ PortBindings: z.record(z.string(), z.array(z.object({ HostIp: z.string() }))).nullable() }),
  NetworkSettings: z.object({ Networks: z.record(z.string(), z.object({ Aliases: z.array(z.string()).nullable() })) }),
  State: z.object({ Status: z.string(), ExitCode: z.number(), Health: z.object({ Status: z.string() }).optional() }),
  Id: z.string(),
});

/** A stack with its own project, volume and shared network, so it never meets a real one on this machine. */
async function setupStack(context: TestContext) {
  const project = `agenticverse-smoke-${randomBytes(4).toString('hex')}`;
  const platform_network = `${project}-platform`;
  const neighbor = `${project}-neighbor`;
  const directory = await mkdtemp(join(tmpdir(), 'agenticverse-compose-'));
  const env_file = join(directory, '.env');
  const override_file = join(directory, 'override.json');
  // Explicit small subnets, because Docker's default address pools hold only about 30 networks.
  const subnet = `10.${randomInt(200, 255)}.${randomInt(0, 255)}`;
  await writeFile(override_file, JSON.stringify({
    networks: {
      default: { ipam: { config: [{ subnet: `${subnet}.0/28` }] } },
      platform: { name: platform_network },
    },
  }));

  const { POSTGRES_USER: _user, POSTGRES_PASSWORD: _password, POSTGRES_DB: _database, ...inherited } = process.env;
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    COMPOSE_PROJECT_NAME: project,
    COMPOSE_ENV_FILES: env_file,
    COMPOSE_FILE: [resolve('compose.yaml'), override_file].join(delimiter),
    CREDENTIAL_ENCRYPTION_KEY: undefined,
    OPENAI_API_KEY: undefined,
    // Docker selects free ports.
    AGENTICVERSE_PORT: '0',
    POSTGRES_PORT: '0',
  };

  async function run(command: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
    const { stdout } = await execFileAsync(command, args, { env: { ...env, ...extra }, timeout: 300_000 });
    return stdout.trim();
  }
  const compose = (args: string[], extra?: NodeJS.ProcessEnv) => run('docker', ['compose', ...args], extra);
  const make = (args: string[], extra?: NodeJS.ProcessEnv) =>
    run('make', [...args, `platform_network=${platform_network}`], extra);

  async function inspect() {
    const ids = (await compose(['ps', '--all', '--quiet'])).split('\n').filter(Boolean);
    const containers = ids.length === 0 ? [] : z.array(container_schema).parse(JSON.parse(await run('docker', ['inspect', ...ids])));
    return new Map(containers.map((container) => [container.Config.Labels['com.docker.compose.service'] ?? '', container]));
  }

  const listVolumes = () => run('docker', ['volume', 'ls', '--quiet', '--filter', `label=com.docker.compose.project=${project}`]);

  context.after(async () => {
    await run('docker', ['rm', '--force', neighbor]).catch(() => undefined);
    await compose(['--profile', 'tools', 'down', '--volumes', '--remove-orphans', '--rmi', 'local']).catch(() => undefined);
    await run('docker', ['network', 'rm', platform_network]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });

  await run('sh', ['scripts/generate_env.sh', env_file]);
  await run('docker', ['network', 'create', '--subnet', `${subnet}.16/28`, platform_network]);
  // Stands for another product whose service is also called postgres. Nothing listens in it.
  await run('docker', [
    'run', '--detach', '--name', neighbor, '--network', platform_network, '--network-alias', 'postgres',
    '--entrypoint', 'sleep', 'postgres:18.7', '3600',
  ]);
  return { compose, compose_file: env.COMPOSE_FILE ?? '', env_file, inspect, listVolumes, make, neighbor, platform_network, project, run };
}

test('the full stack starts, keeps its data and is deleted only on confirmation', { timeout: 600_000 }, async (context) => {
  const { compose, compose_file, env_file, inspect, listVolumes, make, neighbor, platform_network, project, run } = await setupStack(context);
  const operatorKey = async (...args: string[]) => JSON.parse(await compose([
    'run', '--rm', '-T', 'tools', 'npm', '--silent', 'run', 'operator-key', '--', ...args,
  ]));

  await context.test('an existing environment file is kept, and a missing key stops the start', async () => {
    const before = await readFile(env_file, 'utf8');
    assert.match(before, /^CREDENTIAL_ENCRYPTION_KEY=[A-Za-z0-9_-]{43}$/m);
    await run('sh', ['scripts/generate_env.sh', env_file]);
    assert.equal(await readFile(env_file, 'utf8'), before);
    await assert.rejects(make(['up'], { CREDENTIAL_ENCRYPTION_KEY: '' }), /Set CREDENTIAL_ENCRYPTION_KEY/);
    assert.equal((await inspect()).size, 0);
  });

  await context.test('migrations finish first, and only the API and PostgreSQL are published, on loopback', async () => {
    await make(['up']);
    const containers = await inspect();
    assert.deepEqual(Array.from(containers.keys()).sort(), [...ROLES, 'migrate', 'postgres'].sort());
    assert.deepEqual([containers.get('migrate')?.State.Status, containers.get('migrate')?.State.ExitCode], ['exited', 0]);
    assert.equal(containers.get('agentic-verse')?.State.Health?.Status, 'healthy');

    for (const [service, container] of containers) {
      const is_role = ROLES.includes(service);
      const networks = container.NetworkSettings.Networks;
      assert.equal(platform_network in networks, is_role, service);
      assert.equal(networks[platform_network]?.Aliases?.includes(service) ?? false, is_role, service);
      assert.equal(container.State.Status, service === 'migrate' ? 'exited' : 'running', service);
      assert.ok(service === 'postgres' || container.Config.User === 'node', service);
      assert.ok(!container.Config.Env.some((entry) => entry.startsWith('OPENAI_API_KEY=')), service);
      const hosts = Object.values(container.HostConfig.PortBindings ?? {}).flat().map((binding) => binding.HostIp);
      assert.deepEqual(hosts, ['agentic-verse', 'postgres'].includes(service) ? ['127.0.0.1'] : [], service);
    }
    const address = await compose(['port', 'agentic-verse', '3000']);
    assert.deepEqual(await (await fetch(`http://${address}/readyz`)).json(), { status: 'ready' });
  });

  await context.test('containers reach the API by its shared name', async () => {
    const output = await run('docker', [
      'run', '--rm', '--network', platform_network, `${project}-app`,
      'node', '-e', 'fetch("http://agentic-verse:3000/healthz").then(async (r) => console.log(await r.text()))',
    ]);
    assert.equal(output, '{"status":"ok"}');
  });

  await context.test('only the API reaches the MCP fixture of the Bruno collection', async () => {
    const extra = { COMPOSE_FILE: [compose_file, resolve('api/bruno/compose.mcp_fixture.yaml')].join(delimiter) };
    await compose(['up', '--detach', '--wait', 'mcp-fixture'], extra);
    const containers = await inspect();
    const fixture = containers.get('mcp-fixture');
    assert.equal(fixture?.State.Status, 'running');
    assert.deepEqual(fixture.HostConfig.PortBindings ?? {}, {});

    // Discovery passes the real egress policy. Without the override the approval itself is refused.
    const { api_key: operator_key } = await operatorKey('create', '--label', 'MCP fixture');
    const { api_key: tenant_key } = JSON.parse(await compose([
      'run', '--rm', '-T', 'tools', 'npm', '--silent', 'run', 'tenant:provision', '--', 'customer', 'MCP fixture',
    ]));
    async function send(path: string, key: string, body: unknown) {
      // Docker selects another port when it replaces the container.
      const address = await compose(['port', 'agentic-verse', '3000']);
      return fetch(`http://${address}/v1${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    const origin = 'http://127.0.0.1:4100';
    const server = { name: 'MCP fixture', endpoint_url: `${origin}/mcp`, auth: { scope: 'none' } };
    // The fixture needs a moment to compile its TypeScript.
    await compose(['exec', '-T', 'agentic-verse', 'node', '-e', WAIT_FOR_FIXTURE]);
    assert.equal((await send('/admin/mcp-egress-origins', operator_key, { origin })).status, 201);
    assert.equal((await send('/mcp-servers', tenant_key, server)).status, 201);

    const url = 'http://agentic-verse:4100/mcp';
    await assert.rejects(run('docker', [
      'run', '--rm', '--network', platform_network, `${project}-app`, 'node', '-e', `fetch(${JSON.stringify(url)})`,
    ]));

    await make(['up']);
    assert.ok(!(await inspect()).has('mcp-fixture'));
    assert.equal((await send('/mcp-servers', tenant_key, server)).status, 400);
  });

  await context.test('another postgres on the shared network does not divert any role from its own database', async () => {
    const resolve_name = (container: string, name: string) => run('docker', ['exec', container, 'getent', 'hosts', name]);
    await resolve_name(neighbor, 'postgres');
    await assert.rejects(resolve_name(neighbor, 'agentic-verse-private-postgres'));

    const containers = await inspect();
    const script = 'const url = new URL(process.env.DATABASE_URL); require("node:dns").promises.lookup(url.hostname, { all: true })' +
      '.then((found) => console.log(found.map(({ address }) => address).join()))';
    const database_id = containers.get('postgres')?.Id;
    assert.ok(database_id);
    const database_address = await run('docker', [
      'inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', database_id,
    ]);
    for (const role of ROLES) {
      assert.equal(await compose(['exec', '-T', role, 'node', '-e', script]), database_address, role);
    }
    assert.equal(await compose(['run', '--rm', '-T', 'tools', 'node', '-e', script]), database_address);
  });

  await context.test('a role that keeps exiting fails the start and shows its log', async () => {
    await assert.rejects(make(['up'], { TENANT_MAPPING_REFRESH_MS: 'invalid' }), (error: Error & { stderr?: string }) => {
      const output = error.stderr ?? '';
      assert.match(output, /agentic-verse-coordinator did not keep running/);
      assert.match(output, /agentic-verse-worker did not keep running/);
      assert.match(output, /TENANT_MAPPING_REFRESH_MS/);
      return true;
    });
  });

  await context.test('data survives down and up, and another start changes nothing', async () => {
    const created = await operatorKey('create', '--label', 'Smoke');
    await make(['up']);
    const before = await inspect();
    await make(['up']);
    const after = await inspect();
    assert.deepEqual(ROLES.map((role) => after.get(role)?.Id), ROLES.map((role) => before.get(role)?.Id));

    await compose(['stop', ...ROLES]);
    const stopped = await inspect();
    assert.deepEqual(ROLES.map((role) => stopped.get(role)?.State.ExitCode), [0, 0, 0]);

    await make(['down']);
    assert.equal((await inspect()).size, 0);
    await run('docker', ['network', 'inspect', platform_network]);
    await compose(['up', '--detach', '--wait', 'postgres']);
    assert.ok((await operatorKey('list')).items.some((key: { id: string }) => key.id === created.id));
  });

  await context.test('a failed migration keeps every role from starting', async () => {
    await assert.rejects(make(['up'], { POSTGRES_PASSWORD: 'wrong' }), /The stack did not become ready/);
    const containers = await inspect();
    assert.equal(containers.get('migrate')?.State.ExitCode, 1);
    assert.ok(ROLES.every((role) => containers.get(role)?.State.Status !== 'running'));
  });

  await context.test('reset needs the project name and removes only this project', async () => {
    const volumes = await listVolumes();
    assert.equal(volumes, `${project}_postgres_data`);
    await assert.rejects(make(['reset']), /Nothing was deleted/);
    await assert.rejects(make(['reset', 'CONFIRM=agentic-verse']), /Nothing was deleted/);
    assert.equal(await listVolumes(), volumes);
    await make(['reset', `CONFIRM=${project}`]);
    assert.equal(await listVolumes(), '');
    assert.equal((await inspect()).size, 0);
    await run('docker', ['network', 'inspect', platform_network]);
  });
});
