import { sha256 } from '@assay/core';
import type {
  AnswerVerificationPayload,
  Check,
  CheckOutput,
  EvidenceProvider,
  ExecutionStatus,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
  ProviderObservation,
  Result,
} from '@assay/core';
import { collectAnswerEvidence, detectAnswerClaimDomains, summarizeClaimDomains } from './answer-evidence.js';

const PROVIDER_VERSION = '0.1.0';

export interface AnswerReferencesEvaluation {
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
  payload: Record<string, unknown>;
}

export async function evaluateAnswerReferences(
  workspace: string,
  answerPayload: AnswerVerificationPayload,
  options: { strict_outside_workspace?: boolean } = {},
): Promise<AnswerReferencesEvaluation> {
  // Request the same evidence shape the judge prompt uses so the in-process
  // cache is shared between the reference check and the semantic check.
  const result = await collectAnswerEvidence(workspace, answerPayload.answer, {
    include_snippets: true,
    strict_outside_workspace: options.strict_outside_workspace === true,
  });
  const violations = [
    ...result.missing_files.map((item) => `missing file: ${item}`),
    ...result.out_of_range_lines.map((item) => `line out of range: ${item}`),
    ...(result.scan_truncated && result.missing_routes.length > 0
      ? []
      : result.missing_routes.map((item) => `route/interface not found in workspace: ${item}`)),
  ];
  const scanIncomplete = result.scan_truncated && result.missing_routes.length > 0;
  const compositionUnresolved = result.unverified_routes.length > 0;
  const claimDomains = detectAnswerClaimDomains(answerPayload.answer);
  const claimSummary = summarizeClaimDomains(claimDomains);
  const basePayload = {
    kind: 'answer_references',
    question_digest: sha256(answerPayload.question),
    answer_digest: sha256(answerPayload.answer),
    citations: result.citations,
    route_claims: result.route_claims,
    symbols: result.symbols,
    claim_domains: claimDomains,
    missing_files: result.missing_files,
    out_of_range_lines: result.out_of_range_lines,
    missing_routes: result.missing_routes,
    unverified_routes: result.unverified_routes,
    proposed_paths: result.proposed_paths,
    outside_workspace_files: result.outside_workspace_files,
    files_scanned: result.files_scanned,
    scan_truncated: result.scan_truncated,
  };
  if (violations.length > 0) {
    return {
      result: 'FAIL',
      execution_status: 'COMPLETED',
      reason: `ANSWER_REFERENCE_NOT_FOUND: ${violations.slice(0, 8).join('; ')}`,
      payload: basePayload,
    };
  }
  if (scanIncomplete) {
    return {
      result: 'UNKNOWN',
      execution_status: 'NOT_RUN',
      reason:
        'EVIDENCE_SCAN_INCOMPLETE: workspace scan was truncated before all route/interface claims could be checked',
      payload: basePayload,
    };
  }
  if (compositionUnresolved) {
    return {
      result: 'UNKNOWN',
      execution_status: 'NOT_RUN',
      reason: `ROUTE_COMPOSITION_UNRESOLVED: ${result.unverified_routes.slice(0, 5).join(', ')} sit under a router mount or file router that the reference check cannot follow; the judge must confirm them against the sources`,
      payload: basePayload,
    };
  }
  if (result.citations.length === 0 && result.route_claims.length === 0) {
    const proposals =
      result.proposed_paths.length > 0
        ? `; the answer only proposes creating ${result.proposed_paths.slice(0, 5).join(', ')}`
        : '';
    const reason =
      claimSummary.length > 0
        ? `NO_EXPLICIT_REFERENCES: the answer makes operational claims (${claimSummary.join('; ')}) that file citations cannot cover; the judge must use observed git evidence when supplied and return UNKNOWN when it is missing`
        : `NO_EXPLICIT_REFERENCES: the answer contains no file or route claims to check${proposals}; semantic satisfaction depends on the judge`;
    return {
      result: 'PASS',
      execution_status: 'COMPLETED',
      reason,
      payload: basePayload,
    };
  }
  return {
    result: 'PASS',
    execution_status: 'COMPLETED',
    reason: `ANSWER_REFERENCES_GROUNDED: ${result.citations.length} file citation(s) and ${result.route_claims.length} route claim(s) found in the workspace`,
    payload: basePayload,
  };
}

function observation(
  ctx: ProviderContext,
  subject: string,
  payload: unknown,
  overrides: Partial<ProviderObservation> = {},
): ProviderObservation {
  return {
    provider_version: PROVIDER_VERSION,
    observer: 'assay-answer-provider',
    subject,
    observed_at: ctx.now(),
    collection_method: 'workspace_read',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
    ...overrides,
  };
}

export class AnswerProvider implements EvidenceProvider {
  readonly name = 'answer' as const;
  readonly version = PROVIDER_VERSION;

  capabilities(): ProviderCapabilities {
    return {
      observable_state: ['answer file citations', 'answer line references', 'answer interface/route claims'],
      operations: ['read workspace files', 'search workspace text'],
      required_permissions: ['read-only workspace access'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded local read; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: ['cited files and route claims are checked against the workspace only'],
    };
  }

  validate(_check: Check): void {
    // Check parameters are fixed by the built-in answer verification template.
  }

  async health(): Promise<ProviderHealth> {
    return {
      available: true,
      details: 'checks answer file/route claims against the workspace (read-only)',
    };
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const payload = ctx.answer;
    if (!payload) {
      const obs = observation(ctx, 'answer:references', {
        kind: 'answer_references',
        error: 'ANSWER_PAYLOAD_MISSING',
      });
      return {
        result: 'UNKNOWN',
        execution_status: 'NOT_RUN',
        reason: 'ANSWER_PAYLOAD_MISSING: no answer payload was supplied to the verification run',
        observations: [obs],
      };
    }
    const evaluation = await evaluateAnswerReferences(ctx.workspace, payload, {
      strict_outside_workspace: check.params.strict_outside_workspace === true,
    });
    const obs = observation(ctx, 'answer:references', evaluation.payload);
    return {
      result: evaluation.result,
      execution_status: evaluation.execution_status,
      reason: evaluation.reason,
      observations: [obs],
    };
  }
}
