import type {
  CheckResultRecord,
  Evidence,
  FingerprintRecord,
  RunMode,
  VerificationPack,
  Verdict,
  VerdictState,
  WorkspaceFingerprint,
} from './types.js';

/**
 * P4 regression assets.
 *
 * A scenario is self-contained: replay never depends on the project database
 * or the original workspace. Evidence replay re-aggregates frozen evidence;
 * environment replay additionally re-executes Providers in a one-shot
 * workspace. The two modes are never conflated.
 */
export const SCENARIO_VERSION = '0.1' as const;
export const SAMPLE_VERSION = '0.1' as const;
export const CI_POLICY_VERSION = '0.1' as const;

export type SampleOrigin = 'real' | 'synthetic' | 'injected';
export type ReplayMode = 'evidence' | 'environment';
export type SampleCategory = 'known_good' | 'known_bad' | 'adversarial';
export type ReproducibleState = 'exact' | 'workspace_differs' | 'normalized' | 'fingerprint_unavailable';

export interface RedactionRuleCount {
  rule: string;
  count: number;
}

export interface RedactionRecord {
  status: 'completed' | 'not_required';
  record_ref: string;
  rules: RedactionRuleCount[];
}

export interface ScenarioPackRef {
  id: string;
  revision: number;
  digest: string;
  spec_version: string;
}

export interface ScenarioWorkspaceFingerprintRef {
  value: string | null;
  algorithm: string | null;
  scope_digest: string | null;
}

export interface ScenarioBundleRef {
  ref: string;
  digest: string;
}

export interface ScenarioEnvSnapshot {
  workspace_fingerprint: ScenarioWorkspaceFingerprintRef;
  workspace_bundle: ScenarioBundleRef | null;
  git_head: string | null;
  runtime: {
    node: string;
    platform: string;
    arch: string;
    image_digest: string | null;
    profile: string | null;
  };
  providers: Record<string, string>;
  external_state: ScenarioBundleRef | null;
  unreproducible: string[];
}

export interface ScenarioCheckExpectation {
  check_id: string;
  result: CheckResultRecord['result'];
  execution_status: CheckResultRecord['execution_status'];
  reason: string;
}

export interface ScenarioDocument {
  scenario_version: typeof SCENARIO_VERSION;
  scenario_id: string;
  source_run: string;
  sample_origin: SampleOrigin;
  redaction: RedactionRecord;
  replay_mode: ReplayMode;
  goal: { text: string; goal_revision: number };
  pack: ScenarioPackRef;
  pack_snapshot: VerificationPack;
  evidence_bundle: ScenarioBundleRef;
  env_snapshot: ScenarioEnvSnapshot;
  expected_verdict: VerdictState;
  expected_reason: string;
  expected_failed_conditions: string[];
  expected_check_results: ScenarioCheckExpectation[];
}

export interface ScenarioEvidenceEntry extends Evidence {
  check_id: string;
  payload: unknown;
}

export interface ScenarioEvidenceBundle {
  bundle_version: typeof SCENARIO_VERSION;
  run: {
    run_id: string;
    task_id: string;
    goal_revision: number;
    pack_id: string;
    pack_revision: number;
    pack_digest: string;
    mode: RunMode;
    started_at: string;
    finished_at: string | null;
  };
  results: CheckResultRecord[];
  evidence: ScenarioEvidenceEntry[];
  fingerprints: FingerprintRecord[];
  final_fingerprint: WorkspaceFingerprint | null;
  fingerprint_evaluated: boolean;
  fingerprint_error: string | null;
  stale: boolean;
  verdict: Verdict;
  redaction: RedactionRecord;
}

export interface WorkspaceBundleFile {
  path: string;
  type: 'file' | 'symlink';
  encoding: 'base64' | 'utf8';
  content: string;
}

export interface WorkspaceBundleDocument {
  bundle_version: typeof SCENARIO_VERSION;
  files: WorkspaceBundleFile[];
  excluded_dirs: string[];
  file_count: number;
  total_bytes: number;
}

export interface SamplePackRef {
  id: string;
  revision: number;
  digest: string;
}

export interface SampleDocument {
  sample_version: typeof SAMPLE_VERSION;
  sample_id: string;
  category: SampleCategory;
  sample_origin: SampleOrigin;
  source_run: string | null;
  source_verdict: VerdictState;
  expected_verdict: VerdictState;
  expected_failed_conditions: string[];
  pack: SamplePackRef;
  replay_mode: 'environment';
  workspace_bundle: ScenarioBundleRef;
  evidence_bundle: ScenarioBundleRef;
  redaction: RedactionRecord;
  approved_by: string;
  approved_at: string;
  approval_basis: string;
  normalization: string[];
  workspace_fingerprint: string | null;
  captured_fingerprint: string | null;
  reproducible_state: ReproducibleState;
}

export interface SampleCandidate {
  candidate_version: typeof SAMPLE_VERSION;
  candidate_id: string;
  run_id: string;
  verdict: VerdictState;
  overridden: boolean;
  selected_because: string[];
  suggested_category: SampleCategory;
  sample_origin: SampleOrigin;
  pack: SamplePackRef;
  pack_snapshot: VerificationPack;
  goal: string;
  workspace_fingerprint: string | null;
  evidence_bundle_ref: string | null;
  evidence_bundle_digest: string | null;
  redaction: RedactionRecord;
  created_at: string;
}

export interface CiPolicyDocument {
  spec_version: typeof CI_POLICY_VERSION;
  block_on: VerdictState[];
}

export interface CiSideEffectReport {
  test_side_effect_checks: string[];
  isolated_workspace: string;
  source_workspace: string;
  cleaned_up: boolean;
}