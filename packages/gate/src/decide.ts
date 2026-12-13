import { sha256 } from '@assay/core';
import type {
  GateCheckResult,
  GateDecision,
  GateFeedback,
  GateMissingCondition,
  GateReason,
  GateRequest,
  RemediationBudget,
} from './types.js';
import { normalizeBudget } from './types.js';

const MAX_FEEDBACK_CONDITIONS = 20;

export function failureReasonCode(reason: string): string {
  const code = reason.split(':', 1)[0]?.trim() ?? '';
  return (code.length > 0 ? code : 'UNKNOWN').slice(0, 80);
}

export function computeFailureSignature(
  results: GateCheckResult[],
  evidenceScopeDigest: string | null,
): string | null {
  const conditions = results
    .filter((result) => result.actual !== 'PASS')
    .map((result) => ({
      check_id: result.check_id,
      actual: result.actual,
      reason_code: failureReasonCode(result.reason),
    }))
    .sort((left, right) => (left.check_id < right.check_id ? -1 : left.check_id > right.check_id ? 1 : 0));
  if (conditions.length === 0) return null;
  return sha256({ version: 1, conditions, evidence_scope_digest: evidenceScopeDigest });
}

export interface GateIdempotencyInput {
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  completion_request_id: string;
  workspace_fingerprint: string | null;
  requested_mode: string;
  host: GateRequest['host'];
}

export function gateIdempotencyKey(request: GateIdempotencyInput): string {
  return sha256({
    version: 1,
    task_id: request.task_id,
    goal_revision: request.goal_revision,
    pack_id: request.pack_id,
    pack_revision: request.pack_revision,
    pack_digest: request.pack_digest,
    completion_request_id: request.completion_request_id,
    workspace_fingerprint: request.workspace_fingerprint,
    requested_mode: request.requested_mode,
    host: request.host.host,
    host_hook_enabled: request.host.hook_enabled,
    host_can_block_stop: request.host.can_block_stop,
    host_can_resume_same_context: request.host.can_resume_same_context,
  });
}

function missingConditions(results: GateCheckResult[]): GateMissingCondition[] {
  const failing = results.filter((result) => result.actual !== 'PASS');
  const required = failing.filter((result) => result.required);
  const source = required.length > 0 ? required : failing;
  return source.slice(0, MAX_FEEDBACK_CONDITIONS).map((result) => ({
    check_id: result.check_id,
    criterion_id: result.criterion_id,
    expected: result.expected,
    actual: result.actual,
    execution_status: result.execution_status,
    reason: result.reason,
    evidence_refs: result.evidence_refs,
  }));
}

function summarize(verdict: GateDecision['verdict'], missing: GateMissingCondition[]): string {
  if (verdict === 'PASS') return '全部必需条件已通过。';
  if (verdict === 'FAILED') {
    return `验证未通过：${missing.length} 个缺失条件。只修复这些条件，不要重跑全部写操作。`;
  }
  return `无法完成验证：${missing.length} 个条件缺少可靠证据或执行未完成。`;
}

function feedbackFor(
  request: GateRequest,
  verdict: GateDecision['verdict'],
  label: string,
): GateFeedback {
  const missing = missingConditions(request.results);
  if (verdict !== 'PASS' && missing.length === 0) {
    missing.push({
      check_id: '<verdict>',
      criterion_id: '<unknown>',
      expected: 'PASS',
      actual: 'UNKNOWN',
      execution_status: 'NOT_RUN',
      reason: `verdict ${verdict} without a non-PASS check record`,
      evidence_refs: [],
    });
  }
  return {
    summary: summarize(verdict, missing),
    missing_conditions: missing,
    next_action:
      '门禁只会重新验证，不会重放历史写操作。请根据缺失条件的 reason 与证据引用提出并执行新的修复动作；需要写操作时使用任务 ID 或幂等键。',
    display_label: label,
  };
}

/**
 * Pure completion-gate decision.
 *
 * The decision is derived only from the verdict, run mode, host capability,
 * remediation budget and failure history; it never mutates the workspace and
 * never replays Agent actions. A PASS is the only outcome that may be shown as
 * verified. An enforce-mode FAILED can never become `allow` as long as the host
 * can actually block and resume; degrading the host downgrades the decision to
 * an explicit "not enforced / not verified" allow.
 */
export function decide(request: GateRequest): GateDecision {
  const budget: RemediationBudget = normalizeBudget(request.budget);
  const reasons: GateReason[] = [];
  let mode = request.requested_mode;
  let verdict = request.verdict;

  if (verdict === 'PASS' && request.coverage.uncovered_criteria.length > 0) {
    verdict = 'UNKNOWN';
    reasons.push({
      code: 'INCONSISTENT_VERDICT',
      message: `PASS verdict has uncovered required criteria: ${request.coverage.uncovered_criteria.join(', ')}`,
    });
  }

  if (mode === 'enforce' && (!request.pack_qualified || request.qualification_recommended_use !== 'enforce_eligible')) {
    mode = 'audit';
    reasons.push({
      code: 'PACK_NOT_ENFORCE_ELIGIBLE',
      message: 'enforce requires a qualified Pack with recommended_use=enforce_eligible; falling back to audit',
    });
  }

  const hostEnforceCapable =
    request.host.hook_enabled && request.host.can_block_stop && request.host.can_resume_same_context;
  const enforced = mode === 'enforce' && hostEnforceCapable;
  if (mode === 'enforce' && !hostEnforceCapable) {
    reasons.push({
      code: 'HOST_CAPABILITY_DEGRADED',
      message: `host ${request.host.host} cannot enforce completion (hook_enabled=${request.host.hook_enabled}, can_block_stop=${request.host.can_block_stop}, can_resume_same_context=${request.host.can_resume_same_context})`,
    });
  }

  const failureSignature = computeFailureSignature(request.results, request.evidence_scope_digest);
  const idempotencyKey = gateIdempotencyKey(request);
  const base = {
    mode,
    enforced,
    verdict,
    coverage: request.coverage,
    idempotency_key: idempotencyKey,
    failure_signature: failureSignature,
    reasons,
  };

  if (verdict === 'PASS') {
    reasons.push({ code: 'VERDICT_PASS', message: 'all required conditions passed' });
    return {
      ...base,
      action: 'allow',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'verified',
      feedback: feedbackFor(request, verdict, '已验证（PASS）'),
    };
  }

  if (mode === 'audit') {
    const label =
      verdict === 'FAILED'
        ? '未通过强制验证（audit 模式，未阻断）'
        : '未验证（audit 模式，未阻断）';
    reasons.push({
      code: 'AUDIT_NON_BLOCKING',
      message: `audit mode records ${verdict} without blocking; this completion is not verified`,
    });
    return {
      ...base,
      action: 'allow',
      remediation_round: request.usage.remediation_rounds,
      completion_status: verdict === 'FAILED' ? 'failed_unverified' : 'unknown_unverified',
      feedback: feedbackFor(request, verdict, label),
    };
  }

  if (!enforced) {
    reasons.push({
      code: 'HOST_CANNOT_ENFORCE',
      message: 'enforce was requested but the host cannot block the stop event; completion is not verified',
    });
    return {
      ...base,
      action: 'allow',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'unverified',
      feedback: feedbackFor(request, verdict, '未强制/未验证（宿主不具备强制力）'),
    };
  }

  if (verdict === 'UNKNOWN') {
    reasons.push({
      code: 'UNKNOWN_REQUIRES_REVIEW',
      message: 'insufficient evidence cannot trigger automatic repair; request human review',
    });
    return {
      ...base,
      action: 'request_review',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'needs_review',
      feedback: feedbackFor(request, verdict, '未验证，需人工确认'),
    };
  }

  const repeated =
    request.usage.remediation_rounds >= 1 &&
    request.usage.failure_signature !== null &&
    failureSignature === request.usage.failure_signature;
  if (repeated) {
    reasons.push({
      code: 'REPEATED_FAILURE_SIGNATURE',
      message: 'the same failure signature repeated; do not consume another automatic repair round',
    });
    return {
      ...base,
      action: 'request_review',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'needs_review',
      feedback: feedbackFor(request, verdict, '相同失败重复出现，转人工确认'),
    };
  }

  if (request.usage.remediation_rounds >= budget.max_rounds) {
    reasons.push({
      code: 'REMEDIATION_ROUNDS_EXHAUSTED',
      message: `automatic repair rounds exhausted: ${request.usage.remediation_rounds}/${budget.max_rounds}`,
    });
    return {
      ...base,
      action: 'request_review',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'needs_review',
      feedback: feedbackFor(request, verdict, '自动修复轮数已用尽，转人工确认'),
    };
  }

  if (request.usage.elapsed_ms >= budget.max_elapsed_ms) {
    reasons.push({
      code: 'REMEDIATION_TIME_EXHAUSTED',
      message: `automatic repair time exhausted: ${request.usage.elapsed_ms}/${budget.max_elapsed_ms} ms`,
    });
    return {
      ...base,
      action: 'request_review',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'needs_review',
      feedback: feedbackFor(request, verdict, '自动修复时间已用尽，转人工确认'),
    };
  }

  if (request.usage.tokens >= budget.max_tokens) {
    reasons.push({
      code: 'REMEDIATION_TOKENS_EXHAUSTED',
      message: `automatic repair token budget exhausted: ${request.usage.tokens}/${budget.max_tokens}`,
    });
    return {
      ...base,
      action: 'request_review',
      remediation_round: request.usage.remediation_rounds,
      completion_status: 'needs_review',
      feedback: feedbackFor(request, verdict, '自动修复 Token 预算已用尽，转人工确认'),
    };
  }

  const round = request.usage.remediation_rounds + 1;
  reasons.push({
    code: 'REMEDIATE_IN_CONTEXT',
    message: `repair round ${round}/${budget.max_rounds}; feedback contains only missing conditions`,
  });
  return {
    ...base,
    action: 'deny_continue',
    remediation_round: round,
    completion_status: 'needs_review',
    feedback: feedbackFor(request, verdict, `验证失败，回到原任务上下文修复（第 ${round}/${budget.max_rounds} 轮）`),
  };
}

export interface SafeDecisionResult {
  decision: GateDecision;
  error: string | null;
}

/**
 * Gate failures must never look like PASS and must never leave the host unable
 * to stop. The caller records the error and shows "not verified".
 */
export function decideSafe(request: GateRequest): SafeDecisionResult {
  try {
    return { decision: decide(request), error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      decision: {
        action: 'allow',
        mode: request.requested_mode === 'enforce' ? 'enforce' : 'audit',
        enforced: false,
        verdict: 'UNKNOWN',
        feedback: {
          summary: `门禁自身故障，未验证：${message}`,
          missing_conditions: [],
          next_action: '修复 Assay 配置后重新请求验证；不要把本次完成显示为已验证。',
          display_label: '门禁故障，未强制/未验证',
        },
        coverage: request.coverage,
        remediation_round: request.usage.remediation_rounds,
        idempotency_key: 'unavailable:gate-error',
        failure_signature: null,
        completion_status: 'unverified',
        reasons: [{ code: 'GATE_INTERNAL_ERROR', message }],
      },
      error: message,
    };
  }
}