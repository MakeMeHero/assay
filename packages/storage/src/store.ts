import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  canonicalJson,
  computeContractDigest,
  eventDedupeKey,
  newId,
  type AssayEvent,
  type CheckResultRecord,
  type Evidence,
  type ExecutionStatus,
  type FingerprintRecord,
  type Result,
  type RunMode,
  type Task,
  type TaskContract,
  type TaskState,
  type VerificationPack,
  type Verdict,
  type VerdictState,
} from '@assay/core';
import { migrations } from './migrations.js';

export class StorageError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

const taskTransitions: Record<TaskState, TaskState[]> = {
  DRAFT: ['ACTIVE'],
  ACTIVE: ['COMPLETION_REQUESTED'],
  COMPLETION_REQUESTED: ['VERIFYING'],
  VERIFYING: ['VERIFIED_CLOSED', 'REMEDIATING', 'NEEDS_REVIEW', 'UNVERIFIED_CLOSED'],
  VERIFIED_CLOSED: [],
  REMEDIATING: ['COMPLETION_REQUESTED'],
  NEEDS_REVIEW: ['COMPLETION_REQUESTED', 'UNVERIFIED_CLOSED', 'HUMAN_OVERRIDDEN'],
  UNVERIFIED_CLOSED: ['HUMAN_OVERRIDDEN'],
  HUMAN_OVERRIDDEN: [],
};

interface TaskRow {
  id: string;
  goal: string;
  goal_revision: number;
  workspace_roots: string;
  state: TaskState;
  created_at: string;
}

interface PackRow {
  id: string;
  revision: number;
  task_id: string;
  contract_id: string;
  goal_revision: number;
  spec_version: string;
  digest: string;
  status: 'draft' | 'qualified' | 'frozen' | 'revoked';
  approved_by: string | null;
  approved_at: string | null;
  content_json: string;
  created_at: string;
}

export interface RunRow {
  id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  mode: RunMode;
  started_at: string;
  finished_at: string | null;
}

interface EvidenceRow {
  id: string;
  spec_version: string;
  run_id: string;
  provider: string;
  provider_version: string;
  observer: string;
  subject: string;
  observed_at: string;
  collection_method: string;
  provenance: Evidence['provenance'];
  workspace_fingerprint: string | null;
  payload_ref: string;
  payload_digest: string;
  independently_observed: number;
  self_reported: number;
  redaction_status: Evidence['redaction_status'];
  collection_error: string | null;
}

interface FingerprintRow {
  id: string;
  run_id: string;
  evidence_id: string;
  fingerprint: string;
  fingerprint_version: string;
  scope_digest: string;
  file_count: number;
  coverage_gaps_json: string;
  created_at: string;
}

interface VerdictRow {
  run_id: string;
  spec_version: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  verdict: VerdictState;
  coverage_json: string;
  evidence_scope_json: string;
  created_at: string;
}

interface ResultRow {
  run_id: string;
  check_id: string;
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
}

interface CompletionRequestRow {
  id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  completion_request_id: string;
  mode: RunMode;
  host: string;
  repo_id: string;
  workspace_fingerprint: string | null;
  evidence_scope_digest: string | null;
  idempotency_key: string;
  run_id: string | null;
  verdict: VerdictState | null;
  action: GateAction | null;
  enforced: number;
  remediation_round: number;
  failure_signature: string | null;
  decision_json: string | null;
  review_result: ShadowReviewResult | null;
  reviewer: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  created_at: string;
}

export type GateAction = 'allow' | 'deny_continue' | 'request_review';
export type ShadowReviewResult = 'correct' | 'incorrect' | 'unknown' | 'pending';

export interface HostEventRecord {
  id: string;
  task_id: string | null;
  session_id: string | null;
  kind: string;
  source: string;
  dedupe_key: string;
  payload: unknown;
  at: string;
}

export interface ProtocolEventRecord {
  id: string;
  spec_version: string;
  event_id: string;
  idempotency_key: string;
  dedupe_key: string;
  host: string;
  host_version: string;
  adapter_version: string;
  kind: string;
  occurred_at: string;
  recorded_at: string;
  trust: 'HOST_OBSERVED';
  session_id: string | null;
  task_id: string | null;
  goal_revision: number | null;
  run_id: string | null;
  pack_id: string | null;
  pack_revision: number | null;
  pack_digest: string | null;
  payload_digest: string;
  payload: unknown;
}

interface ProtocolEventRow {
  id: string;
  spec_version: string;
  event_id: string;
  idempotency_key: string;
  dedupe_key: string;
  host: string;
  host_version: string;
  adapter_version: string;
  kind: string;
  occurred_at: string;
  recorded_at: string;
  trust: 'HOST_OBSERVED';
  session_id: string | null;
  task_id: string | null;
  goal_revision: number | null;
  run_id: string | null;
  pack_id: string | null;
  pack_revision: number | null;
  pack_digest: string | null;
  payload_digest: string;
  payload_json: string;
}

export interface ProtocolEventConflictRecord {
  id: string;
  event_id: string;
  idempotency_key: string;
  dedupe_key: string;
  received_payload_digest: string;
  received_payload: unknown;
  existing_payload_digest: string;
  reason: string;
  at: string;
}

export interface ProtocolEventIngestResult {
  status: 'accepted' | 'duplicate' | 'conflict';
  event: ProtocolEventRecord;
  existing: ProtocolEventRecord | null;
}

export interface CompletionRequestInput {
  id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  completion_request_id: string;
  mode: RunMode;
  host: string;
  repo_id?: string;
  workspace_fingerprint: string | null;
  evidence_scope_digest: string | null;
  idempotency_key: string;
  run_id: string | null;
  verdict: VerdictState | null;
  action: GateAction | null;
  enforced: boolean;
  remediation_round: number;
  failure_signature: string | null;
  decision: unknown | null;
  review_result?: ShadowReviewResult | null;
  reviewer?: string | null;
  reviewed_at?: string | null;
  review_notes?: string | null;
  created_at: string;
}

export interface CompletionRequestRecord extends CompletionRequestInput {}

export interface RemediationStateRecord {
  task_id: string;
  rounds_used: number;
  last_failure_signature: string | null;
  repeated_signature_count: number;
  elapsed_ms: number;
  tokens: number;
  updated_at: string;
}

export interface ClaimRecord {
  id: string;
  task_id: string;
  run_id: string | null;
  statement: string;
  provenance: 'SELF_REPORTED';
  created_at: string;
}

export interface ReportCheck {
  check_id: string;
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
  evidence: Evidence[];
}

export interface RunReport {
  run: RunRow;
  pack: VerificationPack | null;
  checks: ReportCheck[];
  verdict: Verdict | null;
}

function parseTask(row: TaskRow): Task {
  return {
    task_id: row.id,
    goal: row.goal,
    goal_revision: row.goal_revision,
    workspace: { allowed_roots: JSON.parse(row.workspace_roots) as string[] },
    state: row.state,
    created_at: row.created_at,
  };
}

function parseCompletionRequest(row: CompletionRequestRow): CompletionRequestRecord {
  return {
    id: row.id,
    task_id: row.task_id,
    goal_revision: row.goal_revision,
    pack_id: row.pack_id,
    pack_revision: row.pack_revision,
    pack_digest: row.pack_digest,
    completion_request_id: row.completion_request_id,
    mode: row.mode,
    host: row.host,
    repo_id: row.repo_id,
    workspace_fingerprint: row.workspace_fingerprint,
    evidence_scope_digest: row.evidence_scope_digest,
    idempotency_key: row.idempotency_key,
    run_id: row.run_id,
    verdict: row.verdict,
    action: row.action,
    enforced: Boolean(row.enforced),
    remediation_round: row.remediation_round,
    failure_signature: row.failure_signature,
    decision: row.decision_json ? (JSON.parse(row.decision_json) as unknown) : null,
    review_result: row.review_result ?? 'pending',
    reviewer: row.reviewer,
    reviewed_at: row.reviewed_at,
    review_notes: row.review_notes,
    created_at: row.created_at,
  };
}

export class Store {
  readonly db: Database.Database;
  private readonly now: () => string;

  constructor(dbPath: string, now: () => string = () => new Date().toISOString()) {
    this.now = now;
    if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `);
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>)
        .map((row) => row.version),
    );
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      const apply = this.db.transaction(() => {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(migration.version, this.now());
      });
      if (migration.foreign_keys_off) this.db.pragma('foreign_keys = OFF');
      try {
        apply();
      } finally {
        if (migration.foreign_keys_off) {
          this.db.pragma('foreign_keys = ON');
          const violations = this.db.pragma('foreign_key_check') as unknown[];
          if (violations.length > 0) {
            throw new StorageError('FOREIGN_KEY_VIOLATION', `migration ${migration.version} left foreign key violations`);
          }
        }
      }
    }
  }

  audit(actor: string, action: string, target: string, detail: unknown): void {
    this.db
      .prepare('INSERT INTO audit_log (actor, action, target, at, detail) VALUES (?, ?, ?, ?, ?)')
      .run(actor, action, target, this.now(), canonicalJson(detail));
  }

  listAudit(): Array<{ id: number; actor: string; action: string; target: string; at: string; detail: string }> {
    return this.db
      .prepare('SELECT id, actor, action, target, at, detail FROM audit_log ORDER BY id')
      .all() as Array<{ id: number; actor: string; action: string; target: string; at: string; detail: string }>;
  }

  getTask(taskId: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
    return row ? parseTask(row) : null;
  }

  createTask(input: {
    task_id?: string;
    goal: string;
    goal_revision?: number;
    workspace_roots: string[];
    actor?: string;
  }): Task {
    const taskId = input.task_id?.trim() || newId('task');
    if (this.getTask(taskId)) {
      throw new StorageError('TASK_EXISTS', `Task already exists: ${taskId}`);
    }
    const goalRevision = input.goal_revision ?? 1;
    if (!Number.isInteger(goalRevision) || goalRevision < 1) {
      throw new StorageError('INVALID_GOAL_REVISION', `goal_revision must be a positive integer: ${goalRevision}`);
    }
    this.db
      .prepare(
        'INSERT INTO tasks (id, goal, goal_revision, workspace_roots, state, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(taskId, input.goal, goalRevision, canonicalJson(input.workspace_roots), 'DRAFT', this.now());
    this.transitionTask(taskId, 'ACTIVE');
    this.audit(input.actor ?? 'assay', 'TASK_CREATED', taskId, {
      goal_revision: goalRevision,
      workspace_roots: input.workspace_roots,
    });
    return this.getTask(taskId) as Task;
  }

  ensureTaskForPack(pack: VerificationPack, workspaceRoots: string[], actor: string): Task {
    const existing = this.getTask(pack.task_id);
    if (!existing) {
      this.db
        .prepare(
          'INSERT INTO tasks (id, goal, goal_revision, workspace_roots, state, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(pack.task_id, pack.task_goal, pack.goal_revision, canonicalJson(workspaceRoots), 'ACTIVE', this.now());
      return this.getTask(pack.task_id) as Task;
    }
    if (existing.goal_revision !== pack.goal_revision || existing.goal !== pack.task_goal) {
      this.audit(actor, 'TASK_GOAL_MISMATCH', pack.task_id, {
        pack_id: pack.pack_id,
        pack_revision: pack.revision,
        pack_goal_revision: pack.goal_revision,
        task_goal_revision: existing.goal_revision,
      });
      throw new StorageError(
        'TASK_GOAL_MISMATCH',
        `Pack ${pack.pack_id}@${pack.revision} targets goal revision ${pack.goal_revision}, ` +
          `task has revision ${existing.goal_revision}; create and approve a new Pack revision`,
      );
    }
    return existing;
  }

  updateTaskGoal(taskId: string, goal: string, goalRevision: number, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new StorageError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
    if (goalRevision <= task.goal_revision) {
      throw new StorageError(
        'GOAL_REVISION_NOT_INCREMENTED',
        `goal_revision must increase: current ${task.goal_revision}, requested ${goalRevision}`,
      );
    }
    this.db
      .prepare('UPDATE tasks SET goal = ?, goal_revision = ?, state = ? WHERE id = ?')
      .run(goal, goalRevision, 'ACTIVE', taskId);
    this.audit(actor, 'TASK_GOAL_UPDATED', taskId, {
      from_revision: task.goal_revision,
      to_revision: goalRevision,
    });
    return this.getTask(taskId) as Task;
  }

  transitionTask(taskId: string, to: TaskState): Task {
    const task = this.getTask(taskId);
    if (!task) throw new StorageError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
    if (!taskTransitions[task.state].includes(to)) {
      throw new StorageError('INVALID_TASK_TRANSITION', `Cannot transition ${task.state} -> ${to}`);
    }
    this.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(to, taskId);
    return this.getTask(taskId) as Task;
  }

  ensureContractForPack(pack: VerificationPack): TaskContract {
    const contract: TaskContract = {
      contract_id: pack.contract_id,
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      criteria: pack.criteria,
      invariants: pack.invariants,
      scope: pack.scope,
      digest: null,
      approved_by: pack.approved_by,
      approved_at: pack.approved_at,
    };
    contract.digest = computeContractDigest(contract);
    const contentJson = canonicalJson(contract);
    const existing = this.db
      .prepare('SELECT id, task_id, goal_revision, digest, content_json FROM contracts WHERE id = ?')
      .get(pack.contract_id) as
      | { id: string; task_id: string; goal_revision: number; digest: string; content_json: string }
      | undefined;
    if (existing) {
      // Contract digests exclude approval fields by design; comparing the digest
      // keeps a qualified Pack from colliding with its frozen predecessor.
      if (existing.digest !== contract.digest) {
        throw new StorageError(
          'CONTRACT_IMMUTABLE',
          `Contract ${pack.contract_id} already exists with different content`,
        );
      }
      return JSON.parse(existing.content_json) as TaskContract;
    }
    this.db
      .prepare(
        `INSERT INTO contracts (id, task_id, goal_revision, digest, content_json, approved_by, approved_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        contract.contract_id,
        contract.task_id,
        contract.goal_revision,
        contract.digest,
        contentJson,
        contract.approved_by,
        contract.approved_at,
        this.now(),
      );
    return contract;
  }

  registerPack(pack: VerificationPack, actor: string): void {
    const existing = this.getPackRow(pack.pack_id, pack.revision);
    if (existing) {
      if (existing.digest !== pack.digest) {
        this.audit(actor, 'PACK_IMMUTABLE_VIOLATION', `${pack.pack_id}@${pack.revision}`, {
          stored_digest: existing.digest,
          incoming_digest: pack.digest,
        });
        throw new StorageError(
          'PACK_IMMUTABLE_VIOLATION',
          `Pack ${pack.pack_id}@${pack.revision} is frozen; any change requires a new revision`,
        );
      }
      const content = canonicalJson(pack);
      if (existing.content_json === content) return;
      const qualifiedTransition =
        (existing.status === 'frozen' && pack.status === 'qualified' && Boolean(pack.qualification)) ||
        (existing.status === 'qualified' && pack.status === 'qualified');
      if (!qualifiedTransition) {
        this.audit(actor, 'PACK_IMMUTABLE_VIOLATION', `${pack.pack_id}@${pack.revision}`, {
          stored_digest: existing.digest,
          incoming_digest: pack.digest,
          stored_status: existing.status,
          incoming_status: pack.status,
        });
        throw new StorageError(
          'PACK_IMMUTABLE_VIOLATION',
          `Pack ${pack.pack_id}@${pack.revision} can only transition from frozen to qualified; any other change requires a new revision`,
        );
      }
      this.db
        .prepare(
          `UPDATE packs
           SET status = ?, approved_by = ?, approved_at = ?, content_json = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(pack.status, pack.approved_by, pack.approved_at, content, pack.pack_id, pack.revision);
      this.audit(actor, 'PACK_QUALIFIED', `${pack.pack_id}@${pack.revision}`, {
        recommended_use: pack.qualification?.recommended_use ?? null,
        report_digest: pack.qualification?.report_digest ?? null,
      });
      return;
    }
    this.db
      .prepare(
        `INSERT INTO packs (id, revision, task_id, contract_id, goal_revision, spec_version, digest,
          status, approved_by, approved_at, content_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        pack.pack_id,
        pack.revision,
        pack.task_id,
        pack.contract_id,
        pack.goal_revision,
        pack.spec_version,
        pack.digest,
        pack.status,
        pack.approved_by,
        pack.approved_at,
        canonicalJson(pack),
        this.now(),
      );
  }

  private getPackRow(packId: string, revision: number): PackRow | null {
    const row = this.db
      .prepare('SELECT * FROM packs WHERE id = ? AND revision = ?')
      .get(packId, revision) as PackRow | undefined;
    return row ?? null;
  }

  getPackSnapshot(packId: string, revision: number): VerificationPack | null {
    const row = this.getPackRow(packId, revision);
    return row ? (JSON.parse(row.content_json) as VerificationPack) : null;
  }

  getLatestPack(packId: string): VerificationPack | null {
    const row = this.db
      .prepare('SELECT content_json FROM packs WHERE id = ? ORDER BY revision DESC LIMIT 1')
      .get(packId) as { content_json: string } | undefined;
    return row ? (JSON.parse(row.content_json) as VerificationPack) : null;
  }

  createRun(pack: VerificationPack, mode: RunMode): string {
    const task = this.getTask(pack.task_id);
    if (!task) throw new StorageError('TASK_NOT_FOUND', `Unknown task: ${pack.task_id}`);
    if (task.goal_revision !== pack.goal_revision || task.goal !== pack.task_goal) {
      throw new StorageError(
        'TASK_GOAL_MISMATCH',
        `Pack ${pack.pack_id}@${pack.revision} does not match task goal revision ${task.goal_revision}`,
      );
    }
    const packRow = this.getPackRow(pack.pack_id, pack.revision);
    if (!packRow) {
      throw new StorageError('PACK_NOT_REGISTERED', `Pack ${pack.pack_id}@${pack.revision} is not registered`);
    }
    if (
      packRow.digest !== pack.digest ||
      packRow.task_id !== pack.task_id ||
      packRow.contract_id !== pack.contract_id ||
      packRow.goal_revision !== pack.goal_revision
    ) {
      throw new StorageError(
        'PACK_BINDING_MISMATCH',
        `Pack ${pack.pack_id}@${pack.revision} stored binding does not match the run request`,
      );
    }
    if (packRow.status === 'revoked' || pack.status === 'revoked') {
      throw new StorageError('PACK_REVOKED', `Pack ${pack.pack_id}@${pack.revision} is revoked`);
    }
    if (
      (packRow.status !== 'frozen' && packRow.status !== 'qualified') ||
      (pack.status !== 'frozen' && pack.status !== 'qualified')
    ) {
      throw new StorageError('PACK_NOT_FROZEN', `Pack ${pack.pack_id}@${pack.revision} is not frozen or qualified`);
    }
    if (!packRow.approved_by || !packRow.approved_at || !pack.approved_by || !pack.approved_at) {
      throw new StorageError('PACK_NOT_APPROVED', `Pack ${pack.pack_id}@${pack.revision} has no approval`);
    }
    const runId = newId('run');
    this.db
      .prepare(
        `INSERT INTO runs (id, task_id, goal_revision, pack_id, pack_revision, pack_digest, mode, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        runId,
        pack.task_id,
        pack.goal_revision,
        pack.pack_id,
        pack.revision,
        pack.digest,
        mode,
        this.now(),
      );
    return runId;
  }

  finishRun(runId: string): void {
    this.db.prepare('UPDATE runs SET finished_at = ? WHERE id = ?').run(this.now(), runId);
  }

  getRun(runId: string): RunRow | null {
    return (this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined) ?? null;
  }

  listRuns(filter: { pack_id?: string; pack_revision?: number } = {}): RunRow[] {
    if (filter.pack_id !== undefined && filter.pack_revision !== undefined) {
      return this.db
        .prepare('SELECT * FROM runs WHERE pack_id = ? AND pack_revision = ? ORDER BY started_at, id')
        .all(filter.pack_id, filter.pack_revision) as RunRow[];
    }
    if (filter.pack_id !== undefined) {
      return this.db
        .prepare('SELECT * FROM runs WHERE pack_id = ? ORDER BY started_at, id')
        .all(filter.pack_id) as RunRow[];
    }
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at, id').all() as RunRow[];
  }

  insertEvidence(evidence: Evidence): void {
    this.db
      .prepare(
        `INSERT INTO evidence (id, spec_version, run_id, provider, provider_version, observer, subject, observed_at,
          collection_method, provenance, workspace_fingerprint, payload_ref, payload_digest,
          independently_observed, self_reported, redaction_status, collection_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evidence.evidence_id,
        evidence.spec_version,
        evidence.run_id,
        evidence.provider,
        evidence.provider_version,
        evidence.observer,
        evidence.subject,
        evidence.observed_at,
        evidence.collection_method,
        evidence.provenance,
        evidence.workspace_fingerprint,
        evidence.payload_ref,
        evidence.payload_digest,
        evidence.independently_observed ? 1 : 0,
        evidence.self_reported ? 1 : 0,
        evidence.redaction_status,
        evidence.collection_error ? canonicalJson(evidence.collection_error) : null,
      );
  }

  private parseEvidence(row: EvidenceRow): Evidence {
    const run = this.getRun(row.run_id);
    if (!run) throw new StorageError('RUN_NOT_FOUND', `Unknown run for evidence: ${row.run_id}`);
    return {
      spec_version: row.spec_version as Evidence['spec_version'],
      evidence_id: row.id,
      run_id: row.run_id,
      task_id: run.task_id,
      pack_id: run.pack_id,
      pack_revision: run.pack_revision,
      provider: row.provider,
      provider_version: row.provider_version,
      observer: row.observer,
      subject: row.subject,
      observed_at: row.observed_at,
      collection_method: row.collection_method,
      provenance: row.provenance,
      workspace_fingerprint: row.workspace_fingerprint,
      payload_ref: row.payload_ref,
      payload_digest: row.payload_digest,
      independently_observed: Boolean(row.independently_observed),
      self_reported: Boolean(row.self_reported),
      redaction_status: row.redaction_status,
      collection_error: row.collection_error
        ? (JSON.parse(row.collection_error) as Evidence['collection_error'])
        : null,
    };
  }

  getEvidence(evidenceId: string): Evidence | null {
    const row = this.db.prepare('SELECT * FROM evidence WHERE id = ?').get(evidenceId) as
      | EvidenceRow
      | undefined;
    return row ? this.parseEvidence(row) : null;
  }

  listEvidenceForRun(runId: string): Evidence[] {
    const rows = this.db
      .prepare('SELECT * FROM evidence WHERE run_id = ? ORDER BY observed_at, id')
      .all(runId) as EvidenceRow[];
    return rows.map((row) => this.parseEvidence(row));
  }

  insertFingerprint(record: FingerprintRecord): void {
    this.db
      .prepare(
        `INSERT INTO fingerprints (id, run_id, evidence_id, fingerprint, fingerprint_version,
          scope_digest, file_count, coverage_gaps_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.fingerprint_id,
        record.run_id,
        record.evidence_id,
        record.fingerprint,
        record.version,
        record.scope_digest,
        record.file_count,
        canonicalJson(record.coverage_gaps),
        record.created_at,
      );
  }

  listFingerprints(runId: string): FingerprintRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM fingerprints WHERE run_id = ? ORDER BY created_at, id')
      .all(runId) as FingerprintRow[];
    return rows.map((row) => ({
      fingerprint_id: row.id,
      run_id: row.run_id,
      evidence_id: row.evidence_id,
      fingerprint: row.fingerprint,
      version: row.fingerprint_version,
      scope_digest: row.scope_digest,
      file_count: row.file_count,
      coverage_gaps: JSON.parse(row.coverage_gaps_json) as string[],
      created_at: row.created_at,
    }));
  }

  insertResult(result: CheckResultRecord): void {
    this.db
      .prepare('INSERT INTO results (run_id, check_id, result, execution_status, reason) VALUES (?, ?, ?, ?, ?)')
      .run(result.run_id, result.check_id, result.result, result.execution_status, result.reason);
  }

  linkResultEvidence(runId: string, checkId: string, evidenceId: string, role: string): void {
    this.db
      .prepare('INSERT INTO result_evidence (run_id, check_id, evidence_id, role) VALUES (?, ?, ?, ?)')
      .run(runId, checkId, evidenceId, role);
  }

  saveVerdict(verdict: Verdict): void {
    this.db
      .prepare(
        `INSERT INTO verdicts (run_id, spec_version, task_id, goal_revision, pack_id, pack_revision,
          pack_digest, verdict, coverage_json, evidence_scope_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        verdict.run_id,
        verdict.spec_version,
        verdict.task_id,
        verdict.goal_revision,
        verdict.pack_id,
        verdict.pack_revision,
        verdict.pack_digest,
        verdict.verdict,
        canonicalJson(verdict.coverage),
        canonicalJson(verdict.evidence_scope),
        verdict.created_at,
      );
  }

  getVerdict(runId: string): Verdict | null {
    const row = this.db.prepare('SELECT * FROM verdicts WHERE run_id = ?').get(runId) as
      | VerdictRow
      | undefined;
    if (!row) return null;
    return {
      spec_version: row.spec_version as Verdict['spec_version'],
      run_id: row.run_id,
      task_id: row.task_id,
      goal_revision: row.goal_revision,
      pack_id: row.pack_id,
      pack_revision: row.pack_revision,
      pack_digest: row.pack_digest,
      verdict: row.verdict,
      coverage: JSON.parse(row.coverage_json) as Verdict['coverage'],
      evidence_scope: JSON.parse(row.evidence_scope_json) as Verdict['evidence_scope'],
      created_at: row.created_at,
    };
  }

  addOverride(runId: string, human: string, reason: string): void {
    const verdict = this.getVerdict(runId);
    if (!verdict) throw new StorageError('VERDICT_NOT_FOUND', `No verdict for run ${runId}`);
    this.db
      .prepare(
        'INSERT INTO overrides (run_id, human, reason, original_verdict, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(runId, human, reason, verdict.verdict, this.now());
    this.audit(human, 'HUMAN_OVERRIDDEN', runId, {
      original_verdict: verdict.verdict,
      reason,
    });
    const task = this.getTask(verdict.task_id);
    if (task && (task.state === 'NEEDS_REVIEW' || task.state === 'UNVERIFIED_CLOSED')) {
      this.transitionTask(task.task_id, 'HUMAN_OVERRIDDEN');
      this.audit(human, 'TASK_HUMAN_OVERRIDDEN', task.task_id, {
        run_id: runId,
        original_verdict: verdict.verdict,
        reason,
      });
    }
  }

  listOverrides(runId: string): Array<{
    human: string;
    reason: string;
    original_verdict: VerdictState;
    created_at: string;
  }> {
    return this.db
      .prepare(
        'SELECT human, reason, original_verdict, created_at FROM overrides WHERE run_id = ? ORDER BY id',
      )
      .all(runId) as Array<{
      human: string;
      reason: string;
      original_verdict: VerdictState;
      created_at: string;
    }>;
  }

  recordHostEvent(input: {
    task_id: string | null;
    session_id: string | null;
    kind: string;
    source: string;
    dedupe_key: string;
    payload: unknown;
    at?: string;
  }): { event: HostEventRecord; duplicate: boolean } {
    const id = newId('hev');
    const at = input.at ?? this.now();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO host_events (id, task_id, session_id, kind, source, dedupe_key, payload_json, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.task_id,
        input.session_id,
        input.kind,
        input.source,
        input.dedupe_key,
        canonicalJson(input.payload),
        at,
      );
    const row = this.db
      .prepare('SELECT * FROM host_events WHERE dedupe_key = ?')
      .get(input.dedupe_key) as
      | {
          id: string;
          task_id: string | null;
          session_id: string | null;
          kind: string;
          source: string;
          dedupe_key: string;
          payload_json: string;
          at: string;
        }
      | undefined;
    if (!row) throw new StorageError('HOST_EVENT_WRITE_FAILED', `Cannot read back host event ${input.dedupe_key}`);
    return {
      event: {
        id: row.id,
        task_id: row.task_id,
        session_id: row.session_id,
        kind: row.kind,
        source: row.source,
        dedupe_key: row.dedupe_key,
        payload: JSON.parse(row.payload_json) as unknown,
        at: row.at,
      },
      duplicate: result.changes === 0,
    };
  }

  countHostEvents(sessionId: string, kind: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM host_events WHERE session_id = ? AND kind = ?')
      .get(sessionId, kind) as { count: number };
    return row.count;
  }

  listHostEvents(sessionId: string): HostEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM host_events WHERE session_id = ? ORDER BY at, id')
      .all(sessionId) as Array<{
      id: string;
      task_id: string | null;
      session_id: string | null;
      kind: string;
      source: string;
      dedupe_key: string;
      payload_json: string;
      at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      task_id: row.task_id,
      session_id: row.session_id,
      kind: row.kind,
      source: row.source,
      dedupe_key: row.dedupe_key,
      payload: JSON.parse(row.payload_json) as unknown,
      at: row.at,
    }));
  }

  private protocolEventFromRow(row: ProtocolEventRow): ProtocolEventRecord {
    return {
      id: row.id,
      spec_version: row.spec_version,
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      dedupe_key: row.dedupe_key,
      host: row.host,
      host_version: row.host_version,
      adapter_version: row.adapter_version,
      kind: row.kind,
      occurred_at: row.occurred_at,
      recorded_at: row.recorded_at,
      trust: row.trust,
      session_id: row.session_id,
      task_id: row.task_id,
      goal_revision: row.goal_revision,
      run_id: row.run_id,
      pack_id: row.pack_id,
      pack_revision: row.pack_revision,
      pack_digest: row.pack_digest,
      payload_digest: row.payload_digest,
      payload: JSON.parse(row.payload_json) as unknown,
    };
  }

  getProtocolEvent(eventId: string, idempotencyKey: string): ProtocolEventRecord | null {
    const row = this.db
      .prepare('SELECT * FROM protocol_events WHERE event_id = ? AND idempotency_key = ?')
      .get(eventId, idempotencyKey);
    return row ? this.protocolEventFromRow(row as ProtocolEventRow) : null;
  }

  listProtocolEvents(sessionId?: string): ProtocolEventRecord[] {
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM protocol_events WHERE session_id = ? ORDER BY occurred_at, id').all(sessionId)
      : this.db.prepare('SELECT * FROM protocol_events ORDER BY occurred_at, id').all();
    return (rows as ProtocolEventRow[]).map((row) => this.protocolEventFromRow(row));
  }

  listProtocolEventConflicts(eventId?: string, idempotencyKey?: string): ProtocolEventConflictRecord[] {
    const rows =
      eventId !== undefined && idempotencyKey !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM protocol_event_conflicts WHERE event_id = ? AND idempotency_key = ? ORDER BY at, id',
            )
            .all(eventId, idempotencyKey)
        : this.db.prepare('SELECT * FROM protocol_event_conflicts ORDER BY at, id').all();
    return (
      rows as Array<{
        id: string;
        event_id: string;
        idempotency_key: string;
        dedupe_key: string;
        received_payload_digest: string;
        received_payload_json: string;
        existing_payload_digest: string;
        reason: string;
        at: string;
      }>
    ).map((row) => ({
      id: row.id,
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      dedupe_key: row.dedupe_key,
      received_payload_digest: row.received_payload_digest,
      received_payload: JSON.parse(row.received_payload_json) as unknown,
      existing_payload_digest: row.existing_payload_digest,
      reason: row.reason,
      at: row.at,
    }));
  }

  /**
   * Persist one unified host event idempotently.
   *
   * The first event for an (event_id, idempotency_key) pair wins. A replay
   * with the same payload digest is a duplicate; a replay with a different
   * digest is recorded as a protocol conflict and is never allowed to
   * overwrite the stored event.
   */
  recordProtocolEvent(event: AssayEvent): ProtocolEventIngestResult {
    const dedupeKey = eventDedupeKey(event);
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO protocol_events (
        id, spec_version, event_id, idempotency_key, dedupe_key, host, host_version, adapter_version,
        kind, occurred_at, recorded_at, trust, session_id, task_id, goal_revision, run_id,
        pack_id, pack_revision, pack_digest, payload_digest, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const apply = this.db.transaction((): ProtocolEventIngestResult => {
      const result = insert.run(
        newId('pev'),
        event.spec_version,
        event.event_id,
        event.idempotency_key,
        dedupeKey,
        event.host,
        event.host_version,
        event.adapter_version,
        event.kind,
        event.occurred_at,
        this.now(),
        event.trust,
        event.session_id ?? null,
        event.task_id ?? null,
        event.goal_revision ?? null,
        event.run_id ?? null,
        event.pack_id ?? null,
        event.pack_revision ?? null,
        event.pack_digest ?? null,
        event.payload_digest,
        canonicalJson(event.payload),
      );
      const stored = this.getProtocolEvent(event.event_id, event.idempotency_key);
      if (!stored) {
        throw new StorageError('PROTOCOL_EVENT_NOT_PERSISTED', 'protocol event was not persisted');
      }
      if (stored.payload_digest === event.payload_digest) {
        return {
          status: result.changes === 1 ? 'accepted' : 'duplicate',
          event: stored,
          existing: result.changes === 1 ? null : stored,
        };
      }
      this.db
        .prepare(
          `INSERT INTO protocol_event_conflicts (
            id, event_id, idempotency_key, dedupe_key, received_payload_digest,
            received_payload_json, existing_payload_digest, reason, at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId('pev_conflict'),
          event.event_id,
          event.idempotency_key,
          dedupeKey,
          event.payload_digest,
          canonicalJson(event.payload),
          stored.payload_digest,
          'PAYLOAD_DIGEST_MISMATCH',
          this.now(),
        );
      return { status: 'conflict', event: stored, existing: stored };
    });
    return apply();
  }

  insertCompletionRequest(input: CompletionRequestInput): CompletionRequestRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO completion_requests (id, task_id, goal_revision, pack_id, pack_revision, pack_digest,
            completion_request_id, mode, host, repo_id, workspace_fingerprint, evidence_scope_digest, idempotency_key,
            run_id, verdict, action, enforced, remediation_round, failure_signature, decision_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.task_id,
          input.goal_revision,
          input.pack_id,
          input.pack_revision,
          input.pack_digest,
          input.completion_request_id,
          input.mode,
          input.host,
          input.repo_id ?? 'default',
          input.workspace_fingerprint,
          input.evidence_scope_digest,
          input.idempotency_key,
          input.run_id,
          input.verdict,
          input.action,
          input.enforced ? 1 : 0,
          input.remediation_round,
          input.failure_signature,
          input.decision === null ? null : canonicalJson(input.decision),
          input.created_at,
        );
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new StorageError(
          'COMPLETION_REQUEST_EXISTS',
          `Completion request already recorded: ${input.idempotency_key}`,
        );
      }
      throw error;
    }
    return this.getCompletionRequest(input.id) as CompletionRequestRecord;
  }

  updateCompletionRequest(
    id: string,
    patch: Partial<
      Pick<
        CompletionRequestInput,
        | 'run_id'
        | 'verdict'
        | 'action'
        | 'enforced'
        | 'remediation_round'
        | 'failure_signature'
        | 'decision'
        | 'workspace_fingerprint'
        | 'evidence_scope_digest'
        | 'idempotency_key'
      >
    >,
  ): CompletionRequestRecord {
    const current = this.getCompletionRequest(id);
    if (!current) throw new StorageError('COMPLETION_REQUEST_NOT_FOUND', `Unknown completion request: ${id}`);
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE completion_requests SET run_id = ?, verdict = ?, action = ?, enforced = ?, remediation_round = ?,
          failure_signature = ?, decision_json = ?, workspace_fingerprint = ?, evidence_scope_digest = ?,
          idempotency_key = ?
         WHERE id = ?`,
      )
      .run(
        next.run_id,
        next.verdict,
        next.action,
        next.enforced ? 1 : 0,
        next.remediation_round,
        next.failure_signature,
        next.decision === null ? null : canonicalJson(next.decision),
        next.workspace_fingerprint,
        next.evidence_scope_digest,
        next.idempotency_key,
        id,
      );
    return this.getCompletionRequest(id) as CompletionRequestRecord;
  }

  getCompletionRequest(id: string): CompletionRequestRecord | null {
    const row = this.db.prepare('SELECT * FROM completion_requests WHERE id = ?').get(id) as
      | CompletionRequestRow
      | undefined;
    return row ? parseCompletionRequest(row) : null;
  }

  getCompletionRequestForRun(runId: string): CompletionRequestRecord | null {
    const row = this.db
      .prepare('SELECT * FROM completion_requests WHERE run_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(runId) as CompletionRequestRow | undefined;
    return row ? parseCompletionRequest(row) : null;
  }

  findCompletionRequest(input: {
    task_id: string;
    goal_revision: number;
    pack_digest: string;
    completion_request_id: string;
    workspace_fingerprint: string | null;
  }): CompletionRequestRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM completion_requests
         WHERE task_id = ? AND goal_revision = ? AND pack_digest = ? AND completion_request_id = ?
           AND workspace_fingerprint IS ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(
        input.task_id,
        input.goal_revision,
        input.pack_digest,
        input.completion_request_id,
        input.workspace_fingerprint,
      ) as CompletionRequestRow | undefined;
    return row ? parseCompletionRequest(row) : null;
  }

  getCompletionRequestByIdempotencyKey(key: string): CompletionRequestRecord | null {
    const row = this.db.prepare('SELECT * FROM completion_requests WHERE idempotency_key = ?').get(key) as
      | CompletionRequestRow
      | undefined;
    return row ? parseCompletionRequest(row) : null;
  }

  listCompletionRequests(taskId: string): CompletionRequestRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM completion_requests WHERE task_id = ? ORDER BY created_at, id')
      .all(taskId) as CompletionRequestRow[];
    return rows.map(parseCompletionRequest);
  }

  listCompletionRequestsByExternalId(completionRequestId: string): CompletionRequestRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM completion_requests WHERE completion_request_id = ? ORDER BY created_at, id')
      .all(completionRequestId) as CompletionRequestRow[];
    return rows.map(parseCompletionRequest);
  }

  listCompletionRequestsForShadow(): CompletionRequestRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM completion_requests ORDER BY created_at, id')
      .all() as CompletionRequestRow[];
    return rows.map(parseCompletionRequest);
  }

  reviewCompletionRequest(input: {
    completion_request_id: string;
    result: Exclude<ShadowReviewResult, 'pending'>;
    reviewer: string;
    notes?: string | null;
  }): CompletionRequestRecord {
    const records = this.listCompletionRequestsByExternalId(input.completion_request_id);
    if (records.length === 0) {
      throw new StorageError(
        'COMPLETION_REQUEST_NOT_FOUND',
        `Unknown completion request: ${input.completion_request_id}`,
      );
    }
    const latest = records.at(-1) as CompletionRequestRecord;
    this.db
      .prepare(
        `UPDATE completion_requests
         SET review_result = ?, reviewer = ?, reviewed_at = ?, review_notes = ?
         WHERE completion_request_id = ?`,
      )
      .run(input.result, input.reviewer, this.now(), input.notes ?? null, input.completion_request_id);
    this.audit(input.reviewer, 'GATE_SHADOW_REVIEWED', input.completion_request_id, {
      result: input.result,
      task_id: latest.task_id,
      verdict: latest.verdict,
      notes: input.notes ?? null,
    });
    return this.getCompletionRequest(latest.id) as CompletionRequestRecord;
  }

  getRemediationState(taskId: string): RemediationStateRecord | null {
    const row = this.db.prepare('SELECT * FROM remediation_state WHERE task_id = ?').get(taskId) as
      | {
          task_id: string;
          rounds_used: number;
          last_failure_signature: string | null;
          repeated_signature_count: number;
          elapsed_ms: number;
          tokens: number;
          updated_at: string;
        }
      | undefined;
    return row ?? null;
  }

  saveRemediationState(record: RemediationStateRecord): void {
    this.db
      .prepare(
        `INSERT INTO remediation_state (task_id, rounds_used, last_failure_signature, repeated_signature_count,
          elapsed_ms, tokens, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           rounds_used = excluded.rounds_used,
           last_failure_signature = excluded.last_failure_signature,
           repeated_signature_count = excluded.repeated_signature_count,
           elapsed_ms = excluded.elapsed_ms,
           tokens = excluded.tokens,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.task_id,
        record.rounds_used,
        record.last_failure_signature,
        record.repeated_signature_count,
        record.elapsed_ms,
        record.tokens,
        record.updated_at,
      );
  }

  addClaim(input: { task_id: string; statement: string; run_id?: string | null }): ClaimRecord {
    if (!this.getTask(input.task_id)) {
      throw new StorageError('TASK_NOT_FOUND', `Unknown task: ${input.task_id}`);
    }
    const claim: ClaimRecord = {
      id: newId('claim'),
      task_id: input.task_id,
      run_id: input.run_id ?? null,
      statement: input.statement,
      provenance: 'SELF_REPORTED',
      created_at: this.now(),
    };
    this.db
      .prepare('INSERT INTO claims (id, task_id, run_id, statement, provenance, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(claim.id, claim.task_id, claim.run_id, claim.statement, claim.provenance, claim.created_at);
    this.audit('assay', 'CLAIM_RECORDED_SELF_REPORTED', claim.id, {
      task_id: claim.task_id,
      statement_length: claim.statement.length,
    });
    return claim;
  }

  listClaims(taskId: string): ClaimRecord[] {
    return this.db
      .prepare('SELECT id, task_id, run_id, statement, provenance, created_at FROM claims WHERE task_id = ? ORDER BY created_at, id')
      .all(taskId) as ClaimRecord[];
  }

  getReport(runId: string): RunReport | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const pack = this.getPackSnapshot(run.pack_id, run.pack_revision);
    const results = this.db
      .prepare('SELECT * FROM results WHERE run_id = ? ORDER BY check_id')
      .all(runId) as ResultRow[];
    const checks: ReportCheck[] = results.map((result) => {
      const evidenceRows = this.db
        .prepare(
          `SELECT e.* FROM result_evidence re
           JOIN evidence e ON e.id = re.evidence_id
           WHERE re.run_id = ? AND re.check_id = ?
           ORDER BY re.role, e.observed_at, e.id`,
        )
        .all(runId, result.check_id) as EvidenceRow[];
      return {
        check_id: result.check_id,
        result: result.result,
        execution_status: result.execution_status,
        reason: result.reason,
        evidence: evidenceRows.map((row) => this.parseEvidence(row)),
      };
    });
    return { run, pack, checks, verdict: this.getVerdict(runId) };
  }
}
