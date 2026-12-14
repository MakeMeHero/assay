import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { canonicalJson, newId, sha256 } from '@assay/core';
import { Store } from '@assay/storage';
import {
  DEFAULT_ADMIN_SCOPES,
  EnterpriseError,
  type Actor,
  type AuditOutcome,
  type EnterpriseArtifact,
  type EnterpriseArtifactKind,
  type EnterpriseAuditEntry,
  type EnterpriseJob,
  type EnterpriseJobStatus,
  type EnterprisePrincipal,
  type EnterpriseRunner,
  type EnterpriseTenant,
  type PrincipalKind,
  type RetentionPolicy,
  type SecretLease,
} from './types.js';

const TOKEN_PATTERN = /^assay\.(prin_[A-Za-z0-9]+)\.([A-Za-z0-9_-]{16,})$/;

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function tokenHash(secret: string, salt: string): string {
  return scryptSync(secret, Buffer.from(salt, 'hex'), 32).toString('hex');
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

interface PrincipalRow {
  id: string;
  tenant_id: string;
  kind: PrincipalKind;
  name: string;
  scopes_json: string;
  token_salt: string;
  token_hash: string;
  status: 'active' | 'revoked';
  created_at: string;
  revoked_at: string | null;
}

interface RunnerRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  name: string;
  status: 'active' | 'revoked';
  registered_at: string;
  last_heartbeat_at: string;
  revoked_at: string | null;
}

interface JobRow {
  id: string;
  tenant_id: string;
  kind: string;
  payload_json: string;
  status: EnterpriseJobStatus;
  runner_id: string | null;
  result_json: string | null;
  created_at: string;
  claimed_at: string | null;
  completed_at: string | null;
}

interface ArtifactRow {
  id: string;
  tenant_id: string;
  kind: EnterpriseArtifactKind;
  ref: string;
  content_json: string;
  content_digest: string;
  created_at: string;
  expires_at: string | null;
}

interface LeaseRow {
  id: string;
  tenant_id: string;
  runner_id: string;
  scope: string;
  ciphertext: string;
  iv: string;
  tag: string;
  secret_digest: string;
  hint: string;
  issued_at: string;
  expires_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
}

function principalFromRow(row: PrincipalRow): EnterprisePrincipal {
  return {
    principal_id: row.id,
    tenant_id: row.tenant_id,
    kind: row.kind,
    name: row.name,
    scopes: parseJson<string[]>(row.scopes_json),
    status: row.status,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
  };
}

function runnerFromRow(row: RunnerRow): EnterpriseRunner {
  return {
    runner_id: row.id,
    tenant_id: row.tenant_id,
    principal_id: row.principal_id,
    name: row.name,
    status: row.status,
    registered_at: row.registered_at,
    last_heartbeat_at: row.last_heartbeat_at,
    revoked_at: row.revoked_at,
  };
}

function jobFromRow(row: JobRow): EnterpriseJob {
  return {
    job_id: row.id,
    tenant_id: row.tenant_id,
    kind: row.kind,
    payload: parseJson<unknown>(row.payload_json),
    status: row.status,
    runner_id: row.runner_id,
    result: row.result_json === null ? null : parseJson<unknown>(row.result_json),
    created_at: row.created_at,
    claimed_at: row.claimed_at,
    completed_at: row.completed_at,
  };
}

function artifactFromRow(row: ArtifactRow): EnterpriseArtifact {
  return {
    artifact_id: row.id,
    tenant_id: row.tenant_id,
    kind: row.kind,
    ref: row.ref,
    content: parseJson<unknown>(row.content_json),
    digest: row.content_digest,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

function leaseFromRow(row: LeaseRow): SecretLease {
  return {
    lease_id: row.id,
    tenant_id: row.tenant_id,
    runner_id: row.runner_id,
    scope: row.scope,
    secret_digest: row.secret_digest,
    hint: row.hint,
    issued_at: row.issued_at,
    expires_at: row.expires_at,
    redeemed_at: row.redeemed_at,
    revoked_at: row.revoked_at,
  };
}

export interface EnterpriseStoreOptions {
  now?: () => string;
  masterKey?: Buffer;
  runnerStaleAfterMs?: number;
}

export interface TenantBootstrapResult {
  tenant: EnterpriseTenant;
  principal: EnterprisePrincipal;
  token: string;
}

export interface RunnerRegistrationResult {
  runner: EnterpriseRunner;
  principal: EnterprisePrincipal;
  token: string;
}

export interface AuditExport {
  ndjson: string;
  entries: EnterpriseAuditEntry[];
  head_digest: string | null;
}

/**
 * P6 enterprise control-plane store.
 *
 * Tenant identity always comes from the authenticated principal. No public
 * method accepts a tenant id from the caller, and every cross-tenant access is
 * denied and appended to the tenant audit chain.
 */
export class EnterpriseStore {
  readonly store: Store;
  private readonly ownsStore: boolean;
  private readonly now: () => string;
  private readonly masterKey: Buffer;
  private readonly runnerStaleAfterMs: number;

  constructor(database: Store | string, options: EnterpriseStoreOptions = {}) {
    this.ownsStore = typeof database === 'string';
    this.store = typeof database === 'string' ? new Store(database, options.now) : database;
    this.now = options.now ?? (() => new Date().toISOString());
    this.masterKey = options.masterKey ?? randomBytes(32);
    this.runnerStaleAfterMs = options.runnerStaleAfterMs ?? 120000;
  }

  close(): void {
    if (this.ownsStore) this.store.close();
  }

  private get db() {
    return this.store.db;
  }

  private appendAudit(
    tenantId: string,
    actorId: string,
    actorKind: PrincipalKind,
    action: string,
    target: string,
    outcome: AuditOutcome,
    detail: unknown,
  ): EnterpriseAuditEntry {
    return this.db.transaction(() => {
      const previous = this.db
        .prepare('SELECT digest FROM enterprise_audit WHERE tenant_id = ? ORDER BY id DESC LIMIT 1')
        .get(tenantId) as { digest: string } | undefined;
      const at = this.now();
      const base = {
        tenant_id: tenantId,
        actor_id: actorId,
        actor_kind: actorKind,
        action,
        target,
        outcome,
        at,
        detail,
        previous_digest: previous?.digest ?? null,
      };
      const digest = sha256(base);
      const result = this.db
        .prepare(
          'INSERT INTO enterprise_audit (tenant_id, actor_id, actor_kind, action, target, outcome, at, detail_json, previous_digest, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          tenantId,
          actorId,
          actorKind,
          action,
          target,
          outcome,
          at,
          canonicalJson(detail),
          previous?.digest ?? null,
          digest,
        );
      return {
        sequence: Number(result.lastInsertRowid),
        ...base,
        digest,
      };
    })();
  }

  private tenantById(tenantId: string): EnterpriseTenant | null {
    const row = this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as
      | { id: string; name: string; status: 'active' | 'suspended'; created_at: string }
      | undefined;
    return row
      ? { tenant_id: row.id, name: row.name, status: row.status, created_at: row.created_at }
      : null;
  }

  private requireScope(actor: Actor, scope: string, action: string, target: string): void {
    if (actor.scopes.includes(scope) || actor.scopes.includes('admin')) return;
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, action, target, 'denied', {
      reason: 'SCOPE_DENIED',
      required_scope: scope,
    });
    throw new EnterpriseError('SCOPE_DENIED', `principal lacks scope ${scope}`, 403);
  }

  private requireKind(actor: Actor, kind: PrincipalKind): void {
    if (actor.kind === kind) return;
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'auth.kind', actor.principal_id, 'denied', {
      reason: 'FORBIDDEN',
      required_kind: kind,
    });
    throw new EnterpriseError('FORBIDDEN', `principal kind ${actor.kind} cannot perform this action`, 403);
  }

  private assertTenant(actor: Actor, tenantId: string, action: string, target: string): void {
    if (actor.tenant_id === tenantId) return;
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, action, target, 'denied', {
      reason: 'TENANT_MISMATCH',
    });
    throw new EnterpriseError('TENANT_MISMATCH', 'resource belongs to another tenant', 403);
  }

  private insertPrincipal(
    tenantId: string,
    kind: PrincipalKind,
    name: string,
    scopes: string[],
  ): { principal: EnterprisePrincipal; token: string } {
    const id = newId('prin');
    const salt = randomBytes(16).toString('hex');
    const secret = randomBytes(24).toString('base64url');
    const token = `assay.${id}.${secret}`;
    const createdAt = this.now();
    this.db
      .prepare(
        'INSERT INTO enterprise_principals (id, tenant_id, kind, name, scopes_json, token_salt, token_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, tenantId, kind, name, canonicalJson(scopes), salt, tokenHash(secret, salt), 'active', createdAt);
    return {
      principal: {
        principal_id: id,
        tenant_id: tenantId,
        kind,
        name,
        scopes,
        status: 'active',
        created_at: createdAt,
        revoked_at: null,
      },
      token,
    };
  }

  createTenant(input: { name: string; admin_name?: string }): TenantBootstrapResult {
    const name = input.name.trim();
    if (!name) throw new EnterpriseError('INVALID_INPUT', 'tenant name is required');
    if (this.db.prepare('SELECT id FROM tenants WHERE name = ?').get(name)) {
      throw new EnterpriseError('CONFLICT', `tenant already exists: ${name}`, 409);
    }
    const tenantId = newId('ten');
    const createdAt = this.now();
    return this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO tenants (id, name, status, created_at) VALUES (?, ?, ?, ?)')
        .run(tenantId, name, 'active', createdAt);
      const admin = this.insertPrincipal(
        tenantId,
        'user',
        input.admin_name?.trim() || 'admin',
        [...DEFAULT_ADMIN_SCOPES],
      );
      this.appendAudit(tenantId, 'system', 'user', 'tenant.created', tenantId, 'allowed', { name });
      return {
        tenant: { tenant_id: tenantId, name, status: 'active' as const, created_at: createdAt },
        principal: admin.principal,
        token: admin.token,
      };
    })();
  }

  createPrincipal(
    actor: Actor,
    input: { kind: PrincipalKind; name: string; scopes: string[] },
  ): { principal: EnterprisePrincipal; token: string } {
    this.requireScope(actor, 'principal:manage', 'principal.created', input.name);
    if (input.kind === 'runner') {
      throw new EnterpriseError('INVALID_INPUT', 'runner principals must be created through registerRunner');
    }
    const name = input.name.trim();
    if (!name) throw new EnterpriseError('INVALID_INPUT', 'principal name is required');
    return this.db.transaction(() => {
      const created = this.insertPrincipal(actor.tenant_id, input.kind, name, input.scopes);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'principal.created', created.principal.principal_id, 'allowed', {
        kind: input.kind,
        name,
        scopes: input.scopes,
      });
      return created;
    })();
  }

  authenticate(token: string): Actor {
    const match = TOKEN_PATTERN.exec(token);
    if (!match) throw new EnterpriseError('UNAUTHENTICATED', 'invalid token', 401);
    const principalId = match[1] as string;
    const secret = match[2] as string;
    const row = this.db.prepare('SELECT * FROM enterprise_principals WHERE id = ?').get(principalId) as
      | PrincipalRow
      | undefined;
    if (!row) throw new EnterpriseError('UNAUTHENTICATED', 'invalid token', 401);
    if (row.status !== 'active') throw new EnterpriseError('UNAUTHENTICATED', 'principal is revoked', 401);
    const tenant = this.tenantById(row.tenant_id);
    if (!tenant || tenant.status !== 'active') {
      throw new EnterpriseError('UNAUTHENTICATED', 'tenant is not active', 401);
    }
    const computed = tokenHash(secret, row.token_salt);
    if (!safeEqualHex(computed, row.token_hash)) {
      throw new EnterpriseError('UNAUTHENTICATED', 'invalid token', 401);
    }
    const principal = principalFromRow(row);
    if (principal.kind === 'runner') {
      const runner = this.db
        .prepare('SELECT * FROM enterprise_runners WHERE principal_id = ?')
        .get(principal.principal_id) as RunnerRow | undefined;
      if (!runner || runner.status !== 'active') {
        throw new EnterpriseError('UNAUTHENTICATED', 'runner is revoked', 401);
      }
      return { ...principal, runner_id: runner.id };
    }
    return principal;
  }

  registerRunner(actor: Actor, name: string): RunnerRegistrationResult {
    this.requireScope(actor, 'runner:manage', 'runner.registered', name);
    const trimmed = name.trim();
    if (!trimmed) throw new EnterpriseError('INVALID_INPUT', 'runner name is required');
    return this.db.transaction(() => {
      const created = this.insertPrincipal(actor.tenant_id, 'runner', trimmed, ['job:execute', 'secret:lease']);
      const runnerId = newId('runner');
      const at = this.now();
      this.db
        .prepare(
          'INSERT INTO enterprise_runners (id, tenant_id, principal_id, name, status, registered_at, last_heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(runnerId, actor.tenant_id, created.principal.principal_id, trimmed, 'active', at, at);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'runner.registered', runnerId, 'allowed', {
        name: trimmed,
      });
      return {
        runner: {
          runner_id: runnerId,
          tenant_id: actor.tenant_id,
          principal_id: created.principal.principal_id,
          name: trimmed,
          status: 'active' as const,
          registered_at: at,
          last_heartbeat_at: at,
          revoked_at: null,
        },
        principal: created.principal,
        token: created.token,
      };
    })();
  }

  private runnerForActor(actor: Actor): RunnerRow {
    if (actor.kind !== 'runner' || !actor.runner_id) {
      throw new EnterpriseError('FORBIDDEN', 'runner credentials required', 403);
    }
    const row = this.db.prepare('SELECT * FROM enterprise_runners WHERE id = ?').get(actor.runner_id) as
      | RunnerRow
      | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'runner not found', 404);
    this.assertTenant(actor, row.tenant_id, 'runner.access', row.id);
    if (row.status !== 'active') throw new EnterpriseError('RUNNER_REVOKED', 'runner is revoked', 403);
    return row;
  }

  heartbeat(actor: Actor): EnterpriseRunner {
    const runner = this.runnerForActor(actor);
    const at = this.now();
    this.db.prepare('UPDATE enterprise_runners SET last_heartbeat_at = ? WHERE id = ?').run(at, runner.id);
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'runner.heartbeat', runner.id, 'allowed', {});
    return runnerFromRow({ ...runner, last_heartbeat_at: at });
  }

  revokeRunner(actor: Actor, runnerId: string): EnterpriseRunner {
    this.requireScope(actor, 'runner:manage', 'runner.revoked', runnerId);
    const row = this.db.prepare('SELECT * FROM enterprise_runners WHERE id = ?').get(runnerId) as RunnerRow | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'runner not found', 404);
    this.assertTenant(actor, row.tenant_id, 'runner.revoked', runnerId);
    return this.db.transaction(() => {
      const at = this.now();
      this.db
        .prepare("UPDATE enterprise_runners SET status = 'revoked', revoked_at = ? WHERE id = ?")
        .run(at, runnerId);
      this.db
        .prepare("UPDATE enterprise_principals SET status = 'revoked', revoked_at = ? WHERE id = ?")
        .run(at, row.principal_id);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'runner.revoked', runnerId, 'allowed', {});
      return { ...runnerFromRow(row), status: 'revoked' as const, revoked_at: at };
    })();
  }

  createJob(actor: Actor, kind: string, payload: unknown): EnterpriseJob {
    this.requireScope(actor, 'job:create', 'job.created', kind);
    if (!kind.trim()) throw new EnterpriseError('INVALID_INPUT', 'job kind is required');
    const payloadJson = canonicalJson(payload);
    if (Buffer.byteLength(payloadJson, 'utf8') > 1024 * 1024) {
      throw new EnterpriseError('INVALID_INPUT', 'job payload exceeds 1 MiB');
    }
    const jobId = newId('job');
    const createdAt = this.now();
    return this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO enterprise_jobs (id, tenant_id, kind, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
        )
        .run(jobId, actor.tenant_id, kind, payloadJson, createdAt);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'job.created', jobId, 'allowed', { kind });
      return {
        job_id: jobId,
        tenant_id: actor.tenant_id,
        kind,
        payload,
        status: 'queued' as const,
        runner_id: null,
        result: null,
        created_at: createdAt,
        claimed_at: null,
        completed_at: null,
      };
    })();
  }

  claimJob(actor: Actor): EnterpriseJob | null {
    this.requireKind(actor, 'runner');
    const runner = this.runnerForActor(actor);
    const heartbeatAge = Date.parse(this.now()) - Date.parse(runner.last_heartbeat_at);
    if (!Number.isFinite(heartbeatAge) || heartbeatAge > this.runnerStaleAfterMs) {
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'job.claim', '*', 'denied', {
        reason: 'RUNNER_STALE',
      });
      throw new EnterpriseError('RUNNER_STALE', 'runner heartbeat is stale', 409);
    }
    return this.db.transaction(() => {
      const candidate = this.db
        .prepare(
          "SELECT * FROM enterprise_jobs WHERE tenant_id = ? AND status = 'queued' ORDER BY created_at, id LIMIT 1",
        )
        .get(actor.tenant_id) as JobRow | undefined;
      if (!candidate) return null;
      const at = this.now();
      const updated = this.db
        .prepare(
          "UPDATE enterprise_jobs SET status = 'claimed', runner_id = ?, claimed_at = ? WHERE id = ? AND status = 'queued'",
        )
        .run(runner.id, at, candidate.id);
      if (updated.changes !== 1) return null;
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'job.claimed', candidate.id, 'allowed', {});
      return jobFromRow({ ...candidate, status: 'claimed', runner_id: runner.id, claimed_at: at });
    })();
  }

  completeJob(actor: Actor, jobId: string, result: unknown, status: 'completed' | 'failed' = 'completed'): EnterpriseJob {
    this.requireKind(actor, 'runner');
    const runner = this.runnerForActor(actor);
    const row = this.db.prepare('SELECT * FROM enterprise_jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'job not found', 404);
    this.assertTenant(actor, row.tenant_id, 'job.completed', jobId);
    if (row.status !== 'claimed' || row.runner_id !== runner.id) {
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'job.completed', jobId, 'denied', {
        reason: 'CONFLICT',
        status: row.status,
      });
      throw new EnterpriseError('CONFLICT', 'job is not claimed by this runner', 409);
    }
    const resultJson = canonicalJson(result);
    if (Buffer.byteLength(resultJson, 'utf8') > 1024 * 1024) {
      throw new EnterpriseError('INVALID_INPUT', 'job result exceeds 1 MiB');
    }
    const at = this.now();
    return this.db.transaction(() => {
      this.db
        .prepare('UPDATE enterprise_jobs SET status = ?, result_json = ?, completed_at = ? WHERE id = ?')
        .run(status, resultJson, at, jobId);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'job.completed', jobId, 'allowed', {
        status,
      });
      return jobFromRow({ ...row, status, result_json: resultJson, completed_at: at });
    })();
  }

  getJob(actor: Actor, jobId: string): EnterpriseJob {
    this.requireScope(actor, 'job:create', 'job.read', jobId);
    const row = this.db.prepare('SELECT * FROM enterprise_jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'job not found', 404);
    this.assertTenant(actor, row.tenant_id, 'job.read', jobId);
    return jobFromRow(row);
  }

  listJobs(actor: Actor): EnterpriseJob[] {
    const rows = this.db
      .prepare('SELECT * FROM enterprise_jobs WHERE tenant_id = ? ORDER BY created_at, id')
      .all(actor.tenant_id) as JobRow[];
    return rows.map(jobFromRow);
  }

  putArtifact(
    actor: Actor,
    kind: EnterpriseArtifactKind,
    ref: string,
    content: unknown,
    options: { expires_at?: string | null; created_at?: string } = {},
  ): EnterpriseArtifact {
    this.requireScope(actor, 'artifact:write', 'artifact.written', `${kind}:${ref}`);
    if (!ref.trim()) throw new EnterpriseError('INVALID_INPUT', 'artifact ref is required');
    const contentJson = canonicalJson(content);
    if (Buffer.byteLength(contentJson, 'utf8') > 1024 * 1024) {
      throw new EnterpriseError('INVALID_INPUT', 'artifact exceeds 1 MiB');
    }
    const artifactId = newId('art');
    const createdAt = options.created_at ?? this.now();
    try {
      return this.db.transaction(() => {
        this.db
          .prepare(
            'INSERT INTO enterprise_artifacts (id, tenant_id, kind, ref, content_json, content_digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(artifactId, actor.tenant_id, kind, ref, contentJson, sha256(content), createdAt, options.expires_at ?? null);
        this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'artifact.written', artifactId, 'allowed', {
          kind,
          ref,
        });
        return {
          artifact_id: artifactId,
          tenant_id: actor.tenant_id,
          kind,
          ref,
          content,
          digest: sha256(content),
          created_at: createdAt,
          expires_at: options.expires_at ?? null,
        };
      })();
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new EnterpriseError('CONFLICT', `artifact already exists: ${kind}:${ref}`, 409);
      }
      throw error;
    }
  }

  getArtifact(actor: Actor, artifactId: string): EnterpriseArtifact {
    this.requireScope(actor, 'artifact:read', 'artifact.read', artifactId);
    const row = this.db.prepare('SELECT * FROM enterprise_artifacts WHERE id = ?').get(artifactId) as
      | ArtifactRow
      | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'artifact not found', 404);
    this.assertTenant(actor, row.tenant_id, 'artifact.read', artifactId);
    return artifactFromRow(row);
  }

  listArtifacts(actor: Actor, kind?: EnterpriseArtifactKind): EnterpriseArtifact[] {
    this.requireScope(actor, 'artifact:read', 'artifact.list', kind ?? '*');
    const rows = kind
      ? (this.db
          .prepare('SELECT * FROM enterprise_artifacts WHERE tenant_id = ? AND kind = ? ORDER BY created_at, id')
          .all(actor.tenant_id, kind) as ArtifactRow[])
      : (this.db
          .prepare('SELECT * FROM enterprise_artifacts WHERE tenant_id = ? ORDER BY created_at, id')
          .all(actor.tenant_id) as ArtifactRow[]);
    return rows.map(artifactFromRow);
  }

  issueSecret(actor: Actor, scope: string, ttlSeconds: number): { lease: SecretLease; secret: string } {
    this.requireScope(actor, 'secret:lease', 'secret.issued', scope);
    const runner = this.runnerForActor(actor);
    if (!scope.trim()) throw new EnterpriseError('INVALID_INPUT', 'secret scope is required');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600) {
      throw new EnterpriseError('INVALID_INPUT', 'ttl_seconds must be between 1 and 3600');
    }
    const secret = `canary_${randomBytes(24).toString('base64url')}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const leaseId = newId('lease');
    const issuedAt = this.now();
    const expiresAt = new Date(Date.parse(issuedAt) + ttlSeconds * 1000).toISOString();
    return this.db.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO secret_leases (id, tenant_id, runner_id, scope, ciphertext, iv, tag, secret_digest, hint, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          leaseId,
          actor.tenant_id,
          runner.id,
          scope,
          ciphertext.toString('base64'),
          iv.toString('base64'),
          tag.toString('base64'),
          sha256(secret),
          `scope:${scope}`,
          issuedAt,
          expiresAt,
        );
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'secret.issued', leaseId, 'allowed', {
        scope,
        expires_at: expiresAt,
      });
      return {
        lease: {
          lease_id: leaseId,
          tenant_id: actor.tenant_id,
          runner_id: runner.id,
          scope,
          secret_digest: sha256(secret),
          hint: `scope:${scope}`,
          issued_at: issuedAt,
          expires_at: expiresAt,
          redeemed_at: null,
          revoked_at: null,
        },
        secret,
      };
    })();
  }

  redeemSecret(actor: Actor, leaseId: string): { lease: SecretLease; secret: string } {
    this.requireScope(actor, 'secret:lease', 'secret.redeemed', leaseId);
    const runner = this.runnerForActor(actor);
    const row = this.db.prepare('SELECT * FROM secret_leases WHERE id = ?').get(leaseId) as LeaseRow | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'secret lease not found', 404);
    this.assertTenant(actor, row.tenant_id, 'secret.redeemed', leaseId);
    if (row.runner_id !== runner.id) {
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'secret.redeemed', leaseId, 'denied', {
        reason: 'FORBIDDEN',
      });
      throw new EnterpriseError('FORBIDDEN', 'lease belongs to another runner', 403);
    }
    if (row.revoked_at) throw new EnterpriseError('LEASE_REVOKED', 'secret lease is revoked', 410);
    if (Date.parse(row.expires_at) <= Date.parse(this.now())) {
      throw new EnterpriseError('LEASE_EXPIRED', 'secret lease is expired', 410);
    }
    if (row.redeemed_at) {
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'secret.redeemed', leaseId, 'denied', {
        reason: 'CONFLICT',
      });
      throw new EnterpriseError('CONFLICT', 'secret lease is single-use and already redeemed', 409);
    }
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(row.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
    const secret = Buffer.concat([
      decipher.update(Buffer.from(row.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const at = this.now();
    return this.db.transaction(() => {
      this.db.prepare('UPDATE secret_leases SET redeemed_at = ? WHERE id = ?').run(at, leaseId);
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'secret.redeemed', leaseId, 'allowed', {
        scope: row.scope,
      });
      return { lease: leaseFromRow({ ...row, redeemed_at: at }), secret };
    })();
  }

  revokeSecret(actor: Actor, leaseId: string): SecretLease {
    this.requireScope(actor, 'runner:manage', 'secret.revoked', leaseId);
    const row = this.db.prepare('SELECT * FROM secret_leases WHERE id = ?').get(leaseId) as LeaseRow | undefined;
    if (!row) throw new EnterpriseError('NOT_FOUND', 'secret lease not found', 404);
    this.assertTenant(actor, row.tenant_id, 'secret.revoked', leaseId);
    const at = this.now();
    this.db.prepare('UPDATE secret_leases SET revoked_at = ? WHERE id = ?').run(at, leaseId);
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'secret.revoked', leaseId, 'allowed', {});
    return leaseFromRow({ ...row, revoked_at: at });
  }

  listLeaseMetadata(actor: Actor): SecretLease[] {
    this.requireScope(actor, 'admin', 'secret.lease.list', '*');
    const rows = this.db
      .prepare('SELECT * FROM secret_leases WHERE tenant_id = ? ORDER BY issued_at, id')
      .all(actor.tenant_id) as LeaseRow[];
    return rows.map(leaseFromRow);
  }

  setRetention(actor: Actor, kind: EnterpriseArtifactKind, retentionDays: number): RetentionPolicy {
    this.requireScope(actor, 'retention:manage', 'retention.set', kind);
    if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
      throw new EnterpriseError('INVALID_INPUT', 'retention_days must be between 0 and 3650');
    }
    const at = this.now();
    this.db
      .prepare(
        'INSERT INTO enterprise_retention (tenant_id, artifact_kind, retention_days, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, artifact_kind) DO UPDATE SET retention_days = excluded.retention_days, updated_at = excluded.updated_at',
      )
      .run(actor.tenant_id, kind, retentionDays, at);
    this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'retention.set', kind, 'allowed', {
      retention_days: retentionDays,
    });
    return { tenant_id: actor.tenant_id, artifact_kind: kind, retention_days: retentionDays, updated_at: at };
  }

  applyRetention(actor: Actor): Array<{ kind: EnterpriseArtifactKind; retention_days: number; purged: number }> {
    this.requireScope(actor, 'retention:manage', 'retention.apply', '*');
    const policies = this.db
      .prepare('SELECT * FROM enterprise_retention WHERE tenant_id = ?')
      .all(actor.tenant_id) as Array<{ artifact_kind: EnterpriseArtifactKind; retention_days: number }>;
    const at = this.now();
    const results: Array<{ kind: EnterpriseArtifactKind; retention_days: number; purged: number }> = [];
    return this.db.transaction(() => {
      for (const policy of policies) {
        const cutoff = new Date(Date.parse(at) - policy.retention_days * 86400000).toISOString();
        const deleted = this.db
          .prepare(
            'DELETE FROM enterprise_artifacts WHERE tenant_id = ? AND kind = ? AND (created_at < ? OR (expires_at IS NOT NULL AND expires_at < ?))',
          )
          .run(actor.tenant_id, policy.artifact_kind, cutoff, at);
        results.push({ kind: policy.artifact_kind, retention_days: policy.retention_days, purged: deleted.changes });
      }
      this.appendAudit(actor.tenant_id, actor.principal_id, actor.kind, 'retention.applied', '*', 'allowed', {
        results,
      });
      return results;
    })();
  }

  exportAudit(actor: Actor): AuditExport {
    this.requireScope(actor, 'audit:export', 'audit.exported', '*');
    const rows = this.db
      .prepare('SELECT * FROM enterprise_audit WHERE tenant_id = ? ORDER BY id')
      .all(actor.tenant_id) as Array<{
      id: number;
      tenant_id: string;
      actor_id: string;
      actor_kind: PrincipalKind;
      action: string;
      target: string;
      outcome: AuditOutcome;
      at: string;
      detail_json: string;
      previous_digest: string | null;
      digest: string;
    }>;
    const entries: EnterpriseAuditEntry[] = rows.map((row) => ({
      sequence: row.id,
      tenant_id: row.tenant_id,
      actor_id: row.actor_id,
      actor_kind: row.actor_kind,
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      at: row.at,
      detail: parseJson<unknown>(row.detail_json),
      previous_digest: row.previous_digest,
      digest: row.digest,
    }));
    const ndjson = entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '');
    return { ndjson, entries, head_digest: entries.at(-1)?.digest ?? null };
  }

  verifyAuditExport(ndjson: string): { ok: boolean; entries: number; error: string | null } {
    const lines = ndjson.split(/\r?\n/).filter((line) => line.trim().length > 0);
    let previous: string | null = null;
    for (const [index, line] of lines.entries()) {
      let entry: EnterpriseAuditEntry;
      try {
        entry = JSON.parse(line) as EnterpriseAuditEntry;
      } catch {
        return { ok: false, entries: index, error: `line ${index + 1} is not JSON` };
      }
      const base = {
        tenant_id: entry.tenant_id,
        actor_id: entry.actor_id,
        actor_kind: entry.actor_kind,
        action: entry.action,
        target: entry.target,
        outcome: entry.outcome,
        at: entry.at,
        detail: entry.detail,
        previous_digest: entry.previous_digest,
      };
      if (entry.previous_digest !== previous) {
        return { ok: false, entries: index, error: `line ${index + 1} breaks the audit chain` };
      }
      if (sha256(base) !== entry.digest) {
        return { ok: false, entries: index, error: `line ${index + 1} digest mismatch` };
      }
      previous = entry.digest;
    }
    return { ok: true, entries: lines.length, error: null };
  }

  listAudit(actor: Actor): EnterpriseAuditEntry[] {
    this.requireScope(actor, 'audit:export', 'audit.read', '*');
    return this.exportAudit(actor).entries;
  }

  getTenant(tenantId: string): EnterpriseTenant | null {
    return this.tenantById(tenantId);
  }

  listAuditForTenant(tenantId: string): EnterpriseAuditEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM enterprise_audit WHERE tenant_id = ? ORDER BY id')
      .all(tenantId) as Array<{
      id: number;
      tenant_id: string;
      actor_id: string;
      actor_kind: PrincipalKind;
      action: string;
      target: string;
      outcome: AuditOutcome;
      at: string;
      detail_json: string;
      previous_digest: string | null;
      digest: string;
    }>;
    return rows.map((row) => ({
      sequence: row.id,
      tenant_id: row.tenant_id,
      actor_id: row.actor_id,
      actor_kind: row.actor_kind,
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      at: row.at,
      detail: parseJson<unknown>(row.detail_json),
      previous_digest: row.previous_digest,
      digest: row.digest,
    }));
  }
}