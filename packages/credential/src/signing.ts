import { sign, verify, type KeyObject } from 'node:crypto';
import {
  canonicalJson,
  type ResultCredential,
  type RevocationSnapshot,
} from '@assay/core';

const CREDENTIAL_DOMAIN = ['assay', 'credential', 'v0.2'].join('-');
const SNAPSHOT_DOMAIN = 'assay-revocation-snapshot-v1.0.0';

export function credentialSigningInput(
  credential: ResultCredential | Omit<ResultCredential, 'signature'>,
): Buffer {
  const { signature: _signature, ...payload } = credential as ResultCredential;
  return Buffer.from(
    `${CREDENTIAL_DOMAIN}\n${credential.credential_type}\n${canonicalJson(payload)}`,
    'utf8',
  );
}

export function revocationSnapshotSigningInput(
  snapshot: RevocationSnapshot | Omit<RevocationSnapshot, 'signature'>,
): Buffer {
  const { signature: _signature, ...payload } = snapshot as RevocationSnapshot;
  return Buffer.from(`${SNAPSHOT_DOMAIN}\n${canonicalJson(payload)}`, 'utf8');
}

export function signEd25519(privateKey: KeyObject, input: Buffer): string {
  return sign(null, input, privateKey).toString('base64url');
}

export function verifyEd25519(publicKey: KeyObject, input: Buffer, value: string): boolean {
  try {
    return verify(null, input, publicKey, Buffer.from(value, 'base64url'));
  } catch {
    return false;
  }
}