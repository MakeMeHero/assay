export const ENTERPRISE_VERSION = '0.1.0' as const;

export type PrincipalKind = 'user' | 'runner' | 'service';
export type PrincipalStatus = 'active' | 'revoked';
export type RunnerStatus = 'active' | 'revoked';
export type EnterpriseJobStatus = 'queued' | 'claimed' | 'completed' | 'failed';
export type EnterpriseArtifactKind = 'data' | 'evidence' | 'pack' | 'key' | 'report';
export type AuditOutcome = 'allowed' | 'denied';

export interface EnterpriseTenant {
  tenant_id: string;
  name: string;
  status: 'active' | 'suspended';
  created_at: string;
}

export interface EnterprisePrincipal {
  principal_id: string;
  tenant_id: string;
  kind: PrincipalKind;
  name: string;
  scopes: string[];
  status: PrincipalStatus;
  created_at: string;
  revoked_at: string | null;
}

export interface Actor {
  principal_id: string;
  tenant_id: string;
  kind: PrincipalKind;
  name: string;
  scopes: string[];
  runner_id?: string;
}

export interface EnterpriseRunner {
  runner_id: string;
  tenant_id: string;
  principal_id: string;
  name: string;
  status: RunnerStatus;
  registered_at: string;
  last_heartbeat_at: string;
  revoked_at: string | null;
}

export interface EnterpriseJob {
  job_id: string;
  tenant_id: string;
  kind: string;
  payload: unknown;
  status: EnterpriseJobStatus;
  runner_id: string | null;
  result: unknown;
  created_at: string;
  claimed_at: string | null;
  completed_at: string | null;
}

export interface EnterpriseArtifact {
  artifact_id: string;
  tenant_id: string;
  kind: EnterpriseArtifactKind;
  ref: string;
  content: unknown;
  digest: string;
  created_at: string;
  expires_at: string | null;
}

export interface SecretLease {
  lease_id: string;
  tenant_id: string;
  runner_id: string;
  scope: string;
  secret_digest: string;
  hint: string;
  issued_at: string;
  expires_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
}

export interface EnterpriseAuditEntry {
  sequence: number;
  tenant_id: string;
  actor_id: string;
  actor_kind: PrincipalKind;
  action: string;
  target: string;
  outcome: AuditOutcome;
  at: string;
  detail: unknown;
  previous_digest: string | null;
  digest: string;
}

export interface RetentionPolicy {
  tenant_id: string;
  artifact_kind: EnterpriseArtifactKind;
  retention_days: number;
  updated_at: string;
}

export type EnterpriseErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'SCOPE_DENIED'
  | 'TENANT_MISMATCH'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RUNNER_REVOKED'
  | 'RUNNER_STALE'
  | 'LEASE_EXPIRED'
  | 'LEASE_REVOKED'
  | 'INVALID_INPUT'
  | 'AUDIT_CHAIN_INVALID';

export class EnterpriseError extends Error {
  readonly code: EnterpriseErrorCode;
  readonly status: number;
  constructor(code: EnterpriseErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'EnterpriseError';
    this.code = code;
    this.status = status;
  }
}

export const ALL_SCOPES = [
  'admin',
  'tenant:manage',
  'principal:manage',
  'runner:manage',
  'job:create',
  'job:execute',
  'artifact:read',
  'artifact:write',
  'secret:lease',
  'audit:export',
  'retention:manage',
] as const;

export const DEFAULT_ADMIN_SCOPES: string[] = [...ALL_SCOPES];