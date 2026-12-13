import {
  computeRevocationSnapshotDigest,
  DEFAULT_SNAPSHOT_INTERVAL_SECONDS,
  LOCAL_ISSUER,
  LOCAL_REGISTRY_ID,
  MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS,
  newId,
  REVOCATION_SNAPSHOT_VERSION,
  type RevocationEntry,
  type RevocationSnapshot,
  type RevocationStatus,
} from '@assay/core';
import { validateRevocationSnapshotDocument } from '@assay/schemas';
import { Store, type CredentialRecord, type CredentialRevocationRecord } from '@assay/storage';
import type { KeyObject } from 'node:crypto';
import { CredentialError } from './errors.js';
import type { KeyStore } from './keys.js';
import { revocationSnapshotSigningInput, signEd25519, verifyEd25519 } from './signing.js';

export type TrustedKeys = Map<string, KeyObject> | Record<string, KeyObject>;

export function lookupTrustedKey(trustedKeys: TrustedKeys, keyId: string): KeyObject | null {
  if (trustedKeys instanceof Map) return trustedKeys.get(keyId) ?? null;
  return trustedKeys[keyId] ?? null;
}

export interface SnapshotVerification {
  snapshot_id: string;
  valid: boolean;
  fresh: boolean;
  chain_checked: boolean;
  chain_ok: boolean;
  reasons: string[];
  entry: RevocationEntry | null;
}

export interface VerifySnapshotOptions {
  trustedKeys: TrustedKeys;
  now?: string;
  previousSnapshot?: RevocationSnapshot | null;
  credentialId?: string;
}

/**
 * Verify a signed revocation snapshot offline.
 *
 * A single fresh snapshot can prove "not listed as revoked at snapshot time".
 * Sequence continuity can only be checked when the consumer kept the previous
 * snapshot; without it, freshness plus the registry's monotonic sequence is
 * the best available offline statement.
 */
export function verifyRevocationSnapshot(
  snapshot: RevocationSnapshot,
  options: VerifySnapshotOptions,
): SnapshotVerification {
  const reasons: string[] = [];
  let schemaValid = true;
  try {
    validateRevocationSnapshotDocument(snapshot);
  } catch (error) {
    schemaValid = false;
    reasons.push(`REVOCATION_SNAPSHOT_INVALID: ${(error as Error).message}`);
  }

  const digest = computeRevocationSnapshotDigest(snapshot);
  if (snapshot.signature?.payload_digest !== digest) {
    reasons.push('REVOCATION_SNAPSHOT_DIGEST_MISMATCH');
  }
  if (snapshot.signature?.purpose !== 'REVOCATION_SNAPSHOT') {
    reasons.push('REVOCATION_SNAPSHOT_PURPOSE_MISMATCH');
  }
  const publicKey = options.trustedKeys ? lookupTrustedKey(options.trustedKeys, snapshot.signature?.key_id ?? '') : null;
  if (!publicKey) {
    reasons.push('REVOCATION_SNAPSHOT_KEY_UNTRUSTED');
  } else if (
    !verifyEd25519(publicKey, revocationSnapshotSigningInput(snapshot), snapshot.signature?.value ?? '')
  ) {
    reasons.push('REVOCATION_SNAPSHOT_SIGNATURE_INVALID');
  }

  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const issuedMs = Date.parse(snapshot.issued_at);
  const nextMs = Date.parse(snapshot.next_update_before);
  const fresh = Number.isFinite(nowMs) && Number.isFinite(issuedMs) && Number.isFinite(nextMs)
    ? nowMs >= issuedMs && nowMs < nextMs
    : false;
  if (!Number.isFinite(nowMs)) reasons.push('REVOCATION_SNAPSHOT_CLOCK_INVALID');
  else if (Number.isFinite(issuedMs) && nowMs < issuedMs) reasons.push('REVOCATION_SNAPSHOT_NOT_YET_VALID');
  else if (Number.isFinite(nextMs) && nowMs >= nextMs) reasons.push('REVOCATION_SNAPSHOT_STALE');

  let chainChecked = false;
  let chainOk = true;
  if (options.previousSnapshot) {
    chainChecked = true;
    const previous = options.previousSnapshot;
    if (snapshot.sequence !== previous.sequence + 1) {
      chainOk = false;
      reasons.push(
        snapshot.sequence > previous.sequence + 1
          ? 'REVOCATION_SNAPSHOT_GAP'
          : 'REVOCATION_SNAPSHOT_ROLLBACK',
      );
    }
    if (snapshot.previous_snapshot_id !== previous.snapshot_id) {
      chainOk = false;
      reasons.push('REVOCATION_SNAPSHOT_CHAIN_MISMATCH');
    }
    if (snapshot.previous_snapshot_digest !== computeRevocationSnapshotDigest(previous)) {
      chainOk = false;
      reasons.push('REVOCATION_SNAPSHOT_CHAIN_MISMATCH');
    }
  }

  const entry = options.credentialId
    ? snapshot.entries.find((item) => item.credential_id === options.credentialId) ?? null
    : null;
  if (entry) {
    reasons.push(entry.status === 'revoked' ? 'CREDENTIAL_REVOKED' : 'CREDENTIAL_SUPERSEDED');
  }

  const valid =
    schemaValid &&
    snapshot.signature?.payload_digest === digest &&
    snapshot.signature?.purpose === 'REVOCATION_SNAPSHOT' &&
    publicKey !== null &&
    verifyEd25519(publicKey, revocationSnapshotSigningInput(snapshot), snapshot.signature?.value ?? '') &&
    fresh &&
    chainOk;

  return {
    snapshot_id: snapshot.snapshot_id,
    valid,
    fresh,
    chain_checked: chainChecked,
    chain_ok: chainOk,
    reasons: [...new Set(reasons)].sort(),
    entry,
  };
}

export function credentialEffectiveStatus(
  record: Pick<CredentialRecord, 'status' | 'expires_at'>,
  now: string = new Date().toISOString(),
): 'active' | 'revoked' | 'superseded' | 'expired' {
  if (record.status === 'revoked' || record.status === 'superseded') return record.status;
  return Date.parse(now) >= Date.parse(record.expires_at) ? 'expired' : 'active';
}

export interface CreateSnapshotOptions {
  store: Store;
  keys: KeyStore;
  now?: string;
  intervalSeconds?: number;
  registryId?: string;
  issuer?: string;
  passphrase?: string;
}

export function createRevocationSnapshot(options: CreateSnapshotOptions): RevocationSnapshot {
  const registryId = options.registryId ?? LOCAL_REGISTRY_ID;
  const interval = options.intervalSeconds ?? DEFAULT_SNAPSHOT_INTERVAL_SECONDS;
  if (
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS
  ) {
    throw new CredentialError(
      'SNAPSHOT_INTERVAL_INVALID',
      `local snapshot interval must be an integer between 1 and ${MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS} seconds`,
      { interval },
    );
  }
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new CredentialError('SNAPSHOT_CLOCK_INVALID', `invalid snapshot time: ${now}`);
  }

  const latest = options.store.getLatestRevocationSnapshot(registryId);
  const sequence = (latest?.sequence ?? 0) + 1;
  const entries: RevocationEntry[] = options.store
    .listCredentialRevocations()
    .filter((revocation) => {
      const record = options.store.getCredentialRecord(revocation.credential_id);
      return record?.registry_id === registryId;
    })
    .map((revocation) => {
      const derived = options.store.listDerivedArtifacts(revocation.credential_id).map((item) => ({
        kind: item.kind,
        ref: item.ref,
      }));
      return {
        credential_id: revocation.credential_id,
        status: revocation.status,
        revoked_at: revocation.revoked_at,
        reason: revocation.reason,
        revoked_by: revocation.revoked_by,
        derived_artifacts: derived,
      };
    })
    .sort((left, right) => left.credential_id.localeCompare(right.credential_id));

  const activeKey = options.keys.ensureActive(options.passphrase);
  const privateKey = options.keys.loadPrivate(activeKey.key_id, options.passphrase);
  const unsigned: Omit<RevocationSnapshot, 'signature'> = {
    snapshot_version: REVOCATION_SNAPSHOT_VERSION,
    snapshot_id: newId('snap'),
    registry_id: registryId,
    sequence,
    issued_at: now,
    next_update_before: new Date(nowMs + interval * 1000).toISOString(),
    previous_snapshot_id: latest?.snapshot_id ?? null,
    previous_snapshot_digest: latest?.snapshot_digest ?? null,
    entries,
    issuer: options.issuer ?? LOCAL_ISSUER,
  };
  const payloadDigest = computeRevocationSnapshotDigest(unsigned);
  const snapshot: RevocationSnapshot = {
    ...unsigned,
    signature: {
      alg: 'ed25519',
      key_id: activeKey.key_id,
      purpose: 'REVOCATION_SNAPSHOT',
      payload_digest: payloadDigest,
      value: signEd25519(privateKey, revocationSnapshotSigningInput(unsigned)),
    },
  };
  validateRevocationSnapshotDocument(snapshot);
  options.store.insertRevocationSnapshot(snapshot);
  return snapshot;
}

export interface RevokeCredentialOptions {
  store: Store;
  keys: KeyStore;
  credentialId: string;
  reason: string;
  by: string;
  status?: RevocationStatus;
  now?: string;
  createSnapshot?: boolean;
  intervalSeconds?: number;
  passphrase?: string;
}

export interface RevokeCredentialResult {
  credential: CredentialRecord;
  revocation: CredentialRevocationRecord;
  snapshot: RevocationSnapshot | null;
}

export function revokeCredential(options: RevokeCredentialOptions): RevokeCredentialResult {
  const record = options.store.getCredentialRecord(options.credentialId);
  if (!record) {
    throw new CredentialError('CREDENTIAL_NOT_FOUND', `Unknown credential: ${options.credentialId}`);
  }
  if (record.status !== 'active') {
    throw new CredentialError(
      'CREDENTIAL_NOT_ACTIVE',
      `Credential ${options.credentialId} is already ${record.status}`,
    );
  }
  const reason = options.reason.trim();
  const by = options.by.trim();
  if (reason.length === 0) throw new CredentialError('REVOCATION_REASON_REQUIRED', 'reason must not be empty');
  if (by.length === 0) throw new CredentialError('REVOCATION_ACTOR_REQUIRED', 'revoked_by must not be empty');
  const status = options.status ?? 'revoked';
  if (status !== 'revoked' && status !== 'superseded') {
    throw new CredentialError('REVOCATION_STATUS_INVALID', `unsupported revocation status: ${String(status)}`);
  }
  const now = options.now ?? new Date().toISOString();

  const revocation = options.store.db.transaction(() => {
    options.store.setCredentialStatus(options.credentialId, status);
    return options.store.insertCredentialRevocation({
      credential_id: options.credentialId,
      status,
      reason,
      revoked_by: by,
      revoked_at: now,
    });
  })();

  options.store.audit(by, 'CREDENTIAL_REVOKED', options.credentialId, {
    status,
    reason,
    derived_artifacts: options.store.listDerivedArtifacts(options.credentialId).map((item) => ({
      kind: item.kind,
      ref: item.ref,
    })),
  });

  const snapshot =
    options.createSnapshot === false
      ? null
      : createRevocationSnapshot({
          store: options.store,
          keys: options.keys,
          now,
          intervalSeconds: options.intervalSeconds,
          registryId: record.registry_id,
          passphrase: options.passphrase,
        });

  return {
    credential: options.store.getCredentialRecord(options.credentialId) as CredentialRecord,
    revocation,
    snapshot,
  };
}