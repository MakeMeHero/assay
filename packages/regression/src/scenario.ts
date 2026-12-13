import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  canonicalJson,
  newId,
  sha256,
  type Check,
  type CheckResultRecord,
  type Evidence,
  type EvidenceScope,
  type FingerprintRecord,
  type ReplayMode,
  type RedactionRuleCount,
  type Result,
  type SampleOrigin,
  type ScenarioCheckExpectation,
  type ScenarioDocument,
  type ScenarioEvidenceBundle,
  type ScenarioEvidenceEntry,
  type VerificationPack,
  type Verdict,
  type VerdictState,
  type WorkspaceBundleDocument,
  type WorkspaceFingerprint,
} from '@assay/core';
import {
  aggregate,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  EvidenceStore,
  packFingerprintScope,
  Verifier,
  type CheckOutcome,
} from '@assay/runtime';
import { assertPackDigest, loadPackDocument, validateScenarioDocument } from '@assay/schemas';
import { createDefaultProviders } from '@assay/providers';
import type { Store } from '@assay/storage';
import { buildRedactionRules, mergeRuleCounts, redactRecord, redactValue } from './redact.js';
import { captureWorkspaceBundle, materializeWorkspaceBundle } from './workspace-bundle.js';

export class ScenarioError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScenarioError';
    this.code = code;
  }
}

export interface ExportScenarioOptions {
  store: Store;
  evidenceDir: string;
  runId: string;
  outDir: string;
  replayMode: ReplayMode;
  sampleOrigin?: SampleOrigin;
  scenarioId?: string;
  workspace?: string | null;
  redactionPaths?: string[];
  now?: () => string;
}

export interface ExportedScenario {
  scenario: ScenarioDocument;
  directory: string;
}

function failedConditions(checks: Array<{ check_id: string; result: Result }>): string[] {
  return checks
    .filter((check) => check.result === 'FAIL')
    .map((check) => check.check_id)
    .sort();
}

function expectationFor(check: { check_id: string; result: Result; execution_status: CheckResultRecord['execution_status']; reason: string }): ScenarioCheckExpectation {
  return {
    check_id: check.check_id,
    result: check.result,
    execution_status: check.execution_status,
    reason: check.reason,
  };
}

function expectedReason(verdict: Verdict, checks: ScenarioCheckExpectation[]): string {
  if (verdict.verdict === 'FAILED') {
    const failed = checks.find((check) => check.result === 'FAIL');
    return failed?.reason ?? 'one or more required checks failed';
  }
  if (verdict.verdict === 'UNKNOWN') {
    const unknown = checks.find((check) => check.result === 'UNKNOWN');
    return unknown?.reason ?? 'one or more required conditions could not be verified';
  }
  return 'all required criteria satisfied';
}

function finalFingerprint(scope: EvidenceScope, records: FingerprintRecord[]): WorkspaceFingerprint | null {
  if (!scope.workspace_fingerprint) return null;
  const matching = records.find((record) => record.fingerprint === scope.workspace_fingerprint);
  return {
    fingerprint: scope.workspace_fingerprint,
    version: scope.fingerprint_version ?? matching?.version ?? 'whf-1',
    scope_digest: scope.fingerprint_scope_digest ?? matching?.scope_digest ?? 'sha256:unknown',
    file_count: matching?.file_count ?? 0,
    coverage_gaps: scope.fingerprint_coverage_gaps ?? [],
  };
}

function gitHead(workspace: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: workspace,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

function unreproducibleFor(pack: VerificationPack, workspaceCaptured: boolean): string[] {
  const items = new Set<string>();
  if (!workspaceCaptured) items.add('workspace_bundle:not_captured');
  for (const check of pack.checks) {
    if (check.provider === 'http') items.add(`provider:http:${check.id}:external_state_not_captured`);
  }
  for (const [name, profile] of Object.entries(pack.providers.test?.profiles ?? {})) {
    if (path.isAbsolute(profile.command)) items.add(`test_profile:${name}:external_interpreter_not_bundled`);
  }
  if (JSON.stringify(pack).includes('${pack_dir}')) {
    items.add('pack_dir:not_bundled');
  }
  return [...items].sort();
}

/**
 * Export a historical run into a self-contained scenario directory.
 *
 * Evidence replay only needs `scenario.yaml` plus `evidence-bundle.json`.
 * Environment replay additionally needs `workspace-bundle.json`; when it is
 * absent or the scenario lists unreproducible dimensions, replay must report
 * REPLAY_LIMITED instead of claiming success.
 */
export async function exportScenario(options: ExportScenarioOptions): Promise<ExportedScenario> {
  const now = options.now ?? (() => new Date().toISOString());
  const run = options.store.getRun(options.runId);
  if (!run) throw new ScenarioError('RUN_NOT_FOUND', `No run: ${options.runId}`);
  const report = options.store.getReport(options.runId);
  if (!report || !report.pack || !report.verdict) {
    throw new ScenarioError('RUN_INCOMPLETE', `Run ${options.runId} has no pack snapshot or verdict`);
  }
  const pack = report.pack;
  const verdict = report.verdict;
  assertPackDigest(pack);

  const rules = buildRedactionRules({
    workspace: options.workspace ?? null,
    extraPaths: options.redactionPaths ?? [],
  });
  const redactedPayloads = new Map<string, { payload: unknown; digest: string; rules: RedactionRuleCount[] }>();
  const readStore = new EvidenceStore(options.evidenceDir, [], Number.MAX_SAFE_INTEGER);
  for (const check of report.checks) {
    for (const evidence of check.evidence) {
      if (redactedPayloads.has(evidence.evidence_id)) continue;
      const { payload } = await readStore.readVerified(evidence);
      const redacted = redactValue(payload, rules);
      redactedPayloads.set(evidence.evidence_id, {
        payload: redacted.value,
        digest: sha256(canonicalJson(redacted.value)),
        rules: redacted.rules,
      });
    }
  }

  const evidenceEntries: ScenarioEvidenceEntry[] = [];
  for (const check of report.checks) {
    for (const evidence of check.evidence) {
      const redacted = redactedPayloads.get(evidence.evidence_id);
      if (!redacted) continue;
      evidenceEntries.push({
        ...evidence,
        payload_digest: redacted.digest,
        payload: redacted.payload,
        check_id: check.check_id,
      });
    }
  }
  evidenceEntries.sort((left, right) => left.check_id.localeCompare(right.check_id) || left.evidence_id.localeCompare(right.evidence_id));

  const checkExpectations = report.checks.map(expectationFor).sort((left, right) => left.check_id.localeCompare(right.check_id));
  const bundle: ScenarioEvidenceBundle = {
    bundle_version: '0.1',
    run: {
      run_id: run.id,
      task_id: run.task_id,
      goal_revision: run.goal_revision,
      pack_id: run.pack_id,
      pack_revision: run.pack_revision,
      pack_digest: run.pack_digest,
      mode: run.mode,
      started_at: run.started_at,
      finished_at: run.finished_at,
    },
    results: report.checks.map((check) => ({
      run_id: run.id,
      check_id: check.check_id,
      result: check.result,
      execution_status: check.execution_status,
      reason: check.reason,
    })),
    evidence: evidenceEntries,
    fingerprints: options.store.listFingerprints(options.runId),
    final_fingerprint: finalFingerprint(verdict.evidence_scope, options.store.listFingerprints(options.runId)),
    fingerprint_evaluated: packFingerprintScope(pack) !== null,
    fingerprint_error:
      verdict.evidence_scope.freshness === 'NOT_EVALUATED' ? 'FINGERPRINT_UNAVAILABLE' : null,
    stale: verdict.evidence_scope.freshness === 'STALE',
    verdict,
    redaction: redactRecord(mergeRuleCounts(...[...redactedPayloads.values()].map((item) => item.rules)), 'redaction.json'),
  };

  const directory = path.resolve(options.outDir);
  await mkdir(directory, { recursive: true });
  const bundleText = canonicalJson(bundle);
  await writeFile(path.join(directory, 'evidence-bundle.json'), bundleText, 'utf8');
  const bundleDigest = sha256(bundleText);

  let workspaceBundleRef: { ref: string; digest: string } | null = null;
  const unreproducible: string[] = [];
  if (options.replayMode === 'environment' && options.workspace) {
    try {
      const captured = await captureWorkspaceBundle(options.workspace);
      await writeFile(path.join(directory, 'workspace-bundle.json'), captured.text, 'utf8');
      workspaceBundleRef = { ref: 'workspace-bundle.json', digest: captured.digest };
    } catch (error) {
      unreproducible.push(`workspace_bundle:${(error as Error).message}`);
    }
  }
  const capturedFlag = workspaceBundleRef !== null;
  unreproducible.push(...unreproducibleFor(pack, capturedFlag));

  const redaction = redactRecord(
    mergeRuleCounts(bundle.redaction.rules, redactValue(pack.task_goal, rules).rules),
    'redaction.json',
  );
  await writeFile(
    path.join(directory, 'redaction.json'),
    canonicalJson({
      record_ref: 'redaction.json',
      status: 'completed',
      rules: redaction.rules,
      notes: [
        'pack_snapshot is kept byte-exact so its digest remains verifiable',
        'evidence payloads are redacted before the bundle digest is computed',
      ],
    }),
    'utf8',
  );

  const providers = createDefaultProviders();
  const scenario: ScenarioDocument = {
    scenario_version: '0.1',
    scenario_id: options.scenarioId ?? `scenario_${run.id}`,
    source_run: run.id,
    sample_origin: options.sampleOrigin ?? 'real',
    redaction,
    replay_mode: options.replayMode,
    goal: {
      text: redactValue(pack.task_goal, rules).value as string,
      goal_revision: pack.goal_revision,
    },
    pack: {
      id: pack.pack_id,
      revision: pack.revision,
      digest: pack.digest as string,
      spec_version: pack.spec_version,
    },
    pack_snapshot: pack,
    evidence_bundle: { ref: 'evidence-bundle.json', digest: bundleDigest },
    env_snapshot: {
      workspace_fingerprint: {
        value: verdict.evidence_scope.workspace_fingerprint,
        algorithm: verdict.evidence_scope.fingerprint_version,
        scope_digest: verdict.evidence_scope.fingerprint_scope_digest,
      },
      workspace_bundle: workspaceBundleRef,
      git_head: options.workspace ? gitHead(options.workspace) : null,
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        image_digest: null,
        profile: options.workspace ? 'host-workspace' : null,
      },
      providers: Object.fromEntries([...providers.entries()].map(([name, provider]) => [name, provider.version])),
      external_state: null,
      unreproducible,
    },
    expected_verdict: verdict.verdict,
    expected_reason: expectedReason(verdict, checkExpectations),
    expected_failed_conditions: failedConditions(checkExpectations),
    expected_check_results: checkExpectations,
  };

  validateScenarioDocument(scenario);
  await writeFile(path.join(directory, 'scenario.yaml'), stringifyYaml(scenario, { lineWidth: 0 }), 'utf8');
  return { scenario, directory };
}

export interface LoadedScenario {
  scenario: ScenarioDocument;
  bundle: ScenarioEvidenceBundle;
  directory: string;
  scenarioFile: string;
}

function resolveInside(directory: string, ref: string, what: string): string {
  const candidate = path.resolve(directory, ref);
  const relative = path.relative(directory, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ScenarioError('SCENARIO_PATH_ESCAPE', `${what} escapes the scenario directory: ${ref}`);
  }
  return candidate;
}

async function readJson(file: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new ScenarioError('SCENARIO_FILE_MISSING', `cannot read ${what}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ScenarioError('SCENARIO_FILE_INVALID', `${what} is not valid JSON: ${(error as Error).message}`);
  }
}

export async function loadScenario(target: string): Promise<LoadedScenario> {
  const absolute = path.resolve(target);
  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new ScenarioError('SCENARIO_NOT_FOUND', `No scenario at ${absolute}`);
  }
  let directory: string;
  let scenarioFile: string;
  if (info.isDirectory()) {
    directory = absolute;
    const candidates = ['scenario.yaml', 'scenario.yml', 'scenario.json'];
    scenarioFile = '';
    for (const candidate of candidates) {
      const file = path.join(directory, candidate);
      try {
        await stat(file);
        scenarioFile = file;
        break;
      } catch {
        // try the next name
      }
    }
    if (!scenarioFile) {
      throw new ScenarioError('SCENARIO_FILE_MISSING', `No scenario.yaml in ${directory}`);
    }
  } else {
    scenarioFile = absolute;
    directory = path.dirname(absolute);
  }

  const text = await readFile(scenarioFile, 'utf8');
  let document: unknown;
  try {
    document = scenarioFile.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  } catch (error) {
    throw new ScenarioError('SCENARIO_FILE_INVALID', `cannot parse ${scenarioFile}: ${(error as Error).message}`);
  }
  const scenario = validateScenarioDocument(document);
  const bundleFile = resolveInside(directory, scenario.evidence_bundle.ref, 'evidence bundle');
  const bundleDocument = await readJson(bundleFile, 'evidence bundle');
  if (!bundleDocument || typeof bundleDocument !== 'object' || Array.isArray(bundleDocument)) {
    throw new ScenarioError('SCENARIO_BUNDLE_INVALID', 'evidence bundle must be an object');
  }
  const bundle = bundleDocument as ScenarioEvidenceBundle;
  if (bundle.bundle_version !== '0.1') {
    throw new ScenarioError('SCENARIO_BUNDLE_INVALID', `unsupported bundle version: ${String(bundle.bundle_version)}`);
  }
  const digest = sha256(bundle);
  if (digest !== scenario.evidence_bundle.digest) {
    throw new ScenarioError(
      'SCENARIO_BUNDLE_DIGEST_MISMATCH',
      `evidence bundle digest mismatch: declared ${scenario.evidence_bundle.digest}, computed ${digest}`,
    );
  }
  if (bundle.run.run_id !== scenario.source_run) {
    throw new ScenarioError('SCENARIO_BUNDLE_MISMATCH', 'bundle run_id does not match source_run');
  }
  return { scenario, bundle, directory, scenarioFile };
}

function hasReliableEvidence(evidence: Evidence[]): boolean {
  return evidence.some(
    (item) =>
      item.independently_observed &&
      !item.self_reported &&
      item.provenance !== 'SELF_REPORTED' &&
      item.collection_error === null,
  );
}

function rederiveRecord(pack: VerificationPack, bundle: ScenarioEvidenceBundle, result: CheckResultRecord): CheckResultRecord {
  const check = pack.checks.find((item) => item.id === result.check_id);
  if (!check) {
    throw new ScenarioError('SCENARIO_CHECK_UNKNOWN', `bundle result references unknown check: ${result.check_id}`);
  }
  const evidence = bundle.evidence.filter((item) => item.check_id === result.check_id);
  let record: CheckResultRecord = { ...result };
  if (record.result !== 'UNKNOWN' && record.execution_status !== 'COMPLETED') {
    record = { ...record, result: 'UNKNOWN', reason: `NON_COMPLETED_STATUS_CANNOT_PASS: ${record.reason}` };
  }
  if (evidence.length === 0) {
    record = { ...record, result: 'UNKNOWN', execution_status: 'NOT_RUN', reason: `MISSING_EVIDENCE: ${record.reason}` };
  } else if (record.result !== 'UNKNOWN' && !hasReliableEvidence(evidence)) {
    record = { ...record, result: 'UNKNOWN', execution_status: 'NOT_RUN', reason: `INSUFFICIENT_EVIDENCE: ${record.reason}` };
  }
  return record;
}

function verifyBundlePayloads(bundle: ScenarioEvidenceBundle): void {
  for (const entry of bundle.evidence) {
    const digest = sha256(canonicalJson(entry.payload));
    if (digest !== entry.payload_digest) {
      throw new ScenarioError(
        'SCENARIO_EVIDENCE_DIGEST_MISMATCH',
        `evidence ${entry.evidence_id} payload digest mismatch`,
      );
    }
  }
}

export interface ReplaySideEffects {
  test_side_effect_checks: string[];
  isolated_workspace: boolean;
  cleaned_up: boolean;
}

export interface ReplayResult {
  scenario_id: string;
  replay_mode: ReplayMode;
  status: 'REPLAYED' | 'REPRODUCED' | 'MISMATCH' | 'REPLAY_LIMITED';
  expected_verdict: VerdictState;
  actual_verdict: VerdictState;
  verdict_match: boolean;
  expected_failed_conditions: string[];
  actual_failed_conditions: string[];
  failed_conditions_match: boolean;
  check_results_match: boolean;
  provider_calls: number;
  business_writes: 0;
  limited_reason: string | null;
  actual_coverage: Verdict['coverage'] | null;
  side_effects: ReplaySideEffects | null;
  detail: Record<string, unknown>;
}

function compareResults(
  scenario: ScenarioDocument,
  actualVerdict: Verdict,
  outcomes: CheckOutcome[],
): {
  verdictMatch: boolean;
  failedConditionsMatch: boolean;
  checkResultsMatch: boolean;
  actualFailed: string[];
  actualCheckResults: ScenarioCheckExpectation[];
} {
  const actualCheckResults = outcomes
    .map((outcome) => ({
      check_id: outcome.record.check_id,
      result: outcome.record.result,
      execution_status: outcome.record.execution_status,
      reason: outcome.record.reason,
    }))
    .sort((left, right) => left.check_id.localeCompare(right.check_id));
  const actualFailed = failedConditions(actualCheckResults);
  const expectedById = new Map(scenario.expected_check_results.map((item) => [item.check_id, item]));
  const checkResultsMatch =
    actualCheckResults.length === scenario.expected_check_results.length &&
    actualCheckResults.every((item) => {
      const expected = expectedById.get(item.check_id);
      return expected !== undefined && expected.result === item.result && expected.execution_status === item.execution_status;
    });
  return {
    verdictMatch: actualVerdict.verdict === scenario.expected_verdict,
    failedConditionsMatch: JSON.stringify(actualFailed) === JSON.stringify([...scenario.expected_failed_conditions].sort()),
    checkResultsMatch,
    actualFailed,
    actualCheckResults,
  };
}

function replayEvidenceMode(scenario: ScenarioDocument, bundle: ScenarioEvidenceBundle): ReplayResult {
  verifyBundlePayloads(bundle);
  if (bundle.verdict.run_id !== scenario.source_run) {
    throw new ScenarioError('SCENARIO_BUNDLE_MISMATCH', 'bundle verdict run_id does not match source_run');
  }
  if (bundle.run.pack_digest !== scenario.pack.digest || bundle.run.pack_revision !== scenario.pack.revision) {
    throw new ScenarioError('SCENARIO_BUNDLE_MISMATCH', 'bundle pack binding does not match scenario.pack');
  }
  const pack = scenario.pack_snapshot;
  assertPackDigest(pack);
  const outcomes: CheckOutcome[] = bundle.results.map((result) => {
    const record = rederiveRecord(pack, bundle, result);
    const check = pack.checks.find((item) => item.id === result.check_id) as Check;
    const evidence = bundle.evidence.filter((item) => item.check_id === result.check_id);
    const evidenceIds = new Set(evidence.map((item) => item.evidence_id));
    return {
      record,
      check,
      evidence,
      fingerprints: bundle.fingerprints.filter((item) => evidenceIds.has(item.evidence_id)),
    };
  });
  const actual = aggregate({
    pack,
    runId: bundle.run.run_id,
    outcomes,
    now: bundle.verdict.created_at,
    fingerprint: bundle.final_fingerprint,
    fingerprintEvaluated: bundle.fingerprint_evaluated,
    fingerprintError: bundle.fingerprint_error,
    stale: bundle.stale,
  });
  const compared = compareResults(scenario, actual, outcomes);
  const status = compared.verdictMatch && compared.failedConditionsMatch && compared.checkResultsMatch
    ? 'REPLAYED'
    : 'MISMATCH';
  return {
    scenario_id: scenario.scenario_id,
    replay_mode: 'evidence',
    status,
    expected_verdict: scenario.expected_verdict,
    actual_verdict: actual.verdict,
    verdict_match: compared.verdictMatch,
    expected_failed_conditions: [...scenario.expected_failed_conditions].sort(),
    actual_failed_conditions: compared.actualFailed,
    failed_conditions_match: compared.failedConditionsMatch,
    check_results_match: compared.checkResultsMatch,
    provider_calls: 0,
    business_writes: 0,
    limited_reason: null,
    actual_coverage: actual.coverage,
    side_effects: null,
    detail: { actual_check_results: compared.actualCheckResults },
  };
}

interface ReadExternalState {
  ok: boolean;
  reason: string | null;
}

async function verifyExternalState(scenario: ScenarioDocument, directory: string): Promise<ReadExternalState> {
  const ref = scenario.env_snapshot.external_state;
  if (!ref) return { ok: true, reason: null };
  try {
    const file = resolveInside(directory, ref.ref, 'external state');
    const document = await readJson(file, 'external state');
    const digest = sha256(document);
    if (digest !== ref.digest) {
      return { ok: false, reason: `external_state:digest_mismatch:${ref.ref}` };
    }
    return { ok: true, reason: null };
  } catch (error) {
    return { ok: false, reason: `external_state:missing:${(error as Error).message}` };
  }
}

async function replayEnvironmentMode(scenario: ScenarioDocument, directory: string): Promise<ReplayResult> {
  const limited = (reason: string): ReplayResult => ({
    scenario_id: scenario.scenario_id,
    replay_mode: 'environment',
    status: 'REPLAY_LIMITED',
    expected_verdict: scenario.expected_verdict,
    actual_verdict: 'UNKNOWN',
    verdict_match: false,
    expected_failed_conditions: [...scenario.expected_failed_conditions].sort(),
    actual_failed_conditions: [],
    failed_conditions_match: false,
    check_results_match: false,
    provider_calls: 0,
    business_writes: 0,
    limited_reason: reason,
    actual_coverage: null,
    side_effects: null,
    detail: {},
  });

  if (scenario.env_snapshot.unreproducible.length > 0) {
    return limited(`UNREPRODUCIBLE: ${scenario.env_snapshot.unreproducible.join(', ')}`);
  }
  if (!scenario.env_snapshot.workspace_bundle) {
    return limited('WORKSPACE_BUNDLE_MISSING');
  }
  const external = await verifyExternalState(scenario, directory);
  if (!external.ok) return limited(external.reason ?? 'EXTERNAL_STATE_UNAVAILABLE');

  const workspaceBundleFile = resolveInside(directory, scenario.env_snapshot.workspace_bundle.ref, 'workspace bundle');
  const workspaceDocument = (await readJson(workspaceBundleFile, 'workspace bundle')) as WorkspaceBundleDocument;
  const workspaceDigest = sha256(workspaceDocument);
  if (workspaceDigest !== scenario.env_snapshot.workspace_bundle.digest) {
    return limited('WORKSPACE_BUNDLE_DIGEST_MISMATCH');
  }
  const pack = loadPackDocument(scenario.pack_snapshot, { requireFrozen: true });
  assertPackDigest(pack);

  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-replay-'));
  const workspace = path.join(root, 'workspace');
  const evidenceDir = path.join(root, 'evidence');
  let providerCalls = 0;
  try {
    await materializeWorkspaceBundle(workspaceDocument, workspace);
    const scope = packFingerprintScope(pack);
    if (scope) {
      const expected = scenario.env_snapshot.workspace_fingerprint.value;
      if (!expected) return limited('WORKSPACE_FINGERPRINT_UNAVAILABLE');
      let captured: string | null = null;
      try {
        const fingerprint = await computeWorkspaceFingerprint({
          workspace,
          allowedRoots: [root],
          include: scope.include,
          exclude: scope.exclude,
          environmentDigest: computePackEnvironmentDigest(pack),
        });
        captured = fingerprint.file_count === 0 ? null : fingerprint.fingerprint;
      } catch {
        captured = null;
      }
      if (captured === null) return limited('WORKSPACE_FINGERPRINT_UNAVAILABLE');
      if (captured !== expected) return limited('WORKSPACE_FINGERPRINT_MISMATCH');
    }
    const providers = createDefaultProviders();
    const counting = new Map(
      [...providers.entries()].map(([name, provider]) => [
        name,
        {
          name: provider.name,
          version: provider.version,
          validate: provider.validate.bind(provider),
          collect: async (check: Parameters<typeof provider.collect>[0], context: Parameters<typeof provider.collect>[1]) => {
            providerCalls += 1;
            return await provider.collect(check, context);
          },
        },
      ]),
    );
    const evidenceStore = new EvidenceStore(evidenceDir, [workspace], pack.evidence_policy.max_payload_bytes);
    await evidenceStore.init();
    const verifier = new Verifier({
      pack,
      workspace,
      allowedRoots: [root],
      packDir: root,
      runId: newId('replay'),
      evidenceStore,
      providers: counting,
    });
    const outcome = await verifier.run();
    const compared = compareResults(scenario, outcome.verdict, outcome.outcomes);
    const status = compared.verdictMatch && compared.failedConditionsMatch && compared.checkResultsMatch
      ? 'REPRODUCED'
      : 'MISMATCH';
    return {
      scenario_id: scenario.scenario_id,
      replay_mode: 'environment',
      status,
      expected_verdict: scenario.expected_verdict,
      actual_verdict: outcome.verdict.verdict,
      verdict_match: compared.verdictMatch,
      expected_failed_conditions: [...scenario.expected_failed_conditions].sort(),
      actual_failed_conditions: compared.actualFailed,
      failed_conditions_match: compared.failedConditionsMatch,
      check_results_match: compared.checkResultsMatch,
      provider_calls: providerCalls,
      business_writes: 0,
      limited_reason: null,
      actual_coverage: outcome.verdict.coverage,
      side_effects: {
        test_side_effect_checks: pack.checks
          .filter((check) => check.side_effect === 'TEST_SIDE_EFFECTS')
          .map((check) => check.id)
          .sort(),
        isolated_workspace: true,
        cleaned_up: true,
      },
      detail: { actual_check_results: compared.actualCheckResults },
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function replayScenario(target: string): Promise<ReplayResult> {
  const loaded = await loadScenario(target);
  if (loaded.scenario.replay_mode === 'evidence') {
    return replayEvidenceMode(loaded.scenario, loaded.bundle);
  }
  return await replayEnvironmentMode(loaded.scenario, loaded.directory);
}

export const REPLAY_EXIT_CODES = {
  REPLAYED: 0,
  REPRODUCED: 0,
  MISMATCH: 1,
  REPLAY_LIMITED: 2,
} as const;

export function replayExitCode(result: ReplayResult): number {
  return REPLAY_EXIT_CODES[result.status];
}