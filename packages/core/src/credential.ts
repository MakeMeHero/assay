import { sha256 } from './canonical.js';
import type { SpecVersion, VerdictState } from './types.js';

/**
 * P5 trusted experience output.
 *
 * A Result Credential is an offline-verifiable statement about one machine
 * verdict. It is deliberately narrower than "the result is universally true":
 * coverage (verified / self-reported / unverified / excluded) and context
 * requirements are first-class, and revocation is only knowable up to the
 * freshness window of a signed revocation snapshot.
 */
export const CREDENTIAL_VERSION = '0.2' as const;
export const REVOCATION_SNAPSHOT_VERSION = '1.0.0' as const;
export const CONSUMPTION_CONTRACT_VERSION = '1.0.0' as const;
export const LOCAL_REGISTRY_ID = 'assay-local' as const;
export const LOCAL_ISSUER = 'assay-local' as const;

/** Local single-machine revocation snapshots must not exceed 5 minutes. */
export const MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS = 300;
export const DEFAULT_SNAPSHOT_INTERVAL_SECONDS = 300;
export const DEFAULT_CREDENTIAL_TTL_SECONDS = 24 * 60 * 60;
export const MAX_CREDENTIAL_TTL_SECONDS = 30 * 24 * 60 * 60;

export type CredentialType = 'MACHINE_PASS' | 'HUMAN_ATTESTATION';
export type CredentialUsageScope = 'CURRENT_TASK' | 'EXPERIENCE_SOURCE';
export type CredentialStatus = 'active' | 'revoked' | 'superseded' | 'expired';
export type RevocationStatus = 'revoked' | 'superseded';

export interface CredentialSignature {
  alg: 'ed25519';
  key_id: string;
  purpose: CredentialType;
  payload_digest: string;
  value: string;
}

export interface RevocationSnapshotSignature {
  alg: 'ed25519';
  key_id: string;
  purpose: 'REVOCATION_SNAPSHOT';
  payload_digest: string;
  value: string;
}

export interface CoverageVerifiedItem {
  criterion: string;
  check: string;
  provider: string;
}

export interface CoverageDescriptor {
  verified: CoverageVerifiedItem[];
  /** Agent statements only; never evidence. */
  self_reported: string[];
  /** Explicitly not covered; must participate in downstream decisions. */
  unverified: string[];
  /** Explicitly out of scope for this verification. */
  excluded: string[];
}

export interface ContextRequirement {
  dimension: string;
  value?: string;
  workspace_fingerprint?: string;
  profile_digest?: string;
  required: boolean;
}

export interface CredentialAttestation {
  by: string;
  reason: string;
  attested_at: string;
  original_verdict: VerdictState;
}

export interface CredentialPackRef {
  id: string;
  revision: number;
  digest: string;
  spec_version: SpecVersion;
}

export interface CredentialRunRef {
  run_id: string;
  created_at: string;
}

export interface ResultCredential {
  credential_version: typeof CREDENTIAL_VERSION;
  credential_id: string;
  registry_id: string;
  credential_type: CredentialType;
  task_id: string;
  goal_revision: number;
  pack: CredentialPackRef;
  run: CredentialRunRef;
  /** Original machine verdict. Never rewritten by human override. */
  verdict: VerdictState;
  usage_scope: CredentialUsageScope;
  coverage: CoverageDescriptor;
  context_requirements: ContextRequirement[];
  evidence_digests: string[];
  issued_at: string;
  expires_at: string;
  issuer: string;
  attestation?: CredentialAttestation;
  signature: CredentialSignature;
}

export interface DerivedArtifact {
  kind: string;
  ref: string;
}

export interface RevocationEntry {
  credential_id: string;
  status: RevocationStatus;
  revoked_at: string;
  reason: string;
  revoked_by: string;
  derived_artifacts: DerivedArtifact[];
}

export interface RevocationSnapshot {
  snapshot_version: typeof REVOCATION_SNAPSHOT_VERSION;
  snapshot_id: string;
  registry_id: string;
  sequence: number;
  issued_at: string;
  next_update_before: string;
  previous_snapshot_id: string | null;
  previous_snapshot_digest: string | null;
  entries: RevocationEntry[];
  issuer: string;
  signature: RevocationSnapshotSignature;
}

export interface ConsumptionDimension {
  dimension: string;
  required: boolean;
}

export interface ConsumptionContract {
  contract_version: typeof CONSUMPTION_CONTRACT_VERSION;
  downstream_id: string;
  downstream_version: string;
  credential_versions: string[];
  allowed_usage_scopes: CredentialUsageScope[];
  required_dimensions: ConsumptionDimension[];
  long_term_memory: boolean;
  on_unverified: 'reject' | 'reference_only';
  on_excluded: 'reject' | 'reference_only';
  on_snapshot_stale: 'reject';
  on_snapshot_gap: 'reject';
}

/**
 * Parsed dimension of a coverage entry. Entries produced by Assay use the
 * machine-readable prefix `dimension=<id>: <description>`; free-form entries
 * are matched literally so imported credentials remain usable.
 */
export function coverageEntryDimension(entry: string): string {
  const match = /^dimension=([^:]+):/.exec(entry);
  return match?.[1]?.trim() ?? entry.trim();
}

export function requirementValue(requirement: ContextRequirement): string | null {
  return requirement.value ?? requirement.workspace_fingerprint ?? requirement.profile_digest ?? null;
}

export function computeCredentialDigest(
  credential: ResultCredential | Omit<ResultCredential, 'signature'>,
): string {
  const { signature: _signature, ...payload } = credential as ResultCredential;
  return sha256(payload);
}

export function computeRevocationSnapshotDigest(
  snapshot: RevocationSnapshot | Omit<RevocationSnapshot, 'signature'>,
): string {
  const { signature: _signature, ...payload } = snapshot as RevocationSnapshot;
  return sha256(payload);
}