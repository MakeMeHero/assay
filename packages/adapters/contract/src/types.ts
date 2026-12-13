import type { AssayEvent, HostLevel } from '@assay/core';
import type { AdapterDescriptor } from '@assay/core';

export type ContractScenarioId =
  | 'normal-pass'
  | 'failed-return'
  | 'unknown-review'
  | 'hook-missing'
  | 'duplicate-completion'
  | 'fresh-completion'
  | 'payload-conflict'
  | 'gate-fault'
  | 'unsupported-version';

export const ADAPTER_CASES: readonly ContractScenarioId[] = [
  'normal-pass',
  'failed-return',
  'unknown-review',
  'hook-missing',
  'duplicate-completion',
  'fresh-completion',
  'payload-conflict',
  'gate-fault',
  'unsupported-version',
];

export type ContractAction = 'allow' | 'block' | 'request_review' | 'unverified' | 'refused' | 'error';

export interface ContractFeedbackCondition {
  check_id: string;
  criterion_id?: string;
  expected: string;
  actual: string;
  execution_status?: string;
  reason?: string;
}

export interface ContractObservation {
  scenario: ContractScenarioId;
  host: string;
  verdict: 'PASS' | 'FAILED' | 'UNKNOWN' | null;
  action: ContractAction;
  enforced: boolean;
  active_verification: boolean;
  validator_calls: number;
  run_ids: string[];
  completion_request_ids: string[];
  feedback: { summary: string; missing_conditions: ContractFeedbackCondition[] } | null;
  completion_status: string | null;
  same_context_continued: boolean;
  duplicate_detected: boolean;
  conflict: boolean;
  refused: boolean;
  degraded: boolean;
  message: string | null;
}

export function contractObservation(
  scenario: ContractScenarioId,
  overrides: Partial<Omit<ContractObservation, 'scenario'>>,
): ContractObservation {
  return {
    scenario,
    host: 'unknown',
    verdict: null,
    action: 'unverified',
    enforced: false,
    active_verification: false,
    validator_calls: 0,
    run_ids: [],
    completion_request_ids: [],
    feedback: null,
    completion_status: null,
    same_context_continued: false,
    duplicate_detected: false,
    conflict: false,
    refused: false,
    degraded: false,
    message: null,
    ...overrides,
  };
}

/**
 * An adapter under test exposes the real entry point used by its host. The
 * contract suite is not allowed to assert against a hand-written expectation;
 * every observation must come from driving the adapter's public code path.
 */
export interface ContractAdapter {
  descriptor: AdapterDescriptor;
  sampleEvents(): AssayEvent[] | Promise<AssayEvent[]>;
  run(scenario: ContractScenarioId): Promise<ContractObservation>;
}

export interface ContractCaseResult {
  id: ContractScenarioId | 'event-schema' | 'self-report-not-evidence';
  ok: boolean;
  error: string | null;
}

export interface ContractSuiteResult {
  host: string;
  adapter: string;
  adapter_version: string;
  level: HostLevel;
  cases: ContractCaseResult[];
  passed: number;
  total: number;
  ok: boolean;
}