export const SPEC_VERSION = '0.2.0' as const;
export const LEGACY_SPEC_VERSION = '0.1.0' as const;

export type SpecVersion = typeof LEGACY_SPEC_VERSION | typeof SPEC_VERSION;
export type TaskState =
  | 'DRAFT'
  | 'ACTIVE'
  | 'COMPLETION_REQUESTED'
  | 'VERIFYING'
  | 'VERIFIED_CLOSED'
  | 'REMEDIATING'
  | 'NEEDS_REVIEW'
  | 'UNVERIFIED_CLOSED'
  | 'HUMAN_OVERRIDDEN';
export type PackStatus = 'draft' | 'qualified' | 'frozen' | 'revoked';
export type RunMode = 'audit' | 'enforce';
export type Result = 'PASS' | 'FAIL' | 'UNKNOWN';
export type VerdictState = 'PASS' | 'FAILED' | 'UNKNOWN';
export type ExecutionStatus =
  | 'COMPLETED'
  | 'TIMED_OUT'
  | 'PERMISSION_DENIED'
  | 'PROVIDER_ERROR'
  | 'NOT_RUN';
export type Provenance =
  | 'SELF_REPORTED'
  | 'HOST_OBSERVED'
  | 'LOCAL_OBSERVED'
  | 'EXTERNAL_OBSERVED'
  | 'HUMAN_ATTESTED';
export type SideEffect = 'NONE' | 'TEST_SIDE_EFFECTS';
export type ProviderName =
  | 'file'
  | 'git'
  | 'test'
  | 'http'
  | 'browser'
  | 'database'
  | 'enterprise-api'
  | 'kubernetes'
  | 'answer'
  | 'llm_judge';

export interface JudgeConfig {
  provider: 'openai-compatible';
  base_url: string;
  model: string;
  api_key_env?: string;
  api_key_file?: string;
  temperature?: number;
  timeout_ms?: number;
  max_tokens?: number;
  max_evidence_chars?: number;
  prompt_version?: string;
  independence?: 'same_model_isolated' | 'independent_model';
}

export interface AnswerVerificationPayload {
  question: string;
  answer: string;
  context?: string;
  /** Explicit acceptance points (in the user's words) the reply must satisfy in addition to answering the question. */
  criteria?: string[];
}

export interface AnswerJudgment {
  result: 'PASS' | 'FAIL' | 'UNKNOWN';
  reason: string;
  evidence_refs: string[];
  evidence_digest?: string;
  model?: string;
}

export type AnswerIndependence = 'same_model_isolated' | 'independent_model' | 'same_model_host_isolated';

export interface BrowserProviderConfig {
  /** Page origins the browser may navigate to. */
  allowed_origins: string[];
  /** Origins allowed for page/backend cross-validation requests. */
  backend_origins?: string[];
  allow_private?: boolean;
  allow_insecure_http?: boolean;
  max_response_bytes?: number;
  max_screenshot_bytes?: number;
}

export interface PostgresConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  /** Environment variable holding the password; never written to evidence. */
  password_env: string;
  ssl?: boolean;
}

export interface DatabaseProfileConfig {
  engine: 'sqlite' | 'postgres';
  /** Workspace-relative database file (SQLite only). */
  path?: string;
  /** PostgreSQL read-only connection (PostgreSQL only). */
  connection?: PostgresConnectionConfig;
  read_only: true;
  statement_timeout_ms: number;
  max_rows: number;
  max_columns?: number;
  /** Columns whose values must be redacted before evidence persistence. */
  redact_columns: string[];
}

export interface DatabaseProviderConfig {
  profiles: Record<string, DatabaseProfileConfig>;
}

export interface EnterpriseApiProviderConfig {
  allowed_origins: string[];
  allow_private?: boolean;
  allow_insecure_http?: boolean;
  max_response_bytes?: number;
  /** Environment variable holding the bearer token; never written to evidence. */
  auth_token_env?: string;
}

export interface KubernetesClusterConfig {
  api_server: string;
  token_env: string;
  allow_insecure_http?: boolean;
  namespaces: string[];
}

export interface KubernetesProviderConfig {
  clusters: Record<string, KubernetesClusterConfig>;
}
export type RedactionStatus = 'NOT_REQUIRED' | 'REDACTED' | 'NOT_REDACTED';

export interface Task {
  task_id: string;
  goal: string;
  goal_revision: number;
  workspace: { allowed_roots: string[] };
  state: TaskState;
  created_at: string;
}

export interface Criterion {
  id: string;
  description: string;
  required: boolean;
  check_ids: string[];
}

export interface TaskContract {
  contract_id: string;
  task_id: string;
  goal_revision: number;
  criteria: Criterion[];
  invariants: Criterion[];
  scope: { include: string[]; exclude: string[] };
  digest: string | null;
  approved_by: string | null;
  approved_at: string | null;
}

export interface Check {
  id: string;
  criterion_id: string;
  provider: ProviderName;
  params: Record<string, unknown>;
  expected_result: Result;
  timeout_seconds: number;
  side_effect: SideEffect;
  required: boolean;
}

export interface TestProfile {
  command: string;
  args: string[];
  env: Record<string, string>;
  timeout_seconds: number;
  allow_network: boolean;
  min_tests?: number;
  report: {
    format: 'junit-xml' | 'json' | 'tap';
    path: string;
    required: boolean;
  };
}

export interface ProviderConfig {
  file?: { max_file_bytes?: number };
  git?: Record<string, never>;
  test?: { profiles: Record<string, TestProfile> };
  http?: {
    allowed_origins: string[];
    allow_private?: boolean;
    allow_insecure_http?: boolean;
    max_redirects?: number;
    max_response_bytes?: number;
  };
  browser?: BrowserProviderConfig;
  database?: DatabaseProviderConfig;
  'enterprise-api'?: EnterpriseApiProviderConfig;
  kubernetes?: KubernetesProviderConfig;
}

export interface FingerprintScope {
  include: string[];
  exclude: string[];
}

export interface UnverifiableRequirement {
  id: string;
  description: string;
  reason: string;
}

export interface PackQualification {
  qualified_at: string;
  qualified_by: string;
  report_digest: string;
  recommended_use: 'audit_only' | 'enforce_eligible';
}

export interface WorkspaceFingerprint {
  fingerprint: string;
  version: string;
  scope_digest: string;
  file_count: number;
  coverage_gaps: string[];
}

export interface FingerprintRecord extends WorkspaceFingerprint {
  fingerprint_id: string;
  run_id: string;
  evidence_id: string;
  created_at: string;
}

export interface VerificationPack {
  spec_version: SpecVersion;
  pack_id: string;
  revision: number;
  task_id: string;
  task_goal: string;
  contract_id: string;
  goal_revision: number;
  scope: { include: string[]; exclude: string[] };
  fingerprint?: FingerprintScope;
  unverifiable?: UnverifiableRequirement[];
  qualification?: PackQualification;
  criteria: Criterion[];
  invariants: Criterion[];
  checks: Check[];
  providers: ProviderConfig;
  evidence_policy: {
    max_payload_bytes: number;
    retention: 'digest_and_payload' | 'digest_only';
  };
  adversarial_cases: Array<{ id: string; type: string; expected: VerdictState }>;
  policy: {
    max_concurrency: number;
    mode: RunMode;
    allow_self_reported_pass: false;
  };
  digest: string | null;
  status: PackStatus;
  approved_by: string | null;
  approved_at: string | null;
}

export interface CollectionError {
  code: string;
  message: string;
}

export interface Evidence {
  spec_version: SpecVersion;
  evidence_id: string;
  run_id: string;
  task_id: string;
  pack_id: string;
  pack_revision: number;
  provider: string;
  provider_version: string;
  observer: string;
  subject: string;
  observed_at: string;
  collection_method: string;
  provenance: Provenance;
  workspace_fingerprint: string | null;
  payload_ref: string;
  payload_digest: string;
  independently_observed: boolean;
  self_reported: boolean;
  redaction_status: RedactionStatus;
  collection_error: CollectionError | null;
}

export interface ProviderObservation {
  provider_version: string;
  observer: string;
  subject: string;
  observed_at?: string;
  collection_method: string;
  provenance: Provenance;
  workspace_fingerprint?: string | null;
  fingerprint?: WorkspaceFingerprint | null;
  payload: unknown;
  independently_observed: boolean;
  self_reported: boolean;
  redaction_status: RedactionStatus;
  collection_error: CollectionError | null;
}

export interface CheckOutput {
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
  observations: ProviderObservation[];
}

export interface ProviderCapabilities {
  observable_state: string[];
  operations: string[];
  required_permissions: string[];
  read_only: boolean;
  network_access: boolean;
  side_effects: SideEffect[];
  timeout_and_retry: string;
  evidence_provenance: Provenance[];
  supported_platforms: Array<'win32' | 'darwin' | 'linux'>;
  limits: string[];
}

export interface ProviderContext {
  workspace: string;
  allowed_roots: string[];
  pack_dir: string;
  run_id: string;
  task_id: string;
  pack: VerificationPack;
  signal: AbortSignal;
  now: () => string;
  answer?: AnswerVerificationPayload;
  judge?: JudgeConfig;
  hostJudgment?: AnswerJudgment;
  /** True when the gate verified a prior stage-1 JUDGE_REQUIRED issuance; false when explicitly rejected. */
  hostJudgmentIssued?: boolean;
}

export interface ProviderHealth {
  available: boolean;
  details: string;
}

export interface EvidenceProvider {
  name: ProviderName;
  version: string;
  capabilities(): ProviderCapabilities;
  validate(check: Check, ctx: Pick<ProviderContext, 'workspace' | 'allowed_roots' | 'pack'>): Promise<void> | void;
  collect(check: Check, ctx: ProviderContext): Promise<CheckOutput>;
  health(): Promise<ProviderHealth>;
}

export interface CheckResultRecord {
  run_id: string;
  check_id: string;
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
}

export interface VerdictCoverage {
  total_checks: number;
  required_checks: number;
  optional_checks: number;
  passed: number;
  failed: number;
  unknown: number;
  uncovered_criteria: string[];
  optional_unknown_checks: string[];
}

export interface EvidenceScope {
  run_id: string;
  evidence_ids: string[];
  providers: string[];
  observed_at_start: string | null;
  observed_at_end: string | null;
  includes_self_reported: boolean;
  workspace_fingerprint: string | null;
  fingerprint_version: string | null;
  fingerprint_scope_digest: string | null;
  fingerprint_coverage_gaps: string[];
  freshness: 'FRESH' | 'STALE' | 'NOT_EVALUATED' | 'P0_NOT_EVALUATED';
}

export interface Verdict {
  spec_version: SpecVersion;
  run_id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  verdict: VerdictState;
  coverage: VerdictCoverage;
  evidence_scope: EvidenceScope;
  created_at: string;
}

export interface RunRecord {
  run_id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  mode: RunMode;
  started_at: string;
  finished_at: string | null;
}
