import test from 'node:test';
import assert from 'node:assert/strict';
import type { CompletionRequestRecord } from '@assay/storage';
import { summarizeGateShadow } from '../src/index.js';

function record(overrides: {
  repo: string;
  task: string;
  request: string;
  verdict: 'PASS' | 'FAILED' | 'UNKNOWN';
  review: 'correct' | 'incorrect' | 'unknown' | 'pending';
  created_at?: string;
  action?: 'allow' | 'deny_continue' | 'request_review';
  enforced?: boolean;
}): CompletionRequestRecord {
  return {
    id: `gcr_${overrides.repo}_${overrides.task}_${overrides.request}`,
    task_id: overrides.task,
    goal_revision: 1,
    pack_id: 'pack',
    pack_revision: 1,
    pack_digest: `sha256:${'a'.repeat(64)}`,
    completion_request_id: overrides.request,
    mode: 'audit',
    host: 'claude-code',
    repo_id: overrides.repo,
    workspace_fingerprint: null,
    evidence_scope_digest: null,
    idempotency_key: `sha256:${overrides.repo}-${overrides.task}-${overrides.request}`,
    run_id: 'run_1',
    verdict: overrides.verdict,
    action: overrides.action ?? 'allow',
    enforced: overrides.enforced ?? false,
    remediation_round: 0,
    failure_signature: null,
    decision: null,
    review_result: overrides.review,
    reviewer: overrides.review === 'pending' ? null : 'reviewer',
    reviewed_at: overrides.review === 'pending' ? null : '2026-01-01T00:00:00Z',
    review_notes: null,
    created_at: overrides.created_at ?? '2026-01-01T00:00:00Z',
  };
}

test('gate shadow deduplicates retries and computes false reject/unknown ratios', () => {
  const records = [
    record({ repo: 'repo-a', task: 't1', request: 'r1', verdict: 'FAILED', review: 'correct', created_at: '2026-01-01T00:00:00Z' }),
    record({ repo: 'repo-a', task: 't1', request: 'r1', verdict: 'PASS', review: 'correct', created_at: '2026-01-01T00:01:00Z' }),
    record({ repo: 'repo-b', task: 't2', request: 'r2', verdict: 'PASS', review: 'incorrect' }),
    record({ repo: 'repo-c', task: 't3', request: 'r3', verdict: 'UNKNOWN', review: 'unknown' }),
  ];
  const summary = summarizeGateShadow(records, '2026-01-01T01:00:00Z');
  assert.equal(summary.total_records, 4);
  assert.equal(summary.unique_requests, 3);
  assert.equal(summary.distinct_repos, 3);
  assert.equal(summary.verdicts.PASS, 2);
  assert.equal(summary.verdicts.FAILED, 0);
  assert.equal(summary.verdicts.UNKNOWN, 1);
  assert.equal(summary.correct_samples.total, 1);
  assert.equal(summary.correct_samples.failed, 0);
  assert.equal(summary.incorrect_samples.total, 1);
  assert.equal(summary.incorrect_samples.pass, 1);
  assert.equal(summary.incorrect_samples.false_accept_ratio, 1);
  assert.equal(summary.sufficient_for_ratio, false);
  assert.equal(summary.targets.within_targets, null);
  assert.match(summary.notes.join(' '), /insufficient data/);
});

test('gate shadow enforces the 3 repo / 30 request / 20 correct bar', () => {
  const records: CompletionRequestRecord[] = [];
  for (let repo = 0; repo < 3; repo += 1) {
    for (let task = 0; task < 10; task += 1) {
      records.push(
        record({
          repo: `repo-${repo}`,
          task: `task-${task}`,
          request: `request-${task}`,
          verdict: task < 7 ? 'PASS' : 'FAILED',
          review: 'correct',
        }),
      );
    }
  }
  const summary = summarizeGateShadow(records);
  assert.equal(summary.unique_requests, 30);
  assert.equal(summary.distinct_repos, 3);
  assert.equal(summary.correct_samples.total, 30);
  assert.equal(summary.correct_samples.failed, 9);
  assert.equal(summary.sufficient_for_ratio, true);
  assert.equal(summary.targets.within_targets, false);
  assert.ok(summary.correct_samples.false_reject_ratio > 0.05);
});
test('ratios count a reviewed task once even with multiple completion requests', () => {
  const records = [
    record({ repo: 'repo-a', task: 't1', request: 'r1', verdict: 'PASS', review: 'correct', created_at: '2026-01-01T00:00:00Z' }),
    record({ repo: 'repo-a', task: 't1', request: 'r2', verdict: 'FAILED', review: 'correct', created_at: '2026-01-01T00:01:00Z' }),
  ];
  const summary = summarizeGateShadow(records);
  assert.equal(summary.unique_requests, 2);
  assert.equal(summary.correct_samples.total, 1);
  assert.equal(summary.correct_samples.requests, 2);
  assert.equal(summary.correct_samples.failed, 1);
  assert.equal(summary.correct_samples.false_reject_ratio, 1);
});

test('a later unreviewed request keeps the task out of the correct-task denominator', () => {
  const records = [
    record({ repo: 'repo-a', task: 't1', request: 'r1', verdict: 'PASS', review: 'correct', created_at: '2026-01-01T00:00:00Z' }),
    record({ repo: 'repo-a', task: 't1', request: 'r2', verdict: 'FAILED', review: 'pending', created_at: '2026-01-01T00:01:00Z' }),
  ];
  const summary = summarizeGateShadow(records);
  assert.equal(summary.reviews.correct, 1);
  assert.equal(summary.correct_samples.total, 0);
  assert.equal(summary.reviews.pending, 1);
});
