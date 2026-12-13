import { createPublicKey, type KeyObject } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SNAPSHOT_INTERVAL_SECONDS,
  type CredentialUsageScope,
  type ResultCredential,
  type RevocationSnapshot,
  type RevocationStatus,
} from '@assay/core';
import {
  assertUsableFor,
  createRevocationSnapshot,
  credentialEffectiveStatus,
  issueCredential,
  KeyStore,
  revokeCredential,
  validateConsumptionContractDocument,
  verifyCredential,
  type KeyRecord,
  type TrustedKeys,
} from '@assay/credential';
import { validateCredentialDocument } from '@assay/schemas';
import { Store } from '@assay/storage';
import { onePositional, requireFlag, UsageError, type ParsedArgs } from './args.js';
import { loadConfig, type ResolvedConfig } from './config.js';

const USAGE_SCOPES = new Set<CredentialUsageScope>(['CURRENT_TASK', 'EXPERIENCE_SOURCE']);
const REVOCATION_STATUSES = new Set<RevocationStatus>(['revoked', 'superseded']);

function nowFrom(parsed: ParsedArgs): string {
  const value = parsed.flags.get('now');
  if (value === undefined) return new Date().toISOString();
  if (!Number.isFinite(Date.parse(value))) throw new UsageError(`--now is not a valid timestamp: ${value}`);
  return value;
}

function resolveKeysDir(cwd: string, config: ResolvedConfig | null, parsed: ParsedArgs): string {
  const flag = parsed.flags.get('keys');
  if (flag) return path.resolve(cwd, flag);
  return path.join(config?.directory ?? cwd, '.assay', 'keys');
}

function resolveRevocationDir(cwd: string, config: ResolvedConfig | null, flag: string | undefined): string {
  return flag
    ? path.resolve(cwd, flag)
    : path.join(config?.directory ?? cwd, '.assay', 'revocations');
}

function parseUsageScope(value: string | undefined): CredentialUsageScope {
  const scope = (value ?? 'CURRENT_TASK') as CredentialUsageScope;
  if (!USAGE_SCOPES.has(scope)) {
    throw new UsageError('--usage-scope must be CURRENT_TASK or EXPERIENCE_SOURCE');
  }
  return scope;
}

function parseIntOption(value: string | undefined, flag: string, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new UsageError(`--${flag} must be a positive integer`);
  return parsed;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    throw new UsageError(`cannot read JSON ${file}: ${(error as Error).message}`);
  }
}

async function writeJson(file: string, value: unknown): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return file;
}

async function writeSnapshotFiles(
  directory: string,
  snapshot: RevocationSnapshot,
): Promise<{ sequence_file: string; latest_file: string }> {
  const sequenceFile = await writeJson(path.join(directory, `snapshot-${snapshot.sequence}.json`), snapshot);
  const latestFile = await writeJson(path.join(directory, 'latest.json'), snapshot);
  return { sequence_file: sequenceFile, latest_file: latestFile };
}

function loadTrustedKeys(
  keysDir: string | null,
  publicKeyFiles: string[],
): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  if (keysDir && existsSync(keysDir)) {
    for (const [keyId, publicKey] of new KeyStore(keysDir).publicKeys()) keys.set(keyId, publicKey);
  }
  for (const file of publicKeyFiles) {
    const record = JSON.parse(requireRead(file)) as KeyRecord;
    if (typeof record.key_id !== 'string' || typeof record.public_key_pem !== 'string') {
      throw new UsageError(`public key file is not an Assay key record: ${file}`);
    }
    keys.set(record.key_id, createPublicKey(record.public_key_pem));
  }
  return keys;
}

function requireRead(file: string): string {
  // Synchronous read is acceptable here: key files are tiny and the CLI path
  // is single-shot. The helper exists to keep error messages consistent.
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new UsageError(`cannot read ${file}: ${(error as Error).message}`);
  }
}

function addPublicKeyFlags(cwd: string, parsed: ParsedArgs): string[] {
  const value = parsed.flags.get('public-key');
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(cwd, item));
}

export async function commandCredentialKeyGenerate(cwd: string, parsed: ParsedArgs): Promise<number> {
  const keys = new KeyStore(resolveKeysDir(cwd, null, parsed));
  const record = keys.generate({ key_id: parsed.flags.get('key-id') });
  process.stdout.write(`key_id: ${record.key_id}\n`);
  process.stdout.write(`status: ${record.status}\n`);
  process.stdout.write(`public_key: ${path.join(keys.directory, `${record.key_id}.public.json`)}\n`);
  process.stdout.write(`private_key: ${keys.privateKeyPath(record.key_id)} (mode 0600 on POSIX)\n`);
  process.stdout.write('warning: the private key is local integrity material, not an identity endorsement\n');
  return 0;
}

export async function commandCredentialKeyRotate(cwd: string, parsed: ParsedArgs): Promise<number> {
  const keys = new KeyStore(resolveKeysDir(cwd, null, parsed));
  const result = keys.rotate({ key_id: parsed.flags.get('key-id') });
  process.stdout.write(`active: ${result.active.key_id}\n`);
  process.stdout.write(`retired: ${result.retired?.key_id ?? '<none>'}\n`);
  process.stdout.write('note: retired public keys are retained so older credentials remain verifiable\n');
  return 0;
}

export async function commandCredentialKeyList(cwd: string, parsed: ParsedArgs): Promise<number> {
  const keys = new KeyStore(resolveKeysDir(cwd, null, parsed));
  const records = keys.list();
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify({ keys: records }, null, 2)}\n`);
  } else {
    process.stdout.write(`keys: ${records.length}\n`);
    for (const record of records) {
      process.stdout.write(
        `  ${record.key_id} ${record.status} created=${record.created_at}` +
          `${record.retired_at ? ` retired=${record.retired_at}` : ''}\n`,
      );
    }
  }
  return 0;
}

export async function commandCredentialKeyExport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const keys = new KeyStore(resolveKeysDir(cwd, null, parsed));
  const keyId = onePositional(parsed, 'key_id');
  const record = keys.exportPublic(keyId);
  const out = parsed.flags.get('out');
  if (out) {
    const file = await writeJson(path.resolve(cwd, out), record);
    process.stdout.write(`public key: ${file}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  }
  return 0;
}

export async function commandCredentialIssue(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const runId = requireFlag(parsed, 'run');
  const keys = new KeyStore(resolveKeysDir(cwd, config, parsed));
  const store = new Store(config.database);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      usageScope: parseUsageScope(parsed.flags.get('usage-scope')),
      expiresInSeconds: parseIntOption(parsed.flags.get('expires-in'), 'expires-in'),
      attestationBy: parsed.flags.get('human-attestation'),
      now: nowFrom(parsed),
      registryId: parsed.flags.get('registry'),
      passphrase: process.env.ASSAY_KEY_PASSPHRASE,
    });
    const out = parsed.flags.get('out')
      ? path.resolve(cwd, parsed.flags.get('out') as string)
      : path.join(config.directory, '.assay', 'credentials', `${credential.credential_id}.json`);
    const file = await writeJson(out, credential);
    process.stdout.write(`credential: ${credential.credential_id}\n`);
    process.stdout.write(`type: ${credential.credential_type}\n`);
    process.stdout.write(`verdict: ${credential.verdict}\n`);
    process.stdout.write(`usage_scope: ${credential.usage_scope}\n`);
    process.stdout.write(`issued_at: ${credential.issued_at}\n`);
    process.stdout.write(`expires_at: ${credential.expires_at}\n`);
    process.stdout.write(`key_id: ${credential.signature.key_id}\n`);
    process.stdout.write(`verified_conditions: ${credential.coverage.verified.length}\n`);
    process.stdout.write(`unverified: ${credential.coverage.unverified.length}\n`);
    process.stdout.write(`excluded: ${credential.coverage.excluded.length}\n`);
    process.stdout.write(`file: ${file}\n`);
    process.stdout.write('warning: signature is an integrity hint, not an authority endorsement\n');
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialVerify(cwd: string, parsed: ParsedArgs): Promise<number> {
  const file = path.resolve(cwd, onePositional(parsed, 'credential'));
  const document = await readJson(file);
  let credential: ResultCredential;
  try {
    credential = validateCredentialDocument(document);
  } catch {
    credential = document as ResultCredential;
  }
  const keysDir = resolveKeysDir(cwd, null, parsed);
  const trustedKeys = loadTrustedKeys(keysDir, addPublicKeyFlags(cwd, parsed));
  const snapshotPath = parsed.flags.get('snapshot');
  const previousPath = parsed.flags.get('previous-snapshot');
  const result = verifyCredential(credential, {
    trustedKeys: trustedKeys as TrustedKeys,
    now: nowFrom(parsed),
    snapshot: snapshotPath ? ((await readJson(path.resolve(cwd, snapshotPath))) as RevocationSnapshot) : null,
    previousSnapshot: previousPath
      ? ((await readJson(path.resolve(cwd, previousPath))) as RevocationSnapshot)
      : null,
  });
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`credential: ${result.credential_id}\n`);
    process.stdout.write(`type: ${result.credential_type ?? '<unknown>'}\n`);
    process.stdout.write(`usage_scope: ${result.usage_scope ?? '<unknown>'}\n`);
    process.stdout.write(`schema_valid: ${result.schema_valid ? 'yes' : 'no'}\n`);
    process.stdout.write(`digest_valid: ${result.digest_valid ? 'yes' : 'no'}\n`);
    process.stdout.write(`signature_valid: ${result.signature_valid ? 'yes' : 'no'}\n`);
    process.stdout.write(`purpose_valid: ${result.purpose_valid ? 'yes' : 'no'}\n`);
    process.stdout.write(`expired: ${result.expired ? 'yes' : 'no'}\n`);
    process.stdout.write(`revocation_checked: ${result.revocation.snapshot_id ? 'yes' : 'no'}\n`);
    process.stdout.write(`usable: ${result.usable ? 'yes' : 'no'}\n`);
    process.stdout.write(`reasons: ${result.reasons.join(', ') || '<none>'}\n`);
    process.stdout.write('note: offline verification is not live revocation knowledge\n');
  }
  const hardInvalid =
    !result.schema_valid || !result.digest_valid || !result.purpose_valid || !result.signature_valid;
  if (hardInvalid) return 1;
  return result.usable ? 0 : 2;
}

function parseContext(cwd: string, value: string): Record<string, string> {
  const text = value.trim();
  let document: unknown;
  if (text.startsWith('{')) {
    try {
      document = JSON.parse(text);
    } catch (error) {
      throw new UsageError(`--context is not valid JSON: ${(error as Error).message}`);
    }
  } else {
    const file = path.resolve(cwd, text);
    try {
      document = JSON.parse(requireRead(file));
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(`cannot read --context ${file}: ${(error as Error).message}`);
    }
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new UsageError('--context must be a JSON object of dimension -> value');
  }
  const context: Record<string, string> = {};
  for (const [key, item] of Object.entries(document as Record<string, unknown>)) {
    if (typeof item !== 'string') {
      throw new UsageError(`--context value for ${key} must be a string`);
    }
    context[key] = item;
  }
  return context;
}

export async function commandCredentialAssert(cwd: string, parsed: ParsedArgs): Promise<number> {
  const file = path.resolve(cwd, onePositional(parsed, 'credential'));
  const document = await readJson(file);
  let credential: ResultCredential;
  try {
    credential = validateCredentialDocument(document);
  } catch {
    credential = document as ResultCredential;
  }
  const keysDir = resolveKeysDir(cwd, null, parsed);
  const trustedKeys = loadTrustedKeys(keysDir, addPublicKeyFlags(cwd, parsed));
  const snapshotPath = parsed.flags.get('snapshot');
  const previousPath = parsed.flags.get('previous-snapshot');
  const decision = assertUsableFor(credential, {
    dimension: parsed.flags.get('dimension'),
    target_context: parsed.flags.get('context')
      ? parseContext(cwd, parsed.flags.get('context') as string)
      : undefined,
    revocation_snapshot: snapshotPath
      ? ((await readJson(path.resolve(cwd, snapshotPath))) as RevocationSnapshot)
      : null,
    previous_snapshot: previousPath
      ? ((await readJson(path.resolve(cwd, previousPath))) as RevocationSnapshot)
      : null,
    trusted_keys: trustedKeys as TrustedKeys,
    now: nowFrom(parsed),
  });
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
  } else {
    process.stdout.write(`credential: ${decision.credential_id}\n`);
    process.stdout.write(`dimension: ${decision.dimension ?? '<missing>'}\n`);
    process.stdout.write(`usable: ${decision.usable ? 'yes' : 'no'}\n`);
    process.stdout.write(`reason: ${decision.reason}\n`);
    if (decision.reasons.length > 0) {
      process.stdout.write(`reasons: ${decision.reasons.join(', ')}\n`);
    }
    if (decision.derived_artifacts.length > 0) {
      process.stdout.write(
        `derived_artifacts: ${decision.derived_artifacts
          .map((item) => `${item.kind}:${item.ref}`)
          .join(', ')}\n`,
      );
    }
  }
  if (decision.usable) return 0;
  return decision.reason === 'CREDENTIAL_INVALID' ? 1 : 2;
}

export async function commandCredentialRevoke(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const credentialId = onePositional(parsed, 'credential_id');
  const reason = requireFlag(parsed, 'reason');
  const by = requireFlag(parsed, 'by');
  const status = (parsed.flags.get('status') ?? 'revoked') as RevocationStatus;
  if (!REVOCATION_STATUSES.has(status)) {
    throw new UsageError('--status must be revoked or superseded');
  }
  const keys = new KeyStore(resolveKeysDir(cwd, config, parsed));
  const store = new Store(config.database);
  try {
    const result = revokeCredential({
      store,
      keys,
      credentialId,
      reason,
      by,
      status,
      now: nowFrom(parsed),
      intervalSeconds: parseIntOption(
        parsed.flags.get('interval-seconds'),
        'interval-seconds',
        DEFAULT_SNAPSHOT_INTERVAL_SECONDS,
      ),
      passphrase: process.env.ASSAY_KEY_PASSPHRASE,
    });
    process.stdout.write(`credential: ${result.credential.credential_id}\n`);
    process.stdout.write(`status: ${result.credential.status}\n`);
    process.stdout.write(`revoked_at: ${result.revocation.revoked_at}\n`);
    process.stdout.write(`reason: ${result.revocation.reason}\n`);
    const derived = store.listDerivedArtifacts(credentialId);
    process.stdout.write(`derived_artifacts: ${derived.length}\n`);
    if (result.snapshot) {
      const directory = resolveRevocationDir(cwd, config, parsed.flags.get('snapshot-out'));
      const files = await writeSnapshotFiles(directory, result.snapshot);
      process.stdout.write(`snapshot: ${result.snapshot.snapshot_id}\n`);
      process.stdout.write(`snapshot_sequence: ${result.snapshot.sequence}\n`);
      process.stdout.write(`next_update_before: ${result.snapshot.next_update_before}\n`);
      process.stdout.write(`snapshot_file: ${files.latest_file}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialSnapshot(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const keys = new KeyStore(resolveKeysDir(cwd, config, parsed));
  const store = new Store(config.database);
  try {
    const snapshot = createRevocationSnapshot({
      store,
      keys,
      now: nowFrom(parsed),
      intervalSeconds: parseIntOption(
        parsed.flags.get('interval-seconds'),
        'interval-seconds',
        DEFAULT_SNAPSHOT_INTERVAL_SECONDS,
      ),
      registryId: parsed.flags.get('registry'),
      passphrase: process.env.ASSAY_KEY_PASSPHRASE,
    });
    const directory = resolveRevocationDir(cwd, config, parsed.flags.get('out'));
    const files = await writeSnapshotFiles(directory, snapshot);
    if (parsed.booleans.has('json')) {
      process.stdout.write(`${JSON.stringify({ snapshot, files }, null, 2)}\n`);
    } else {
      process.stdout.write(`snapshot: ${snapshot.snapshot_id}\n`);
      process.stdout.write(`registry_id: ${snapshot.registry_id}\n`);
      process.stdout.write(`sequence: ${snapshot.sequence}\n`);
      process.stdout.write(`issued_at: ${snapshot.issued_at}\n`);
      process.stdout.write(`next_update_before: ${snapshot.next_update_before}\n`);
      process.stdout.write(`entries: ${snapshot.entries.length}\n`);
      process.stdout.write(`snapshot_file: ${files.latest_file}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialDerivedAdd(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const credentialId = onePositional(parsed, 'credential_id');
  const kind = requireFlag(parsed, 'kind');
  const ref = requireFlag(parsed, 'ref');
  const store = new Store(config.database);
  try {
    const record = store.addDerivedArtifact({ credential_id: credentialId, kind, ref });
    process.stdout.write(`credential: ${record.credential_id}\n`);
    process.stdout.write(`artifact: ${record.kind}:${record.ref}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialDerivedList(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const credentialId = onePositional(parsed, 'credential_id');
  const store = new Store(config.database);
  try {
    const artifacts = store.listDerivedArtifacts(credentialId);
    if (parsed.booleans.has('json')) {
      process.stdout.write(`${JSON.stringify({ credential_id: credentialId, artifacts }, null, 2)}\n`);
    } else {
      process.stdout.write(`credential: ${credentialId}\n`);
      process.stdout.write(`derived_artifacts: ${artifacts.length}\n`);
      for (const artifact of artifacts) {
        process.stdout.write(`  ${artifact.kind}:${artifact.ref}\n`);
      }
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const credentialId = onePositional(parsed, 'credential_id');
  const now = nowFrom(parsed);
  const store = new Store(config.database);
  try {
    const record = store.getCredentialRecord(credentialId);
    if (!record) throw new UsageError(`unknown credential: ${credentialId}`);
    const derived = store.listDerivedArtifacts(credentialId);
    const revocation = store.getCredentialRevocation(credentialId);
    const payload = {
      credential_id: record.credential_id,
      credential_type: record.credential_type,
      status: credentialEffectiveStatus(record, now),
      usage_scope: record.usage_scope,
      run_id: record.run_id,
      pack: `${record.pack_id}@${record.pack_revision}`,
      issued_at: record.issued_at,
      expires_at: record.expires_at,
      key_id: record.key_id,
      credential_digest: record.credential_digest,
      revocation,
      derived_artifacts: derived,
      credential: record.credential,
    };
    if (parsed.booleans.has('json')) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`credential: ${payload.credential_id}\n`);
      process.stdout.write(`type: ${payload.credential_type}\n`);
      process.stdout.write(`status: ${payload.status}\n`);
      process.stdout.write(`usage_scope: ${payload.usage_scope}\n`);
      process.stdout.write(`run_id: ${payload.run_id}\n`);
      process.stdout.write(`pack: ${payload.pack}\n`);
      process.stdout.write(`issued_at: ${payload.issued_at}\n`);
      process.stdout.write(`expires_at: ${payload.expires_at}\n`);
      process.stdout.write(`key_id: ${payload.key_id}\n`);
      process.stdout.write(`derived_artifacts: ${derived.length}\n`);
      process.stdout.write(`revocation: ${revocation ? `${revocation.status} at ${revocation.revoked_at}` : '<none>'}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandCredentialContractValidate(cwd: string, parsed: ParsedArgs): Promise<number> {
  const file = path.resolve(cwd, onePositional(parsed, 'file'));
  const contract = validateConsumptionContractDocument(await readJson(file));
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify({ valid: true, contract }, null, 2)}\n`);
  } else {
    process.stdout.write(`contract: valid\n`);
    process.stdout.write(`downstream: ${contract.downstream_id}@${contract.downstream_version}\n`);
    process.stdout.write(`long_term_memory: ${contract.long_term_memory ? 'yes' : 'no'}\n`);
    process.stdout.write(`allowed_usage_scopes: ${contract.allowed_usage_scopes.join(', ')}\n`);
  }
  return 0;
}