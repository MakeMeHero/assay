import type {
  Check,
  CheckResultRecord,
  Criterion,
  Evidence,
  FingerprintRecord,
  VerificationPack,
  Verdict,
  VerdictCoverage,
  VerdictState,
  WorkspaceFingerprint,
} from '@assay/core';

export interface CheckOutcome {
  record: CheckResultRecord;
  check: Check;
  evidence: Evidence[];
  fingerprints: FingerprintRecord[];
}

export interface AggregationInput {
  pack: VerificationPack;
  runId: string;
  outcomes: CheckOutcome[];
  now: string;
  fingerprint: WorkspaceFingerprint | null;
  fingerprintEvaluated: boolean;
  fingerprintError: string | null;
  stale: boolean;
}

type CriterionState = 'PASS' | 'FAIL' | 'UNKNOWN';

function evaluateCriterion(
  criterion: Criterion,
  checksById: Map<string, Check>,
  records: Map<string, CheckResultRecord>,
): CriterionState {
  const requiredChecks = criterion.check_ids
    .map((id) => checksById.get(id))
    .filter((check): check is Check => Boolean(check?.required));

  if (criterion.required && requiredChecks.length === 0) return 'UNKNOWN';
  if (requiredChecks.length === 0) return 'PASS';

  let state: CriterionState = 'PASS';
  for (const check of requiredChecks) {
    const record = records.get(check.id);
    if (!record) return 'UNKNOWN';
    if (record.execution_status !== 'COMPLETED' || record.result === 'UNKNOWN') {
      if (state === 'PASS') state = 'UNKNOWN';
      continue;
    }
    if (record.result !== check.expected_result) return 'FAIL';
  }
  return state;
}

export function aggregate(input: AggregationInput): Verdict {
  const { pack, runId, outcomes, now } = input;
  const checksById = new Map(pack.checks.map((check) => [check.id, check]));
  const records = new Map(outcomes.map((outcome) => [outcome.check.id, outcome.record]));
  const allEvidence = outcomes.flatMap((outcome) => outcome.evidence);

  const criterionStates: Array<{ criterion: Criterion; state: CriterionState }> = [];
  for (const criterion of [...pack.criteria, ...pack.invariants]) {
    criterionStates.push({
      criterion,
      state: evaluateCriterion(criterion, checksById, records),
    });
  }

  const referencedChecks = new Set(
    [...pack.criteria, ...pack.invariants].flatMap((criterion) => criterion.check_ids),
  );
  const orphanRequired: Array<{ criterion: Criterion; state: CriterionState }> = pack.checks
    .filter((check) => check.required && !referencedChecks.has(check.id))
    .map((check) => {
      const record = records.get(check.id);
      let state: CriterionState = 'UNKNOWN';
      if (record?.execution_status === 'COMPLETED' && record.result !== 'UNKNOWN') {
        state = record.result === check.expected_result ? 'PASS' : 'FAIL';
      }
      return {
        criterion: {
          id: `orphan:${check.id}`,
          description: 'required check not referenced by a criterion',
          required: true,
          check_ids: [check.id],
        },
        state,
      };
    });

  const requiredCriterionStates = [
    ...criterionStates.filter((item) => item.criterion.required),
    ...orphanRequired,
  ];
  let verdict: VerdictState;
  if (requiredCriterionStates.some((item) => item.state === 'FAIL')) {
    verdict = 'FAILED';
  } else if (
    requiredCriterionStates.length > 0 &&
    requiredCriterionStates.every((item) => item.state === 'PASS')
  ) {
    verdict = 'PASS';
  } else {
    verdict = 'UNKNOWN';
  }

  const requiredChecks = pack.checks.filter((check) => check.required);
  const optionalChecks = pack.checks.filter((check) => !check.required);
  const count = (result: string): number =>
    outcomes.filter((outcome) => outcome.record.result === result).length;

  const coverage: VerdictCoverage = {
    total_checks: pack.checks.length,
    required_checks: requiredChecks.length,
    optional_checks: optionalChecks.length,
    passed: count('PASS'),
    failed: count('FAIL'),
    unknown: count('UNKNOWN'),
    uncovered_criteria: criterionStates
      .filter((item) => item.criterion.required && item.state === 'UNKNOWN')
      .map((item) => item.criterion.id),
    optional_unknown_checks: outcomes
      .filter((outcome) => !outcome.check.required && outcome.record.result === 'UNKNOWN')
      .map((outcome) => outcome.check.id),
  };

  const observedTimes = allEvidence
    .map((evidence) => evidence.observed_at)
    .filter((value) => value.length > 0)
    .sort();
  const providers = [...new Set(allEvidence.map((evidence) => evidence.provider))].sort();

  const freshness: Verdict['evidence_scope']['freshness'] = input.fingerprintEvaluated
    ? input.stale
      ? 'STALE'
      : input.fingerprintError
        ? 'NOT_EVALUATED'
        : 'FRESH'
    : pack.spec_version === '0.1.0'
      ? 'P0_NOT_EVALUATED'
      : 'NOT_EVALUATED';

  return {
    spec_version: pack.spec_version,
    run_id: runId,
    task_id: pack.task_id,
    goal_revision: pack.goal_revision,
    pack_id: pack.pack_id,
    pack_revision: pack.revision,
    pack_digest: pack.digest as string,
    verdict,
    coverage,
    evidence_scope: {
      run_id: runId,
      evidence_ids: allEvidence.map((evidence) => evidence.evidence_id),
      providers,
      observed_at_start: observedTimes[0] ?? null,
      observed_at_end: observedTimes.at(-1) ?? null,
      includes_self_reported: allEvidence.some((evidence) => evidence.self_reported),
      workspace_fingerprint: input.fingerprint?.fingerprint ?? null,
      fingerprint_version: input.fingerprint?.version ?? null,
      fingerprint_scope_digest: input.fingerprint?.scope_digest ?? null,
      fingerprint_coverage_gaps: input.fingerprint?.coverage_gaps ?? [],
      freshness,
    },
    created_at: now,
  };
}
