import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { ElCapitanInput, ElCapitanMappingCodec } from '../../src/el_capitan/el_capitan.schemas.js';
import type { ElCapitanMappingSettings } from '../../src/el_capitan/el_capitan.types.js';
import { MappingSetPolicy } from '../../src/el_capitan/mapping_set_policy.js';
import type { MappingSetMember } from '../../src/el_capitan/mapping_set_policy.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';

let next_mapping = 0;

function createSettings(concurrency_per_subscription: number, has_sessions: boolean): ElCapitanMappingSettings {
  const index = ++next_mapping;
  return {
    tenant_id: randomUUID(),
    el_capitan_tenant_id: `engine-${index}`,
    definition_version_id: `standalone-${index}`,
    content_hash: 'a'.repeat(64),
    credentials: { endpoint: 'https://engine.example', api_key: `private-key-${index}` },
    broker_url: `amqps://worker-${index}:private-broker@broker.example/`,
    concurrency_per_subscription,
    ...(has_sessions
      ? { session_definition: { definition_version_id: `session-${index}`, content_hash: 'b'.repeat(64) } }
      : {}),
  };
}

function createMembers(count: number, concurrency: number, has_sessions: boolean, active = true): MappingSetMember[] {
  return Array.from({ length: count }, () => ({ active, settings: createSettings(concurrency, has_sessions) }));
}

test('every subscription of a mapping has its own execution slots', () => {
  assert.equal(MappingSubscriptions.countExecutionSlots(createSettings(4, false)), 4);
  const settings = createSettings(4, true);
  assert.equal(MappingSubscriptions.countExecutionSlots(settings), 8);
  assert.deepEqual(MappingSubscriptions.list(settings), [
    { version: 1n, definition_version_id: settings.definition_version_id, content_hash: settings.content_hash },
    { version: 2n, ...settings.session_definition },
  ]);
});

test('active mappings can use 32 execution slots in total', () => {
  const conflict = { code: 'conflict' };
  const full = createMembers(4, 4, true);
  MappingSetPolicy.validate(full);
  MappingSetPolicy.validate(createMembers(16, 1, true));
  MappingSetPolicy.validate(createMembers(4, 8, false));
  MappingSetPolicy.validate([...full, ...createMembers(3, 8, true, false)]);
  assert.throws(() => MappingSetPolicy.validate([...full, ...createMembers(1, 1, false)]), {
    ...conflict, message: 'Active El Capitan mappings would use 33 execution slots. The limit is 32',
  });
  assert.throws(() => MappingSetPolicy.validate(createMembers(3, 8, true)), conflict);
  assert.throws(() => MappingSetPolicy.validate(createMembers(17, 1, false)), conflict);
});

test('mapping input accepts only the per-subscription setting', () => {
  const { concurrency_per_subscription: _value, ...settings } = createSettings(1, true);
  const parse = (fields: object) => ElCapitanInput.parseMapping(JSON.stringify({ ...settings, ...fields }));
  assert.equal(parse({}).concurrency_per_subscription, 1);
  assert.equal(parse({ concurrency_per_subscription: 8 }).concurrency_per_subscription, 8);
  for (const value of [0, 9, 1.5, '2', null]) {
    assert.throws(() => parse({ concurrency_per_subscription: value }), {
      message: 'Invalid mapping input: concurrency_per_subscription',
    });
  }

  const retired = { code: 'invalid_input', message: /concurrency was replaced by concurrency_per_subscription/ };
  assert.throws(() => parse({ concurrency: 2 }), retired);
  assert.throws(() => parse({ concurrency: 2, concurrency_per_subscription: 2 }), retired);
  assert.throws(() => ElCapitanInput.parseMappings(JSON.stringify([{ ...settings, concurrency: 2 }])), retired);
  assert.throws(() => ElCapitanInput.parseUpdate('{"concurrency":2}'), retired);
  assert.deepEqual(ElCapitanInput.parseUpdate('{"concurrency_per_subscription":2}'), { concurrency_per_subscription: 2 });
});

test('a stored configuration with the retired setting is unreadable', () => {
  const stored = ElCapitanMappingCodec.encodeConfiguration(createSettings(3, true)) as Record<string, unknown>;
  assert.equal(ElCapitanMappingCodec.decodeConfiguration(stored)?.concurrency_per_subscription, 3);
  const { concurrency_per_subscription, ...rest } = stored;
  assert.equal(ElCapitanMappingCodec.decodeConfiguration({ ...rest, concurrency: concurrency_per_subscription }), undefined);
  assert.equal(ElCapitanMappingCodec.decodeConfiguration({ ...stored, concurrency: 3 }), undefined);
  assert.equal(ElCapitanMappingCodec.decodeConfiguration(rest), undefined);
});
