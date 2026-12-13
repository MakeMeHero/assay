import type { CompletionRequestRecord, ShadowReviewResult } from '@assay/storage';

export interface GateShadowSummary {
  generated_at: string;
  total_records: number;
  unique_requests: number;
  distinct_repos: number;
  distinct_tasks: number;
  verdicts: Record<'PASS' | 'FAILED' | 'UNKNOWN' | 'NONE', number>;
  actions: Record<'allow' | 'deny_continue' | 'request_review' | 'NONE', number>;
  enforced_requests: number;
  reviews: Record<ShadowReviewResult, number>;
  correct_samples: {
    total: number;
    requests: number;
    pass: number;
    failed: number;
    unknown: number;
    false_reject_ratio: number;
    unknown_ratio: number;
  };
  incorrect_samples: {
    total: number;
    requests: number;
    pass: number;
    failed: number;
    unknown: number;
    false_accept_ratio: number;
  };
  sufficient_for_ratio: boolean;
  targets: {
    correct_failed_max_ratio: number;
    correct_unknown_max_ratio: number;
    within_targets: boolean | null;
  };
  notes: string[];
}

function latestUnique(records: CompletionRequestRecord[]): CompletionRequestRecord[] {
  const latest = new Map<string, CompletionRequestRecord>();
  for (const record of records) {
    const key = `${record.repo_id}\u0000${record.task_id}\u0000${record.completion_request_id}`;
    const current = latest.get(key);
    if (!current || record.created_at >= current.created_at) latest.set(key, record);
  }
  return [...latest.values()];
}

function latestByTask(records: CompletionRequestRecord[]): CompletionRequestRecord[] {
  const latest = new Map<string, CompletionRequestRecord>();
  for (const record of records) {
    const key = `${record.repo_id}\u0000${record.task_id}`;
    const current = latest.get(key);
    if (!current || record.created_at >= current.created_at) latest.set(key, record);
  }
  return [...latest.values()];
}

/**
 * Summarize automatic completion-gate shadow data using the same frozen P1
 * thresholds: >=3 repos, >=30 unique completion requests and >=20
 * human-reviewed-correct tasks before any ratio can be accepted. Ratios are
 * computed per task (latest reviewed request per repo+task), matching the DoD
 * wording "correct tasks" rather than raw request count.
 */
export function summarizeGateShadow(
  records: CompletionRequestRecord[],
  now = new Date().toISOString(),
): GateShadowSummary {
  const unique = latestUnique(records);
  const verdicts: GateShadowSummary['verdicts'] = { PASS: 0, FAILED: 0, UNKNOWN: 0, NONE: 0 };
  const actions: GateShadowSummary['actions'] = { allow: 0, deny_continue: 0, request_review: 0, NONE: 0 };
  const reviews: Record<ShadowReviewResult, number> = { correct: 0, incorrect: 0, unknown: 0, pending: 0 };
  let enforced = 0;
  for (const record of unique) {
    verdicts[record.verdict ?? 'NONE'] += 1;
    actions[record.action ?? 'NONE'] += 1;
    reviews[record.review_result ?? 'pending'] += 1;
    if (record.enforced) enforced += 1;
  }

  const correct = unique.filter((record) => record.review_result === 'correct');
  const incorrect = unique.filter((record) => record.review_result === 'incorrect');
  const latestTasks = latestByTask(unique);
  const correctTasks = latestTasks.filter((record) => record.review_result === 'correct');
  const incorrectTasks = latestTasks.filter((record) => record.review_result === 'incorrect');
  const correctFailed = correctTasks.filter((record) => record.verdict === 'FAILED').length;
  const correctUnknown = correctTasks.filter((record) => record.verdict === 'UNKNOWN').length;
  const incorrectPass = incorrectTasks.filter((record) => record.verdict === 'PASS').length;
  const falseRejectRatio = correctTasks.length === 0 ? 0 : correctFailed / correctTasks.length;
  const unknownRatio = correctTasks.length === 0 ? 0 : correctUnknown / correctTasks.length;
  const falseAcceptRatio = incorrectTasks.length === 0 ? 0 : incorrectPass / incorrectTasks.length;
  const repos = new Set(unique.map((record) => record.repo_id));
  const tasks = new Set(unique.map((record) => `${record.repo_id}\u0000${record.task_id}`));
  const sufficient = repos.size >= 3 && correctTasks.length >= 20 && unique.length >= 30;
  const withinTargets = sufficient ? falseRejectRatio <= 0.05 && unknownRatio <= 0.2 : null;

  const notes: string[] = [];
  if (!sufficient) {
    notes.push(
      `insufficient data for ratio acceptance: repos=${repos.size}/3, reviewed_correct_tasks=${correctTasks.length}/20, unique_requests=${unique.length}/30`,
    );
  }
  if (reviews.pending > 0) notes.push(`${reviews.pending} request(s) still need human review`);

  return {
    generated_at: now,
    total_records: records.length,
    unique_requests: unique.length,
    distinct_repos: repos.size,
    distinct_tasks: tasks.size,
    verdicts,
    actions,
    enforced_requests: enforced,
    reviews,
    correct_samples: {
      total: correctTasks.length,
      requests: correct.length,
      pass: correctTasks.filter((record) => record.verdict === 'PASS').length,
      failed: correctFailed,
      unknown: correctUnknown,
      false_reject_ratio: falseRejectRatio,
      unknown_ratio: unknownRatio,
    },
    incorrect_samples: {
      total: incorrectTasks.length,
      requests: incorrect.length,
      pass: incorrectPass,
      failed: incorrectTasks.filter((record) => record.verdict === 'FAILED').length,
      unknown: incorrectTasks.filter((record) => record.verdict === 'UNKNOWN').length,
      false_accept_ratio: falseAcceptRatio,
    },
    sufficient_for_ratio: sufficient,
    targets: {
      correct_failed_max_ratio: 0.05,
      correct_unknown_max_ratio: 0.2,
      within_targets: withinTargets,
    },
    notes,
  };
}