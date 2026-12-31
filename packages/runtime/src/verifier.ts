import {
  newId,
  type AnswerJudgment,
  type AnswerVerificationPayload,
  type Check,
  type CheckOutput,
  type CheckResultRecord,
  type Evidence,
  type ExecutionStatus,
  type FingerprintRecord,
  type JudgeConfig,
  type ProviderContext,
  type ProviderObservation,
  type Result,
  type VerificationPack,
  type Verdict,
  type WorkspaceFingerprint,
} from '@assay/core';
import { aggregate, type CheckOutcome } from './aggregate.js';
import { EvidenceStore } from './evidence-store.js';
import {
  createFingerprintDigestCache,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  packFingerprintScope,
  type FingerprintDigestCache,
} from './fingerprint.js';

export class ProviderPermissionError extends Error {
  readonly code = 'PERMISSION_DENIED';
  constructor(message: string) {
    super(message);
    this.name = 'ProviderPermissionError';
  }
}

export class ProviderTimeoutError extends Error {
  readonly code = 'TIMED_OUT';
  constructor(message: string) {
    super(message);
    this.name = 'ProviderTimeoutError';
  }
}

export class ProviderConfigError extends Error {
  readonly code = 'PROVIDER_CONFIG_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'ProviderConfigError';
  }
}

export interface CollectingProvider {
  name: string;
  version: string;
  validate(check: Check, ctx: Pick<ProviderContext, 'workspace' | 'allowed_roots' | 'pack' | 'pack_dir'>): Promise<void> | void;
  collect(check: Check, ctx: ProviderContext): Promise<CheckOutput>;
}

export interface VerifierOptions {
  pack: VerificationPack;
  workspace: string;
  allowedRoots: string[];
  packDir: string;
  runId: string;
  evidenceStore: EvidenceStore;
  providers: Map<string, CollectingProvider>;
  now?: () => string;
  signal?: AbortSignal;
  answer?: AnswerVerificationPayload;
  judge?: JudgeConfig;
  hostJudgment?: AnswerJudgment;
  hostJudgmentIssued?: boolean;
  /** Fingerprint computed by the caller before the run (e.g. for the gate idempotency key). */
  initialFingerprint?: WorkspaceFingerprint;
  /** Per-file digest cache that produced initialFingerprint, reused for the final fingerprint. */
  initialFingerprintCache?: FingerprintDigestCache;
}

export interface VerificationOutcome {
  verdict: Verdict;
  outcomes: CheckOutcome[];
  fingerprints: FingerprintRecord[];
}

const VALID_RESULTS: Result[] = ['PASS', 'FAIL', 'UNKNOWN'];
const VALID_STATUSES: ExecutionStatus[] = [
  'COMPLETED',
  'TIMED_OUT',
  'PERMISSION_DENIED',
  'PROVIDER_ERROR',
  'NOT_RUN',
];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 2000);
  return String(error).slice(0, 2000);
}

function classifyError(error: unknown): { status: ExecutionStatus; code: string } {
  if (error instanceof ProviderPermissionError) return { status: 'PERMISSION_DENIED', code: 'PERMISSION_DENIED' };
  if (error instanceof ProviderTimeoutError) return { status: 'TIMED_OUT', code: 'TIMED_OUT' };
  const message = errorMessage(error);
  const name = error instanceof Error ? error.name : '';
  const code = (error as { code?: unknown } | null)?.code;
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'TIMED_OUT') {
    return { status: 'TIMED_OUT', code: 'TIMED_OUT' };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { status: 'PERMISSION_DENIED', code: 'PERMISSION_DENIED' };
  }
  return { status: 'PROVIDER_ERROR', code: 'PROVIDER_ERROR' };
}

export class Verifier {
  private readonly options: Required<Pick<VerifierOptions, 'now'>> & VerifierOptions;

  constructor(options: VerifierOptions) {
    this.options = { ...options, now: options.now ?? (() => new Date().toISOString()) };
  }

  async run(): Promise<VerificationOutcome> {
    const { pack, providers } = this.options;
    const fingerprintScope = packFingerprintScope(pack);
    const fingerprintEvaluated = fingerprintScope !== null;
    const fingerprintCache = this.options.initialFingerprintCache ?? createFingerprintDigestCache();
    let initialFingerprint: WorkspaceFingerprint | null = null;
    let fingerprintError: string | null = null;

    if (fingerprintScope) {
      if (this.options.initialFingerprint) {
        initialFingerprint = this.options.initialFingerprint;
        if (initialFingerprint.file_count === 0) {
          initialFingerprint = null;
          fingerprintError = 'EMPTY_FINGERPRINT_SCOPE: fingerprint.include matched no files';
        }
      } else {
        try {
          initialFingerprint = await computeWorkspaceFingerprint({
            workspace: this.options.workspace,
            allowedRoots: this.options.allowedRoots,
            include: fingerprintScope.include,
            exclude: fingerprintScope.exclude,
            environmentDigest: computePackEnvironmentDigest(pack),
            signal: this.options.signal,
            digestCache: fingerprintCache,
          });
          if (initialFingerprint.file_count === 0) {
            initialFingerprint = null;
            fingerprintError = 'EMPTY_FINGERPRINT_SCOPE: fingerprint.include matched no files';
          }
        } catch (error) {
          fingerprintError = errorMessage(error);
        }
      }
    }

    const results = new Array<CheckOutcome | null>(pack.checks.length).fill(null);
    let cursor = 0;
    const concurrency = Math.max(1, Math.min(pack.policy.max_concurrency, pack.checks.length));
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (this.options.signal?.aborted) return;
        const index = cursor;
        cursor += 1;
        if (index >= pack.checks.length) return;
        const check = pack.checks[index];
        if (!check) return;
        results[index] = await this.runCheck(check, providers.get(check.provider));
      }
    });
    await Promise.all(workers);
    const outcomes = results.filter((outcome): outcome is CheckOutcome => outcome !== null);
    let fingerprint: WorkspaceFingerprint | null = null;
    let stale = false;

    if (fingerprintScope) {
      if (!fingerprintError) {
        try {
          fingerprint = await computeWorkspaceFingerprint({
            workspace: this.options.workspace,
            allowedRoots: this.options.allowedRoots,
            include: fingerprintScope.include,
            exclude: fingerprintScope.exclude,
            environmentDigest: computePackEnvironmentDigest(pack),
            signal: this.options.signal,
            digestCache: fingerprintCache,
          });
          if (fingerprint.file_count === 0) {
            fingerprint = null;
            fingerprintError = 'EMPTY_FINGERPRINT_SCOPE: fingerprint.include matched no files';
          }
        } catch (error) {
          fingerprintError = errorMessage(error);
        }
      }

      if (fingerprintError) {
        for (const outcome of outcomes) {
          if (outcome.record.result !== 'UNKNOWN' || outcome.record.execution_status === 'COMPLETED') {
            outcome.record.result = 'UNKNOWN';
            outcome.record.execution_status = 'NOT_RUN';
            outcome.record.reason = `FINGERPRINT_UNAVAILABLE: ${fingerprintError}`;
          }
        }
      } else if (fingerprint) {
        if (initialFingerprint && initialFingerprint.fingerprint !== fingerprint.fingerprint) {
          stale = true;
          for (const outcome of outcomes) {
            if (outcome.record.result !== 'UNKNOWN' || outcome.record.execution_status === 'COMPLETED') {
              outcome.record.result = 'UNKNOWN';
              outcome.record.execution_status = 'NOT_RUN';
              outcome.record.reason =
                `WORKSPACE_CHANGED_DURING_VERIFICATION: fingerprint changed from ${initialFingerprint.fingerprint} to ${fingerprint.fingerprint}`;
            }
          }
        }

        for (const outcome of outcomes) {
          const observed = outcome.evidence
            .map((evidence) => evidence.workspace_fingerprint)
            .filter((value): value is string => typeof value === 'string');
          if (observed.length > 0 && observed.some((value) => value !== fingerprint?.fingerprint)) {
            stale = true;
            // Keep a more specific provider reason (for example
            // WORKSPACE_CHANGED_DURING_TEST); only override a result that still
            // claims PASS/FAIL.
            if (outcome.record.result !== 'UNKNOWN') {
              outcome.record.result = 'UNKNOWN';
              outcome.record.execution_status = 'NOT_RUN';
              outcome.record.reason = `STALE_EVIDENCE: evidence fingerprint ${observed.join(', ')} does not match final workspace fingerprint ${fingerprint.fingerprint}`;
            }
          }
        }
      }
    }

    const verdict = aggregate({
      pack,
      runId: this.options.runId,
      outcomes,
      now: this.options.now(),
      fingerprint,
      fingerprintEvaluated,
      fingerprintError,
      stale,
    });
    return {
      verdict,
      outcomes,
      fingerprints: outcomes.flatMap((outcome) => outcome.fingerprints),
    };
  }

  private context(check: Check, signal: AbortSignal): ProviderContext {
    return {
      workspace: this.options.workspace,
      allowed_roots: this.options.allowedRoots,
      pack_dir: this.options.packDir,
      run_id: this.options.runId,
      task_id: this.options.pack.task_id,
      pack: this.options.pack,
      signal,
      now: this.options.now,
      ...(this.options.answer ? { answer: this.options.answer } : {}),
      ...(this.options.judge ? { judge: this.options.judge } : {}),
      ...(this.options.hostJudgment ? { hostJudgment: this.options.hostJudgment } : {}),
      ...(this.options.hostJudgmentIssued !== undefined ? { hostJudgmentIssued: this.options.hostJudgmentIssued } : {}),
    };
  }

  private async makeEvidence(
    check: Check,
    observation: ProviderObservation,
    providerVersion: string,
  ): Promise<{ evidence: Evidence; fingerprint: FingerprintRecord | null }> {
    const evidenceId = newId('ev');
    const stored = await this.options.evidenceStore.write(this.options.runId, evidenceId, observation.payload);
    const workspaceFingerprint = observation.workspace_fingerprint ?? observation.fingerprint?.fingerprint ?? null;
    const evidence: Evidence = {
      spec_version: this.options.pack.spec_version,
      evidence_id: evidenceId,
      run_id: this.options.runId,
      task_id: this.options.pack.task_id,
      pack_id: this.options.pack.pack_id,
      pack_revision: this.options.pack.revision,
      provider: check.provider,
      provider_version: providerVersion,
      observer: observation.observer,
      subject: observation.subject,
      observed_at: observation.observed_at ?? this.options.now(),
      collection_method: observation.collection_method,
      provenance: observation.provenance,
      workspace_fingerprint: workspaceFingerprint,
      payload_ref: stored.payload_ref,
      payload_digest: stored.payload_digest,
      independently_observed: observation.independently_observed,
      self_reported: observation.self_reported,
      redaction_status: observation.redaction_status,
      collection_error: observation.collection_error,
    };
    try {
      await this.options.evidenceStore.readVerified(evidence);
    } catch (error) {
      evidence.collection_error = {
        code: 'EVIDENCE_DIGEST_MISMATCH',
        message: errorMessage(error),
      };
    }
    const fingerprint: FingerprintRecord | null =
      observation.fingerprint && workspaceFingerprint
        ? {
            fingerprint_id: newId('fp'),
            run_id: this.options.runId,
            evidence_id: evidenceId,
            fingerprint: workspaceFingerprint,
            version: observation.fingerprint.version,
            scope_digest: observation.fingerprint.scope_digest,
            file_count: observation.fingerprint.file_count,
            coverage_gaps: observation.fingerprint.coverage_gaps,
            created_at: this.options.now(),
          }
        : null;
    return { evidence, fingerprint };
  }

  private syntheticObservation(
    check: Check,
    status: ExecutionStatus,
    code: string,
    message: string,
  ): ProviderObservation {
    return {
      provider_version: 'runtime',
      observer: 'assay-runtime',
      subject: `check:${check.id}`,
      observed_at: this.options.now(),
      collection_method: 'runtime_error_capture',
      provenance: 'LOCAL_OBSERVED',
      workspace_fingerprint: null,
      payload: {
        check_id: check.id,
        provider: check.provider,
        execution_status: status,
        error: { code, message },
      },
      independently_observed: true,
      self_reported: false,
      redaction_status: 'NOT_REQUIRED',
      collection_error: { code, message },
    };
  }

  private hasReliableEvidence(evidence: Evidence[]): boolean {
    return evidence.some(
      (item) =>
        item.independently_observed &&
        !item.self_reported &&
        item.provenance !== 'SELF_REPORTED' &&
        item.collection_error === null,
    );
  }

  private async finalize(
    check: Check,
    output: CheckOutput,
    observations: ProviderObservation[],
    providerVersion: string,
  ): Promise<CheckOutcome> {
    let result: Result = VALID_RESULTS.includes(output.result) ? output.result : 'UNKNOWN';
    let status: ExecutionStatus = VALID_STATUSES.includes(output.execution_status)
      ? output.execution_status
      : 'PROVIDER_ERROR';
    let reason = output.reason || 'no reason supplied';

    const evidence: Evidence[] = [];
    const fingerprints: FingerprintRecord[] = [];
    let evidenceFailure: string | null = null;
    for (const observation of observations) {
      try {
        const made = await this.makeEvidence(check, observation, providerVersion);
        evidence.push(made.evidence);
        if (made.fingerprint) fingerprints.push(made.fingerprint);
      } catch (error) {
        evidenceFailure = errorMessage(error);
      }
    }

    if (evidenceFailure) {
      result = 'UNKNOWN';
      status = 'PROVIDER_ERROR';
      reason = `EVIDENCE_WRITE_FAILED: ${evidenceFailure}`;
    }

    if (result !== 'UNKNOWN' && status !== 'COMPLETED') {
      result = 'UNKNOWN';
      reason = `NON_COMPLETED_STATUS_CANNOT_PASS: ${reason}`;
    }

    if (evidence.length === 0) {
      const synthetic = this.syntheticObservation(
        check,
        output.execution_status === 'COMPLETED' ? 'NOT_RUN' : status,
        output.execution_status === 'COMPLETED' ? 'MISSING_EVIDENCE' : 'COLLECTION_ERROR',
        output.reason || 'provider produced no observation',
      );
      const made = await this.makeEvidence(check, synthetic, providerVersion);
      evidence.push(made.evidence);
      if (made.fingerprint) fingerprints.push(made.fingerprint);
      result = 'UNKNOWN';
      if (output.execution_status === 'COMPLETED') status = 'NOT_RUN';
      reason = `MISSING_EVIDENCE: ${output.reason || 'no observation supplied'}`;
    }

    if (result !== 'UNKNOWN' && !this.hasReliableEvidence(evidence)) {
      const selfReportOnly = evidence.every(
        (item) => item.self_reported || item.provenance === 'SELF_REPORTED',
      );
      result = 'UNKNOWN';
      reason = selfReportOnly
        ? 'SELF_REPORT_ONLY: autonomous claims cannot produce PASS or FAILED'
        : 'INSUFFICIENT_EVIDENCE: no independent observation without collection error';
      if (!selfReportOnly) status = 'NOT_RUN';
    }

    const record: CheckResultRecord = {
      run_id: this.options.runId,
      check_id: check.id,
      result,
      execution_status: status,
      reason,
    };
    return { record, check, evidence, fingerprints };
  }

  private async runCheck(check: Check, provider: CollectingProvider | undefined): Promise<CheckOutcome> {
    if (!provider) {
      const synthetic = this.syntheticObservation(check, 'PROVIDER_ERROR', 'PROVIDER_UNKNOWN', `No provider ${check.provider}`);
      try {
        const made = await this.makeEvidence(check, synthetic, 'unavailable');
        return {
          record: {
            run_id: this.options.runId,
            check_id: check.id,
            result: 'UNKNOWN',
            execution_status: 'PROVIDER_ERROR',
            reason: `PROVIDER_UNKNOWN: ${check.provider}`,
          },
          check,
          evidence: [made.evidence],
          fingerprints: made.fingerprint ? [made.fingerprint] : [],
        };
      } catch {
        return {
          record: {
            run_id: this.options.runId,
            check_id: check.id,
            result: 'UNKNOWN',
            execution_status: 'PROVIDER_ERROR',
            reason: `PROVIDER_UNKNOWN: ${check.provider}`,
          },
          check,
          evidence: [],
          fingerprints: [],
        };
      }
    }

    const controller = new AbortController();
    const runSignal = this.options.signal;
    const onRunAbort = (): void => controller.abort();
    if (runSignal) {
      if (runSignal.aborted) controller.abort();
      else runSignal.addEventListener('abort', onRunAbort, { once: true });
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProviderTimeoutError(`Check ${check.id} exceeded ${check.timeout_seconds}s`));
      }, check.timeout_seconds * 1000);
    });

    try {
      const output = await Promise.race([
        (async () => {
          await provider.validate(check, this.context(check, controller.signal));
          return await provider.collect(check, this.context(check, controller.signal));
        })(),
        timeout,
      ]);
      return await this.finalize(check, output, output.observations ?? [], provider.version);
    } catch (error) {
      const classified = classifyError(error);
      const code = runSignal?.aborted ? 'RUN_CANCELLED' : classified.code;
      const synthetic = this.syntheticObservation(check, classified.status, code, errorMessage(error));
      const evidence: Evidence[] = [];
      const fingerprints: FingerprintRecord[] = [];
      try {
        const made = await this.makeEvidence(check, synthetic, provider.version);
        evidence.push(made.evidence);
        if (made.fingerprint) fingerprints.push(made.fingerprint);
      } catch {
        // If even the failure record cannot be persisted, the result still stays UNKNOWN.
      }
      return {
        record: {
          run_id: this.options.runId,
          check_id: check.id,
          result: 'UNKNOWN',
          execution_status: classified.status,
          reason: `${code}: ${errorMessage(error)}`,
        },
        check,
        evidence,
        fingerprints,
      };
    } finally {
      if (timer) clearTimeout(timer);
      runSignal?.removeEventListener('abort', onRunAbort);
    }
  }
}
