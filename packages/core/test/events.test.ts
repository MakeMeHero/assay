import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAssayEvent,
  compareVersions,
  createAssayEvent,
  eventDedupeKey,
  eventIdFor,
  eventPayloadDigest,
  EventValidationError,
  isHostVersionSupported,
  type AssayEvent,
} from '../src/index.js';

function sample(overrides: Partial<AssayEvent> = {}): AssayEvent {
  const payload = { tool_name: 'Read', tool_use_id: 'tool-1', output_digest: 'sha256:x' };
  return {
    spec_version: '1.0.0',
    event_id: 'evt_1',
    idempotency_key: 'idem_1',
    host: 'mock-host',
    host_version: '1.0.0',
    adapter_version: '0.1.0',
    kind: 'tool.completed',
    occurred_at: '2026-12-13T00:00:00.000Z',
    trust: 'HOST_OBSERVED',
    session_id: 'session-1',
    task_id: 'task-1',
    goal_revision: 1,
    payload_digest: eventPayloadDigest(payload),
    payload,
    ...overrides,
  };
}

test('event creation derives the payload digest and keeps host observations as signals', () => {
  const event = createAssayEvent({
    event_id: eventIdFor({ host: 'mock-host', session_id: 's1', kind: 'tool.completed' }),
    idempotency_key: 'idem-1',
    host: 'mock-host',
    host_version: '1.0.0',
    adapter_version: '0.1.0',
    kind: 'tool.completed',
    occurred_at: '2026-12-13T00:00:00.000Z',
    session_id: 's1',
    task_id: 'task-1',
    goal_revision: 1,
    payload: { tool_name: 'Read', tool_use_id: 'tool-1', output_digest: 'sha256:x' },
  });
  assert.equal(event.spec_version, '1.0.0');
  assert.equal(event.trust, 'HOST_OBSERVED');
  assert.equal(event.payload_digest, eventPayloadDigest(event.payload));
  assert.match(event.event_id, /^evt_[0-9a-f]{64}$/);
  assert.equal(eventDedupeKey(event), eventDedupeKey({ event_id: event.event_id, idempotency_key: event.idempotency_key }));
});

test('event validation rejects unknown kinds, timestamps, trust upgrades and digest mismatches', () => {
  assert.throws(() => assertAssayEvent(sample({ kind: 'agent.self_reported_pass' as never })), EventValidationError);
  assert.throws(
    () => assertAssayEvent(sample({ occurred_at: '2026-12-13 00:00:00' })),
    /ISO-8601 UTC timestamp/,
  );
  assert.throws(
    () => assertAssayEvent(sample({ trust: 'LOCAL_OBSERVED' as never })),
    /HOST_OBSERVED/,
  );
  assert.throws(
    () => assertAssayEvent(sample({ payload_digest: `sha256:${'0'.repeat(64)}` })),
    /payload_digest/,
  );
});

test('completion events must carry a completion_request_id', () => {
  const payload = { stop_hook_active: false, transcript_size: 10 };
  assert.throws(
    () =>
      assertAssayEvent(
        sample({
          kind: 'agent.completion_requested',
          payload,
          payload_digest: eventPayloadDigest(payload),
        }),
      ),
    /completion_request_id/,
  );
});

test('host version ranges are enforced with numeric comparison', () => {
  assert.equal(compareVersions('2.1.346', '2.1.0'), 1);
  assert.equal(compareVersions('2.1.0', '2.1.0'), 0);
  assert.equal(compareVersions('3.0.0', '2.99.99'), 1);
  const range = { min: '2.1.0', max_exclusive: '3.0.0' };
  assert.equal(isHostVersionSupported('2.1.346', range), true);
  assert.equal(isHostVersionSupported('2.1.0', range), true);
  assert.equal(isHostVersionSupported('2.0.99', range), false);
  assert.equal(isHostVersionSupported('3.0.0', range), false);
  assert.equal(isHostVersionSupported('not-a-version', range), false);
});