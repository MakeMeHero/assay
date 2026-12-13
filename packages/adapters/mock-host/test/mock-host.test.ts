import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssayEvent } from '@assay/core';
import { validateEventDocument } from '@assay/schemas';
import { MockHost, type MockEventIngestResult, type MockValidatorResult } from '../src/index.js';

function createSink(): {
  sink: (event: AssayEvent) => MockEventIngestResult;
  events: AssayEvent[];
} {
  const stored = new Map<string, string>();
  const events: AssayEvent[] = [];
  return {
    events,
    sink(event) {
      const key = `${event.event_id}:${event.idempotency_key}`;
      const prior = stored.get(key);
      if (prior === undefined) {
        stored.set(key, event.payload_digest);
        events.push(event);
        return { status: 'accepted' };
      }
      return { status: prior === event.payload_digest ? 'duplicate' : 'conflict' };
    },
  };
}

function createValidator(overrides: Partial<MockValidatorResult> = {}) {
  const runs = new Map<string, string>();
  return (input: { completion_request_id: string; duplicate: boolean }): MockValidatorResult => {
    const existing = runs.get(input.completion_request_id);
    if (existing) {
      return {
        run_id: existing,
        verdict: 'FAILED',
        action: 'allow',
        enforced: false,
        completion_status: 'failed_unverified',
        summary: 'reused decision',
        reused: true,
      };
    }
    const runId = `run-${runs.size + 1}`;
    runs.set(input.completion_request_id, runId);
    return {
      run_id: runId,
      verdict: 'PASS',
      action: 'allow',
      enforced: false,
      completion_status: 'verified',
      summary: 'all required conditions passed',
      missing_conditions: [],
      ...overrides,
    };
  };
}

test('Mock Host replays a complete lifecycle as schema-valid host events', async () => {
  const { sink, events } = createSink();
  const host = new MockHost({ sink, validator: createValidator() });
  const result = await host.replayLifecycle();
  assert.deepEqual(
    events.map((event) => event.kind),
    ['task.started', 'tool.completed', 'tool.completed', 'agent.completion_requested', 'session.ended'],
  );
  for (const event of events) validateEventDocument(event);
  assert.equal(result.outcomes[0]?.verdict, 'PASS');
  assert.equal(result.outcomes[0]?.enforced, false);
});

test('Mock Host injects tool failures without turning them into a verdict', async () => {
  const { sink, events } = createSink();
  const host = new MockHost({ sink, validator: createValidator() });
  const result = await host.replayLifecycle({ tool_failure: true });
  assert.ok(events.some((event) => event.kind === 'tool.failed'));
  assert.equal(result.outcomes[0]?.verdict, 'PASS');
});

test('Mock Host never shows an unverified completion as PASS when the verifier is not called', async () => {
  const { sink } = createSink();
  const host = new MockHost({ sink, validator: createValidator(), call_validator: false });
  const outcome = await host.requestCompletion();
  assert.equal(outcome.verdict, null);
  assert.equal(outcome.action, 'unverified');
  assert.match(outcome.message, /未验证/);
  assert.equal(host.verificationRunCount(), 0);
});

test('Mock Host degrades instead of blocking when hook capability is missing', async () => {
  const { sink } = createSink();
  const host = new MockHost({
    sink,
    validator: createValidator({
      verdict: 'FAILED',
      action: 'deny_continue',
      enforced: true,
      completion_status: 'needs_review',
      summary: '验证失败，回到原任务上下文修复',
      missing_conditions: [
        { check_id: 'check-1', criterion_id: 'c1', expected: 'PASS', actual: 'FAIL', execution_status: 'COMPLETED' },
      ],
    }),
    capabilities: { hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
  });
  const outcome = await host.requestCompletion();
  assert.equal(outcome.action, 'allow');
  assert.equal(outcome.enforced, false);
  assert.equal(outcome.same_context_continued, false);
  assert.match(outcome.message, /未强制|未验证/);
});

test('Mock Host deduplicates a replayed completion and runs verification once', async () => {
  const { sink } = createSink();
  const host = new MockHost({ sink, validator: createValidator() });
  const first = await host.requestCompletion({ completion_request_id: 'crq-dup' });
  const second = await host.requestCompletion({ completion_request_id: 'crq-dup' });
  assert.equal(first.ingest_status, 'accepted');
  assert.equal(second.ingest_status, 'duplicate');
  assert.equal(first.run_id, second.run_id);
  assert.equal(second.verification_calls, 0);
  assert.equal(host.verificationRunCount(), 1);
  assert.equal(host.distinctRunIds().length, 1);
});

test('Mock Host identifies a same-key payload change as a protocol conflict', async () => {
  const { sink } = createSink();
  const host = new MockHost({ sink, validator: createValidator() });
  await host.requestCompletion({ completion_request_id: 'crq-conflict', note: 'first' });
  const conflict = await host.requestCompletion({ completion_request_id: 'crq-conflict', note: 'changed' });
  assert.equal(conflict.ingest_status, 'conflict');
  assert.equal(conflict.verdict, null);
  assert.match(conflict.message, /协议冲突/);
  assert.equal(host.verificationRunCount(), 1);
});

test('Mock Host fails open and displays 未验证 when the gate throws', async () => {
  const { sink } = createSink();
  const host = new MockHost({
    sink,
    validator: () => {
      throw new Error('database is locked');
    },
  });
  const outcome = await host.requestCompletion();
  assert.equal(outcome.action, 'error');
  assert.equal(outcome.verdict, 'UNKNOWN');
  assert.equal(outcome.enforced, false);
  assert.match(outcome.message, /未强制\/未验证/);
});

test('Mock Host sample events cover every unified event kind', () => {
  const { sink } = createSink();
  const host = new MockHost({ sink });
  const kinds = host.sampleEvents().map((event) => event.kind);
  for (const kind of ['task.started', 'tool.completed', 'tool.failed', 'agent.completion_requested', 'session.ended', 'human.override']) {
    assert.ok(kinds.includes(kind as never), `missing sample event kind: ${kind}`);
  }
  for (const event of host.sampleEvents()) validateEventDocument(event);
});