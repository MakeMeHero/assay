export interface Migration {
  version: number;
  sql: string;
}

export const migrations: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        goal_revision INTEGER NOT NULL CHECK (goal_revision >= 1),
        workspace_roots TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'DRAFT', 'ACTIVE', 'COMPLETION_REQUESTED', 'VERIFYING',
          'VERIFIED_CLOSED', 'REMEDIATING', 'NEEDS_REVIEW', 'UNVERIFIED_CLOSED'
        )),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        goal_revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        content_json TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, goal_revision, digest)
      );

      CREATE TABLE IF NOT EXISTS packs (
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        contract_id TEXT NOT NULL REFERENCES contracts(id),
        goal_revision INTEGER NOT NULL,
        spec_version TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'qualified', 'frozen', 'revoked')),
        approved_by TEXT,
        approved_at TEXT,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (id, revision)
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        goal_revision INTEGER NOT NULL,
        pack_id TEXT NOT NULL,
        pack_revision INTEGER NOT NULL,
        pack_digest TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('audit', 'enforce')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (pack_id, pack_revision) REFERENCES packs(id, revision)
      );

      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id),
        provider TEXT NOT NULL,
        provider_version TEXT NOT NULL,
        observer TEXT NOT NULL,
        subject TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        collection_method TEXT NOT NULL,
        provenance TEXT NOT NULL CHECK (provenance IN (
          'SELF_REPORTED', 'HOST_OBSERVED', 'LOCAL_OBSERVED', 'EXTERNAL_OBSERVED', 'HUMAN_ATTESTED'
        )),
        workspace_fingerprint TEXT,
        payload_ref TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        independently_observed INTEGER NOT NULL CHECK (independently_observed IN (0, 1)),
        self_reported INTEGER NOT NULL CHECK (self_reported IN (0, 1)),
        redaction_status TEXT NOT NULL CHECK (redaction_status IN (
          'NOT_REQUIRED', 'REDACTED', 'NOT_REDACTED'
        )),
        collection_error TEXT
      );

      CREATE TABLE IF NOT EXISTS results (
        run_id TEXT NOT NULL REFERENCES runs(id),
        check_id TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN ('PASS', 'FAIL', 'UNKNOWN')),
        execution_status TEXT NOT NULL CHECK (execution_status IN (
          'COMPLETED', 'TIMED_OUT', 'PERMISSION_DENIED', 'PROVIDER_ERROR', 'NOT_RUN'
        )),
        reason TEXT NOT NULL,
        PRIMARY KEY (run_id, check_id)
      );

      CREATE TABLE IF NOT EXISTS result_evidence (
        run_id TEXT NOT NULL,
        check_id TEXT NOT NULL,
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        role TEXT NOT NULL,
        PRIMARY KEY (run_id, check_id, evidence_id),
        FOREIGN KEY (run_id, check_id) REFERENCES results(run_id, check_id)
      );

      CREATE TABLE IF NOT EXISTS verdicts (
        run_id TEXT PRIMARY KEY REFERENCES runs(id),
        spec_version TEXT NOT NULL,
        task_id TEXT NOT NULL,
        goal_revision INTEGER NOT NULL,
        pack_id TEXT NOT NULL,
        pack_revision INTEGER NOT NULL,
        pack_digest TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'FAILED', 'UNKNOWN')),
        coverage_json TEXT NOT NULL,
        evidence_scope_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS overrides (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id),
        human TEXT NOT NULL,
        reason TEXT NOT NULL,
        original_verdict TEXT NOT NULL CHECK (original_verdict IN ('PASS', 'FAILED', 'UNKNOWN')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        at TEXT NOT NULL,
        detail TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_packs_task ON packs(task_id, goal_revision);
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id);
      CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE evidence ADD COLUMN spec_version TEXT NOT NULL DEFAULT '0.1.0';

      CREATE TABLE IF NOT EXISTS fingerprints (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id),
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        fingerprint TEXT NOT NULL,
        fingerprint_version TEXT NOT NULL,
        scope_digest TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        coverage_gaps_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fingerprints_run ON fingerprints(run_id);
      CREATE INDEX IF NOT EXISTS idx_fingerprints_evidence ON fingerprints(evidence_id);
    `,
  },
];
