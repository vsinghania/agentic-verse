import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { devNull } from 'node:os';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { setupControlPlane } from '../support/control_plane.js';
import { EngineApi } from '../support/engine_api.js';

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

test('compiled background roles report safe configuration errors', { timeout: 15_000 }, async (context) => {
  const roles = ['worker', 'coordinator'] as const;
  await Promise.all(roles.map(async (role) => {
    const failed = launch(context, role, {
      DATABASE_URL: 'postgresql://agenticverse@127.0.0.1:1/agenticverse',
      EL_CAPITAN_TENANTS: 'private-mapping-marker',
    });
    assert.deepEqual(await failed.exited, { code: 1, signal: null });
    assert.match(failed.output(), /configuration failed/);
    assert.match(failed.output(), /EL_CAPITAN_TENANTS/);
    assert.doesNotMatch(failed.output(), /private-mapping-marker|stack/);
  }));
});

test('compiled background roles start, stop on a signal and fail on an unusable mapping', {
  timeout: 30_000,
}, async (context) => {
  const { env, provision } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Alpha');
  const engine = await EngineApi.start(context);
  const mapping = { ...engine.createMapping(tenant.tenant_id), broker_url: 'amqp://worker:private-broker@127.0.0.1:1/' };
  const settings = { ...env, EL_CAPITAN_TENANTS: JSON.stringify([mapping]) };

  // The worker keeps waiting on rejected registrations until it is signalled.
  const cases = [['worker', 'Worker authentication was rejected'], ['coordinator', 'Coordinator started']] as const;
  await Promise.all(cases.map(async ([role, ready]) => {
    const running = launch(context, role, settings);
    await running.waitFor(ready);
    running.child.kill('SIGTERM');
    assert.deepEqual(await running.exited, { code: 0, signal: null });
    assert.match(running.output(), /process stopped/);
    assert.doesNotMatch(running.output(), /process failed|private-|stack/);

    const unusable = launch(context, role, {
      ...env,
      EL_CAPITAN_TENANTS: JSON.stringify([{ ...mapping, tenant_id: randomUUID() }]),
    });
    assert.deepEqual(await unusable.exited, { code: 1, signal: null });
    assert.match(unusable.output(), /process failed/);
    assert.match(unusable.output(), /process stopped/);
  }));
});

test('a signal during coordinator verification is a normal stop', { timeout: 20_000 }, async (context) => {
  const { env, provision } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Alpha');
  const engine = await EngineApi.start(context);
  const running: { stop?: () => void } = {};
  // Hold the first lookup open until the signal cancels it.
  engine.onLookup = () => new Promise(() => running.stop?.());
  const coordinator = launch(context, 'coordinator', {
    ...env,
    EL_CAPITAN_TENANTS: JSON.stringify([engine.createMapping(tenant.tenant_id)]),
  });
  running.stop = () => coordinator.child.kill('SIGTERM');
  assert.deepEqual(await coordinator.exited, { code: 0, signal: null });
  assert.doesNotMatch(coordinator.output(), /process failed|Coordinator started/);
});
