import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssayEvent, eventIdFor, eventPayloadDigest } from '@assay/core';
import { SchemaValidationError, validateEventDocument } from '../src/index.js';

function event() {
  return createAssayEvent({
    event_id: eventIdFor({ host: 'mock-host', session_id: 's1', kind: 'task.started' }),
    idempotency_key: 'idem-1',
    host: 'mock-host',
    host_version: '1.0.0',
    adapter_version: '0.1.0',
    kind: 'task.started',
    occurred_at: '2026-12-13T00:00:00.000Z',
    session_id: 's1',
    task_id: 'task-1',
    goal_revision: 1,
    payload: { prompt_digest: 'sha256:x', prompt_length: 3 },
  });
}

test('the versioned event schema accepts a unified host event', () => {
  const document = event();
  assert.deepEqual(validateEventDocument(document), document);
});

test('the event schema rejects unknown fields and non-HOST_OBSERVED trust', () => {
  const withExtra = { ...event(), verdict: 'PASS' };
  assert.throws(() => validateEventDocument(withExtra), SchemaValidationError);
  const upgraded = { ...event(), trust: 'LOCAL_OBSERVED' };
  assert.throws(() => validateEventDocument(upgraded), SchemaValidationError);
});

test('completion events without a completion_request_id are rejected by the schema', () => {
  const payload = { stop_hook_active: false };
  const document = {
    ...event(),
    kind: 'agent.completion_requested',
    payload,
    payload_digest: eventPayloadDigest(payload),
  };
  assert.throws(() => validateEventDocument(document), SchemaValidationError);
});

test('event spec_version is independent from the Pack spec_version', () => {
  const document = event();
  assert.equal(document.spec_version, '1.0.0');
  assert.throws(() => validateEventDocument({ ...document, spec_version: '0.2.0' }), SchemaValidationError);
});