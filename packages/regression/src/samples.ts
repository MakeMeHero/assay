import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalJson,
  sha256,
  type RedactionRecord,
  type SampleCandidate,
  type SampleCategory,
  type SampleDocument,
  type SampleOrigin,
  type VerificationPack,
  type VerdictState,
} from '@assay/core';
import {
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  packFingerprintScope,
} from '@assay/runtime';
import { validateSampleDocument } from '@assay/schemas';
import type { Store } from '@assay/storage';
import { buildRedactionRules, redactRecord, redactValue } from './redact.js';
import { exportScenario, loadScenario } from './scenario.js';
import { materializeWorkspaceBundle } from './workspace-bundle.js';

export class SampleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SampleError';
    this.code = code;
  }
}

export interface CandidateOptions {
  workspace?: string | null;
  sampleOrigin?: SampleOrigin;
  now?: () => string;
}

function suggestedCategory(verdict: VerdictState): SampleCategory {
  if (verdict === 'PASS') return 'known_good';
  if (verdict === 'FAILED') return 'known_bad';
  return 'adversarial';
}

function redactionFor(store: Store, runId: string, workspace: string | null | undefined): RedactionRecord {
  const report = store.getReport(runId);
  const rules = buildRedactionRules({ workspace: workspace ?? null });
  const goal = report?.pack?.task_goal ?? '';
  return redactRecord(redactValue(goal, rules).rules, 'redaction.json');
}

/**
 * Select real FAILED / UNKNOWN / HUMAN_OVERRIDDEN runs as sample candidates.
 * Nothing enters fixtures here; a candidate only becomes a sample after
 * redaction, workspace capture and explicit human approval.
 */
export function listSampleCandidates(store: Store, options: CandidateOptions = {}): SampleCandidate[] {
  const now = options.now ?? (() => new Date().toISOString());
  const candidates: SampleCandidate[] = [];
  for (const run of store.listRuns()) {
    const verdict = store.getVerdict(run.id);
    if (!verdict) continue;
    const overrides = store.listOverrides(run.id);
    const reasons: string[] = [];
    if (verdict.verdict === 'FAILED') reasons.push('FAILED');
    if (verdict.verdict === 'UNKNOWN') reasons.push('UNKNOWN');
    if (overrides.length > 0) reasons.push('HUMAN_OVERRIDDEN');
    if (reasons.length === 0) continue;
    const pack = store.getPackSnapshot(run.pack_id, run.pack_revision);
    if (!pack) continue;
    const report = store.getReport(run.id);
    const category = suggestedCategory(verdict.verdict);
    candidates.push({
      candidate_version: '0.1',
      candidate_id: `candidate_${run.id}`,
      run_id: run.id,
      verdict: verdict.verdict,
      overridden: overrides.length > 0,
      selected_because: reasons,
      suggested_category: category,
      sample_origin: options.sampleOrigin ?? 'real',
      pack: {
        id: pack.pack_id,
        revision: pack.revision,
        digest: pack.digest as string,
      },
      pack_snapshot: pack,
      goal: redactValue(report?.pack?.task_goal ?? pack.task_goal, buildRedactionRules({ workspace: options.workspace ?? null })).value as string,
      workspace_fingerprint: verdict.evidence_scope.workspace_fingerprint,
      evidence_bundle_ref: null,
      evidence_bundle_digest: null,
      redaction: redactionFor(store, run.id, options.workspace),
      created_at: now(),
    });
  }
  return candidates;
}

export interface ApproveSampleOptions {
  store: Store;
  evidenceDir: string;
  runId: string;
  workspace: string;
  category: SampleCategory;
  sampleOrigin: SampleOrigin;
  reviewer: string;
  approvalBasis: string;
  outDir: string;
  sampleId?: string;
  normalization?: string[];
  evidenceBundleDigest?: string;
  now?: () => string;
}

async function capturedFingerprint(pack: VerificationPack, workspace: string): Promise<string | null> {
  const scope = packFingerprintScope(pack);
  if (!scope) return null;
  try {
    const fingerprint = await computeWorkspaceFingerprint({
      workspace,
      allowedRoots: [workspace],
      include: scope.include,
      exclude: scope.exclude,
      environmentDigest: computePackEnvironmentDigest(pack),
    });
    return fingerprint.file_count === 0 ? null : fingerprint.fingerprint;
  } catch {
    return null;
  }
}

/**
 * Approve a candidate into a reproducible sample directory.
 *
 * The workspace is captured now; if it no longer matches the original run's
 * fingerprint the sample records `workspace_differs` and is never described
 * as an exact reproduction.
 */
export async function approveSample(options: ApproveSampleOptions): Promise<SampleDocument> {
  const now = options.now ?? (() => new Date().toISOString());
  if (options.reviewer.trim().length === 0) throw new SampleError('REVIEWER_REQUIRED', 'approval requires a reviewer');
  if (options.approvalBasis.trim().length === 0) {
    throw new SampleError('APPROVAL_BASIS_REQUIRED', 'approval requires an explicit basis');
  }
  const verdict = options.store.getVerdict(options.runId);
  if (!verdict) throw new SampleError('VERDICT_NOT_FOUND', `No verdict for run: ${options.runId}`);
  const sampleId = (options.sampleId ?? `sample_${options.runId}`).replace(/[^A-Za-z0-9._-]/g, '_');
  const directory = path.resolve(options.outDir, sampleId);
  try {
    await stat(directory);
    throw new SampleError('SAMPLE_EXISTS', `Sample already exists: ${directory}`);
  } catch (error) {
    if (error instanceof SampleError) throw error;
  }

  const exported = await exportScenario({
    store: options.store,
    evidenceDir: options.evidenceDir,
    runId: options.runId,
    outDir: directory,
    replayMode: 'environment',
    sampleOrigin: options.sampleOrigin,
    scenarioId: sampleId,
    workspace: options.workspace,
    now,
  });
  if (!exported.scenario.env_snapshot.workspace_bundle) {
    throw new SampleError(
      'WORKSPACE_CAPTURE_FAILED',
      `cannot capture workspace for ${options.runId}: ${exported.scenario.env_snapshot.unreproducible.join(', ')}`,
    );
  }
  const pack = exported.scenario.pack_snapshot as VerificationPack;
  const captured = await capturedFingerprint(pack, options.workspace);
  const sourceFingerprint = exported.scenario.env_snapshot.workspace_fingerprint.value;
  const normalized = (options.normalization ?? []).length > 0;
  const scope = packFingerprintScope(pack);
  const reproducibleState = normalized
    ? 'normalized'
    : scope === null || captured === null || sourceFingerprint === null
      ? 'fingerprint_unavailable'
      : captured === sourceFingerprint
        ? 'exact'
        : 'workspace_differs';

  const sample: SampleDocument = {
    sample_version: '0.1',
    sample_id: sampleId,
    category: options.category,
    sample_origin: options.sampleOrigin,
    source_run: options.runId,
    source_verdict: verdict.verdict,
    expected_verdict: exported.scenario.expected_verdict,
    expected_failed_conditions: exported.scenario.expected_failed_conditions,
    pack: {
      id: pack.pack_id,
      revision: pack.revision,
      digest: pack.digest as string,
    },
    replay_mode: 'environment',
    workspace_bundle: exported.scenario.env_snapshot.workspace_bundle,
    evidence_bundle: {
      ref: exported.scenario.evidence_bundle.ref,
      digest: options.evidenceBundleDigest ?? exported.scenario.evidence_bundle.digest,
    },
    redaction: exported.scenario.redaction,
    approved_by: options.reviewer,
    approved_at: now(),
    approval_basis: options.approvalBasis,
    normalization: options.normalization ?? [],
    workspace_fingerprint: sourceFingerprint,
    captured_fingerprint: captured,
    reproducible_state: reproducibleState,
  };
  validateSampleDocument(sample);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'sample.json'), `${JSON.stringify(sample, null, 2)}\n`, 'utf8');
  return sample;
}

export interface LoadedSample {
  document: SampleDocument;
  directory: string;
  pack: VerificationPack;
}

export interface SampleLibrary {
  directory: string;
  samples: LoadedSample[];
  counts: Record<SampleCategory, number>;
  total: number;
  real_count: number;
  origins: Record<SampleOrigin, number>;
  reproducibility: Record<string, number>;
}

async function bundleDigest(directory: string, ref: string, what: string): Promise<string> {
  const file = path.resolve(directory, ref);
  const relative = path.relative(directory, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SampleError('SAMPLE_PATH_ESCAPE', `${what} escapes the sample directory: ${ref}`);
  }
  const text = await readFile(file, 'utf8');
  const document = JSON.parse(text) as unknown;
  return sha256(document);
}

export async function loadSampleLibrary(directory: string): Promise<SampleLibrary> {
  const root = path.resolve(directory);
  const entries = await readdir(root, { withFileTypes: true });
  const samples: LoadedSample[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sampleDir = path.join(root, entry.name);
    const sampleFile = path.join(sampleDir, 'sample.json');
    try {
      await stat(sampleFile);
    } catch {
      continue;
    }
    const document = JSON.parse(await readFile(sampleFile, 'utf8')) as unknown;
    const sample = validateSampleDocument(document);
    const evidenceDigest = await bundleDigest(sampleDir, sample.evidence_bundle.ref, 'evidence bundle');
    if (evidenceDigest !== sample.evidence_bundle.digest) {
      throw new SampleError(
        'SAMPLE_EVIDENCE_DIGEST_MISMATCH',
        `sample ${sample.sample_id} evidence bundle digest mismatch`,
      );
    }
    const workspaceDigest = await bundleDigest(sampleDir, sample.workspace_bundle.ref, 'workspace bundle');
    if (workspaceDigest !== sample.workspace_bundle.digest) {
      throw new SampleError(
        'SAMPLE_WORKSPACE_DIGEST_MISMATCH',
        `sample ${sample.sample_id} workspace bundle digest mismatch`,
      );
    }
    const scenario = await loadScenario(sampleDir);
    if (scenario.scenario.pack_snapshot.pack_id !== sample.pack.id) {
      throw new SampleError('SAMPLE_PACK_MISMATCH', `sample ${sample.sample_id} pack identity mismatch`);
    }
    samples.push({ document: sample, directory: sampleDir, pack: scenario.scenario.pack_snapshot });
  }
  samples.sort((left, right) => left.document.sample_id.localeCompare(right.document.sample_id));
  const counts: Record<SampleCategory, number> = { known_good: 0, known_bad: 0, adversarial: 0 };
  const origins: Record<SampleOrigin, number> = { real: 0, synthetic: 0, injected: 0 };
  const reproducibility: Record<string, number> = {};
  for (const item of samples) {
    counts[item.document.category] += 1;
    origins[item.document.sample_origin] += 1;
    reproducibility[item.document.reproducible_state] =
      (reproducibility[item.document.reproducible_state] ?? 0) + 1;
  }
  return {
    directory: root,
    samples,
    counts,
    total: samples.length,
    real_count: origins.real,
    origins,
    reproducibility,
  };
}

export interface MaterializedQualificationSample {
  id: string;
  category: 'correct' | 'wrong' | 'adversarial';
  expected: VerdictState;
  pack: VerificationPack;
  workspace: string;
  packDir: string;
  allowedRoots: string[];
}

const CATEGORY_MAP: Record<SampleCategory, 'correct' | 'wrong' | 'adversarial'> = {
  known_good: 'correct',
  known_bad: 'wrong',
  adversarial: 'adversarial',
};

/**
 * Materialize a sample's captured workspace into a temp root so it can feed
 * Pack Qualification. The sample library itself stays read-only.
 */
export async function materializeQualificationSample(
  sample: LoadedSample,
  targetRoot: string,
): Promise<MaterializedQualificationSample> {
  const workspace = path.join(targetRoot, sample.document.sample_id, 'workspace');
  const workspaceFile = path.resolve(sample.directory, sample.document.workspace_bundle.ref);
  const document = JSON.parse(await readFile(workspaceFile, 'utf8')) as Parameters<
    typeof materializeWorkspaceBundle
  >[0];
  const digest = sha256(document);
  if (digest !== sample.document.workspace_bundle.digest) {
    throw new SampleError('SAMPLE_WORKSPACE_DIGEST_MISMATCH', `sample ${sample.document.sample_id} workspace digest mismatch`);
  }
  await materializeWorkspaceBundle(document, workspace);
  return {
    id: sample.document.sample_id,
    category: CATEGORY_MAP[sample.document.category],
    expected: sample.document.expected_verdict,
    pack: sample.pack,
    workspace,
    packDir: path.dirname(workspace),
    allowedRoots: [workspace],
  };
}

export function sampleSummary(library: SampleLibrary): Record<string, unknown> {
  return {
    total: library.total,
    counts: library.counts,
    origins: library.origins,
    real_count: library.real_count,
    synthetic_count: library.origins.synthetic,
    injected_count: library.origins.injected,
    reproducibility: library.reproducibility,
    digest: sha256(canonicalJson(library.samples.map((item) => item.document))),
  };
}