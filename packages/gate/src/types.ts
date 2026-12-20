import type {
  ExecutionStatus,
  Result,
  RunMode,
  VerdictCoverage,
  VerdictState,
} from '@assay/core';

export type GateHostKind =
  | 'claude-code'
  | 'hermes'
  | 'deepseek-harness'
  | 'cursor'
  | 'codex'
  | 'qoder-cn'
  | 'workbuddy'
  | 'mcp-only'
  | 'cli'
  | 'other';

export interface GateHost {
  host: GateHostKind;
  host_version?: string;
  hook_enabled: boolean;
  can_block_stop: boolean;
  can_resume_same_context: boolean;
}

export interface RemediationBudget {
  max_rounds: number;
  max_elapsed_ms: number;
  max_tokens: number;
}

export const DEFAULT_REMEDIATION_BUDGET: RemediationBudget = {
  max_rounds: 2,
  max_elapsed_ms: 30 * 60 * 1000,
  max_tokens: 200_000,
};

export interface GateCheckResult {
  check_id: string;
  criterion_id: string;
  required: boolean;
  expected: Result;
  actual: Result;
  execution_status: ExecutionStatus;
  reason: string;
  evidence_refs: string[];
}

export interface GateUsage {
  remediation_rounds: number;
  failure_signature: string | null;
  repeated_signature_count: number;
  elapsed_ms: number;
  tokens: number;
}

export interface GateRequest {
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  pack_qualified: boolean;
  qualification_recommended_use: 'audit_only' | 'enforce_eligible' | null;
  completion_request_id: string;
  workspace_fingerprint: string | null;
  evidence_scope_digest: string | null;
  verdict: VerdictState;
  coverage: VerdictCoverage;
  results: GateCheckResult[];
  requested_mode: RunMode;
  host: GateHost;
  budget: RemediationBudget;
  usage: GateUsage;
}

export type GateAction = 'allow' | 'deny_continue' | 'request_review';

export type GateCompletionStatus =
  | 'verified'
  | 'failed_unverified'
  | 'unknown_unverified'
  | 'needs_review'
  | 'unverified';

export interface GateMissingCondition {
  check_id: string;
  criterion_id: string;
  expected: Result;
  actual: Result;
  execution_status: ExecutionStatus;
  reason: string;
  evidence_refs: string[];
}

export interface GateFeedback {
  summary: string;
  missing_conditions: GateMissingCondition[];
  next_action: string;
  display_label: string;
}

export interface GateReason {
  code: string;
  message: string;
}

export interface GateDecision {
  action: GateAction;
  mode: RunMode;
  enforced: boolean;
  verdict: VerdictState;
  feedback: GateFeedback;
  coverage: VerdictCoverage;
  remediation_round: number;
  idempotency_key: string;
  failure_signature: string | null;
  completion_status: GateCompletionStatus;
  reasons: GateReason[];
}

export function normalizeBudget(input?: Partial<RemediationBudget>): RemediationBudget {
  const budget = { ...DEFAULT_REMEDIATION_BUDGET, ...(input ?? {}) };
  if (!Number.isInteger(budget.max_rounds) || budget.max_rounds < 0) {
    throw new Error(`max_rounds must be a non-negative integer: ${budget.max_rounds}`);
  }
  if (!Number.isFinite(budget.max_elapsed_ms) || budget.max_elapsed_ms < 0) {
    throw new Error(`max_elapsed_ms must be a non-negative number: ${budget.max_elapsed_ms}`);
  }
  if (!Number.isFinite(budget.max_tokens) || budget.max_tokens < 0) {
    throw new Error(`max_tokens must be a non-negative number: ${budget.max_tokens}`);
  }
  return budget;
}