#!/usr/bin/env node
/**
 * Writes the machine-readable P6 security review record.
 *
 * The findings are authored by the AI reviewer; this script only attaches the
 * current evidence digests and verifies that no high/blocking finding is left
 * open. It is a sign-off artifact, not a substitute for a third-party review.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const platform = process.platform;
const outIndex = process.argv.indexOf('--out');
const outFile = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1]) : path.join(here, 'security-review.json');

function sha256File(relative) {
  const absolute = path.join(repo, relative);
  if (!existsSync(absolute)) return null;
  return `sha256:${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`;
}

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));
}

const rbacFile = `fixtures/p6/postgres-rbac-${platform}.json`;
const controlFile = `fixtures/p6/postgres-control-plane-${platform}.json`;
const kubernetesFile = `fixtures/p6/kubernetes-real-${platform}.json`;
const keycloakFile = `fixtures/p6/keycloak-enterprise-api-${platform}.json`;
assert.ok(existsSync(path.join(repo, rbacFile)), `missing ${rbacFile}; run the PostgreSQL RBAC verification first`);
assert.ok(existsSync(path.join(repo, controlFile)), `missing ${controlFile}; run the PostgreSQL control-plane verification first`);
assert.ok(existsSync(path.join(repo, kubernetesFile)), `missing ${kubernetesFile}; run the real k3s verification first`);
assert.ok(existsSync(path.join(repo, keycloakFile)), `missing ${keycloakFile}; run the real Keycloak verification first`);

const rbac = readJson(rbacFile);
const control = readJson(controlFile);
const kubernetes = readJson(kubernetesFile);
const keycloak = readJson(keycloakFile);
assert.equal(rbac.positive_control.result, 'PASS');
assert.equal(rbac.positive_control.read_only.role_minimal, true);
assert.equal(rbac.negative_control_admin.result, 'FAIL');
assert.equal(rbac.side_effect_function.audit_log_rows_after, 0);
assert.equal(control.metrics.cross_tenant_audit_denials, 5);
assert.equal(control.metrics.secret_plaintext_rows, 0);
assert.equal(control.metrics.secret_concurrent_redemption_single_winner, true);
assert.equal(control.metrics.audit_chain_valid, true);
assert.equal(control.rls.cross_tenant_insert_blocked, true);
assert.equal(kubernetes.cluster.node_ready, true);
assert.equal(kubernetes.checks.positive.result, 'PASS');
assert.equal(kubernetes.checks.writer_negative_control.result, 'FAIL');
assert.equal(kubernetes.checks.wrong_version_negative_control.result, 'FAIL');
assert.equal(kubernetes.request_audit.resource_write_requests, 0);
assert.equal(kubernetes.credentials_persisted, false);
assert.equal(keycloak.checks.effective.result, 'PASS');
assert.equal(keycloak.checks.submitted.result, 'PASS');
assert.equal(keycloak.checks.authority_contradiction.result, 'FAIL');
assert.equal(keycloak.checks.temporal_invalid.result, 'FAIL');
assert.equal(keycloak.checks.wrong_object_id.result, 'FAIL');
assert.equal(keycloak.checks.authority_unavailable.result, 'UNKNOWN');
assert.equal(keycloak.request_audit.non_get, 0);
assert.equal(keycloak.credentials_persisted, false);

const findings = [
  {
    id: 'P6-SEC-01',
    severity: 'high',
    title: 'Concurrent lease redemption and concurrent audit appends could break single-use and chain linearity',
    status: 'fixed_verified',
    evidence: [
      'conditional UPDATE WHERE redeemed_at IS NULL AND revoked_at IS NULL',
      'PostgreSQL pg_advisory_xact_lock(hashtext(tenant_id)) per audit append',
      'SQLite top-level transaction serialization',
      'postgres-control-plane: concurrent redemption one winner; 8 concurrent appends keep chain valid',
    ],
    owner: 'control-plane maintainer',
    due: '2026-12-14',
  },
  {
    id: 'P6-SEC-02',
    severity: 'medium',
    title: 'PostgreSQL RLS is bypassed by the table-owner runtime connection',
    status: 'accepted_with_condition',
    condition:
      'production must use a non-owner role and set assay.tenant_id per request/transaction before claiming RLS enforcement',
    evidence: [
      'RLS verified with assay_rls_probe: read isolation 1/1/0, cross-tenant INSERT blocked with 42501, own-tenant INSERT visible',
      'application-layer tenant isolation also verified: 5/5 cross-tenant attempts denied and audited on PostgreSQL',
    ],
    owner: 'project owner + deployment owner',
    due: 'before production deployment',
  },
  {
    id: 'P6-SEC-03',
    severity: 'medium',
    title: 'The audit hash chain has no external anchor or signature; a database owner can rewrite the chain',
    status: 'accepted',
    evidence: ['tenant-scoped NDJSON export and chain verification implemented', 'external anchoring/WORM/SIEM not implemented'],
    owner: 'control-plane maintainer',
    due: 'P7 or before production integration',
  },
  {
    id: 'P6-SEC-04',
    severity: 'medium',
    title: 'Secret Broker master key is process-local; restart invalidates unredeemed leases',
    status: 'accepted',
    evidence: ['AES-256-GCM ciphertext/IV/tag only; plaintext scan 0', 'KMS/HSM not integrated'],
    owner: 'project owner',
    due: 'before production integration',
  },
  {
    id: 'P6-SEC-05',
    severity: 'medium',
    title: 'Evidence redaction is column-name based and can miss PII in generically named columns',
    status: 'accepted_with_condition',
    condition: 'each Pack must declare redact_columns from its data classification before publication',
    evidence: ['undeclared sensitive-named columns are rejected', 'declared columns render as [REDACTED]'],
    owner: 'Pack author',
    due: 'each Pack release',
  },
  {
    id: 'P6-SEC-06',
    severity: 'medium',
    title: 'Control-plane HTTP has no built-in TLS or rate limiting',
    status: 'accepted_with_condition',
    condition: 'deploy only behind an authenticated TLS terminator on a private network',
    evidence: ['loopback default', 'logs exclude Authorization, bodies and secret material'],
    owner: 'deployment owner',
    due: 'before production deployment',
  },
  {
    id: 'P6-SEC-07',
    severity: 'low',
    title: 'PostgreSQL write probe temporarily opens the session for writing',
    status: 'accepted_mitigated',
    evidence: ['read-only state restored and checked; restore failure degrades to UNKNOWN', 'postgres-rbac write_probe_session_restored=true'],
    owner: 'database provider maintainer',
    due: 'verified',
  },
  {
    id: 'P6-SEC-08',
    severity: 'low',
    title: 'Browser screenshot masking is CSS-based, not a pixel-level redaction engine',
    status: 'accepted',
    evidence: ['fail-closed when a declared mask selector matches nothing', 'masked regions hidden and blacked out'],
    owner: 'browser provider maintainer',
    due: 'continuous',
  },
  {
    id: 'P6-SEC-09',
    severity: 'low',
    title: 'Real Kubernetes and enterprise API were verified only in single-node k3s and dev-mode Keycloak',
    status: 'accepted_with_condition',
    condition:
      'production must re-verify against multi-node/HA Kubernetes and the organization\'s actual approval system; dev-mode H2 Keycloak is not a production identity deployment',
    evidence: [
      'k3s v1.31.5 single node: positive PASS, writer negative control FAIL, wrong-version FAIL, 0 resource writes',
      'Keycloak 26.0.8 dev mode: effective/submitted PASS, contradiction/temporal/object FAIL, authority-unavailable UNKNOWN, 0 non-GET requests',
    ],
    owner: 'project owner + deployment owner',
    due: 'before production integration',
  },
  {
    id: 'P6-SEC-10',
    severity: 'info',
    title: 'Known-ID cross-tenant reads return 403 while unknown IDs return 404',
    status: 'accepted',
    evidence: ['random IDs', 'no enumeration endpoint', 'all denials audited'],
    owner: 'control-plane maintainer',
    due: 'next review',
  },
];

const openHighOrBlocking = findings.filter(
  (finding) => (finding.severity === 'high' || finding.severity === 'blocking') && !finding.status.startsWith('fixed'),
);
assert.equal(openHighOrBlocking.length, 0);

const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
const evidenceFiles = [
  'fixtures/p6/dod-report.json',
  'fixtures/p6/dod-report-linux.json',
  'fixtures/p6/samples/manifest.json',
  'fixtures/p6/browser-e2e-win32.json',
  'fixtures/p6/postgres-rbac-win32.json',
  'fixtures/p6/postgres-rbac-linux.json',
  'fixtures/p6/postgres-control-plane-win32.json',
  'fixtures/p6/postgres-control-plane-linux.json',
  'fixtures/p6/kubernetes-real-win32.json',
  'fixtures/p6/kubernetes-real-linux.json',
  'fixtures/p6/keycloak-enterprise-api-win32.json',
  'fixtures/p6/keycloak-enterprise-api-linux.json',
  'fixtures/p6/kubernetes-real-manifest.yaml',
  'doc/P6_安全评审记录.md',
  'doc/P6_验收记录.md',
  'packages/enterprise/sql/postgres.sql',
];
const evidence = evidenceFiles.map((file) => ({
  file,
  sha256: sha256File(file),
  present: existsSync(path.join(repo, file)),
}));

const record = {
  schema: 'assay.p6.security-review.v1',
  generated_at: new Date().toISOString(),
  platform: `${platform}-${process.arch}`,
  code_revision: {
    head: gitHead,
    working_tree_dirty: status.trim().length > 0,
  },
  review_type: 'ai_agent_signoff',
  reviewer: {
    identity: 'Claude Code (AI agent)',
    model: 'bailian-token-plan/deepseek-v4.1-flash-1017[1m]',
    role: 'P6 security reviewer and proxy sign-off',
  },
  authorization: {
    source: 'project owner Mr.Li',
    date: '2026-12-14',
    instruction: '1 AI来签核评审',
  },
  scope: {
    included: [
      'Browser/Database/Enterprise API/Kubernetes read-only providers',
      'enterprise control plane, auth, tenant isolation, Runner lifecycle, Secret Broker, audit, retention',
      'SQLite and PostgreSQL control-plane adapters',
      'PostgreSQL 16.16 read-only role and RLS verification',
      'real single-node k3s v1.31.5 cluster with RBAC read-only and writer negative controls',
      'real Keycloak 26.0.8 instance with real users, attributes and group authority',
    ],
    excluded: [
      'multi-node/HA Kubernetes and the organization\'s production cluster',
      'the organization\'s actual approval/CRM system and its real credentials',
      'production deployment and penetration test',
      'organizational security governance and compliance audit',
    ],
  },
  decision: 'approved_with_conditions',
  high_or_blocking_open_findings: openHighOrBlocking.length,
  findings,
  verified_controls: {
    database_rbac: {
      engine: rbac.engine,
      role_minimal: rbac.positive_control.read_only.role_minimal,
      write_probe_blocked: rbac.positive_control.read_only.write_probe_blocked,
      side_effect_rows: rbac.side_effect_function.audit_log_rows_after,
      negative_admin_control: rbac.negative_control_admin.result,
    },
    control_plane: control.metrics,
    rls: control.rls,
    kubernetes: {
      distribution: kubernetes.cluster.distribution,
      version: kubernetes.cluster.node_kubelet_version,
      positive_result: kubernetes.checks.positive.result,
      writer_negative_control: kubernetes.checks.writer_negative_control.result,
      wrong_version_negative_control: kubernetes.checks.wrong_version_negative_control.result,
      resource_write_requests: kubernetes.request_audit.resource_write_requests,
      tls_verified_with_cluster_ca: kubernetes.cluster.tls_verified_with_cluster_ca,
    },
    enterprise_api: {
      system: `${keycloak.system.name} ${keycloak.system.version}`,
      effective: keycloak.checks.effective.result,
      submitted: keycloak.checks.submitted.result,
      authority_contradiction: keycloak.checks.authority_contradiction.result,
      temporal_invalid: keycloak.checks.temporal_invalid.result,
      wrong_object_id: keycloak.checks.wrong_object_id.result,
      authority_unavailable: keycloak.checks.authority_unavailable.result,
      non_get_requests: keycloak.request_audit.non_get,
    },
  },
  residual_risks: findings
    .filter((finding) => finding.severity === 'medium' && finding.status !== 'fixed_verified')
    .map((finding) => ({ id: finding.id, title: finding.title, condition: finding.condition ?? null, owner: finding.owner, due: finding.due })),
  signoff: {
    decision: 'APPROVED_WITH_CONDITIONS',
    identity: 'Claude Code (AI agent, proxy for project owner Mr.Li)',
    authorized_by: 'project owner Mr.Li',
    authorization_date: '2026-12-14',
    date: '2026-12-14',
    boundary:
      'AI-agent sign-off; not an independent third-party review, not a penetration test, not a named human security sign-off; does not claim production readiness',
  },
  evidence,
  evidence_hygiene: {
    tokens_persisted: false,
    passwords_persisted: false,
    lease_plaintext_persisted: false,
  },
};

const serialized = JSON.stringify(record);
assert.equal(serialized.includes('canary_'), false, 'security review must not contain lease plaintext');
writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
console.log(`security review: ${record.decision} -> ${outFile}`);
console.log(
  `findings=${findings.length} open_high_or_blocking=${openHighOrBlocking.length} residual_medium=${record.residual_risks.length}`,
);