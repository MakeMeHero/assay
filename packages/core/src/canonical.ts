import { createHash, randomUUID } from 'node:crypto';
import type { TaskContract, VerificationPack } from './types.js';

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(entries.map(([key, item]) => [key, normalize(item)]));
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`Unsupported canonical JSON value: ${typeof value}`);
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function sha256(value: unknown): string {
  const input = typeof value === 'string' ? value : canonicalJson(value);
  return `sha256:${createHash('sha256').update(input).digest('hex')}`;
}

export function computePackDigest(pack: VerificationPack): string {
  const {
    digest: _digest,
    status: _status,
    approved_by: _approvedBy,
    approved_at: _approvedAt,
    qualification: _qualification,
    ...content
  } = pack;
  return sha256(content);
}

export function computeContractDigest(contract: TaskContract): string {
  const { digest: _digest, approved_by: _approvedBy, approved_at: _approvedAt, ...content } = contract;
  return sha256(content);
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

export function assertPackDigestMatches(pack: VerificationPack): void {
  if (!pack.digest || pack.digest !== computePackDigest(pack)) {
    throw new Error(`Pack digest mismatch for ${pack.pack_id}@${pack.revision}`);
  }
}
