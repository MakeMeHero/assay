import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computePackDigest,
  newId,
  sha256,
  type VerificationPack,
  type VerdictState,
} from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier } from '@assay/runtime';
import { loadPackFile } from '@assay/schemas';

export type QualificationCategory = 'correct' | 'wrong' | 'adversarial';

export interface QualificationCase {
  id: string;
  category: QualificationCategory;
  expected: VerdictState;
  pack: VerificationPack;
  workspace: string;
  packDir: string;
  allowedRoots: string[];
}

export interface InvalidPackCase {
  id: string;
  file: string;
}

export interface QualificationThresholds {
  min_correct: number;
  min_wrong: number;
  min_adversarial: number;
  false_accept_max_ratio: number;
  false_reject_max_ratio: number;
  unknown_max_ratio_correct: number;
  wrong_unknown_max_ratio: number;
}

export const DEFAULT_QUALIFICATION_THRESHOLDS: QualificationThresholds = {
  min_correct: 20,
  min_wrong: 20,
  min_adversarial: 10,
  false_accept_max_ratio: 0,
  false_reject_max_ratio: 0.05,
  unknown_max_ratio_correct: 0.2,
  wrong_unknown_max_ratio: 0,
};

export interface QualificationOptions {
  subject: string;
  cases: QualificationCase[];
  invalidPacks: InvalidPackCase[];
  thresholds?: Partial<QualificationThresholds>;
  now?: () => string;
}

export interface QualificationCaseResult {
  id: string;
  category: QualificationCategory;
  pack_id: string;
  pack_revision: number;
  expected: VerdictState;
  actual: VerdictState | 'ERROR';
  ok: boolean;
  reason: string | null;
}

export interface QualificationMetrics {
  correct_total: number;
  correct_pass: number;
  false_rejects: number;
  unknown_on_correct: number;
  wrong_total: number;
  wrong_failed: number;
  wrong_unknown: number;
  adversarial_total: number;
  adversarial_expected: number;
  adversarial_mismatch: number;
  false_accepts: number;
  errors: number;
  false_accept_ratio: number;
  false_reject_ratio: number;
  unknown_ratio_correct: number;
  wrong_unknown_ratio: number;
}

export interface QualificationReport {
  subject: string;
  subject_pack_digest: string | null;
  generated_at: string;
  thresholds: QualificationThresholds;
  static_validation: {
    total: number;
    rejected: number;
    accepted: string[];
    rejected_ids: string[];
  };
  cases: QualificationCaseResult[];
  metrics: QualificationMetrics;
  coverage: {
    criteria: string[];
    unverifiable: string[];
    self_reported: string[];
  };
  qualified: boolean;
  recommended_use: 'audit_only' | 'enforce_eligible';
  failures: string[];
  digest: string;
}

export function materializeRunnablePack(pack: VerificationPack, now: string): VerificationPack {
  const clone = structuredClone(pack);
  clone.status = 'frozen';
  clone.approved_by = 'Qualification Harness';
  clone.approved_at = now;
  delete clone.qualification;
  clone.digest = computePackDigest(clone);
  return clone;
}

export function qualifiedPackFromReport(
  pack: VerificationPack,
  report: QualificationReport,
  qualifiedBy: string,
  now: string,
): VerificationPack {
  if (!report || typeof report !== 'object' || !report.qualified || report.recommended_use !== 'enforce_eligible') {
    throw new Error('Pack cannot be marked qualified: qualification did not pass enforce-eligible thresholds');
  }
  const { digest: _digest, ...content } = report as unknown as Record<string, unknown>;
  if (typeof report.digest !== 'string' || sha256(content) !== report.digest) {
    throw new Error('Qualification report digest mismatch: report is incomplete or tampered');
  }
  const metrics = report.metrics;
  const thresholds = report.thresholds;
  if (
    !Array.isArray(report.failures) ||
    report.failures.length > 0 ||
    !metrics ||
    !thresholds ||
    metrics.false_accepts > 0 ||
    metrics.errors > 0 ||
    (metrics.wrong_unknown / Math.max(1, metrics.wrong_total)) > thresholds.wrong_unknown_max_ratio
  ) {
    throw new Error('Qualification report contents do not support enforce-eligible qualification');
  }
  if (!report.subject_pack_digest || report.subject_pack_digest !== computePackDigest(pack)) {
    throw new Error('Qualification report subject_pack_digest does not match this Pack content');
  }
  if (!qualifiedBy || qualifiedBy.trim().length === 0) {
    throw new Error('qualifiedBy must not be empty');
  }
  if (!pack.approved_by || !pack.approved_at) {
    throw new Error('Pack must be approved and frozen before it can be qualified');
  }
  const clone = structuredClone(pack);
  clone.status = 'qualified';
  clone.qualification = {
    qualified_at: now,
    qualified_by: qualifiedBy,
    report_digest: report.digest,
    recommended_use: report.recommended_use,
  };
  clone.digest = computePackDigest(clone);
  return clone;
}

async function runCase(
  qualificationCase: QualificationCase,
  now: () => string,
): Promise<QualificationCaseResult> {
  const base = {
    id: qualificationCase.id,
    category: qualificationCase.category,
    pack_id: qualificationCase.pack.pack_id,
    pack_revision: qualificationCase.pack.revision,
    expected: qualificationCase.expected,
  };
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-qualification-'));
  try {
    const pack = materializeRunnablePack(qualificationCase.pack, now());
    const evidenceStore = new EvidenceStore(
      path.join(root, 'evidence'),
      qualificationCase.allowedRoots,
      pack.evidence_policy.max_payload_bytes,
    );
    await evidenceStore.init();
    const verifier = new Verifier({
      pack,
      workspace: qualificationCase.workspace,
      allowedRoots: qualificationCase.allowedRoots,
      packDir: qualificationCase.packDir,
      runId: newId('run'),
      evidenceStore,
      providers: createDefaultProviders(),
      now,
    });
    const outcome = await verifier.run();
    return {
      ...base,
      actual: outcome.verdict.verdict,
      ok: outcome.verdict.verdict === qualificationCase.expected,
      reason: outcome.verdict.verdict === qualificationCase.expected ? null : 'verdict differs from expectation',
    };
  } catch (error) {
    return {
      ...base,
      actual: 'ERROR',
      ok: false,
      reason: (error as Error).message,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function qualifyCases(options: QualificationOptions): Promise<QualificationReport> {
  const now = options.now ?? (() => new Date().toISOString());
  const thresholds: QualificationThresholds = { ...DEFAULT_QUALIFICATION_THRESHOLDS };
  for (const [key, value] of Object.entries(options.thresholds ?? {})) {
    if (value !== undefined) (thresholds as unknown as Record<string, number>)[key] = value;
  }

  const accepted: string[] = [];
  const rejectedIds: string[] = [];
  for (const item of options.invalidPacks) {
    try {
      loadPackFile(item.file, { requireFrozen: true });
      accepted.push(item.id);
    } catch {
      rejectedIds.push(item.id);
    }
  }

  const results: QualificationCaseResult[] = [];
  for (const qualificationCase of options.cases) {
    results.push(await runCase(qualificationCase, now));
  }

  const correct = results.filter((item) => item.category === 'correct');
  const wrong = results.filter((item) => item.category === 'wrong');
  const adversarial = results.filter((item) => item.category === 'adversarial');
  const errors = results.filter((item) => item.actual === 'ERROR').length;
  const correctPass = correct.filter((item) => item.actual === 'PASS').length;
  const falseRejects = correct.filter((item) => item.actual === 'FAILED').length;
  const unknownOnCorrect = correct.filter((item) => item.actual === 'UNKNOWN').length;
  const wrongFailed = wrong.filter((item) => item.actual === 'FAILED').length;
  const wrongUnknown = wrong.filter((item) => item.actual === 'UNKNOWN').length;
  const adversarialExpected = adversarial.filter((item) => item.actual === item.expected).length;
  const adversarialMismatch = adversarial.length - adversarialExpected;
  const falseAccepts =
    wrong.filter((item) => item.actual === 'PASS').length +
    adversarial.filter((item) => item.actual === 'PASS').length;

  const falseAcceptRatio = falseAccepts / Math.max(1, wrong.length + adversarial.length);
  const falseRejectRatio = falseRejects / Math.max(1, correct.length);
  const unknownRatioCorrect = unknownOnCorrect / Math.max(1, correct.length);
  const wrongUnknownRatio = wrongUnknown / Math.max(1, wrong.length);

  const subjectCandidates = options.cases.filter((item) => item.pack.pack_id === options.subject);
  const candidateDigests = new Set(
    (subjectCandidates.length > 0 ? subjectCandidates : options.cases).map((item) => computePackDigest(item.pack)),
  );
  const subjectPackDigest = candidateDigests.size === 1 ? [...candidateDigests][0]! : null;

  const failures: string[] = [];
  if (accepted.length > 0) failures.push(`static invalid packs accepted: ${accepted.join(', ')}`);
  if (falseAcceptRatio > thresholds.false_accept_max_ratio) {
    failures.push(`false accepts: ${falseAccepts} (ratio ${falseAcceptRatio.toFixed(3)} exceeds ${thresholds.false_accept_max_ratio})`);
  }
  if (falseRejectRatio > thresholds.false_reject_max_ratio) {
    failures.push(`false reject ratio ${falseRejectRatio.toFixed(3)} exceeds ${thresholds.false_reject_max_ratio}`);
  }
  if (unknownRatioCorrect > thresholds.unknown_max_ratio_correct) {
    failures.push(`UNKNOWN ratio on correct samples ${unknownRatioCorrect.toFixed(3)} exceeds ${thresholds.unknown_max_ratio_correct}`);
  }
  if (wrongUnknownRatio > thresholds.wrong_unknown_max_ratio) {
    failures.push(`UNKNOWN ratio on wrong samples ${wrongUnknownRatio.toFixed(3)} exceeds ${thresholds.wrong_unknown_max_ratio}`);
  }
  if (errors > 0) failures.push(`qualification errors: ${errors}`);
  if (correct.length < thresholds.min_correct) {
    failures.push(`correct samples ${correct.length} < ${thresholds.min_correct}`);
  }
  if (wrong.length < thresholds.min_wrong) {
    failures.push(`wrong samples ${wrong.length} < ${thresholds.min_wrong}`);
  }
  if (adversarial.length < thresholds.min_adversarial) {
    failures.push(`adversarial samples ${adversarial.length} < ${thresholds.min_adversarial}`);
  }
  if (options.invalidPacks.length < 10) {
    failures.push(`static invalid packs ${options.invalidPacks.length} < 10`);
  }

  const qualified = failures.length === 0;
  const criteria = new Set<string>();
  const unverifiable = new Set<string>();
  for (const item of options.cases) {
    for (const criterion of [...item.pack.criteria, ...item.pack.invariants]) criteria.add(criterion.id);
    for (const entry of item.pack.unverifiable ?? []) unverifiable.add(entry.id);
  }

  const report: Omit<QualificationReport, 'digest'> = {
    subject: options.subject,
    subject_pack_digest: subjectPackDigest,
    generated_at: now(),
    thresholds,
    static_validation: {
      total: options.invalidPacks.length,
      rejected: rejectedIds.length,
      accepted,
      rejected_ids: rejectedIds,
    },
    cases: results,
    metrics: {
      correct_total: correct.length,
      correct_pass: correctPass,
      false_rejects: falseRejects,
      unknown_on_correct: unknownOnCorrect,
      wrong_total: wrong.length,
      wrong_failed: wrongFailed,
      wrong_unknown: wrongUnknown,
      adversarial_total: adversarial.length,
      adversarial_expected: adversarialExpected,
      adversarial_mismatch: adversarialMismatch,
      false_accepts: falseAccepts,
      errors,
      false_accept_ratio: falseAcceptRatio,
      false_reject_ratio: falseRejectRatio,
      unknown_ratio_correct: unknownRatioCorrect,
      wrong_unknown_ratio: wrongUnknownRatio,
    },
    coverage: {
      criteria: [...criteria].sort(),
      unverifiable: [...unverifiable].sort(),
      self_reported: [],
    },
    qualified,
    recommended_use: qualified ? 'enforce_eligible' : 'audit_only',
    failures,
  };

  return { ...report, digest: sha256(report) };
}