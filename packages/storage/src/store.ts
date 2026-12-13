import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  canonicalJson,
  computeContractDigest,
  newId,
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
  NEEDS_REVIEW: ['COMPLETION_REQUESTED', 'UNVERIFIED_CLOSED'],
  UNVERIFIED_CLOSED: [],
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

interface RunRow {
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
      apply();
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
