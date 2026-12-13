import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  type KeyObject,
} from 'node:crypto';
import { KeyManagementError } from './errors.js';

export interface KeyRecord {
  key_id: string;
  alg: 'ed25519';
  public_key_pem: string;
  created_at: string;
  status: 'active' | 'retired';
  retired_at: string | null;
}

interface PrivateKeyFile {
  key_id: string;
  alg: 'ed25519';
  created_at: string;
  protected: boolean;
  private_key_pem?: string;
  encryption?: {
    kdf: 'scrypt';
    salt: string;
    iv: string;
    tag: string;
    ciphertext: string;
  };
}

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const KEY_FILE_SUFFIX = '.public.json';
const PRIVATE_FILE_SUFFIX = '.private.json';

function resolvePassphrase(explicit: string | undefined): string | undefined {
  return explicit ?? process.env.ASSAY_KEY_PASSPHRASE;
}

function encryptPrivateKey(pem: string, passphrase: string): PrivateKeyFile['encryption'] {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
  return {
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptPrivateKey(encryption: NonNullable<PrivateKeyFile['encryption']>, passphrase: string): string {
  try {
    const key = scryptSync(passphrase, Buffer.from(encryption.salt, 'base64'), 32);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encryption.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(encryption.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryption.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new KeyManagementError('KEY_DECRYPT_FAILED', 'Cannot decrypt private key: wrong passphrase or corrupted file');
  }
}

/**
 * File-backed Ed25519 key registry.
 *
 * Private keys live under `.assay/keys/` (git-ignored) with mode 0600 on
 * POSIX. Retired public keys are retained so previously issued credentials
 * remain verifiable. Passphrase protection is optional; when
 * `ASSAY_KEY_PASSPHRASE` is set, new keys are encrypted with AES-256-GCM.
 */
export class KeyStore {
  constructor(
    readonly directory: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private publicPath(keyId: string): string {
    return path.join(this.directory, `${keyId}${KEY_FILE_SUFFIX}`);
  }

  private privatePath(keyId: string): string {
    return path.join(this.directory, `${keyId}${PRIVATE_FILE_SUFFIX}`);
  }

  private assertKeyId(keyId: string): void {
    if (!KEY_ID_PATTERN.test(keyId)) {
      throw new KeyManagementError('KEY_ID_INVALID', `key_id must match ${KEY_ID_PATTERN}: ${keyId}`);
    }
  }

  list(): KeyRecord[] {
    if (!existsSync(this.directory)) return [];
    const records: KeyRecord[] = [];
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
      const file = path.join(this.directory, name);
      let record: KeyRecord;
      try {
        record = JSON.parse(readFileSync(file, 'utf8')) as KeyRecord;
      } catch (error) {
        throw new KeyManagementError(
          'KEY_RECORD_INVALID',
          `Cannot read key record ${file}: ${(error as Error).message}`,
        );
      }
      records.push(record);
    }
    return records.sort((left, right) =>
      left.created_at === right.created_at
        ? left.key_id.localeCompare(right.key_id)
        : left.created_at.localeCompare(right.created_at),
    );
  }

  get(keyId: string): KeyRecord | null {
    this.assertKeyId(keyId);
    const file = this.publicPath(keyId);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as KeyRecord;
  }

  getActive(): KeyRecord | null {
    return this.list().find((record) => record.status === 'active') ?? null;
  }

  private nextKeyId(): string {
    const used = new Set(this.list().map((record) => record.key_id));
    let index = 1;
    while (used.has(`local-${String(index).padStart(2, '0')}`)) index += 1;
    return `local-${String(index).padStart(2, '0')}`;
  }

  ensureActive(passphrase?: string): KeyRecord {
    const active = this.getActive();
    if (active) return active;
    return this.generate({ passphrase });
  }

  generate(options: { key_id?: string; passphrase?: string; allow_active?: boolean } = {}): KeyRecord {
    if (!options.allow_active && this.getActive()) {
      throw new KeyManagementError(
        'ACTIVE_KEY_EXISTS',
        'An active key already exists; use key rotate to replace it',
      );
    }
    mkdirSync(this.directory, { recursive: true });
    const keyId = options.key_id ?? this.nextKeyId();
    this.assertKeyId(keyId);
    if (this.get(keyId)) {
      throw new KeyManagementError('KEY_EXISTS', `Key already exists: ${keyId}`);
    }
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const createdAt = this.now();
    const passphrase = resolvePassphrase(options.passphrase);
    const privateFile: PrivateKeyFile = passphrase
      ? {
          key_id: keyId,
          alg: 'ed25519',
          created_at: createdAt,
          protected: true,
          encryption: encryptPrivateKey(privatePem, passphrase),
        }
      : {
          key_id: keyId,
          alg: 'ed25519',
          created_at: createdAt,
          protected: false,
          private_key_pem: privatePem,
        };
    const privatePath = this.privatePath(keyId);
    writeFileSync(privatePath, `${JSON.stringify(privateFile, null, 2)}\n`, { mode: 0o600 });
    chmodSync(privatePath, 0o600);
    if (process.platform !== 'win32') {
      const mode = statSync(privatePath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        throw new KeyManagementError(
          'KEY_PERMISSIONS_TOO_OPEN',
          `Private key ${privatePath} has mode ${mode.toString(8)}; expected 600`,
        );
      }
    }
    const record: KeyRecord = {
      key_id: keyId,
      alg: 'ed25519',
      public_key_pem: publicPem,
      created_at: createdAt,
      status: 'active',
      retired_at: null,
    };
    writeFileSync(this.publicPath(keyId), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
    return record;
  }

  rotate(options: { key_id?: string; passphrase?: string } = {}): { active: KeyRecord; retired: KeyRecord | null } {
    const retired = this.getActive();
    const active = this.generate({ ...options, allow_active: true });
    if (retired) {
      const updated: KeyRecord = {
        ...retired,
        status: 'retired',
        retired_at: this.now(),
      };
      writeFileSync(this.publicPath(retired.key_id), `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o644 });
      return { active, retired: updated };
    }
    return { active, retired: null };
  }

  loadPrivate(keyId: string, passphrase?: string): KeyObject {
    this.assertKeyId(keyId);
    const file = this.privatePath(keyId);
    if (!existsSync(file)) {
      throw new KeyManagementError('PRIVATE_KEY_MISSING', `Private key not found for ${keyId}`);
    }
    const record = JSON.parse(readFileSync(file, 'utf8')) as PrivateKeyFile;
    if (!record.protected) {
      if (typeof record.private_key_pem !== 'string') {
        throw new KeyManagementError('PRIVATE_KEY_INVALID', `Private key ${keyId} has no key material`);
      }
      return createPrivateKey(record.private_key_pem);
    }
    if (!record.encryption) {
      throw new KeyManagementError('PRIVATE_KEY_INVALID', `Private key ${keyId} has no encryption metadata`);
    }
    const resolved = resolvePassphrase(passphrase);
    if (!resolved) {
      throw new KeyManagementError(
        'KEY_PASSPHRASE_REQUIRED',
        `Private key ${keyId} is passphrase-protected; set ASSAY_KEY_PASSPHRASE`,
      );
    }
    return createPrivateKey(decryptPrivateKey(record.encryption, resolved));
  }

  loadPublic(keyId: string): KeyObject {
    const record = this.get(keyId);
    if (!record) throw new KeyManagementError('PUBLIC_KEY_MISSING', `Public key not found for ${keyId}`);
    return createPublicKey(record.public_key_pem);
  }

  publicKeys(): Map<string, KeyObject> {
    return new Map(this.list().map((record) => [record.key_id, createPublicKey(record.public_key_pem)]));
  }

  exportPublic(keyId: string): KeyRecord {
    const record = this.get(keyId);
    if (!record) throw new KeyManagementError('PUBLIC_KEY_MISSING', `Public key not found for ${keyId}`);
    return record;
  }

  privateKeyPath(keyId: string): string {
    this.assertKeyId(keyId);
    return this.privatePath(keyId);
  }
}