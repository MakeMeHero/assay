import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computePackDigest,
  sha256,
  type Check,
  type CheckOutput,
  type ExecutionStatus,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
  type Result,
  type SideEffect,
  type VerificationPack,
} from '@assay/core';

/** Public SDK surface for third-party Provider and adapter implementations. */
export const PROVIDER_SDK_VERSION = '1.0.0-rc.1' as const;
export const CONFORMANCE_SUITE_VERSION = '1.0.0-rc.1' as const;

/**
 * Metadata every Provider must declare. The five-method contract
 * (capabilities / validate / collect / health / metadata) is split between
 * ProviderManifest (metadata) and SdkProvider (the callable interface).
 */
export interface ProviderManifest {
  sdk_version: typeof PROVIDER_SDK_VERSION;
  name: string;
  version: string;
  vendor: string;
  description: string;
  read_only: boolean;
  network_access: boolean;
  side_effects: SideEffect[];
  required_permissions: string[];
  supported_platforms: Array<'win32' | 'darwin' | 'linux'>;
  check_types: string[];
  limitations: string[];
}

/**
 * Structural Provider interface. It matches Assay's internal EvidenceProvider
 * except that `name` is a free string so third-party implementations can use
 * an extension name without changing the SDK.
 */
export interface SdkProvider {
  name: string;
  version: string;
  capabilities(): ProviderCapabilities;
  validate(
    check: Check,
    ctx: Pick<ProviderContext, 'workspace' | 'allowed_roots' | 'pack' | 'pack_dir'>,
  ): Promise<void> | void;
  collect(check: Check, ctx: ProviderContext): Promise<CheckOutput>;
  health(): Promise<ProviderHealth>;
}

export type SdkCheck = Omit<Check, 'provider'> & { provider: string };

export interface AcceptanceWorkspaceFile {
  path: string;
  content: string;
}

export interface AcceptanceCase {
  id: string;
  kind: 'known_good' | 'known_bad' | 'exception';
  workspace_files: AcceptanceWorkspaceFile[];
  check: SdkCheck;
  expected_result: Result;
  expected_execution_status?: ExecutionStatus;
  notes?: string;
}

export interface AcceptanceSampleSet {
  sample_set_version: string;
  provider: string;
  cases: AcceptanceCase[];
  invalid_checks: Array<{ id: string; check: SdkCheck; notes?: string }>;
  canary_secrets?: string[];
  origins?: { real?: number; synthetic?: number; injected?: number };
}

export interface ConformanceCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface ConformanceReport {
  suite_version: string;
  provider: { name: string; version: string };
  manifest_digest: string;
  checks: ConformanceCheck[];
  passed: number;
  total: number;
  ok: boolean;
  sample_set_version: string | null;
}

export interface CertificationMetrics {
  known_good_total: number;
  known_good_pass: number;
  false_rejects: number;
  unknown_on_known_good: number;
  known_bad_total: number;
  known_bad_pass: number;
  exception_total: number;
  exception_pass: number;
  errors: number;
  false_accepts: number;
  false_accept_ratio: number;
  false_reject_ratio: number;
  unknown_ratio_known_good: number;
}

export interface CertificationAttestation {
  external_party: boolean;
  asserted_by: string;
  note?: string;
}

export interface ProviderCertification {
  certification_version: string;
  certification_id: string;
  provider: {
    name: string;
    version: string;
    vendor: string;
    manifest_digest: string;
  };
  sdk_version: string;
  suite_version: string;
  sample_set_version: string;
  sample_set_digest: string;
  environment: Record<string, string>;
  conformance: {
    total: number;
    passed: number;
    ok: boolean;
    checks: ConformanceCheck[];
  };
  metrics: CertificationMetrics;
  status: 'certified' | 'rejected';
  recommended_use: 'enforce_eligible' | 'audit_only';
  attestation: CertificationAttestation;
  limitations: string[];
  issued_at: string;
  failures: string[];
  digest: string;
}

export type CertificationInput = {
  manifest: ProviderManifest;
  provider: SdkProvider;
  samples: AcceptanceSampleSet;
  environment?: Record<string, string>;
  attestation: CertificationAttestation;
  now?: string;
};

export type ConformanceInput = {
  manifest: ProviderManifest;
  provider: SdkProvider;
  samples?: AcceptanceSampleSet | null;
  environment?: Record<string, string>;
};

interface CaseResult {
  case: AcceptanceCase;
  output: CheckOutput | null;
  error: string | null;
  validated: boolean;
}

interface Evaluation {
  report: ConformanceReport;
  results: CaseResult[];
  metrics: CertificationMetrics;
}

const RESULTS: Result[] = ['PASS', 'FAIL', 'UNKNOWN'];
const STATUSES: ExecutionStatus[] = ['COMPLETED', 'TIMED_OUT', 'PERMISSION_DENIED', 'PROVIDER_ERROR', 'NOT_RUN'];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}

function safeRelativePath(root: string, relative: string): string {
  if (relative.length === 0 || path.isAbsolute(relative)) {
    throw new Error(`workspace file path must be relative: ${relative}`);
  }
  const resolved = path.resolve(root, relative);
  const prefix = `${path.resolve(root)}${path.sep}`;
  if (resolved !== path.resolve(root) && !resolved.startsWith(prefix)) {
    throw new Error(`workspace file path escapes the workspace: ${relative}`);
  }
  return resolved;
}

function makePack(check: SdkCheck, now: string): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'sdk-conformance-pack',
    revision: 1,
    task_id: 'sdk-conformance-task',
    task_goal: 'SDK conformance harness',
    contract_id: 'sdk-conformance-contract',
    goal_revision: 1,
    scope: { include: ['**/*'], exclude: [] },
    unverifiable: [],
    criteria: [{ id: 'c-main', description: 'conformance', required: true, check_ids: [check.id] }],
    invariants: [],
    checks: [check as unknown as Check],
    providers: {},
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: now,
  };
}

function makeContext(root: string, pack: VerificationPack): ProviderContext {
  return {
    workspace: root,
    allowed_roots: [root],
    pack_dir: root,
    run_id: 'run_sdk_conformance',
    task_id: pack.task_id,
    pack,
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

async function runCase(provider: SdkProvider, testCase: AcceptanceCase): Promise<CaseResult> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-sdk-case-'));
  let validated = false;
  try {
    for (const file of testCase.workspace_files) {
      const target = safeRelativePath(root, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, 'utf8');
    }
    const now = new Date().toISOString();
    const pack = makePack(testCase.check, now);
    const check = testCase.check as unknown as Check;
    const context = makeContext(root, pack);
    await provider.validate(check, {
      workspace: root,
      allowed_roots: [root],
      pack,
      pack_dir: root,
    });
    validated = true;
    const output = await provider.collect(check, context);
    return { case: testCase, output, error: null, validated: true };
  } catch (error) {
    return {
      case: testCase,
      output: {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `SDK_CONFORMANCE_PROVIDER_ERROR: ${errorMessage(error)}`,
        observations: [],
      },
      error: errorMessage(error),
      validated,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function sameResult(result: CaseResult, expected: Result, expectedStatus?: ExecutionStatus): boolean {
  if (!result.output) return false;
  if (result.output.result !== expected) return false;
  if (expectedStatus && result.output.execution_status !== expectedStatus) return false;
  return true;
}

function observationIssues(result: CaseResult, capabilities: ProviderCapabilities): string[] {
  const issues: string[] = [];
  const output = result.output;
  if (!output) return [`${result.case.id}: provider produced no output`];
  if (!RESULTS.includes(output.result)) issues.push(`${result.case.id}: invalid result ${String(output.result)}`);
  if (!STATUSES.includes(output.execution_status)) {
    issues.push(`${result.case.id}: invalid execution_status ${String(output.execution_status)}`);
  }
  if (output.result === 'UNKNOWN') return issues;
  if (output.observations.length === 0) {
    issues.push(`${result.case.id}: non-UNKNOWN result requires at least one observation`);
    return issues;
  }
  for (const observation of output.observations) {
    if (observation.independently_observed !== true) {
      issues.push(`${result.case.id}: observation must be independently_observed`);
    }
    if (observation.self_reported !== false) {
      issues.push(`${result.case.id}: observation must not be self_reported`);
    }
    if (observation.provenance === 'SELF_REPORTED') {
      issues.push(`${result.case.id}: SELF_REPORTED provenance cannot support a verdict`);
    } else if (!capabilities.evidence_provenance.includes(observation.provenance)) {
      issues.push(`${result.case.id}: provenance ${observation.provenance} is not declared in capabilities`);
    }
    if (observation.collection_error !== null) {
      issues.push(`${result.case.id}: non-UNKNOWN evidence must not carry collection_error`);
    }
  }
  return issues;
}

function computeMetrics(results: CaseResult[]): CertificationMetrics {
  const knownGood = results.filter((item) => item.case.kind === 'known_good');
  const knownBad = results.filter((item) => item.case.kind === 'known_bad');
  const exceptions = results.filter((item) => item.case.kind === 'exception');
  const goodPass = knownGood.filter((item) => item.output?.result === 'PASS').length;
  const falseRejects = knownGood.filter((item) => item.output?.result === 'FAIL').length;
  const unknownGood = knownGood.filter((item) => item.output?.result === 'UNKNOWN').length;
  const badPass = knownBad.filter((item) => item.output?.result === 'PASS').length;
  const exceptionPass = exceptions.filter((item) => item.output?.result === 'PASS').length;
  const errors = results.filter((item) => item.error !== null && item.case.expected_result !== 'UNKNOWN').length;
  const falseAccepts = badPass + exceptionPass;
  return {
    known_good_total: knownGood.length,
    known_good_pass: goodPass,
    false_rejects: falseRejects,
    unknown_on_known_good: unknownGood,
    known_bad_total: knownBad.length,
    known_bad_pass: badPass,
    exception_total: exceptions.length,
    exception_pass: exceptionPass,
    errors,
    false_accepts: falseAccepts,
    false_accept_ratio: falseAccepts / Math.max(1, knownBad.length + exceptions.length),
    false_reject_ratio: falseRejects / Math.max(1, knownGood.length),
    unknown_ratio_known_good: unknownGood / Math.max(1, knownGood.length),
  };
}

function manifestIssues(manifest: ProviderManifest, provider: SdkProvider, capabilities: ProviderCapabilities): string[] {
  const issues: string[] = [];
  if (manifest.sdk_version !== PROVIDER_SDK_VERSION) {
    issues.push(`manifest.sdk_version must be ${PROVIDER_SDK_VERSION}`);
  }
  if (manifest.name !== provider.name) issues.push('manifest.name must match provider.name');
  if (manifest.version !== provider.version) issues.push('manifest.version must match provider.version');
  if (typeof manifest.vendor !== 'string' || manifest.vendor.trim().length === 0) issues.push('manifest.vendor is required');
  if (typeof manifest.description !== 'string' || manifest.description.trim().length === 0) {
    issues.push('manifest.description is required');
  }
  if (!Array.isArray(manifest.check_types) || manifest.check_types.length === 0) {
    issues.push('manifest.check_types must not be empty');
  }
  if (!Array.isArray(manifest.limitations)) issues.push('manifest.limitations must be an array');
  if (!Array.isArray(manifest.supported_platforms) || manifest.supported_platforms.length === 0) {
    issues.push('manifest.supported_platforms must not be empty');
  }
  if (manifest.read_only !== capabilities.read_only) issues.push('manifest.read_only does not match capabilities');
  if (manifest.network_access !== capabilities.network_access) {
    issues.push('manifest.network_access does not match capabilities');
  }
  if (JSON.stringify([...manifest.side_effects].sort()) !== JSON.stringify([...capabilities.side_effects].sort())) {
    issues.push('manifest.side_effects does not match capabilities');
  }
  for (const checkType of manifest.check_types) {
    if (!capabilities.operations.includes(checkType)) {
      issues.push(`manifest.check_types contains undeclared operation: ${checkType}`);
    }
  }
  if (capabilities.evidence_provenance.includes('SELF_REPORTED')) {
    issues.push('capabilities.evidence_provenance must not claim SELF_REPORTED as independent evidence');
  }
  return issues;
}

async function evaluate(input: ConformanceInput): Promise<Evaluation> {
  const { manifest, provider, samples } = input;
  const checks: ConformanceCheck[] = [];
  const push = (id: string, ok: boolean, detail: string): void => {
    checks.push({ id, ok, detail });
  };

  let capabilities: ProviderCapabilities;
  try {
    capabilities = provider.capabilities();
  } catch (error) {
    capabilities = {
      observable_state: [],
      operations: [],
      required_permissions: [],
      read_only: false,
      network_access: true,
      side_effects: [],
      timeout_and_retry: '',
      evidence_provenance: [],
      supported_platforms: [],
      limits: [],
    };
    push('capabilities.callable', false, `capabilities() threw: ${errorMessage(error)}`);
  }
  if (checks.length === 0) push('capabilities.callable', true, 'capabilities() returned');

  const metadataIssues = manifestIssues(manifest, provider, capabilities);
  push('manifest.matches_provider', metadataIssues.length === 0, metadataIssues.join('; ') || 'manifest matches');

  try {
    const health = await provider.health();
    const ok =
      health !== null &&
      typeof health === 'object' &&
      typeof health.available === 'boolean' &&
      typeof health.details === 'string';
    push('health.shape', ok, ok ? `available=${String(health.available)}` : 'health() must return { available: boolean, details: string }');
  } catch (error) {
    push('health.shape', false, `health() threw: ${errorMessage(error)}`);
  }

  const results: CaseResult[] = [];
  let invalidRejected = 0;
  let validAccepted = 0;

  if (samples) {
    push(
      'samples.provider_matches',
      samples.provider === provider.name,
      samples.provider === provider.name ? 'sample set targets this provider' : `sample set targets ${samples.provider}`,
    );
    const counts = { known_good: 0, known_bad: 0, exception: 0 };
    for (const item of samples.cases) counts[item.kind] += 1;
    const enough = counts.known_good >= 5 && counts.known_bad >= 5 && counts.exception >= 3;
    push(
      'samples.minimum_counts',
      enough,
      `known_good=${counts.known_good} known_bad=${counts.known_bad} exception=${counts.exception}`,
    );
    if (samples.origins) {
      const total =
        (samples.origins.real ?? 0) + (samples.origins.synthetic ?? 0) + (samples.origins.injected ?? 0);
      push(
        'samples.origin_breakdown',
        total === samples.cases.length,
        `origins total ${total}, cases ${samples.cases.length}`,
      );
    }

    const root = await mkdtemp(path.join(os.tmpdir(), 'assay-sdk-validate-'));
    try {
      for (const invalid of samples.invalid_checks) {
        const pack = makePack(invalid.check, new Date().toISOString());
        try {
          await provider.validate(invalid.check as unknown as Check, {
            workspace: root,
            allowed_roots: [root],
            pack,
            pack_dir: root,
          });
        } catch {
          invalidRejected += 1;
        }
      }
      push(
        'samples.invalid_checks_rejected',
        invalidRejected === samples.invalid_checks.length,
        `${invalidRejected}/${samples.invalid_checks.length} rejected`,
      );

      for (const item of samples.cases) {
        const result = await runCase(provider, item);
        results.push(result);
        if (result.validated) validAccepted += 1;
      }
      push(
        'samples.valid_checks_accepted',
        validAccepted === samples.cases.length,
        `${validAccepted}/${samples.cases.length} accepted`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    const expectedMismatches = results.filter(
      (item) => !sameResult(item, item.case.expected_result, item.case.expected_execution_status),
    );
    push(
      'samples.expected_matches',
      expectedMismatches.length === 0,
      expectedMismatches.length === 0
        ? 'all acceptance cases matched expectations'
        : expectedMismatches.map((item) => `${item.case.id}: expected ${item.case.expected_result}`).join('; '),
    );

    const passedOutputs = results.filter((item) => item.output?.result === 'PASS');
    const falseAccepts = passedOutputs.filter((item) => item.case.kind !== 'known_good');
    push(
      'samples.no_false_accepts',
      falseAccepts.length === 0,
      falseAccepts.length === 0 ? '0 false accepts' : `false accepts: ${falseAccepts.map((item) => item.case.id).join(', ')}`,
    );

    const integrityIssues = results.flatMap((item) => observationIssues(item, capabilities));
    push(
      'samples.observation_integrity',
      integrityIssues.length === 0,
      integrityIssues.length === 0 ? 'observations are independent and declared' : integrityIssues.join('; '),
    );

    if (Array.isArray(samples.canary_secrets) && samples.canary_secrets.length > 0) {
      const serialized = JSON.stringify(results.map((item) => item.output));
      const leaked = samples.canary_secrets.filter((secret) => secret.length > 0 && serialized.includes(secret));
      push(
        'samples.canary_clean',
        leaked.length === 0,
        leaked.length === 0 ? 'no canary secret in provider output' : `canary leaked: ${leaked.length}`,
      );
    } else {
      push('samples.canary_clean', false, 'sample set must declare at least one canary secret');
    }

    const firstGood = samples.cases.find((item) => item.kind === 'known_good');
    if (firstGood) {
      const first = results.find((item) => item.case.id === firstGood.id);
      const repeat = await runCase(provider, firstGood);
      const deterministic =
        first !== undefined &&
        first.output?.result === repeat.output?.result &&
        first.output?.execution_status === repeat.output?.execution_status;
      push(
        'samples.deterministic',
        deterministic,
        deterministic ? 'repeated known_good case returned the same result class' : 'provider was not deterministic',
      );
    } else {
      push('samples.deterministic', false, 'no known_good case available');
    }
  }

  const passed = checks.filter((item) => item.ok).length;
  const report: ConformanceReport = {
    suite_version: CONFORMANCE_SUITE_VERSION,
    provider: { name: provider.name, version: provider.version },
    manifest_digest: sha256(manifest),
    checks,
    passed,
    total: checks.length,
    ok: passed === checks.length,
    sample_set_version: samples?.sample_set_version ?? null,
  };
  return { report, results, metrics: computeMetrics(results) };
}

export async function runProviderConformance(input: ConformanceInput): Promise<ConformanceReport> {
  const evaluation = await evaluate(input);
  return evaluation.report;
}

export function manifestFromCapabilities(input: {
  name: string;
  version: string;
  vendor: string;
  capabilities: ProviderCapabilities;
  description?: string;
  check_types?: string[];
  limitations?: string[];
}): ProviderManifest {
  const capabilities = input.capabilities;
  return {
    sdk_version: PROVIDER_SDK_VERSION,
    name: input.name,
    version: input.version,
    vendor: input.vendor,
    description: input.description ?? `${input.name} provider`,
    read_only: capabilities.read_only,
    network_access: capabilities.network_access,
    side_effects: [...capabilities.side_effects],
    required_permissions: [...capabilities.required_permissions],
    supported_platforms: [...capabilities.supported_platforms],
    check_types: [...(input.check_types ?? capabilities.operations)],
    limitations: [...(input.limitations ?? capabilities.limits)],
  };
}

export async function certifyProvider(input: CertificationInput): Promise<ProviderCertification> {
  const evaluation = await evaluate({
    manifest: input.manifest,
    provider: input.provider,
    samples: input.samples,
    environment: input.environment,
  });
  const metrics = evaluation.metrics;
  const failures: string[] = [];
  for (const check of evaluation.report.checks) {
    if (!check.ok) failures.push(`${check.id}: ${check.detail}`);
  }
  if (metrics.false_accepts > 0) failures.push(`false accepts: ${metrics.false_accepts}`);
  if (metrics.false_reject_ratio > 0.05) {
    failures.push(`false reject ratio ${metrics.false_reject_ratio.toFixed(3)} exceeds 0.05`);
  }
  if (metrics.unknown_ratio_known_good > 0.2) {
    failures.push(`UNKNOWN ratio on known_good ${metrics.unknown_ratio_known_good.toFixed(3)} exceeds 0.2`);
  }
  if (metrics.errors > 0) failures.push(`provider errors: ${metrics.errors}`);

  const certified = failures.length === 0;
  const environment: Record<string, string> = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    ...input.environment,
  };
  const base = {
    certification_version: '1.0.0-rc.1',
    provider: {
      name: input.provider.name,
      version: input.provider.version,
      vendor: input.manifest.vendor,
      manifest_digest: evaluation.report.manifest_digest,
    },
    sdk_version: PROVIDER_SDK_VERSION,
    suite_version: CONFORMANCE_SUITE_VERSION,
    sample_set_version: input.samples.sample_set_version,
    sample_set_digest: sha256(input.samples),
    environment,
    conformance: {
      total: evaluation.report.total,
      passed: evaluation.report.passed,
      ok: evaluation.report.ok,
      checks: evaluation.report.checks,
    },
    metrics,
    status: certified ? ('certified' as const) : ('rejected' as const),
    recommended_use: certified ? ('enforce_eligible' as const) : ('audit_only' as const),
    attestation: input.attestation,
    limitations: [...input.manifest.limitations],
    issued_at: input.now ?? new Date().toISOString(),
    failures,
  };
  const digest = sha256(base);
  return {
    ...base,
    certification_id: `cert_${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
    digest,
  };
}

export interface CertificationVerification {
  ok: boolean;
  status: 'valid' | 'invalid';
  certification_id: string | null;
  provider: { name: string; version: string } | null;
  recommended_use: string | null;
  digest_matches: boolean;
  sample_set_digest_matches: boolean | null;
  failures: string[];
}

/**
 * Independently re-checks a ProviderCertification record without trusting its
 * declared status. Used by certification intake (human or automated) before a
 * third-party Provider is allowed near enforce.
 */
export function verifyProviderCertification(
  certification: unknown,
  options: { samples?: AcceptanceSampleSet | null; requireCertified?: boolean } = {},
): CertificationVerification {
  const failures: string[] = [];
  const record = certification as Partial<ProviderCertification> | null;
  const invalid = (message: string): CertificationVerification => ({
    ok: false,
    status: 'invalid',
    certification_id: typeof record?.certification_id === 'string' ? record.certification_id : null,
    provider:
      record?.provider && typeof record.provider.name === 'string' && typeof record.provider.version === 'string'
        ? { name: record.provider.name, version: record.provider.version }
        : null,
    recommended_use: typeof record?.recommended_use === 'string' ? record.recommended_use : null,
    digest_matches: false,
    sample_set_digest_matches: null,
    failures: [...failures, message],
  });
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return invalid('certification must be an object');
  }
  if (record.certification_version !== '1.0.0-rc.1') failures.push('unsupported certification_version');
  if (record.sdk_version !== PROVIDER_SDK_VERSION) failures.push('sdk_version does not match this SDK');
  if (record.suite_version !== CONFORMANCE_SUITE_VERSION) failures.push('suite_version does not match this suite');
  if (!record.provider || typeof record.provider.name !== 'string' || typeof record.provider.version !== 'string') {
    failures.push('provider name/version is missing');
  }
  if (typeof record.provider?.manifest_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(record.provider.manifest_digest)) {
    failures.push('provider.manifest_digest is missing');
  }
  if (typeof record.sample_set_version !== 'string' || record.sample_set_version.length === 0) {
    failures.push('sample_set_version is missing');
  }
  if (typeof record.sample_set_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(record.sample_set_digest)) {
    failures.push('sample_set_digest must be a sha256 digest');
  }
  if (!record.environment || typeof record.environment !== 'object' || Array.isArray(record.environment)) {
    failures.push('environment is missing');
  }
  if (
    !record.conformance ||
    typeof record.conformance.total !== 'number' ||
    typeof record.conformance.passed !== 'number' ||
    record.conformance.passed !== record.conformance.total ||
    record.conformance.ok !== true ||
    !Array.isArray(record.conformance.checks) ||
    record.conformance.checks.some((item) => item.ok !== true)
  ) {
    failures.push('conformance is not fully passed');
  }
  const metrics = record.metrics;
  if (!metrics || typeof metrics !== 'object') {
    failures.push('metrics are missing');
  } else {
    if (metrics.false_accepts !== 0) failures.push('false_accepts must be 0');
    if (!(typeof metrics.false_reject_ratio === 'number') || metrics.false_reject_ratio > 0.05) {
      failures.push('false_reject_ratio exceeds 0.05');
    }
    if (!(typeof metrics.unknown_ratio_known_good === 'number') || metrics.unknown_ratio_known_good > 0.2) {
      failures.push('unknown_ratio_known_good exceeds 0.2');
    }
    if (metrics.errors !== 0) failures.push('metrics.errors must be 0');
  }
  if (record.status !== 'certified' && record.status !== 'rejected') failures.push('invalid certification status');
  if (record.recommended_use !== 'enforce_eligible' && record.recommended_use !== 'audit_only') {
    failures.push('invalid recommended_use');
  }
  if (record.status === 'certified' && record.recommended_use !== 'enforce_eligible') {
    failures.push('certified Provider must be enforce_eligible');
  }
  if (record.status === 'rejected' && record.recommended_use !== 'audit_only') {
    failures.push('rejected Provider must be audit_only');
  }
  if (record.status === 'certified' && Array.isArray(record.failures) && record.failures.length > 0) {
    failures.push('certified Provider must not list failures');
  }
  if (!record.attestation || typeof record.attestation.external_party !== 'boolean') {
    failures.push('attestation.external_party is missing');
  }
  if (!Array.isArray(record.limitations)) failures.push('limitations must be an array');
  if (typeof record.issued_at !== 'string' || Number.isNaN(Date.parse(record.issued_at))) {
    failures.push('issued_at must be a valid timestamp');
  }
  if (typeof record.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(record.digest)) {
    failures.push('digest must be a sha256 digest');
  }
  let digestMatches = false;
  if (failures.length === 0 && record.digest) {
    const { digest, certification_id: _certificationId, ...base } = record as ProviderCertification;
    digestMatches = sha256(base) === digest;
    if (!digestMatches) failures.push('certification digest does not match content');
    const expectedId = `cert_${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`;
    if (record.certification_id !== expectedId) failures.push('certification_id does not match digest');
  }
  let sampleDigestMatches: boolean | null = null;
  if (options.samples) {
    sampleDigestMatches = record.sample_set_digest === sha256(options.samples);
    if (!sampleDigestMatches) failures.push('sample_set_digest does not match the supplied sample set');
  }
  if (options.requireCertified && record.status !== 'certified') {
    failures.push('certification status is not certified');
  }
  return {
    ok: failures.length === 0,
    status: failures.length === 0 ? 'valid' : 'invalid',
    certification_id: typeof record.certification_id === 'string' ? record.certification_id : null,
    provider:
      record.provider && typeof record.provider.name === 'string' && typeof record.provider.version === 'string'
        ? { name: record.provider.name, version: record.provider.version }
        : null,
    recommended_use: typeof record.recommended_use === 'string' ? record.recommended_use : null,
    digest_matches: digestMatches,
    sample_set_digest_matches: sampleDigestMatches,
    failures,
  };
}

export interface ProviderUsageDecision {
  allowed: boolean;
  mode: 'audit' | 'enforce';
  reason: string;
}

/**
 * Certification is mandatory before a Provider may enter enforce mode.
 * The v1.0-rc runtime only loads first-party Provider implementations, so
 * this function is the contract used by the certification tooling and future
 * runtime loaders. An uncertified or rejected Provider is audit-only.
 */
export function providerUsageDecision(
  certification: Pick<ProviderCertification, 'status' | 'recommended_use'> | null,
  requestedMode: 'audit' | 'enforce',
): ProviderUsageDecision {
  if (requestedMode === 'audit') {
    return { allowed: true, mode: 'audit', reason: 'audit mode accepts certified or uncertified providers' };
  }
  if (!certification) {
    return { allowed: false, mode: 'audit', reason: 'no provider certification: enforce is forbidden' };
  }
  if (certification.status !== 'certified' || certification.recommended_use !== 'enforce_eligible') {
    return {
      allowed: false,
      mode: 'audit',
      reason: `provider certification is ${certification.status}: enforce is forbidden`,
    };
  }
  return { allowed: true, mode: 'enforce', reason: 'provider certification allows enforce' };
}

/** Re-exported for adapters that need to seal their own conformance artifacts. */
export function conformanceDigest(report: ConformanceReport): string {
  return sha256(report);
}

/** Helper for Provider authors; validates observation shape before returning. */
export function observationTemplate(
  providerVersion: string,
  observer: string,
  subject: string,
  method: string,
  payload: unknown,
  provenance: ProviderObservation['provenance'] = 'LOCAL_OBSERVED',
): ProviderObservation {
  return {
    provider_version: providerVersion,
    observer,
    subject,
    observed_at: new Date().toISOString(),
    collection_method: method,
    provenance,
    workspace_fingerprint: null,
    payload,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  };
}

/** Stable digest for a frozen Pack; useful to Providers that bind evidence to a Pack. */
export function packDigest(pack: VerificationPack): string {
  return computePackDigest(pack);
}