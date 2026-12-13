import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REMEDIATION_BUDGET,
  computeFailureSignature,
  decide,
  decideSafe,
  gateIdempotencyKey,
  type GateCheckResult,
  type GateRequest,
} from '../src/index.js';
import type { VerdictCoverage } from '@assay/core';

function coverage(overrides: Partial<VerdictCoverage> = {}): VerdictCoverage {
  return {
    total_checks: 1,
    required_checks: 1,
    optional_checks: 0,
    passed: 0,
    failed: 1,
    unknown: 0,
    uncovered_criteria: [],
    optional_unknown_checks: [],
    ...overrides,
  };
}

function failResult(overrides: Partial<GateCheckResult> = {}): GateCheckResult {
  return {
    check_id: 'check-x',
    criterion_id: 'criterion-x',
    required: true,
    expected: 'PASS',
    actual: 'FAIL',
    execution_status: 'COMPLETED',
    reason: 'FAIL: assertion failed',
    evidence_refs: ['ev-1'],
    ...overrides,
  };
}

function request(overrides: Partial<GateRequest> = {}): GateRequest {
  return {
    task_id: 'task-1',
    goal_revision: 1,
    pack_id: 'pack-1',
    pack_revision: 1,
    pack_digest: `sha256:${'a'.repeat(64)}`,
    pack_qualified: true,
    qualification_recommended_use: 'enforce_eligible',
    completion_request_id: 'crq-1',
    workspace_fingerprint: 'whf-1:aaa',
    evidence_scope_digest: 'sha256:scope',
    verdict: 'FAILED',
    coverage: coverage(),
    results: [failResult()],
    requested_mode: 'enforce',
    host: {
      host: 'claude-code',
      hook_enabled: true,
      can_block_stop: true,
      can_resume_same_context: true,
    },
    budget: { ...DEFAULT_REMEDIATION_BUDGET },
    usage: {
      remediation_rounds: 0,
      failure_signature: null,
      repeated_signature_count: 0,
      elapsed_ms: 0,
      tokens: 0,
    },
    ...overrides,
  };
}

test('audit mode never blocks and never claims verification', () => {
  const failed = decide(request({ requested_mode: 'audit' }));
  assert.equal(failed.action, 'allow');
  assert.equal(failed.mode, 'audit');
  assert.equal(failed.enforced, false);
  assert.equal(failed.completion_status, 'failed_unverified');
  assert.match(failed.feedback.display_label, /audit/);
  assert.match(failed.feedback.display_label, /未通过强制验证/);

  const unknown = decide(
    request({
      requested_mode: 'audit',
      verdict: 'UNKNOWN',
      coverage: coverage({ failed: 0, unknown: 1 }),
      results: [failResult({ actual: 'UNKNOWN', execution_status: 'TIMED_OUT', reason: 'TIMED_OUT: timeout' })],
    }),
  );
  assert.equal(unknown.action, 'allow');
  assert.equal(unknown.completion_status, 'unknown_unverified');
  assert.match(unknown.feedback.display_label, /未验证/);
});

test('enforce PASS allows a verified completion', () => {
  const decision = decide(
    request({
      verdict: 'PASS',
      coverage: coverage({ passed: 1, failed: 0 }),
      results: [failResult({ actual: 'PASS', reason: 'ok' })],
    }),
  );
  assert.equal(decision.action, 'allow');
  assert.equal(decision.enforced, true);
  assert.equal(decision.completion_status, 'verified');
  assert.equal(decision.feedback.display_label, '已验证（PASS）');
});

test('enforce FAILED returns executable missing-condition feedback and blocks', () => {
  const decision = decide(request());
  assert.equal(decision.action, 'deny_continue');
  assert.equal(decision.completion_status, 'needs_review');
  assert.equal(decision.remediation_round, 1);
  assert.equal(decision.feedback.missing_conditions.length, 1);
  assert.deepEqual(decision.feedback.missing_conditions[0], {
    check_id: 'check-x',
    criterion_id: 'criterion-x',
    expected: 'PASS',
    actual: 'FAIL',
    execution_status: 'COMPLETED',
    reason: 'FAIL: assertion failed',
    evidence_refs: ['ev-1'],
  });
  assert.match(decision.feedback.next_action, /不会重放/);
  assert.match(decision.feedback.display_label, /第 1\/2 轮/);
  assert.ok(decision.reasons.some((reason) => reason.code === 'REMEDIATE_IN_CONTEXT'));
});

test('enforce UNKNOWN requests review instead of automatic repair', () => {
  const decision = decide(
    request({
      verdict: 'UNKNOWN',
      coverage: coverage({ failed: 0, unknown: 1 }),
      results: [failResult({ actual: 'UNKNOWN', execution_status: 'NOT_RUN', reason: 'STALE_EVIDENCE: stale' })],
    }),
  );
  assert.equal(decision.action, 'request_review');
  assert.equal(decision.completion_status, 'needs_review');
  assert.ok(decision.reasons.some((reason) => reason.code === 'UNKNOWN_REQUIRES_REVIEW'));
});

test('repeated failure signature does not consume another repair round', () => {
  const first = decide(request());
  const repeated = decide(
    request({
      usage: {
        remediation_rounds: 1,
        failure_signature: first.failure_signature,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: 0,
      },
    }),
  );
  assert.equal(repeated.action, 'request_review');
  assert.equal(repeated.remediation_round, 1);
  assert.ok(repeated.reasons.some((reason) => reason.code === 'REPEATED_FAILURE_SIGNATURE'));
});

test('a different failure consumes round 2 and then requests review', () => {
  const roundTwo = decide(
    request({
      results: [failResult({ reason: 'FAIL: a different failure' })],
      usage: {
        remediation_rounds: 1,
        failure_signature: `sha256:${'b'.repeat(64)}`,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: 0,
      },
    }),
  );
  assert.equal(roundTwo.action, 'deny_continue');
  assert.equal(roundTwo.remediation_round, 2);

  const exhausted = decide(
    request({
      results: [failResult({ reason: 'FAIL: a third failure' })],
      usage: {
        remediation_rounds: 2,
        failure_signature: `sha256:${'c'.repeat(64)}`,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: 0,
      },
    }),
  );
  assert.equal(exhausted.action, 'request_review');
  assert.equal(exhausted.remediation_round, 2);
  assert.ok(exhausted.reasons.some((reason) => reason.code === 'REMEDIATION_ROUNDS_EXHAUSTED'));
});

test('time and token budgets are hard limits', () => {
  const time = decide(
    request({
      results: [failResult({ reason: 'FAIL: time budget' })],
      usage: {
        remediation_rounds: 0,
        failure_signature: null,
        repeated_signature_count: 0,
        elapsed_ms: DEFAULT_REMEDIATION_BUDGET.max_elapsed_ms,
        tokens: 0,
      },
    }),
  );
  assert.equal(time.action, 'request_review');
  assert.ok(time.reasons.some((reason) => reason.code === 'REMEDIATION_TIME_EXHAUSTED'));

  const tokens = decide(
    request({
      results: [failResult({ reason: 'FAIL: token budget' })],
      usage: {
        remediation_rounds: 0,
        failure_signature: null,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: DEFAULT_REMEDIATION_BUDGET.max_tokens,
      },
    }),
  );
  assert.equal(tokens.action, 'request_review');
  assert.ok(tokens.reasons.some((reason) => reason.code === 'REMEDIATION_TOKENS_EXHAUSTED'));
});

test('non-qualified packs fall back to audit and cannot be enforced', () => {
  const decision = decide(
    request({ pack_qualified: false, qualification_recommended_use: null }),
  );
  assert.equal(decision.mode, 'audit');
  assert.equal(decision.enforced, false);
  assert.equal(decision.action, 'allow');
  assert.equal(decision.completion_status, 'failed_unverified');
  assert.ok(decision.reasons.some((reason) => reason.code === 'PACK_NOT_ENFORCE_ELIGIBLE'));
});

test('hosts without block/resume degrade to explicit unverified allow', () => {
  for (const host of [
    { host: 'cli' as const, hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
    { host: 'claude-code' as const, hook_enabled: true, can_block_stop: false, can_resume_same_context: true },
    { host: 'claude-code' as const, hook_enabled: true, can_block_stop: true, can_resume_same_context: false },
  ]) {
    const decision = decide(request({ host }));
    assert.equal(decision.action, 'allow');
    assert.equal(decision.enforced, false);
    assert.equal(decision.completion_status, 'unverified');
    assert.match(decision.feedback.display_label, /未强制\/未验证/);
  }
});

test('an inconsistent PASS is demoted to UNKNOWN and never verified', () => {
  const decision = decide(
    request({
      verdict: 'PASS',
      coverage: coverage({ passed: 1, failed: 0, uncovered_criteria: ['criterion-z'] }),
      results: [failResult({ actual: 'PASS', reason: 'ok' })],
    }),
  );
  assert.equal(decision.verdict, 'UNKNOWN');
  assert.equal(decision.action, 'request_review');
  assert.ok(decision.reasons.some((reason) => reason.code === 'INCONSISTENT_VERDICT'));
});

test('gate failure is fail-open but never PASS', () => {
  const safe = decideSafe(request({ budget: { ...DEFAULT_REMEDIATION_BUDGET, max_rounds: -1 } }));
  assert.ok(safe.error);
  assert.equal(safe.decision.action, 'allow');
  assert.equal(safe.decision.verdict, 'UNKNOWN');
  assert.equal(safe.decision.enforced, false);
  assert.equal(safe.decision.completion_status, 'unverified');
  assert.ok(safe.decision.reasons.some((reason) => reason.code === 'GATE_INTERNAL_ERROR'));
});

test('idempotency key binds task, pack, request and workspace fingerprint', () => {
  const base = request();
  const key = gateIdempotencyKey(base);
  assert.equal(gateIdempotencyKey(request()), key);
  assert.notEqual(gateIdempotencyKey(request({ workspace_fingerprint: 'whf-1:bbb' })), key);
  assert.notEqual(gateIdempotencyKey(request({ completion_request_id: 'crq-2' })), key);
  assert.notEqual(gateIdempotencyKey(request({ goal_revision: 2 })), key);
  assert.notEqual(gateIdempotencyKey(request({ requested_mode: 'audit' })), key);
  assert.notEqual(
    gateIdempotencyKey(
      request({
        host: { host: 'claude-code', hook_enabled: true, can_block_stop: false, can_resume_same_context: true },
      }),
    ),
    key,
  );
});

test('failure signature is stable for the same conditions and scope', () => {
  const first = computeFailureSignature([failResult()], 'sha256:scope');
  const second = computeFailureSignature([failResult()], 'sha256:scope');
  const evidenceChanged = computeFailureSignature([failResult({ evidence_refs: ['ev-2'] })], 'sha256:scope');
  const scopeChanged = computeFailureSignature([failResult()], 'sha256:scope-2');
  assert.equal(first, second);
  assert.equal(evidenceChanged, first);
  assert.notEqual(scopeChanged, first);
});