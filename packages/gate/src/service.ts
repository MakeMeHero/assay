import path from 'node:path';
import {
  newId,
  sha256,
  type AnswerJudgment,
  type AnswerVerificationPayload,
  type EvidenceProvider,
  type JudgeConfig,
  type RunMode,
  type VerificationPack,
  type Verdict,
  type WorkspaceFingerprint,
} from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import {
  EvidenceStore,
  Verifier,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  createFingerprintDigestCache,
  packFingerprintScope,
  type FingerprintDigestCache,
} from '@assay/runtime';
import { loadPackFile } from '@assay/schemas';
import {
  StorageError,
  Store,
  type CompletionRequestRecord,
  type RunReport,
} from '@assay/storage';
import { decideSafe, gateIdempotencyKey } from './decide.js';
import {
  normalizeBudget,
  type GateCheckResult,
  type GateDecision,
  type GateHost,
  type GateRequest,
  type GateUsage,
  type RemediationBudget,
} from './types.js';

export interface GateServiceConfig {
  database: string;
  evidenceDir: string;
  workspaceRoots: string[];
  judge?: JudgeConfig;
}

export interface GateRunInput {
  config: GateServiceConfig;
  packPath: string;
  workspace: string;
  mode: RunMode;
  completionRequestId?: string;
  expectedTaskId?: string;
  repoId?: string;
  host: GateHost;
  budget?: Partial<RemediationBudget>;
  usage?: Partial<Pick<GateUsage, 'elapsed_ms' | 'tokens'>>;
  now?: () => string;
  providers?: Map<string, EvidenceProvider>;
  store?: Store;
  actor?: string;
  answer?: AnswerVerificationPayload;
  hostJudgment?: AnswerJudgment;
  hostJudgmentIssued?: boolean;
}

export type GateRunCoreInput = Omit<GateRunInput, 'packPath'>;

export interface GateRunResult {
  run_id: string;
  decision: GateDecision;
  verdict: Verdict;
  reused: boolean;
  completion_request: CompletionRequestRecord;
  report: RunReport | null;
}

export class GateInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GateInputError';
    this.code = code;
  }
}

function prepareTaskForCompletion(store: Store, taskId: string, mode: RunMode): void {
  if (mode !== 'enforce') return;
  let task = store.getTask(taskId);
  if (!task) throw new GateInputError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
  if (task.state === 'VERIFYING') return;
  if (task.state === 'ACTIVE' || task.state === 'REMEDIATING' || task.state === 'NEEDS_REVIEW') {
    task = store.transitionTask(taskId, 'COMPLETION_REQUESTED');
  }
  if (task.state !== 'COMPLETION_REQUESTED') {
    throw new GateInputError(
      'TASK_NOT_RUNNABLE',
      `Task ${taskId} is ${task.state}; a closed or overridden task requires a new goal revision and Pack`,
    );
  }
  store.transitionTask(taskId, 'VERIFYING');
}

async function resolvePreFingerprint(
  pack: ReturnType<typeof loadPackFile>,
  workspace: string,
  roots: string[],
): Promise<{ fingerprint: WorkspaceFingerprint; cache: FingerprintDigestCache } | null> {
  const scope = packFingerprintScope(pack);
  if (!scope) return null;
  try {
    const cache = createFingerprintDigestCache();
    const fingerprint = await computeWorkspaceFingerprint({
      workspace,
      allowedRoots: roots,
      include: scope.include,
      exclude: scope.exclude,
      environmentDigest: computePackEnvironmentDigest(pack),
      digestCache: cache,
    });
    return fingerprint.file_count === 0 ? null : { fingerprint, cache };
  } catch {
    return null;
  }
}

export function evidenceScopeDigest(verdict: Verdict): string {
  return sha256({
    version: 1,
    pack_digest: verdict.pack_digest,
    workspace_fingerprint: verdict.evidence_scope.workspace_fingerprint,
    fingerprint_scope_digest: verdict.evidence_scope.fingerprint_scope_digest,
    freshness: verdict.evidence_scope.freshness,
    includes_self_reported: verdict.evidence_scope.includes_self_reported,
  });
}

function checkResultsFromReport(report: RunReport): GateCheckResult[] {
  const definitions = new Map((report.pack?.checks ?? []).map((check) => [check.id, check]));
  return report.checks.map((item) => {
    const definition = definitions.get(item.check_id);
    return {
      check_id: item.check_id,
      criterion_id: definition?.criterion_id ?? '<unknown>',
      required: definition?.required ?? true,
      expected: definition?.expected_result ?? 'PASS',
      actual: item.result,
      execution_status: item.execution_status,
      reason: item.reason,
      evidence_refs: item.evidence.map((evidence) => evidence.evidence_id),
    };
  });
}

function usageFor(store: Store, taskId: string, input: GateRunCoreInput): GateUsage {
  const prior = store.getRemediationState(taskId);
  return {
    remediation_rounds: prior?.rounds_used ?? 0,
    failure_signature: prior?.last_failure_signature ?? null,
    repeated_signature_count: prior?.repeated_signature_count ?? 0,
    elapsed_ms: Math.max(prior?.elapsed_ms ?? 0, input.usage?.elapsed_ms ?? 0),
    tokens: Math.max(prior?.tokens ?? 0, input.usage?.tokens ?? 0),
  };
}

function applyTaskOutcome(
  store: Store,
  taskId: string,
  decision: GateDecision,
  usage: GateUsage,
  now: string,
): void {
  const task = store.getTask(taskId);
  if (!task) return;
  if (task.state === 'VERIFYING') {
    if (decision.action === 'deny_continue') {
      store.transitionTask(taskId, 'REMEDIATING');
    } else if (decision.action === 'request_review') {
      store.transitionTask(taskId, 'NEEDS_REVIEW');
    } else if (decision.verdict === 'PASS') {
      store.transitionTask(taskId, 'VERIFIED_CLOSED');
    } else {
      store.transitionTask(taskId, 'UNVERIFIED_CLOSED');
    }
  }

  const current = store.getRemediationState(taskId);
  if (decision.mode !== 'enforce') return;
  const repeated = decision.reasons.some((reason) => reason.code === 'REPEATED_FAILURE_SIGNATURE');
  const next = {
    task_id: taskId,
    rounds_used: Math.max(current?.rounds_used ?? 0, decision.remediation_round),
    last_failure_signature:
      decision.action === 'deny_continue' ? decision.failure_signature : current?.last_failure_signature ?? null,
    repeated_signature_count: repeated
      ? (current?.repeated_signature_count ?? 0) + 1
      : decision.action === 'deny_continue'
        ? 1
        : current?.repeated_signature_count ?? 0,
    elapsed_ms: usage.elapsed_ms,
    tokens: usage.tokens,
    updated_at: now,
  };
  store.saveRemediationState(next);
}

function decisionFromRecord(record: CompletionRequestRecord): GateDecision | null {
  return (record.decision as GateDecision | null) ?? null;
}

/**
 * Run a completion request through verification and the gate.
 *
 * The only side effect on the workspace comes from the Pack's own checks
 * (declared TEST_SIDE_EFFECTS); the gate itself never replays Agent actions.
 * Repeating the same completion request with the same workspace fingerprint
 * returns the recorded decision instead of running verification again.
 */
export async function runGate(input: GateRunInput): Promise<GateRunResult> {
  const pack = loadPackFile(input.packPath, { requireFrozen: true });
  return runGateWithPack(pack, path.dirname(path.resolve(input.packPath)), input);
}

export async function runGateWithPack(
  pack: VerificationPack,
  packDir: string,
  input: GateRunCoreInput,
): Promise<GateRunResult> {
  const now = input.now ?? (() => new Date().toISOString());
  if (pack.task_id.length === 0 || pack.digest === null) {
    throw new GateInputError('PACK_INVALID', `Pack ${pack.pack_id}@${pack.revision} has no task or digest`);
  }
  if (input.expectedTaskId && pack.task_id !== input.expectedTaskId) {
    throw new GateInputError(
      'TASK_MISMATCH',
      `Pack ${pack.pack_id}@${pack.revision} targets task ${pack.task_id}, but the request expects ${input.expectedTaskId}`,
    );
  }
  const budget = normalizeBudget(input.budget);
  const completionRequestId = input.completionRequestId?.trim() || newId('crq');
  const store = input.store ?? new Store(input.config.database);
  const ownsStore = input.store === undefined;

  try {
    const task = store.ensureTaskForPack(pack, input.config.workspaceRoots, input.actor ?? 'assay-gate');
    store.ensureContractForPack(pack);
    store.registerPack(pack, input.actor ?? 'assay-gate');

    // The pre-run fingerprint doubles as the verifier's initial fingerprint so a
    // single gate call hashes the workspace one fewer time.
    const preFingerprint = await resolvePreFingerprint(pack, input.workspace, input.config.workspaceRoots);
    const workspaceFingerprint = preFingerprint?.fingerprint.fingerprint ?? null;
    const stableKey = gateIdempotencyKey({
      task_id: task.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
      completion_request_id: completionRequestId,
      workspace_fingerprint: workspaceFingerprint,
      requested_mode: input.mode,
      host: input.host,
    });
    // Without a workspace fingerprint the same request id cannot prove the
    // workspace is unchanged. Never reuse a recorded decision across unknown
    // state; use a one-off key for this run instead.
    const preKey = workspaceFingerprint === null
      ? sha256({ version: 1, idempotency: stableKey, nonce: newId('once') })
      : stableKey;
    const existing =
      workspaceFingerprint === null ? undefined : store.getCompletionRequestByIdempotencyKey(preKey);
    if (existing && existing.run_id && existing.decision) {
      const verdict = store.getVerdict(existing.run_id);
      if (verdict) {
        return {
          run_id: existing.run_id,
          decision: existing.decision as GateDecision,
          verdict,
          reused: true,
          completion_request: existing,
          report: store.getReport(existing.run_id),
        };
      }
    }

    prepareTaskForCompletion(store, task.task_id, input.mode);
    const runId = store.createRun(pack, input.mode);
    const evidenceStore = new EvidenceStore(
      input.config.evidenceDir,
      [input.workspace],
      pack.evidence_policy.max_payload_bytes,
    );
    await evidenceStore.init();

    const verifier = new Verifier({
      pack,
      workspace: input.workspace,
      allowedRoots: input.config.workspaceRoots,
      packDir,
      runId,
      evidenceStore,
      providers: input.providers ?? createDefaultProviders(),
      ...(preFingerprint
        ? { initialFingerprint: preFingerprint.fingerprint, initialFingerprintCache: preFingerprint.cache }
        : {}),
      now,
      ...(input.answer ? { answer: input.answer } : {}),
      ...(input.config.judge ? { judge: input.config.judge } : {}),
      ...(input.hostJudgment ? { hostJudgment: input.hostJudgment } : {}),
      ...(input.hostJudgmentIssued !== undefined ? { hostJudgmentIssued: input.hostJudgmentIssued } : {}),
    });

    let completionRecord = existing;
    if (!completionRecord) {
      try {
        completionRecord = store.insertCompletionRequest({
          id: newId('gcr'),
          task_id: task.task_id,
          goal_revision: pack.goal_revision,
          pack_id: pack.pack_id,
          pack_revision: pack.revision,
          pack_digest: pack.digest,
          completion_request_id: completionRequestId,
          mode: input.mode,
          host: input.host.host,
          repo_id: input.repoId ?? 'default',
          workspace_fingerprint: workspaceFingerprint,
          evidence_scope_digest: null,
          idempotency_key: preKey,
          run_id: null,
          verdict: null,
          action: null,
          enforced: false,
          remediation_round: 0,
          failure_signature: null,
          decision: null,
          created_at: now(),
        });
      } catch (error) {
        if (error instanceof StorageError && error.code === 'COMPLETION_REQUEST_EXISTS') {
          const raced = store.getCompletionRequestByIdempotencyKey(preKey);
          if (raced?.decision && raced.run_id) {
            const verdict = store.getVerdict(raced.run_id);
            if (verdict) {
              return {
                run_id: raced.run_id,
                decision: raced.decision as GateDecision,
                verdict,
                reused: true,
                completion_request: raced,
                report: store.getReport(raced.run_id),
              };
            }
          }
          completionRecord = raced;
        } else {
          throw error;
        }
      }
    }

    store.audit(input.actor ?? 'assay-gate', 'GATE_RUN_STARTED', runId, {
      task_id: task.task_id,
      completion_request_id: completionRequestId,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      mode: input.mode,
      host: input.host.host,
    });

    const outcome = await verifier.run();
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

    const report = store.getReport(runId);
    const usage = usageFor(store, task.task_id, input);
    const scopeDigest = evidenceScopeDigest(outcome.verdict);
    const request: GateRequest = {
      task_id: task.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
      pack_qualified: pack.status === 'qualified',
      qualification_recommended_use: pack.qualification?.recommended_use ?? null,
      completion_request_id: completionRequestId,
      workspace_fingerprint: outcome.verdict.evidence_scope.workspace_fingerprint,
      evidence_scope_digest: scopeDigest,
      verdict: outcome.verdict.verdict,
      coverage: outcome.verdict.coverage,
      results: report ? checkResultsFromReport(report) : [],
      requested_mode: input.mode,
      host: input.host,
      budget,
      usage,
    };
    const decided = decideSafe(request);
    const decision =
      workspaceFingerprint === null && decided.error === null
        ? { ...decided.decision, idempotency_key: preKey }
        : decided.decision;
    const error = decided.error;
    if (error) {
      store.audit(input.actor ?? 'assay-gate', 'GATE_INTERNAL_ERROR', runId, { message: error });
    }

    const finish = store.db.transaction(() => {
      if (completionRecord) {
        store.updateCompletionRequest(completionRecord.id, {
          run_id: runId,
          verdict: outcome.verdict.verdict,
          action: decision.action,
          enforced: decision.enforced,
          remediation_round: decision.remediation_round,
          failure_signature: decision.failure_signature,
          decision,
          workspace_fingerprint: outcome.verdict.evidence_scope.workspace_fingerprint,
          evidence_scope_digest: scopeDigest,
          idempotency_key: decision.idempotency_key,
        });
      }
      applyTaskOutcome(store, task.task_id, decision, usage, now());
    });
    finish();

    store.audit(input.actor ?? 'assay-gate', 'GATE_DECIDED', runId, {
      task_id: task.task_id,
      completion_request_id: completionRequestId,
      action: decision.action,
      mode: decision.mode,
      enforced: decision.enforced,
      verdict: decision.verdict,
      remediation_round: decision.remediation_round,
      failure_signature: decision.failure_signature,
      reasons: decision.reasons.map((reason) => reason.code),
    });

    const finalRecord = completionRecord
      ? store.getCompletionRequest(completionRecord.id)
      : store.getCompletionRequestByIdempotencyKey(decision.idempotency_key);
    if (!finalRecord) throw new StorageError('COMPLETION_REQUEST_NOT_FOUND', 'completion request was not persisted');

    return {
      run_id: runId,
      decision,
      verdict: outcome.verdict,
      reused: false,
      completion_request: finalRecord,
      report,
    };
  } catch (error) {
    const task = store.getTask(pack.task_id);
    if (task?.state === 'VERIFYING') {
      store.transitionTask(task.task_id, 'NEEDS_REVIEW');
    }
    throw error;
  } finally {
    if (ownsStore) store.close();
  }
}