import {
  requirementValue,
  type CredentialUsageScope,
  type DerivedArtifact,
  type ResultCredential,
  type RevocationSnapshot,
} from '@assay/core';
import { credentialStatusDimensionBlocked, verifyCredential } from './credential.js';
import type { TrustedKeys } from './revocation.js';

export interface AssertUsableOptions {
  dimension?: string;
  target_context?: Record<string, string>;
  revocation_snapshot?: RevocationSnapshot | null;
  previous_snapshot?: RevocationSnapshot | null;
  trusted_keys?: TrustedKeys;
  now?: string;
}

export interface UsabilityDecision {
  usable: boolean;
  reason: string;
  reasons: string[];
  credential_id: string;
  dimension: string | null;
  checked_at: string;
  derived_artifacts: DerivedArtifact[];
}

function pickRevocationReason(reasons: string[]): string {
  const ordered = [
    'REVOCATION_SNAPSHOT_GAP',
    'REVOCATION_SNAPSHOT_ROLLBACK',
    'REVOCATION_SNAPSHOT_STALE',
    'REVOCATION_SNAPSHOT_NOT_YET_VALID',
    'REVOCATION_SNAPSHOT_KEY_UNTRUSTED',
    'REVOCATION_SNAPSHOT_SIGNATURE_INVALID',
    'REVOCATION_SNAPSHOT_CHAIN_MISMATCH',
    'REVOCATION_SNAPSHOT_DIGEST_MISMATCH',
    'REVOCATION_SNAPSHOT_PURPOSE_MISMATCH',
    'REVOCATION_SNAPSHOT_INVALID',
  ];
  for (const prefix of ordered) {
    const match = reasons.find((reason) => reason.startsWith(prefix));
    if (match) return prefix;
  }
  return 'REVOCATION_UNAVAILABLE';
}

/**
 * The downstream decision function required by P5.
 *
 * All three semantic inputs (dimension, target context, revocation snapshot)
 * must be present. Missing trust material also fails closed. The function
 * never treats a signature as authority: it re-checks type, verdict, scope,
 * coverage, context, expiry and revocation freshness.
 */
export function assertUsableFor(
  credential: ResultCredential,
  options: AssertUsableOptions,
): UsabilityDecision {
  const now = options.now ?? new Date().toISOString();
  if (!credential || typeof credential !== 'object') {
    return {
      usable: false,
      reason: 'CREDENTIAL_INVALID',
      reasons: ['CREDENTIAL_INVALID: not an object'],
      credential_id: '<unknown>',
      dimension: options.dimension?.trim() || null,
      checked_at: now,
      derived_artifacts: [],
    };
  }
  const dimension = options.dimension?.trim() ?? '';
  const targetContext = options.target_context;
  const snapshot = options.revocation_snapshot ?? null;
  const missing: string[] = [];
  if (dimension.length === 0) missing.push('dimension');
  if (!targetContext || typeof targetContext !== 'object' || Array.isArray(targetContext)) {
    missing.push('target_context');
  }
  if (!snapshot) missing.push('revocation_snapshot');
  const base = {
    credential_id: typeof credential.credential_id === 'string' ? credential.credential_id : '<unknown>',
    dimension: dimension.length > 0 ? dimension : null,
    checked_at: now,
  };
  if (missing.length > 0) {
    return {
      ...base,
      usable: false,
      reason: 'MISSING_INPUT',
      reasons: [`MISSING_INPUT: ${missing.join(', ')}`],
      derived_artifacts: [],
    };
  }
  if (!options.trusted_keys) {
    return {
      ...base,
      usable: false,
      reason: 'TRUST_MATERIAL_MISSING',
      reasons: ['TRUST_MATERIAL_MISSING: no trusted public keys supplied'],
      derived_artifacts: [],
    };
  }

  const snapshotDocument = snapshot as RevocationSnapshot;
  const verification = verifyCredential(credential, {
    trustedKeys: options.trusted_keys,
    now,
    snapshot: snapshotDocument,
    previousSnapshot: options.previous_snapshot ?? null,
  });
  const reasons = [...verification.reasons];

  if (credential.credential_type !== 'MACHINE_PASS') {
    return {
      ...base,
      usable: false,
      reason: 'NOT_MACHINE_PASS',
      reasons: [...reasons, 'NOT_MACHINE_PASS'].sort(),
      derived_artifacts: [],
    };
  }
  if (credential.verdict !== 'PASS') {
    return {
      ...base,
      usable: false,
      reason: 'VERDICT_NOT_PASS',
      reasons: [...reasons, 'VERDICT_NOT_PASS'].sort(),
      derived_artifacts: [],
    };
  }
  if (!verification.schema_valid || !verification.digest_valid || !verification.purpose_valid || !verification.signature_valid) {
    return {
      ...base,
      usable: false,
      reason: 'CREDENTIAL_INVALID',
      reasons,
      derived_artifacts: [],
    };
  }
  if (credential.registry_id !== snapshotDocument.registry_id) {
    return {
      ...base,
      usable: false,
      reason: 'REVOCATION_SNAPSHOT_REGISTRY_MISMATCH',
      reasons: [
        ...reasons,
        `REVOCATION_SNAPSHOT_REGISTRY_MISMATCH: credential ${credential.registry_id} vs snapshot ${snapshotDocument.registry_id}`,
      ].sort(),
      derived_artifacts: [],
    };
  }
  const expectedScope: CredentialUsageScope = 'EXPERIENCE_SOURCE';
  if (credential.usage_scope !== expectedScope) {
    return {
      ...base,
      usable: false,
      reason: 'USAGE_SCOPE_NOT_EXPERIENCE_SOURCE',
      reasons: [...reasons, 'USAGE_SCOPE_NOT_EXPERIENCE_SOURCE'].sort(),
      derived_artifacts: [],
    };
  }

  const blocked = credentialStatusDimensionBlocked(credential, dimension);
  if (blocked === 'unverified') {
    return {
      ...base,
      usable: false,
      reason: 'DIMENSION_UNVERIFIED',
      reasons: [...reasons, `DIMENSION_UNVERIFIED: ${dimension}`].sort(),
      derived_artifacts: [],
    };
  }
  if (blocked === 'excluded') {
    return {
      ...base,
      usable: false,
      reason: 'DIMENSION_EXCLUDED',
      reasons: [...reasons, `DIMENSION_EXCLUDED: ${dimension}`].sort(),
      derived_artifacts: [],
    };
  }
  const positivelyVerified = credential.coverage.verified.some(
    (item) => item.criterion === dimension || item.check === dimension,
  );
  if (!positivelyVerified) {
    return {
      ...base,
      usable: false,
      reason: 'DIMENSION_NOT_VERIFIED',
      reasons: [...reasons, `DIMENSION_NOT_VERIFIED: ${dimension}`].sort(),
      derived_artifacts: [],
    };
  }

  const requiredContext = credential.context_requirements.filter((item) => item.required);
  if (requiredContext.length === 0) {
    return {
      ...base,
      usable: false,
      reason: 'CONTEXT_REQUIREMENTS_MISSING',
      reasons: [...reasons, 'CONTEXT_REQUIREMENTS_MISSING'].sort(),
      derived_artifacts: [],
    };
  }
  for (const requirement of requiredContext) {
    const expected = requirementValue(requirement);
    const actual = targetContext?.[requirement.dimension];
    if (expected === null) {
      return {
        ...base,
        usable: false,
        reason: 'CONTEXT_REQUIREMENT_INVALID',
        reasons: [...reasons, `CONTEXT_REQUIREMENT_INVALID: ${requirement.dimension}`].sort(),
        derived_artifacts: [],
      };
    }
    if (actual === undefined) {
      return {
        ...base,
        usable: false,
        reason: 'CONTEXT_DIMENSION_MISSING',
        reasons: [...reasons, `CONTEXT_DIMENSION_MISSING: ${requirement.dimension}`].sort(),
        derived_artifacts: [],
      };
    }
    if (actual !== expected) {
      return {
        ...base,
        usable: false,
        reason: 'CONTEXT_MISMATCH',
        reasons: [...reasons, `CONTEXT_MISMATCH: ${requirement.dimension}`].sort(),
        derived_artifacts: [],
      };
    }
  }

  if (verification.expired) {
    return {
      ...base,
      usable: false,
      reason: 'CREDENTIAL_EXPIRED',
      reasons: [...reasons, 'CREDENTIAL_EXPIRED'].sort(),
      derived_artifacts: [],
    };
  }

  if (verification.revocation.entry) {
    return {
      ...base,
      usable: false,
      reason: verification.revocation.entry.status === 'revoked' ? 'CREDENTIAL_REVOKED' : 'CREDENTIAL_SUPERSEDED',
      reasons,
      derived_artifacts: verification.revocation.entry.derived_artifacts,
    };
  }
  if (!verification.revocation.valid) {
    return {
      ...base,
      usable: false,
      reason: pickRevocationReason(reasons),
      reasons,
      derived_artifacts: [],
    };
  }

  return {
    ...base,
    usable: true,
    reason: 'USABLE',
    reasons: [],
    derived_artifacts: [],
  };
}