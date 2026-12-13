import { canonicalJson, computePackDigest, type Check, type Criterion, type VerdictState, type VerificationPack } from '@assay/core';

export type PackDiffSeverity = 'breaking' | 'coverage_narrowed' | 'rerun_samples' | 'info';

export interface PackDiffChange {
  kind: string;
  target: string;
  field: string | null;
  before: unknown;
  after: unknown;
  severity: PackDiffSeverity;
  message: string;
}

export interface HistoricalRunSummary {
  run_id: string;
  verdict: VerdictState;
}

export interface PackImpactAssessment {
  available: boolean;
  historical_runs: number;
  verdicts: Record<VerdictState, number>;
  affected_pass_runs: string[];
  note: string;
}

export interface PackDiffReport {
  spec_version: '0.1';
  a: { pack_id: string; revision: number; digest: string | null; status: string };
  b: { pack_id: string; revision: number; digest: string | null; status: string };
  changes: PackDiffChange[];
  breaking: boolean;
  coverage_narrowed: boolean;
  rerun_samples_required: boolean;
  impact: PackImpactAssessment;
  generated_at: string;
}

type ChangeInput = Omit<PackDiffChange, 'message'> & { message?: string };

function change(input: ChangeInput): PackDiffChange {
  const fieldText = input.field ? `.${input.field}` : '';
  return {
    ...input,
    message: input.message ?? `${input.target}${fieldText} ${input.kind.replaceAll('_', ' ')}`,
  };
}

function byId<T extends { id: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

function setDelta(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: sorted(after.filter((item) => !beforeSet.has(item))),
    removed: sorted(before.filter((item) => !afterSet.has(item))),
  };
}

function criterionRuleChanged(before: Criterion, after: Criterion): PackDiffChange[] {
  const changes: PackDiffChange[] = [];
  if (before.required !== after.required) {
    changes.push(
      change({
        kind: after.required ? 'criterion_required' : 'criterion_optional',
        target: `criterion:${after.id}`,
        field: 'required',
        before: before.required,
        after: after.required,
        severity: after.required ? 'breaking' : 'coverage_narrowed',
        message: after.required
          ? `criterion ${after.id} became required; historical PASS may become FAILED or UNKNOWN`
          : `criterion ${after.id} became optional; verification coverage is narrower`,
      }),
    );
  }
  const delta = setDelta(before.check_ids, after.check_ids);
  if (delta.added.length > 0) {
    changes.push(
      change({
        kind: 'criterion_checks_added',
        target: `criterion:${after.id}`,
        field: 'check_ids',
        before: before.check_ids,
        after: after.check_ids,
        severity: after.required ? 'breaking' : 'info',
      }),
    );
  }
  if (delta.removed.length > 0) {
    changes.push(
      change({
        kind: 'criterion_checks_removed',
        target: `criterion:${after.id}`,
        field: 'check_ids',
        before: before.check_ids,
        after: after.check_ids,
        severity: 'coverage_narrowed',
      }),
    );
  }
  if (before.description !== after.description) {
    changes.push(
      change({
        kind: 'criterion_description',
        target: `criterion:${after.id}`,
        field: 'description',
        before: before.description,
        after: after.description,
        severity: 'info',
      }),
    );
  }
  return changes;
}

function checkChanged(before: Check, after: Check): PackDiffChange[] {
  const changes: PackDiffChange[] = [];
  const target = `check:${after.id}`;
  if (before.expected_result !== after.expected_result) {
    changes.push(
      change({
        kind: 'check_expected_result',
        target,
        field: 'expected_result',
        before: before.expected_result,
        after: after.expected_result,
        severity: 'breaking',
        message: `check ${after.id} expectation changed; historical verdict semantics are not comparable`,
      }),
    );
  }
  if (before.required !== after.required) {
    changes.push(
      change({
        kind: after.required ? 'check_required' : 'check_optional',
        target,
        field: 'required',
        before: before.required,
        after: after.required,
        severity: after.required ? 'breaking' : 'coverage_narrowed',
      }),
    );
  }
  if (before.provider !== after.provider) {
    changes.push(
      change({
        kind: 'check_provider',
        target,
        field: 'provider',
        before: before.provider,
        after: after.provider,
        severity: 'rerun_samples',
      }),
    );
  }
  if (!jsonEqual(before.params, after.params)) {
    changes.push(
      change({
        kind: 'check_params',
        target,
        field: 'params',
        before: before.params,
        after: after.params,
        severity: 'rerun_samples',
      }),
    );
  }
  if (before.timeout_seconds !== after.timeout_seconds) {
    changes.push(
      change({
        kind: 'check_timeout',
        target,
        field: 'timeout_seconds',
        before: before.timeout_seconds,
        after: after.timeout_seconds,
        severity: after.timeout_seconds < before.timeout_seconds ? 'rerun_samples' : 'info',
      }),
    );
  }
  if (before.side_effect !== after.side_effect) {
    changes.push(
      change({
        kind: 'check_side_effect',
        target,
        field: 'side_effect',
        before: before.side_effect,
        after: after.side_effect,
        severity: 'rerun_samples',
      }),
    );
  }
  return changes;
}

function comparePatterns(
  label: string,
  before: string[],
  after: string[],
  mode: 'include' | 'exclude' = 'include',
): PackDiffChange[] {
  const delta = setDelta(before, after);
  const changes: PackDiffChange[] = [];
  // Include patterns widen coverage when added; exclude patterns narrow it.
  const addedNarrows = mode === 'exclude';
  if (delta.removed.length > 0) {
    changes.push(
      change({
        kind: addedNarrows ? `${label}_widened` : `${label}_narrowed`,
        target: label,
        field: null,
        before: sorted(before),
        after: sorted(after),
        severity: addedNarrows ? 'rerun_samples' : 'coverage_narrowed',
        message: addedNarrows
          ? `${label} removed ${delta.removed.join(', ')}; coverage is wider and related samples must be rerun`
          : `${label} removed ${delta.removed.join(', ')}; coverage is narrower`,
      }),
    );
  }
  if (delta.added.length > 0) {
    changes.push(
      change({
        kind: addedNarrows ? `${label}_narrowed` : `${label}_widened`,
        target: label,
        field: null,
        before: sorted(before),
        after: sorted(after),
        severity: addedNarrows ? 'coverage_narrowed' : 'rerun_samples',
        message: addedNarrows
          ? `${label} added ${delta.added.join(', ')}; coverage is narrower`
          : `${label} added ${delta.added.join(', ')}; coverage is wider and related samples must be rerun`,
      }),
    );
  }
  return changes;
}

export interface DiffPacksOptions {
  historicalRuns?: HistoricalRunSummary[];
  now?: () => string;
}

export function diffPacks(
  before: VerificationPack,
  after: VerificationPack,
  options: DiffPacksOptions = {},
): PackDiffReport {
  const changes: PackDiffChange[] = [];
  const digestChanged =
    (before.digest ?? computePackDigest(before)) !== (after.digest ?? computePackDigest(after));
  if (before.pack_id !== after.pack_id) {
    changes.push(
      change({
        kind: 'pack_identity',
        target: 'pack_id',
        field: 'pack_id',
        before: before.pack_id,
        after: after.pack_id,
        severity: 'breaking',
        message: 'packs have different identities and cannot be compared as revisions',
      }),
    );
  } else if (before.revision === after.revision && digestChanged) {
    changes.push(
      change({
        kind: 'pack_same_revision',
        target: `${after.pack_id}@${after.revision}`,
        field: 'revision',
        before: before.revision,
        after: after.revision,
        severity: 'breaking',
        message: 'the same revision has different content; frozen Pack immutability was violated',
      }),
    );
  } else if (after.revision < before.revision) {
    changes.push(
      change({
        kind: 'pack_revision_order',
        target: after.pack_id,
        field: 'revision',
        before: before.revision,
        after: after.revision,
        severity: 'breaking',
        message: 'revision B is older than revision A',
      }),
    );
  }
  if (digestChanged) {
    changes.push(
      change({
        kind: 'pack_digest',
        target: after.pack_id,
        field: 'digest',
        before: before.digest,
        after: after.digest,
        severity: 'info',
        message: 'pack content digest differs (expected between revisions)',
      }),
    );
  }

  const beforeChecks = byId(before.checks);
  const afterChecks = byId(after.checks);
  for (const [id, check] of afterChecks) {
    const previous = beforeChecks.get(id);
    if (!previous) {
      changes.push(
        change({
          kind: 'check_added',
          target: `check:${id}`,
          field: null,
          before: null,
          after: check,
          severity: check.required ? 'breaking' : 'info',
          message: check.required
            ? `new required check ${id}; historical PASS may become FAILED or UNKNOWN`
            : `optional check ${id} added`,
        }),
      );
      continue;
    }
    changes.push(...checkChanged(previous, check));
  }
  for (const id of beforeChecks.keys()) {
    if (afterChecks.has(id)) continue;
    const check = beforeChecks.get(id) as Check;
    changes.push(
      change({
        kind: 'check_removed',
        target: `check:${id}`,
        field: null,
        before: check,
        after: null,
        severity: check.required ? 'coverage_narrowed' : 'info',
        message: check.required
          ? `required check ${id} was removed; verification coverage is narrower`
          : `optional check ${id} removed`,
      }),
    );
  }

  for (const base of ['criteria', 'invariants'] as const) {
    const beforeCriteria = byId(before[base]);
    const afterCriteria = byId(after[base]);
    for (const [id, criterion] of afterCriteria) {
      const previous = beforeCriteria.get(id);
      if (!previous) {
        changes.push(
          change({
            kind: `${base === 'criteria' ? 'criterion' : 'invariant'}_added`,
            target: `${base}:${id}`,
            field: null,
            before: null,
            after: criterion,
            severity: criterion.required ? 'breaking' : 'info',
            message: criterion.required
              ? `new required ${base === 'criteria' ? 'criterion' : 'invariant'} ${id}; historical PASS may change`
              : `optional ${id} added`,
          }),
        );
        continue;
      }
      changes.push(...criterionRuleChanged(previous, criterion));
    }
    for (const id of beforeCriteria.keys()) {
      if (afterCriteria.has(id)) continue;
      const criterion = beforeCriteria.get(id) as Criterion;
      changes.push(
        change({
          kind: `${base === 'criteria' ? 'criterion' : 'invariant'}_removed`,
          target: `${base}:${id}`,
          field: null,
          before: criterion,
          after: null,
          severity: criterion.required ? 'coverage_narrowed' : 'info',
        }),
      );
    }
  }

  changes.push(...comparePatterns('scope.include', before.scope.include, after.scope.include, 'include'));
  changes.push(...comparePatterns('scope.exclude', before.scope.exclude, after.scope.exclude, 'exclude'));
  if (before.fingerprint || after.fingerprint) {
    changes.push(
      ...comparePatterns(
        'fingerprint.include',
        before.fingerprint?.include ?? [],
        after.fingerprint?.include ?? [],
        'include',
      ),
      ...comparePatterns(
        'fingerprint.exclude',
        before.fingerprint?.exclude ?? [],
        after.fingerprint?.exclude ?? [],
        'exclude',
      ),
    );
  }
  if (!jsonEqual(before.providers, after.providers)) {
    changes.push(
      change({
        kind: 'providers_changed',
        target: 'providers',
        field: null,
        before: before.providers,
        after: after.providers,
        severity: 'rerun_samples',
        message: 'provider configuration changed; related samples must be rerun',
      }),
    );
  }
  if (!jsonEqual(before.unverifiable ?? [], after.unverifiable ?? [])) {
    changes.push(
      change({
        kind: 'unverifiable_changed',
        target: 'unverifiable',
        field: null,
        before: before.unverifiable ?? [],
        after: after.unverifiable ?? [],
        severity: 'info',
        message: 'explicitly unverifiable requirements changed; report must be updated',
      }),
    );
  }
  if (!jsonEqual(before.policy, after.policy)) {
    changes.push(
      change({
        kind: 'policy_changed',
        target: 'policy',
        field: null,
        before: before.policy,
        after: after.policy,
        severity: 'info',
        message: 'execution policy changed; verdict semantics are unchanged',
      }),
    );
  }
  if (before.status !== after.status || before.qualification?.report_digest !== after.qualification?.report_digest) {
    changes.push(
      change({
        kind: 'qualification_changed',
        target: after.pack_id,
        field: 'status',
        before: before.status,
        after: after.status,
        severity: 'info',
      }),
    );
  }

  const historical = options.historicalRuns ?? [];
  const verdicts: Record<VerdictState, number> = { PASS: 0, FAILED: 0, UNKNOWN: 0 };
  for (const run of historical) verdicts[run.verdict] += 1;
  const breaking = changes.some((item) => item.severity === 'breaking');
  const coverageNarrowed = changes.some((item) => item.severity === 'coverage_narrowed');
  const rerun = changes.some((item) => item.severity === 'rerun_samples' || item.severity === 'breaking');
  const impact: PackImpactAssessment = options.historicalRuns
    ? {
        available: true,
        historical_runs: historical.length,
        verdicts,
        affected_pass_runs: breaking
          ? historical.filter((run) => run.verdict === 'PASS').map((run) => run.run_id)
          : [],
        note: breaking
          ? 'historical PASS runs may change under the new revision; re-verify explicitly, never auto-rejudge'
          : coverageNarrowed
            ? 'coverage is narrower; historical PASS is not evidence for the removed conditions'
            : 'no verdict-affecting change detected; rerun is still required for changed providers',
      }
    : {
        available: false,
        historical_runs: 0,
        verdicts,
        affected_pass_runs: [],
        note: 'historical runs were not supplied; impact assessment unavailable',
      };

  return {
    spec_version: '0.1',
    a: { pack_id: before.pack_id, revision: before.revision, digest: before.digest, status: before.status },
    b: { pack_id: after.pack_id, revision: after.revision, digest: after.digest, status: after.status },
    changes,
    breaking,
    coverage_narrowed: coverageNarrowed,
    rerun_samples_required: rerun,
    impact,
    generated_at: (options.now ?? (() => new Date().toISOString()))(),
  };
}