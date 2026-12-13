import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssayEvent, eventIdFor } from '@assay/core';
import { Store } from '@assay/storage';
import { SchemaValidationError } from '@assay/schemas';
import { ingestProtocolEvent } from '../src/index.js';

function event(payload: Record<string, unknown>) {
  return createAssayEvent({
    event_id: 'evt_protocol_1',
    idempotency_key: 'idem_protocol_1',
    host: 'mock-host',
    host_version: '1.0.0',
    adapter_version: '0.1.0',
    kind: 'agent.completion_requested',
    occurred_at: '2026-12-13T00:00:00.000Z',
    session_id: 'session-1',
    task_id: 'task-1',
    goal_revision: 1,
    payload,
  });
}

test('gate ingestion validates events and records duplicates once', () => {
  const store = new Store(':memory:');
  try {
    const first = ingestProtocolEvent(store, event({ completion_request_id: 'crq-1' }));
    assert.equal(first.status, 'accepted');
    const duplicate = ingestProtocolEvent(store, event({ completion_request_id: 'crq-1' }));
    assert.equal(duplicate.status, 'duplicate');
    assert.equal(store.listProtocolEvents('session-1').length, 1);
    assert.equal(store.listProtocolEvents()[0]?.spec_version, '1.0.0');
  } finally {
    store.close();
  }
});

test('gate ingestion quarantines a conflicting payload and audits the conflict', () => {
  const store = new Store(':memory:');
  try {
    ingestProtocolEvent(store, event({ completion_request_id: 'crq-1' }));
    const conflict = ingestProtocolEvent(store, event({ completion_request_id: 'crq-1', note: 'changed' }));
    assert.equal(conflict.status, 'conflict');
    assert.equal(store.listProtocolEvents('session-1').length, 1);
    assert.equal(store.listProtocolEventConflicts().length, 1);
    assert.ok(store.listAudit().some((entry) => entry.action === 'PROTOCOL_EVENT_CONFLICT'));
  } finally {
    store.close();
  }
});

test('gate ingestion rejects invalid event documents before persistence', () => {
  const store = new Store(':memory:');
  try {
    assert.throws(
      () => ingestProtocolEvent(store, { ...event({ completion_request_id: 'crq-1' }), trust: 'SELF_REPORTED' }),
      SchemaValidationError,
    );
    assert.equal(store.listProtocolEvents().length, 0);
  } finally {
    store.close();
  }
});

test('event ids are deterministic for the same host occurrence', () => {
  const parts = { host: 'claude-code', session_id: 's1', kind: 'task.started', payload_digest: 'sha256:x' };
  assert.equal(eventIdFor(parts), eventIdFor(parts));
  assert.notEqual(eventIdFor(parts), eventIdFor({ ...parts, payload_digest: 'sha256:y' }));
});