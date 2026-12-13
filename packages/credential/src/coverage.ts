import {
  sha256,
  type CheckResultRecord,
  type ContextRequirement,
  type CoverageDescriptor,
  type CoverageVerifiedItem,
  type Evidence,
  type VerificationPack,
  type Verdict,
} from '@assay/core';

export interface CoverageInput {
  pack: VerificationPack;
  verdict: Verdict;
  results: CheckResultRecord[];
  evidence: Evidence[];
  resultEvidence: Array<{ check_id: string; evidence_id: string; role: string }>;
  claims: Array<{ statement: string }>;
}

export interface CoverageBuildResult {
  coverage: CoverageDescriptor;
  context_requirements: ContextRequirement[];
  required_check_ids: string[];
  verified_check_ids: string[];
}

function reliableEvidence(evidence: Evidence): boolean {
  return (
    evidence.independently_observed &&
    !evidence.self_reported &&
    evidence.provenance !== 'SELF_REPORTED' &&
    evidence.collection_error === null
  );
}

export function buildContextRequirements(
  pack: VerificationPack,
  verdict: Verdict,
): ContextRequirement[] {
  const requirements: ContextRequirement[] = [];
  if (verdict.evidence_scope.workspace_fingerprint) {
    requirements.push({
      dimension: 'workspace-fingerprint',
      workspace_fingerprint: verdict.evidence_scope.workspace_fingerprint,
      required: true,
    });
  }
  if (verdict.evidence_scope.fingerprint_scope_digest) {
    requirements.push({
      dimension: 'fingerprint-scope',
      value: verdict.evidence_scope.fingerprint_scope_digest,
      required: true,
    });
  }
  if (pack.providers.test && Object.keys(pack.providers.test.profiles ?? {}).length > 0) {
    requirements.push({
      dimension: 'test-profile',
      profile_digest: sha256(pack.providers.test),
      required: true,
    });
  }
  if (pack.digest) {
    requirements.push({
      dimension: 'pack',
      value: pack.digest,
      required: true,
    });
  }
  return requirements;
}

/**
 * Derive the coverage descriptor from stored results and evidence.
 *
 * `verified` requires an independent observation. Self-reported claims are
 * listed separately and can never promote a check into `verified`.
 */
export function buildCoverage(input: CoverageInput): CoverageBuildResult {
  const { pack, verdict } = input;
  const results = new Map(input.results.map((record) => [record.check_id, record]));
  const evidence = new Map(input.evidence.map((item) => [item.evidence_id, item]));
  const links = new Map<string, string[]>();
  for (const link of input.resultEvidence) {
    const list = links.get(link.check_id) ?? [];
    list.push(link.evidence_id);
    links.set(link.check_id, list);
  }

  const checksById = new Map(pack.checks.map((check) => [check.id, check]));
  const criterionByCheck = new Map<string, string>();
  for (const criterion of [...pack.criteria, ...pack.invariants]) {
    for (const checkId of criterion.check_ids) criterionByCheck.set(checkId, criterion.id);
  }

  const verified: CoverageVerifiedItem[] = [];
  const verifiedChecks = new Set<string>();
  const unverified = new Set<string>();
  const selfReported = new Set<string>();

  for (const claim of input.claims) {
    selfReported.add(claim.statement);
  }

  for (const check of pack.checks) {
    const criterionId = criterionByCheck.get(check.id) ?? `unreferenced:${check.id}`;
    const record = results.get(check.id);
    const linkedIds = links.get(check.id) ?? [];
    const linkedEvidence = linkedIds
      .map((id) => evidence.get(id))
      .filter((item): item is Evidence => item !== undefined);
    const independent = linkedEvidence.filter((item) => reliableEvidence(item));
    const hasOnlySelfReported =
      linkedEvidence.length > 0 && linkedEvidence.every((item) => item.self_reported || item.provenance === 'SELF_REPORTED');

    if (!record) {
      unverified.add(`dimension=${criterionId}: check ${check.id} has no stored result`);
    } else if (record.result !== 'PASS' || record.execution_status !== 'COMPLETED') {
      unverified.add(
        `dimension=${criterionId}: check ${check.id} is ${record.result}/${record.execution_status}`,
      );
    } else if (independent.length === 0) {
      if (hasOnlySelfReported) {
        selfReported.add(`check ${check.id}: only self-reported evidence`);
      }
      unverified.add(`dimension=${criterionId}: check ${check.id} lacks independent evidence`);
    } else {
      verified.push({ criterion: criterionId, check: check.id, provider: check.provider });
      verifiedChecks.add(check.id);
    }

    if (!check.required && record?.result === 'UNKNOWN') {
      unverified.add(`dimension=${criterionId}: optional check ${check.id} is UNKNOWN`);
    }
  }

  for (const item of pack.unverifiable ?? []) {
    unverified.add(`dimension=${item.id}: ${item.description} (${item.reason})`);
  }

  for (const criterionId of verdict.coverage.uncovered_criteria) {
    unverified.add(`dimension=${criterionId}: required criterion uncovered`);
  }

  for (const gap of verdict.evidence_scope.fingerprint_coverage_gaps) {
    unverified.add(`dimension=workspace-coverage: ${gap}`);
  }

  if (verdict.evidence_scope.freshness !== 'FRESH') {
    unverified.add(`dimension=freshness: ${verdict.evidence_scope.freshness}`);
  }
  if (verdict.evidence_scope.includes_self_reported) {
    unverified.add('dimension=self-reported: run contains self-reported evidence');
  }

  const excluded = pack.scope.exclude.map((pattern) => `dimension=scope-exclude: ${pattern}`);

  const required_check_ids = pack.checks.filter((check) => check.required).map((check) => check.id);
  const verifiedSorted = verified.sort((left, right) =>
    left.criterion === right.criterion
      ? left.check.localeCompare(right.check)
      : left.criterion.localeCompare(right.criterion),
  );

  return {
    coverage: {
      verified: verifiedSorted,
      self_reported: [...selfReported].sort(),
      unverified: [...unverified].sort(),
      excluded: excluded.sort(),
    },
    context_requirements: buildContextRequirements(pack, verdict),
    required_check_ids,
    verified_check_ids: required_check_ids.filter((id) => verifiedChecks.has(id)),
  };
}
