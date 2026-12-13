import { newId } from '@assay/core';

export type ShadowVerdict = 'PASS' | 'FAILED' | 'UNKNOWN';
export type ShadowReview = 'correct' | 'incorrect' | 'unknown' | 'pending';

export interface ShadowCheck {
  check_id: string;
  result: string;
  execution_status: string;
  reason: string;
}

export interface ShadowEntry {
  id: string;
  recorded_at: string;
  repo_id: string;
  task_id: string;
  pack_id: string;
  pack_digest: string;
  run_id: string;
  verdict: ShadowVerdict;
  gate_action: 'would_pass' | 'would_block';
  checks: ShadowCheck[];
  review: {
    result: ShadowReview;
    reviewer: string | null;
    reviewed_at: string | null;
    notes: string | null;
  };
}

export interface ShadowSummary {
  generated_at: string;
  total_entries: number;
  unique_requests: number;
  distinct_repos: number;
  distinct_tasks: number;
  verdicts: Record<ShadowVerdict, number>;
  reviews: Record<ShadowReview, number>;
  reviewed: {
    correct: number;
    incorrect: number;
    unknown: number;
    pending: number;
  };
  correct_samples: {
    total: number;
    pass: number;
    failed: number;
    unknown: number;
    false_reject_ratio: number;
    unknown_ratio: number;
  };
  incorrect_samples: {
    total: number;
    pass: number;
    failed: number;
    unknown: number;
    false_accept_ratio: number;
  };
  unknown_reasons: Array<{ reason: string; count: number }>;
  sufficient_for_ratio: boolean;
  targets: {
    correct_failed_max_ratio: number;
    correct_unknown_max_ratio: number;
    within_targets: boolean | null;
  };
  notes: string[];
}

export function newShadowEntry(input: {
  repo_id: string;
  task_id: string;
  pack_id: string;
  pack_digest: string;
  run_id: string;
  verdict: ShadowVerdict;
  checks: ShadowCheck[];
  now?: string;
}): ShadowEntry {
  return {
    id: newId('sh'),
    recorded_at: input.now ?? new Date().toISOString(),
    repo_id: input.repo_id,
    task_id: input.task_id,
    pack_id: input.pack_id,
    pack_digest: input.pack_digest,
    run_id: input.run_id,
    verdict: input.verdict,
    gate_action: input.verdict === 'PASS' ? 'would_pass' : 'would_block',
    checks: input.checks,
    review: { result: 'pending', reviewer: null, reviewed_at: null, notes: null },
  };
}

function latestUnique(entries: ShadowEntry[]): ShadowEntry[] {
  const latest = new Map<string, ShadowEntry>();
  for (const entry of entries) {
    const key = `${entry.repo_id}\u0000${entry.task_id}`;
    const current = latest.get(key);
    if (!current || entry.recorded_at >= current.recorded_at) latest.set(key, entry);
  }
  return [...latest.values()];
}

export function summarizeShadow(entries: ShadowEntry[], now = new Date().toISOString()): ShadowSummary {
  const unique = latestUnique(entries);
  const verdicts: Record<ShadowVerdict, number> = { PASS: 0, FAILED: 0, UNKNOWN: 0 };
  const reviews: Record<ShadowReview, number> = { correct: 0, incorrect: 0, unknown: 0, pending: 0 };
  const reasons = new Map<string, number>();

  const correct = unique.filter((entry) => entry.review.result === 'correct');
  const incorrect = unique.filter((entry) => entry.review.result === 'incorrect');
  for (const entry of unique) {
    verdicts[entry.verdict] += 1;
    reviews[entry.review.result] += 1;
    if (entry.verdict === 'UNKNOWN' || entry.review.result === 'unknown') {
      for (const check of entry.checks) {
        if (check.result === 'UNKNOWN' || check.result === 'FAIL') {
          const reason = `${check.check_id}: ${check.reason}`.slice(0, 240);
          reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        }
      }
    }
  }

  const correctFailed = correct.filter((entry) => entry.verdict === 'FAILED').length;
  const correctUnknown = correct.filter((entry) => entry.verdict === 'UNKNOWN').length;
  const incorrectPass = incorrect.filter((entry) => entry.verdict === 'PASS').length;
  const falseRejectRatio = correct.length === 0 ? 0 : correctFailed / correct.length;
  const unknownRatio = correct.length === 0 ? 0 : correctUnknown / correct.length;
  const falseAcceptRatio = incorrect.length === 0 ? 0 : incorrectPass / incorrect.length;
  const repos = new Set(unique.map((entry) => entry.repo_id));
  const tasks = new Set(unique.map((entry) => `${entry.repo_id}\u0000${entry.task_id}`));
  const sufficient = repos.size >= 3 && correct.length >= 20 && unique.length >= 30;
  const withinTargets = sufficient
    ? falseRejectRatio <= 0.05 && unknownRatio <= 0.2
    : null;

  const notes: string[] = [];
  if (!sufficient) {
    notes.push(
      `insufficient data for ratio acceptance: repos=${repos.size}/3, reviewed_correct=${correct.length}/20, unique_requests=${unique.length}/30`,
    );
  }
  if (reviews.pending > 0) notes.push(`${reviews.pending} request(s) still need human review`);

  return {
    generated_at: now,
    total_entries: entries.length,
    unique_requests: unique.length,
    distinct_repos: repos.size,
    distinct_tasks: tasks.size,
    verdicts,
    reviews,
    reviewed: {
      correct: correct.length,
      incorrect: incorrect.length,
      unknown: reviews.unknown,
      pending: reviews.pending,
    },
    correct_samples: {
      total: correct.length,
      pass: correct.filter((entry) => entry.verdict === 'PASS').length,
      failed: correctFailed,
      unknown: correctUnknown,
      false_reject_ratio: falseRejectRatio,
      unknown_ratio: unknownRatio,
    },
    incorrect_samples: {
      total: incorrect.length,
      pass: incorrectPass,
      failed: incorrect.filter((entry) => entry.verdict === 'FAILED').length,
      unknown: incorrect.filter((entry) => entry.verdict === 'UNKNOWN').length,
      false_accept_ratio: falseAcceptRatio,
    },
    unknown_reasons: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((left, right) => right.count - left.count)
      .slice(0, 50),
    sufficient_for_ratio: sufficient,
    targets: {
      correct_failed_max_ratio: 0.05,
      correct_unknown_max_ratio: 0.2,
      within_targets: withinTargets,
    },
    notes,
  };
}