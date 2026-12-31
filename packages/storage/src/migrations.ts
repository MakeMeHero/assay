export interface Migration {
  version: number;
  sql: string;
  foreign_keys_off?: boolean;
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
  {
    version: 3,
    foreign_keys_off: true,
    sql: `
      CREATE TABLE tasks_v3 (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        goal_revision INTEGER NOT NULL CHECK (goal_revision >= 1),
        workspace_roots TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'DRAFT', 'ACTIVE', 'COMPLETION_REQUESTED', 'VERIFYING',
          'VERIFIED_CLOSED', 'REMEDIATING', 'NEEDS_REVIEW', 'UNVERIFIED_CLOSED',
          'HUMAN_OVERRIDDEN'
        )),
        created_at TEXT NOT NULL
      );
      INSERT INTO tasks_v3 (id, goal, goal_revision, workspace_roots, state, created_at)
        SELECT id, goal, goal_revision, workspace_roots, state, created_at FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE tasks_v3 RENAME TO tasks;

      CREATE TABLE IF NOT EXISTS host_events (
        id TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tasks(id),
        session_id TEXT,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS completion_requests (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        goal_revision INTEGER NOT NULL,
        pack_id TEXT NOT NULL,
        pack_revision INTEGER NOT NULL,
        pack_digest TEXT NOT NULL,
        completion_request_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('audit', 'enforce')),
        host TEXT NOT NULL,
        workspace_fingerprint TEXT,
        evidence_scope_digest TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        run_id TEXT REFERENCES runs(id),
        verdict TEXT CHECK (verdict IN ('PASS', 'FAILED', 'UNKNOWN')),
        action TEXT CHECK (action IN ('allow', 'deny_continue', 'request_review')),
        enforced INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0, 1)),
        remediation_round INTEGER NOT NULL DEFAULT 0,
        failure_signature TEXT,
        decision_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS remediation_state (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id),
        rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used >= 0),
        last_failure_signature TEXT,
        repeated_signature_count INTEGER NOT NULL DEFAULT 0 CHECK (repeated_signature_count >= 0),
        elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
        tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0),
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claims (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        run_id TEXT REFERENCES runs(id),
        statement TEXT NOT NULL,
        provenance TEXT NOT NULL CHECK (provenance = 'SELF_REPORTED'),
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_host_events_session ON host_events(session_id, at);
      CREATE INDEX IF NOT EXISTS idx_host_events_task ON host_events(task_id, at);
      CREATE INDEX IF NOT EXISTS idx_completion_requests_task ON completion_requests(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_completion_requests_lookup
        ON completion_requests(task_id, goal_revision, pack_digest, completion_request_id);
      CREATE INDEX IF NOT EXISTS idx_claims_task ON claims(task_id, created_at);
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE completion_requests ADD COLUMN repo_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE completion_requests ADD COLUMN review_result TEXT
        CHECK (review_result IS NULL OR review_result IN ('correct', 'incorrect', 'unknown', 'pending'));
      ALTER TABLE completion_requests ADD COLUMN reviewer TEXT;
      ALTER TABLE completion_requests ADD COLUMN reviewed_at TEXT;
      ALTER TABLE completion_requests ADD COLUMN review_notes TEXT;

      CREATE INDEX IF NOT EXISTS idx_completion_requests_repo ON completion_requests(repo_id, created_at);
    `,
  },
  {
    version: 5,
    sql: `
      -- P3 unified cross-host events. event_id + idempotency_key is the
      -- idempotency unit; task_id is intentionally not a foreign key because
      -- session-level events may arrive before the task row is created.
      CREATE TABLE IF NOT EXISTS protocol_events (
        id TEXT PRIMARY KEY,
        spec_version TEXT NOT NULL,
        event_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL,
        host_version TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'task.started', 'tool.completed', 'tool.failed',
          'agent.completion_requested', 'session.ended', 'human.override'
        )),
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        trust TEXT NOT NULL CHECK (trust = 'HOST_OBSERVED'),
        session_id TEXT,
        task_id TEXT,
        goal_revision INTEGER,
        run_id TEXT,
        pack_id TEXT,
        pack_revision INTEGER,
        pack_digest TEXT,
        payload_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE (event_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS protocol_event_conflicts (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        received_payload_digest TEXT NOT NULL,
        received_payload_json TEXT NOT NULL,
        existing_payload_digest TEXT NOT NULL,
        reason TEXT NOT NULL,
        at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_protocol_events_session ON protocol_events(session_id, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_protocol_events_task ON protocol_events(task_id, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_protocol_events_kind ON protocol_events(kind, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_protocol_conflicts_key
        ON protocol_event_conflicts(event_id, idempotency_key, at);
    `,
  },
  {
    version: 6,
    sql: `
      -- P5 result credentials and revocation registry. Signed credential and
      -- snapshot JSON is stored verbatim so revocation never rewrites history.
      CREATE TABLE IF NOT EXISTS credential_registry (
        credential_id TEXT PRIMARY KEY,
        credential_type TEXT NOT NULL CHECK (credential_type IN ('MACHINE_PASS', 'HUMAN_ATTESTATION')),
        registry_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        run_id TEXT NOT NULL REFERENCES runs(id),
        task_id TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        pack_revision INTEGER NOT NULL,
        pack_digest TEXT NOT NULL,
        usage_scope TEXT NOT NULL CHECK (usage_scope IN ('CURRENT_TASK', 'EXPERIENCE_SOURCE')),
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'superseded')),
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        key_id TEXT NOT NULL,
        credential_json TEXT NOT NULL,
        credential_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (registry_id, sequence)
      );

      CREATE TABLE IF NOT EXISTS credential_revocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id TEXT NOT NULL UNIQUE REFERENCES credential_registry(credential_id),
        status TEXT NOT NULL CHECK (status IN ('revoked', 'superseded')),
        reason TEXT NOT NULL,
        revoked_by TEXT NOT NULL,
        revoked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS credential_derived (
        id TEXT PRIMARY KEY,
        credential_id TEXT NOT NULL REFERENCES credential_registry(credential_id),
        artifact_kind TEXT NOT NULL,
        artifact_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (credential_id, artifact_kind, artifact_ref)
      );

      CREATE TABLE IF NOT EXISTS revocation_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        registry_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        issued_at TEXT NOT NULL,
        next_update_before TEXT NOT NULL,
        previous_snapshot_id TEXT,
        previous_snapshot_digest TEXT,
        key_id TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (registry_id, sequence)
      );

      CREATE INDEX IF NOT EXISTS idx_credentials_run ON credential_registry(run_id);
      CREATE INDEX IF NOT EXISTS idx_credentials_task ON credential_registry(task_id, issued_at);
      CREATE INDEX IF NOT EXISTS idx_credentials_status ON credential_registry(status);
      CREATE INDEX IF NOT EXISTS idx_derived_credential ON credential_derived(credential_id);
      CREATE INDEX IF NOT EXISTS idx_snapshots_registry ON revocation_snapshots(registry_id, sequence);
    `,
  },
  {
    version: 7,
    sql: `
      -- P6 enterprise control plane. Every enterprise-owned row carries a
      -- tenant_id; application queries always filter by the authenticated
      -- principal's tenant. Local P0-P5 tables remain tenantless.
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS enterprise_principals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        kind TEXT NOT NULL CHECK (kind IN ('user', 'runner', 'service')),
        name TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        token_salt TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE (tenant_id, kind, name)
      );

      CREATE TABLE IF NOT EXISTS enterprise_runners (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        principal_id TEXT NOT NULL UNIQUE REFERENCES enterprise_principals(id),
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        registered_at TEXT NOT NULL,
        last_heartbeat_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE (tenant_id, name)
      );

      CREATE TABLE IF NOT EXISTS enterprise_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
        runner_id TEXT REFERENCES enterprise_runners(id),
        result_json TEXT,
        created_at TEXT NOT NULL,
        claimed_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS enterprise_artifacts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        kind TEXT NOT NULL CHECK (kind IN ('data', 'evidence', 'pack', 'key', 'report')),
        ref TEXT NOT NULL,
        content_json TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        UNIQUE (tenant_id, kind, ref)
      );

      CREATE TABLE IF NOT EXISTS secret_leases (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        runner_id TEXT NOT NULL REFERENCES enterprise_runners(id),
        scope TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        tag TEXT NOT NULL,
        secret_digest TEXT NOT NULL,
        hint TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS enterprise_retention (
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('data', 'evidence', 'pack', 'key', 'report')),
        retention_days INTEGER NOT NULL CHECK (retention_days >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, artifact_kind)
      );

      CREATE TABLE IF NOT EXISTS enterprise_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
        at TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        previous_digest TEXT,
        digest TEXT NOT NULL,
        UNIQUE (tenant_id, digest)
      );

      CREATE INDEX IF NOT EXISTS idx_enterprise_principals_tenant ON enterprise_principals(tenant_id, kind);
      CREATE INDEX IF NOT EXISTS idx_enterprise_runners_tenant ON enterprise_runners(tenant_id, status);
      CREATE INDEX IF NOT EXISTS idx_enterprise_jobs_queue ON enterprise_jobs(tenant_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_enterprise_artifacts_tenant ON enterprise_artifacts(tenant_id, kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_secret_leases_runner ON secret_leases(tenant_id, runner_id, expires_at);
      CREATE INDEX IF NOT EXISTS idx_enterprise_audit_tenant ON enterprise_audit(tenant_id, id);
    `,
  },
  {
    version: 8,
    sql: `
      -- Workbench turn ledger: one row per verified completion boundary attempt.
      -- The record id is deterministic so adapter retries update in place.
      CREATE TABLE IF NOT EXISTS turn_verifications (
        record_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        project_root TEXT NOT NULL,
        workspace TEXT,
        session_id TEXT,
        turn INTEGER CHECK (turn IS NULL OR turn >= 0),
        attempt INTEGER CHECK (attempt IS NULL OR attempt >= 0),
        turn_start_seq INTEGER CHECK (turn_start_seq IS NULL OR turn_start_seq >= 0),
        question TEXT,
        question_digest TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('pack', 'answer', 'gate_fault', 'conflict', 'refused')),
        read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
        mode TEXT NOT NULL DEFAULT 'audit' CHECK (mode IN ('audit', 'enforce')),
        completion_request_id TEXT,
        run_id TEXT,
        verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'FAILED', 'UNKNOWN')),
        action TEXT,
        enforced INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0, 1)),
        completion_status TEXT,
        answer_verdict TEXT CHECK (answer_verdict IS NULL OR answer_verdict IN ('PASS', 'FAILED', 'UNKNOWN')),
        answer_status TEXT,
        answer_run_id TEXT,
        summary TEXT,
        missing_conditions_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turn_verifications_created ON turn_verifications(created_at);
      CREATE INDEX IF NOT EXISTS idx_turn_verifications_verdict ON turn_verifications(verdict, created_at);
      CREATE INDEX IF NOT EXISTS idx_turn_verifications_session ON turn_verifications(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_turn_verifications_project ON turn_verifications(project_root, created_at);
    `,
  },
  {
    version: 9,
    sql: `
      -- Two-stage host-submitted answer judgments must reference an issued JUDGE_REQUIRED request.
      CREATE TABLE IF NOT EXISTS answer_judge_requests (
        evidence_digest TEXT PRIMARY KEY,
        question_digest TEXT NOT NULL,
        answer_digest TEXT NOT NULL,
        completion_request_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_answer_judge_requests_answer ON answer_judge_requests(answer_digest, question_digest);
    `,
  },
  {
    version: 10,
    sql: `
      -- Workbench aggregates runs by started_at and resolves verdicts/completion
      -- requests per run; these indexes remove full-table scans and N+1 lookups.
      CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at, id);
      CREATE INDEX IF NOT EXISTS idx_completion_requests_run ON completion_requests(run_id);
      CREATE INDEX IF NOT EXISTS idx_completion_requests_external ON completion_requests(completion_request_id);
    `,
  },
];
