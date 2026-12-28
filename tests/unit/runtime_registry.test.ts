import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PermanentRuntimeError } from '../../src/runtime/runtime_error.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import { RuntimeFixture } from '../support/runtime_fixture.js';

test('the registry returns the adapter registered for a kind and never falls back', () => {
  const openai = new RuntimeFixture();
  const codex = new RuntimeFixture();
  const both = new RuntimeRegistry([
    { kind: 'openai_agents', adapter: openai },
    { kind: 'codex', adapter: codex },
  ]);
  assert.equal(both.requireAdapter('openai_agents'), openai);
  assert.equal(both.requireAdapter('codex'), codex);

  const registrations = [{ kind: 'openai_agents' as const, adapter: openai }];
  const single = new RuntimeRegistry(registrations);
  // Composition fixes the set, so a later change to the input has no effect.
  registrations.length = 0;
  assert.equal(single.requireAdapter('openai_agents'), openai);
  for (const registry of [single, new RuntimeRegistry([])]) {
    assert.throws(() => registry.requireAdapter('codex'), (error) =>
      error instanceof PermanentRuntimeError && error.code === 'runtime_unavailable');
  }
});

test('a kind registered twice fails composition, even with the same adapter', () => {
  const adapter = new RuntimeFixture();
  assert.throws(() => new RuntimeRegistry([
    { kind: 'openai_agents', adapter },
    { kind: 'openai_agents', adapter },
  ]), /openai_agents is registered more than once/);
});
