import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { setupControlPlane } from '../support/control_plane.js';
import { EngineApi } from '../support/engine_api.js';
import { createMappingService } from '../support/mappings.js';

type Role = 'worker' | 'coordinator';

function launch(context: TestContext, role: Role, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [`dist/${role}/main.js`], {
    env: { PATH: process.env.PATH, DOTENV_PATH: devNull, NODE_ENV: 'test', LOG_LEVEL: 'info', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const waiting: { text: string; resolve: () => void }[] = [];
  function append(chunk: string) {
    output += chunk;
    for (const waiter of waiting) {
      if (output.includes(waiter.text)) {
        waiter.resolve();
      }
    }
  }
  child.stdout.setEncoding('utf8').on('data', append);
  child.stderr.setEncoding('utf8').on('data', append);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  context.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });

  async function waitFor(text: string) {
    const seen = new Promise<void>((resolve) => { waiting.push({ text, resolve }); });
    append('');
    await Promise.race([seen, exited.then(() => { throw new Error(`Exited before "${text}"\n${output}`); })]);
  }

  return { child, exited, waitFor, output: () => output };
}

test('compiled background roles reject the retired mapping setting without printing it', { timeout: 15_000 }, async (context) => {
  const roles = ['worker', 'coordinator'] as const;
  await Promise.all(roles.map(async (role) => {
    const failed = launch(context, role, {
      DATABASE_URL: 'postgresql://agenticverse@127.0.0.1:1/agenticverse',
      EL_CAPITAN_TENANTS: 'private-mapping-marker',
    });
    assert.deepEqual(await failed.exited, { code: 1, signal: null });
    assert.match(failed.output(), /configuration failed/);
    assert.match(failed.output(), /EL_CAPITAN_TENANTS/);
    assert.match(failed.output(), /tenant-mapping command/);
    assert.doesNotMatch(failed.output(), /private-mapping-marker|stack/);
  }));
});

test('compiled background roles start without mappings and pick one up while running', {
  timeout: 30_000,
}, async (context) => {
  const { database, env, provision } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Alpha');
  const engine = await EngineApi.start(context);
  const settings = { ...env, TENANT_MAPPING_REFRESH_MS: '100' };
  const worker = launch(context, 'worker', settings);
  const coordinator = launch(context, 'coordinator', settings);
  await Promise.all([worker.waitFor('Worker process started'), coordinator.waitFor('Coordinator started')]);

  const service = createMappingService(database, env);
  const { id: _id, revision: _revision, ...mapping } = engine.createMapping(tenant.tenant_id);
  await service.importMappings([mapping], new AbortController().signal);
  // The engine fixture rejects every registration, which affects this tenant and not the process.
  await Promise.all([worker.waitFor('authentication_rejected'), coordinator.waitFor('Tenant mapping loaded')]);

  for (const role of [worker, coordinator]) {
    role.child.kill('SIGTERM');
    assert.deepEqual(await role.exited, { code: 0, signal: null });
    assert.match(role.output(), /process stopped/);
    assert.doesNotMatch(role.output(), /process failed|private-|amqp:|stack/);
  }
});

test('compiled background roles stay up without a key and stop during verification', {
  timeout: 30_000,
}, async (context) => {
  const { database, env, provision } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Alpha');
  const engine = await EngineApi.start(context);
  const { id: _id, revision: _revision, ...mapping } = engine.createMapping(tenant.tenant_id);
  await createMappingService(database, env).importMappings([mapping], new AbortController().signal);
  const { CREDENTIAL_ENCRYPTION_KEY: _key, ...without_key } = env;
  await Promise.all((['worker', 'coordinator'] as const).map(async (role) => {
    const running = launch(context, role, without_key);
    await running.waitFor('Tenant mapping could not be read');
    running.child.kill('SIGTERM');
    assert.deepEqual(await running.exited, { code: 0, signal: null });
  }));

  // Hold the first lookup open until the signal cancels it.
  for (const role of ['worker', 'coordinator'] as const) {
    const running: { stop?: () => void } = {};
    engine.onLookup = () => new Promise(() => running.stop?.());
    const process_role = launch(context, role, env);
    running.stop = () => process_role.child.kill('SIGTERM');
    assert.deepEqual(await process_role.exited, { code: 0, signal: null });
    assert.doesNotMatch(process_role.output(), /process failed/);
  }
});
