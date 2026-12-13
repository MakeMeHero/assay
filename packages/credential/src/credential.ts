import {
  computeCredentialDigest,
  coverageEntryDimension,
  CREDENTIAL_VERSION,
  DEFAULT_CREDENTIAL_TTL_SECONDS,
  LOCAL_ISSUER,
  LOCAL_REGISTRY_ID,
  MAX_CREDENTIAL_TTL_SECONDS,
  newId,
  type CredentialType,
  type CredentialUsageScope,
  type ResultCredential,
  type RevocationSnapshot,
  type VerdictState,
} from '@assay/core';
import {
  validateCredentialDocument,
  validateRevocationSnapshotDocument,
} from '@assay/schemas';
import { Store, type CredentialRecord } from '@assay/storage';
import type { KeyObject } from 'node:crypto';
import { buildCoverage } from './coverage.js';
import { CredentialError } from './errors.js';
import type { KeyStore } from './keys.js';
import {
  credentialSigningInput,
  signEd25519,
  verifyEd25519,
} from './signing.js';
import {
  lookupTrustedKey,
  verifyRevocationSnapshot,
  type SnapshotVerification,
  type TrustedKeys,
} from './revocation.js';

export interface IssueCredentialOptions {
  store: Store;
  keys: KeyStore;
  runId: string;
  usageScope?: CredentialUsageScope;
  expiresInSeconds?: number;
  /** Present only when a human attestation credential is requested. */
  attestationBy?: string;
  now?: string;
  issuer?: string;
  registryId?: string;
  credentialId?: string;
  passphrase?: string;
}

function ttlSeconds(value: number | undefined): number {
  const ttl = value ?? DEFAULT_CREDENTIAL_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_CREDENTIAL_TTL_SECONDS) {
    throw new CredentialError(
      'CREDENTIAL_TTL_INVALID',
      `expires_in must be an integer between 1 and ${MAX_CREDENTIAL_TTL_SECONDS} seconds`,
      { expires_in: ttl },
    );
  }
  return ttl;
}

/**
 * Issue a result credential from an existing run.
 *
 * MACHINE_PASS is only issued when the original verdict is PASS, every
 * required check has independent evidence, and no human override exists.
 * HUMAN_ATTESTATION is a separate type and never becomes a machine PASS.
 */
export function issueCredential(options: IssueCredentialOptions): ResultCredential {
  const run = options.store.getRun(options.runId);
  if (!run) throw new CredentialError('RUN_NOT_FOUND', `Unknown run: ${options.runId}`);
  const verdict = options.store.getVerdict(options.runId);
  if (!verdict) throw new CredentialError('VERDICT_NOT_FOUND', `No verdict for run ${options.runId}`);
  const pack = options.store.getPackSnapshot(run.pack_id, run.pack_revision);
  if (!pack) {
    throw new CredentialError(
      'PACK_NOT_FOUND',
      `Missing pack snapshot ${run.pack_id}@${run.pack_revision}`,
    );
  }
  if (pack.digest !== verdict.pack_digest) {
    throw new CredentialError('PACK_DIGEST_MISMATCH', 'Pack snapshot digest does not match the verdict');
  }
  if (pack.status === 'revoked') {
    throw new CredentialError('PACK_REVOKED', `Pack ${pack.pack_id}@${pack.revision} is revoked`);
  }
  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    throw new CredentialError(
      'PACK_NOT_RUNNABLE',
      `Pack ${pack.pack_id}@${pack.revision} is ${pack.status}, not frozen or qualified`,
    );
  }

  const overrides = options.store.listOverrides(options.runId);
  const humanRequested = options.attestationBy !== undefined;
  let credentialType: CredentialType;
  let usageScope: CredentialUsageScope;

  if (humanRequested) {
    const override = overrides.at(-1);
    if (!override) {
      throw new CredentialError(
        'HUMAN_ATTESTATION_REQUIRES_OVERRIDE',
        'Human attestation requires an existing HUMAN_OVERRIDDEN record for this run',
      );
    }
    const by = (options.attestationBy ?? '').trim();
    if (by.length === 0) {
      throw new CredentialError('ATTESTATION_IDENTITY_REQUIRED', 'attestationBy must not be empty');
    }
    if (by !== override.human) {
      throw new CredentialError(
        'ATTESTATION_IDENTITY_MISMATCH',
        `attestationBy ${by} does not match the override author ${override.human}`,
      );
    }
    if (options.usageScope && options.usageScope !== 'CURRENT_TASK') {
      throw new CredentialError(
        'HUMAN_ATTESTATION_SCOPE_INVALID',
        'HUMAN_ATTESTATION is limited to CURRENT_TASK and cannot be an experience source',
      );
    }
    credentialType = 'HUMAN_ATTESTATION';
    usageScope = 'CURRENT_TASK';
  } else {
    if (overrides.length > 0) {
      throw new CredentialError(
        'HUMAN_OVERRIDDEN_CANNOT_ISSUE_MACHINE_PASS',
        'A run with a human override can only produce HUMAN_ATTESTATION',
      );
    }
    if (verdict.verdict !== 'PASS') {
      throw new CredentialError(
        'MACHINE_PASS_REQUIRES_PASS_VERDICT',
        `MACHINE_PASS requires the original verdict PASS, got ${verdict.verdict}`,
      );
    }
    credentialType = 'MACHINE_PASS';
    usageScope = options.usageScope ?? 'CURRENT_TASK';
  }

  const coverageBuild = buildCoverage({
    pack,
    verdict,
    results: options.store.listResults(options.runId),
    evidence: options.store.listEvidenceForRun(options.runId),
    resultEvidence: options.store.listResultEvidence(options.runId),
    claims: options.store.listClaims(verdict.task_id),
  });

  if (credentialType === 'MACHINE_PASS') {
    const missing = coverageBuild.required_check_ids.filter(
      (checkId) => !coverageBuild.verified_check_ids.includes(checkId),
    );
    if (missing.length > 0) {
      throw new CredentialError(
        'MACHINE_PASS_REQUIRES_INDEPENDENT_COVERAGE',
        `Required checks lack independent evidence: ${missing.join(', ')}`,
        { missing_checks: missing },
      );
    }
    if (usageScope === 'EXPERIENCE_SOURCE') {
      if (verdict.evidence_scope.freshness !== 'FRESH') {
        throw new CredentialError(
          'EXPERIENCE_SOURCE_REQUIRES_FRESH_EVIDENCE',
          `EXPERIENCE_SOURCE requires freshness FRESH, got ${verdict.evidence_scope.freshness}`,
        );
      }
      if (!verdict.evidence_scope.workspace_fingerprint) {
        throw new CredentialError(
          'EXPERIENCE_SOURCE_REQUIRES_WORKSPACE_FINGERPRINT',
          'EXPERIENCE_SOURCE requires a workspace fingerprint',
        );
      }
      if (
        !coverageBuild.context_requirements.some(
          (item) => item.required && item.dimension === 'workspace-fingerprint',
        )
      ) {
        throw new CredentialError(
          'EXPERIENCE_SOURCE_REQUIRES_CONTEXT_REQUIREMENTS',
          'EXPERIENCE_SOURCE requires a required workspace-fingerprint context dimension',
        );
      }
    }
  }

  const evidenceDigests = new Set<string>();
  for (const evidenceId of verdict.evidence_scope.evidence_ids) {
    const evidence = options.store.getEvidence(evidenceId);
    if (!evidence) {
      throw new CredentialError(
        'EVIDENCE_MISSING',
        `Verdict references missing evidence ${evidenceId}; refusing to issue a credential`,
      );
    }
    evidenceDigests.add(evidence.payload_digest);
  }

  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new CredentialError('CREDENTIAL_CLOCK_INVALID', `invalid issuance time: ${now}`);
  }
  const expiresAt = new Date(nowMs + ttlSeconds(options.expiresInSeconds) * 1000).toISOString();
  const activeKey = options.keys.ensureActive(options.passphrase);
  const privateKey = options.keys.loadPrivate(activeKey.key_id, options.passphrase);

  const unsigned: Omit<ResultCredential, 'signature'> = {
    credential_version: CREDENTIAL_VERSION,
    credential_id: options.credentialId ?? newId('cred'),
    registry_id: options.registryId ?? LOCAL_REGISTRY_ID,
    credential_type: credentialType,
    task_id: verdict.task_id,
    goal_revision: verdict.goal_revision,
    pack: {
      id: pack.pack_id,
      revision: pack.revision,
      digest: pack.digest as string,
      spec_version: pack.spec_version,
    },
    run: {
      run_id: verdict.run_id,
      created_at: verdict.created_at,
    },
    verdict: verdict.verdict as VerdictState,
    usage_scope: usageScope,
    coverage: coverageBuild.coverage,
    context_requirements: coverageBuild.context_requirements,
    evidence_digests: [...evidenceDigests].sort(),
    issued_at: now,
    expires_at: expiresAt,
    issuer: options.issuer ?? LOCAL_ISSUER,
  };

  if (credentialType === 'HUMAN_ATTESTATION') {
    const override = overrides.at(-1)!;
    unsigned.attestation = {
      by: override.human,
      reason: override.reason,
      attested_at: override.created_at,
      original_verdict: verdict.verdict,
    };
  }

  const payloadDigest = computeCredentialDigest(unsigned);
  const credential: ResultCredential = {
    ...unsigned,
    signature: {
      alg: 'ed25519',
      key_id: activeKey.key_id,
      purpose: credentialType,
      payload_digest: payloadDigest,
      value: signEd25519(privateKey, credentialSigningInput(unsigned)),
    },
  };
  validateCredentialDocument(credential);
  options.store.registerCredential(credential, options.registryId ?? LOCAL_REGISTRY_ID);
  return credential;
}

export interface VerifyCredentialOptions {
  trustedKeys: TrustedKeys;
  now?: string;
  snapshot?: RevocationSnapshot | null;
  previousSnapshot?: RevocationSnapshot | null;
}

export interface CredentialVerificationResult {
  credential_id: string;
  credential_type: string | null;
  usage_scope: string | null;
  signature_valid: boolean;
  digest_valid: boolean;
  purpose_valid: boolean;
  schema_valid: boolean;
  expired: boolean;
  revocation: SnapshotVerification | {
    snapshot_id: null;
    valid: false;
    fresh: false;
    chain_checked: false;
    chain_ok: false;
    reasons: string[];
    entry: null;
  };
  usable: boolean;
  reasons: string[];
  checked_at: string;
}

/**
 * Offline verification of signature, digest, expiry and (when a snapshot is
 * supplied) revocation state. Offline verification is never "live validity":
 * without a fresh snapshot the credential is not usable for experience reuse.
 */
export function verifyCredential(
  credential: ResultCredential,
  options: VerifyCredentialOptions,
): CredentialVerificationResult {
  const now = options.now ?? new Date().toISOString();
  if (!credential || typeof credential !== 'object') {
    return {
      credential_id: '<unknown>',
      credential_type: null,
      usage_scope: null,
      signature_valid: false,
      digest_valid: false,
      purpose_valid: false,
      schema_valid: false,
      expired: true,
      revocation: {
        snapshot_id: null,
        valid: false,
        fresh: false,
        chain_checked: false,
        chain_ok: false,
        reasons: ['REVOCATION_SNAPSHOT_MISSING'],
        entry: null,
      },
      usable: false,
      reasons: ['CREDENTIAL_INVALID: not an object'],
      checked_at: now,
    };
  }
  const reasons: string[] = [];
  let schemaValid = true;
  try {
    validateCredentialDocument(credential);
  } catch (error) {
    schemaValid = false;
    reasons.push(`CREDENTIAL_INVALID: ${(error as Error).message}`);
  }

  const credentialId = typeof credential.credential_id === 'string' ? credential.credential_id : '<unknown>';
  const digestValid =
    typeof credential.signature?.payload_digest === 'string' &&
    credential.signature.payload_digest === computeCredentialDigest(credential);
  if (!digestValid) reasons.push('CREDENTIAL_DIGEST_MISMATCH');

  const purposeValid =
    credential.signature?.purpose === credential.credential_type &&
    (credential.credential_type !== 'HUMAN_ATTESTATION' || Boolean(credential.attestation)) &&
    (credential.credential_type !== 'MACHINE_PASS' || credential.verdict === 'PASS');
  if (!purposeValid) reasons.push('SIGNATURE_PURPOSE_MISMATCH');

  const publicKey: KeyObject | null = credential.signature?.key_id
    ? lookupTrustedKey(options.trustedKeys, credential.signature.key_id)
    : null;
  if (!publicKey) reasons.push('KEY_UNTRUSTED');
  const signatureValid =
    publicKey !== null &&
    purposeValid &&
    verifyEd25519(publicKey, credentialSigningInput(credential), credential.signature?.value ?? '');
  if (!signatureValid) reasons.push('SIGNATURE_INVALID');

  const expiresMs = Date.parse(credential.expires_at);
  const nowMs = Date.parse(now);
  const expired = Number.isFinite(expiresMs) && Number.isFinite(nowMs) ? nowMs >= expiresMs : true;
  if (expired) reasons.push('CREDENTIAL_EXPIRED');

  let revocation: CredentialVerificationResult['revocation'];
  if (!options.snapshot) {
    revocation = {
      snapshot_id: null,
      valid: false,
      fresh: false,
      chain_checked: false,
      chain_ok: false,
      reasons: ['REVOCATION_SNAPSHOT_MISSING'],
      entry: null,
    };
  } else {
    const snapshotDocument = options.snapshot;
    try {
      validateRevocationSnapshotDocument(snapshotDocument);
    } catch {
      // verifyRevocationSnapshot reports the structural failure itself.
    }
    revocation = verifyRevocationSnapshot(snapshotDocument, {
      trustedKeys: options.trustedKeys,
      now,
      previousSnapshot: options.previousSnapshot ?? null,
      credentialId,
    });
  }
  reasons.push(...revocation.reasons);

  const usable =
    schemaValid &&
    digestValid &&
    purposeValid &&
    signatureValid &&
    !expired &&
    revocation.valid &&
    revocation.entry === null;

  return {
    credential_id: credentialId,
    credential_type: credential.credential_type ?? null,
    usage_scope: credential.usage_scope ?? null,
    signature_valid: signatureValid,
    digest_valid: digestValid,
    purpose_valid: purposeValid,
    schema_valid: schemaValid,
    expired,
    revocation,
    usable,
    reasons: [...new Set(reasons)].sort(),
    checked_at: now,
  };
}

export function loadCredentialRecord(store: Store, credentialId: string): CredentialRecord {
  const record = store.getCredentialRecord(credentialId);
  if (!record) throw new CredentialError('CREDENTIAL_NOT_FOUND', `Unknown credential: ${credentialId}`);
  return record;
}

export function credentialStatusDimensionBlocked(
  credential: ResultCredential,
  dimension: string,
): 'unverified' | 'excluded' | null {
  const normalized = dimension.trim();
  for (const entry of credential.coverage.unverified) {
    if (coverageEntryDimension(entry) === normalized || entry.trim() === normalized) return 'unverified';
  }
  for (const entry of credential.coverage.excluded) {
    if (coverageEntryDimension(entry) === normalized || entry.trim() === normalized) return 'excluded';
  }
  return null;
}