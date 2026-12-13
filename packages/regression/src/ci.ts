import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type CheckResultRecord,
  type CiPolicyDocument,
  type CiSideEffectReport,
  type EvidenceProvider,
  type Verdict,
  type VerdictState,
  type VerificationPack,
} from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import {
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  EvidenceStore,
  packFingerprintScope,
  Verifier,
  type VerificationOutcome,
} from '@assay/runtime';
import { loadPackFile, validateCiPolicyDocument } from '@assay/schemas';
import { Store } from '@assay/storage';

export class CiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CiError';
    this.code = code;
  }
}

export const DEFAULT_CI_POLICY: CiPolicyDocument = {
  spec_version: '0.1',
  block_on: ['FAILED', 'UNKNOWN'],
};

export interface CiOptions {
  config: { database: string; evidenceDir: string; workspaceRoots: string[] };
  packPath: string;
  workspace: string;
  policy?: CiPolicyDocument;
  isolate?: boolean;
  excludeDirs?: string[];
  providers?: Map<string, EvidenceProvider>;
  now?: () => string;
}

export interface CiCheckResult {
  check_id: string;
  result: CheckResultRecord['result'];
  execution_status: CheckResultRecord['execution_status'];
  reason: string;
  required: boolean;
  expected: CheckResultRecord['result'];
}

export interface CiResult {
  run_id: string;
  verdict: VerdictState;
  coverage: Verdict['coverage'];
  exit_code: 0 | 1 | 2;
  pipeline_decision: 'block' | 'pass';
  policy: CiPolicyDocument;
  pack: { id: string; revision: number; digest: string };
  checks: CiCheckResult[];
  failed_conditions: string[];
  isolated: boolean;
  source_workspace: string;
  isolated_workspace: string | null;
  source_unchanged: boolean | null;
  side_effects: CiSideEffectReport;
  junit_xml: string;
  generated_at: string;
}

export function ciExitCode(verdict: VerdictState): 0 | 1 | 2 {
  if (verdict === 'PASS') return 0;
  if (verdict === 'FAILED') return 1;
  return 2;
}

export function loadCiPolicy(value: unknown | null | undefined): CiPolicyDocument {
  if (value === null || value === undefined) return { ...DEFAULT_CI_POLICY, block_on: [...DEFAULT_CI_POLICY.block_on] };
  try {
    return validateCiPolicyDocument(value);
  } catch (error) {
    throw new CiError('CI_POLICY_INVALID', (error as Error).message);
  }
}

async function computeSourceFingerprint(pack: VerificationPack, workspace: string): Promise<string | null> {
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

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderJUnitXml(input: {
  run_id: string;
  verdict: VerdictState;
  coverage: Verdict['coverage'];
  pipeline_decision: 'block' | 'pass';
  policy: CiPolicyDocument;
  pack: { id: string; revision: number; digest: string };
  checks: CiCheckResult[];
  failed_conditions: string[];
}): string {
  const failures = input.checks.filter((check) => check.result === 'FAIL').length;
  const errors = input.checks.filter((check) => check.result === 'UNKNOWN').length;
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuite name="Assay Verification" tests="${input.checks.length}" failures="${failures}" errors="${errors}" skipped="0" time="0">`,
  );
  lines.push('  <properties>');
  const properties: Array<[string, string]> = [
    ['assay.run_id', input.run_id],
    ['assay.verdict', input.verdict],
    ['assay.coverage', `${input.coverage.passed}/${input.coverage.total_checks} passed`],
    ['assay.failed_conditions', input.failed_conditions.join(',') || '<none>'],
    ['assay.pipeline_decision', input.pipeline_decision],
    ['assay.policy.block_on', input.policy.block_on.join(',') || '<none>'],
    ['assay.pack', `${input.pack.id}@${input.pack.revision}`],
    ['assay.pack_digest', input.pack.digest],
  ];
  for (const [name, value] of properties) {
    lines.push(`    <property name="${xmlEscape(name)}" value="${xmlEscape(value)}"/>`);
  }
  lines.push('  </properties>');
  for (const check of input.checks) {
    lines.push(
      `  <testcase classname="${xmlEscape(`${input.pack.id}@${input.pack.revision}`)}" name="${xmlEscape(check.check_id)}">`,
    );
    if (check.result === 'FAIL') {
      lines.push(`    <failure message="${xmlEscape(check.reason)}" type="AssayCheckFailure"/>`);
    } else if (check.result === 'UNKNOWN') {
      lines.push(`    <error message="${xmlEscape(check.reason)}" type="AssayUnknown"/>`);
    }
    lines.push('  </testcase>');
  }
  lines.push(
    `  <system-out>${xmlEscape(
      JSON.stringify({
        verdict: input.verdict,
        pipeline_decision: input.pipeline_decision,
        failed_conditions: input.failed_conditions,
        coverage: input.coverage,
      }),
    )}</system-out>`,
  );
  lines.push('</testsuite>');
  return `${lines.join('\n')}\n`;
}

export function renderCiColumns(result: Pick<CiResult, 'verdict' | 'pipeline_decision' | 'failed_conditions'>): string {
  return [
    '| 验证结论 | 失败条件 | 流水线决定 |',
    '|---|---|---|',
    `| ${result.verdict} | ${result.failed_conditions.join(', ') || '<none>'} | ${result.pipeline_decision} |`,
  ].join('\n');
}

/**
 * Run verification in CI.
 *
 * Exit-code semantics are fixed (PASS=0, FAILED=1, UNKNOWN=2, tool=3). The
 * policy file only describes the pipeline decision and can never rewrite the
 * verdict. Unless explicitly disabled, verification runs against a one-shot
 * copy so test side effects cannot touch the source workspace.
 */
export async function runCi(options: CiOptions): Promise<CiResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const pack = loadPackFile(options.packPath, { requireFrozen: true });
  const policy = loadCiPolicy(options.policy);
  const sourceWorkspace = path.resolve(options.workspace);
  const isolated = options.isolate !== false;
  const excludeDirs = new Set(options.excludeDirs ?? ['.git', '.assay', '.assay-shadow']);
  let root: string | null = null;
  let workspace = sourceWorkspace;
  if (isolated) {
    root = await mkdtemp(path.join(os.tmpdir(), 'assay-ci-'));
    workspace = path.join(root, 'workspace');
    await cp(sourceWorkspace, workspace, {
      recursive: true,
      filter: (source) => {
        const name = path.basename(source);
        if (source === sourceWorkspace) return true;
        return !excludeDirs.has(name);
      },
    });
  }

  const store = new Store(options.config.database, now);
  let sideEffectsRef: CiSideEffectReport | null = null;
  try {
    const task = store.ensureTaskForPack(pack, options.config.workspaceRoots, 'assay-ci');
    store.ensureContractForPack(pack);
    store.registerPack(pack, 'assay-ci');
    const runId = store.createRun(pack, 'audit');
    const before = await computeSourceFingerprint(pack, sourceWorkspace);
    const evidenceStore = new EvidenceStore(
      options.config.evidenceDir,
      [workspace],
      pack.evidence_policy.max_payload_bytes,
    );
    await evidenceStore.init();
    const verifier = new Verifier({
      pack,
      workspace,
      allowedRoots: isolated ? [root as string] : [sourceWorkspace],
      packDir: path.dirname(path.resolve(options.packPath)),
      runId,
      evidenceStore,
      providers: options.providers ?? createDefaultProviders(),
      now,
    });
    let outcome: VerificationOutcome;
    try {
      outcome = await verifier.run();
    } catch (error) {
      store.finishRun(runId);
      store.audit('assay-ci', 'CI_FAILED', runId, { message: (error as Error).message });
      throw error;
    }
    const persist = store.db.transaction(() => {
      for (const item of outcome.outcomes) {
        for (const evidence of item.evidence) store.insertEvidence(evidence);
        for (const fingerprint of item.fingerprints) store.insertFingerprint(fingerprint);
        store.insertResult(item.record);
        for (const evidence of item.evidence) {
          store.linkResultEvidence(runId, item.check.id, evidence.evidence_id, 'supporting');
        }
      }
      store.saveVerdict(outcome.verdict);
      store.finishRun(runId);
    });
    persist();
    const after = await computeSourceFingerprint(pack, sourceWorkspace);
    const checks: CiCheckResult[] = outcome.outcomes.map((item) => ({
      check_id: item.check.id,
      result: item.record.result,
      execution_status: item.record.execution_status,
      reason: item.record.reason,
      required: item.check.required,
      expected: item.check.expected_result,
    }));
    const failedConditions = checks
      .filter((check) => check.result === 'FAIL')
      .map((check) => check.check_id)
      .sort();
    const pipelineDecision: 'block' | 'pass' =
      policy.block_on.includes(outcome.verdict.verdict) ? 'block' : 'pass';
    const sideEffects: CiSideEffectReport = {
      test_side_effect_checks: pack.checks
        .filter((check) => check.side_effect === 'TEST_SIDE_EFFECTS')
        .map((check) => check.id)
        .sort(),
      isolated_workspace: workspace,
      source_workspace: sourceWorkspace,
      cleaned_up: !isolated,
    };
    sideEffectsRef = sideEffects;
    const junit = renderJUnitXml({
      run_id: runId,
      verdict: outcome.verdict.verdict,
      coverage: outcome.verdict.coverage,
      pipeline_decision: pipelineDecision,
      policy,
      pack: { id: pack.pack_id, revision: pack.revision, digest: pack.digest as string },
      checks,
      failed_conditions: failedConditions,
    });
    store.audit('assay-ci', 'CI_COMPLETED', runId, {
      verdict: outcome.verdict.verdict,
      pipeline_decision: pipelineDecision,
      policy,
      task_id: task.task_id,
      isolated,
      source_unchanged: before === null || after === null ? null : before === after,
    });
    return {
      run_id: runId,
      verdict: outcome.verdict.verdict,
      coverage: outcome.verdict.coverage,
      exit_code: ciExitCode(outcome.verdict.verdict),
      pipeline_decision: pipelineDecision,
      policy,
      pack: { id: pack.pack_id, revision: pack.revision, digest: pack.digest as string },
      checks,
      failed_conditions: failedConditions,
      isolated,
      source_workspace: sourceWorkspace,
      isolated_workspace: isolated ? workspace : null,
      source_unchanged: before === null || after === null ? null : before === after,
      side_effects: sideEffects,
      junit_xml: junit,
      generated_at: now(),
    };
  } finally {
    store.close();
    if (root) {
      try {
        await rm(root, { recursive: true, force: true });
        if (sideEffectsRef) sideEffectsRef.cleaned_up = true;
      } catch {
        // Cleanup failure leaves cleaned_up=false for the caller's audit.
      }
    }
  }
}