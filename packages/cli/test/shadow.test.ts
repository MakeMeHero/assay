import test from 'node:test';
import assert from 'node:assert/strict';
import { newShadowEntry, summarizeShadow, type ShadowEntry } from '../src/shadow.js';

function entry(overrides: {
  repo: string;
  task: string;
  verdict: 'PASS' | 'FAILED' | 'UNKNOWN';
  review?: 'correct' | 'incorrect' | 'unknown' | 'pending';
  recorded_at?: string;
  checks?: Array<{ check_id: string; result: string; execution_status: string; reason: string }>;
}): ShadowEntry {
  const value = newShadowEntry({
    repo_id: overrides.repo,
    task_id: overrides.task,
    pack_id: 'pack',
    pack_digest: `sha256:${'a'.repeat(64)}`,
    run_id: 'run_1',
    verdict: overrides.verdict,
    checks: overrides.checks ?? [],
    now: overrides.recorded_at,
  });
  value.review.result = overrides.review ?? 'pending';
  return value;
}

test('shadow summary deduplicates retries and computes false reject/accept baselines', () => {
  const entries = [
    entry({ repo: 'repo-a', task: 't1', verdict: 'FAILED', review: 'correct', recorded_at: '2026-01-01T00:00:00Z' }),
    entry({ repo: 'repo-a', task: 't1', verdict: 'PASS', review: 'correct', recorded_at: '2026-01-01T00:01:00Z' }),
    entry({ repo: 'repo-b', task: 't2', verdict: 'PASS', review: 'incorrect', recorded_at: '2026-01-01T00:02:00Z' }),
    entry({
      repo: 'repo-c',
      task: 't3',
      verdict: 'UNKNOWN',
      review: 'unknown',
      recorded_at: '2026-01-01T00:03:00Z',
      checks: [{ check_id: 'check-x', result: 'UNKNOWN', execution_status: 'TIMED_OUT', reason: 'timeout' }],
    }),
  ];
  const summary = summarizeShadow(entries, '2026-01-01T01:00:00Z');
  assert.equal(summary.total_entries, 4);
  assert.equal(summary.unique_requests, 3);
  assert.equal(summary.distinct_repos, 3);
  assert.equal(summary.verdicts.PASS, 2);
  assert.equal(summary.verdicts.FAILED, 0);
  assert.equal(summary.verdicts.UNKNOWN, 1);
  assert.equal(summary.correct_samples.total, 1);
  assert.equal(summary.correct_samples.pass, 1);
  assert.equal(summary.correct_samples.failed, 0);
  assert.equal(summary.incorrect_samples.total, 1);
  assert.equal(summary.incorrect_samples.pass, 1);
  assert.equal(summary.incorrect_samples.false_accept_ratio, 1);
  assert.equal(summary.reviews.unknown, 1);
  assert.equal(summary.sufficient_for_ratio, false);
  assert.equal(summary.targets.within_targets, null);
  assert.match(summary.notes.join(' '), /insufficient data/);
  assert.equal(summary.unknown_reasons[0]?.reason, 'check-x: timeout');
});

test('shadow summary enforces the 3 repo / 30 request / 20 correct bar', () => {
  const entries: ShadowEntry[] = [];
  for (let repo = 0; repo < 3; repo += 1) {
    for (let task = 0; task < 10; task += 1) {
      entries.push(
        entry({
          repo: `repo-${repo}`,
          task: `task-${task}`,
          verdict: task < 7 ? 'PASS' : 'FAILED',
          review: 'correct',
        }),
      );
    }
  }
  const summary = summarizeShadow(entries);
  assert.equal(summary.unique_requests, 30);
  assert.equal(summary.distinct_repos, 3);
  assert.equal(summary.correct_samples.total, 30);
  assert.equal(summary.correct_samples.failed, 9);
  assert.equal(summary.sufficient_for_ratio, true);
  assert.equal(summary.targets.within_targets, false);
  assert.ok(summary.correct_samples.false_reject_ratio > 0.05);
});