-- Assay P6 enterprise control-plane schema (PostgreSQL 15+).
--
-- The same business logic runs on SQLite and PostgreSQL. The runtime path is
-- exercised by fixtures/p6/postgres-control-plane.mjs on PostgreSQL 16.16,
-- including tenant isolation, Runner revocation, Secret Broker, audit chain,
-- retention, HTTP + Worker and non-owner RLS probes.
--
-- Row-level security is the second isolation layer. The application still
-- filters by tenant_id from the authenticated principal; RLS prevents a
-- missing WHERE clause from becoming a cross-tenant read.
--
-- Deployment note: the control-plane runtime currently connects as the table
-- owner, and PostgreSQL RLS does not apply to table owners. For RLS to be an
-- active second layer, deploy this schema to a separate owner role, connect as
-- a non-owner role and set `assay.tenant_id` per request or transaction. The
-- non-owner behaviour is verified in fixtures/p6/postgres-control-plane.mjs.

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL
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
  created_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  UNIQUE (tenant_id, kind, name)
);

CREATE TABLE IF NOT EXISTS enterprise_runners (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  principal_id TEXT NOT NULL UNIQUE REFERENCES enterprise_principals(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  registered_at TIMESTAMPTZ NOT NULL,
  last_heartbeat_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS enterprise_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
  runner_id TEXT REFERENCES enterprise_runners(id),
  result_json JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS enterprise_artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('data', 'evidence', 'pack', 'key', 'report')),
  ref TEXT NOT NULL,
  content_json JSONB NOT NULL,
  content_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ,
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
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS enterprise_retention (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('data', 'evidence', 'pack', 'key', 'report')),
  retention_days INTEGER NOT NULL CHECK (retention_days >= 0),
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, artifact_kind)
);

CREATE TABLE IF NOT EXISTS enterprise_audit (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  at TIMESTAMPTZ NOT NULL,
  detail_json JSONB NOT NULL,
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

ALTER TABLE enterprise_principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE enterprise_runners ENABLE ROW LEVEL SECURITY;
ALTER TABLE enterprise_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE enterprise_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE secret_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE enterprise_retention ENABLE ROW LEVEL SECURITY;
ALTER TABLE enterprise_audit ENABLE ROW LEVEL SECURITY;

-- The application sets: SET LOCAL assay.tenant_id = '<tenant>';
CREATE POLICY tenant_isolation_principals ON enterprise_principals
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_runners ON enterprise_runners
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_jobs ON enterprise_jobs
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_artifacts ON enterprise_artifacts
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_leases ON secret_leases
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_retention ON enterprise_retention
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));
CREATE POLICY tenant_isolation_audit ON enterprise_audit
  USING (tenant_id = current_setting('assay.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('assay.tenant_id', true));

-- Recommended deployment roles (review before applying):
--   assay_control_plane  LOGIN, no superuser, owns the schema above
--   assay_audit_reader   SELECT on enterprise_audit only
--   no role used by runners has INSERT/UPDATE/DELETE on enterprise_* tables.