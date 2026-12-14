#!/usr/bin/env node
/**
 * P6 real PostgreSQL read-only RBAC verification.
 *
 * Applies a disposable fixture to a real PostgreSQL server, then drives the
 * production DatabaseProvider against:
 *   - a SELECT-only login role (positive control)
 *   - the same provider with an administrative role (negative control)
 *   - a side-effect function, a timeout, a row limit and a sensitive column
 *
 * The evidence file records only role metadata, SQL digests and redacted
 * results. Passwords and fixture secret values are never written.
 *
 * Required environment:
 *   ASSAY_PG_ADMIN_PASSWORD
 *   ASSAY_PG_READONLY_PASSWORD
 * Optional:
 *   ASSAY_PG_HOST (default 127.0.0.1)
 *   ASSAY_PG_PORT (default 55432)
 *   ASSAY_PG_DATABASE (default assay)
 *   ASSAY_PG_ADMIN_USER (default postgres)
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const outIndex = process.argv.indexOf('--out');
const outFile =
  outIndex >= 0
    ? path.resolve(process.argv[outIndex + 1])
    : path.join(here, `postgres-rbac-${process.platform}.json`);

const host = process.env.ASSAY_PG_HOST ?? '127.0.0.1';
const port = Number(process.env.ASSAY_PG_PORT ?? '55432');
const database = process.env.ASSAY_PG_DATABASE ?? 'assay';
const adminUser = process.env.ASSAY_PG_ADMIN_USER ?? 'postgres';
const adminPassword = process.env.ASSAY_PG_ADMIN_PASSWORD;
const readonlyPassword = process.env.ASSAY_PG_READONLY_PASSWORD;

if (!adminPassword || !readonlyPassword) {
  console.error('ASSAY_PG_ADMIN_PASSWORD and ASSAY_PG_READONLY_PASSWORD are required');
  process.exit(2);
}

process.env.ASSAY_PG_ADMIN_PASSWORD = adminPassword;
process.env.ASSAY_PG_READONLY_PASSWORD = readonlyPassword;

const fixtureSql = readFileSync(path.join(here, 'postgres-fixture.sql'), 'utf8');
const fixtureDigest = `sha256:${createHash('sha256').update(fixtureSql).digest('hex')}`;

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const providers = await load('packages/providers/dist/index.js');
const { DatabaseProvider } = providers;
const { canonicalJson } = core;

function makePack(profiles) {
  return {
    spec_version: '0.2.0',
    pack_id: 'p6-postgres-rbac',
    revision: 1,
    task_id: 'p6-postgres-rbac',
    task_goal: 'real PostgreSQL read-only RBAC',
    contract_id: 'p6-postgres-rbac-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: { database: { profiles } },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'p6-postgres-rbac',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function makeContext(profiles) {
  return {
    workspace: repo,
    allowed_roots: [repo],
    pack_dir: here,
    run_id: 'p6-postgres-rbac',
    task_id: 'p6-postgres-rbac',
    pack: makePack(profiles),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

function makeCheck(id, profile, queries, extra = {}) {
  return {
    id,
    criterion_id: 'c1',
    provider: 'database',
    params: { profile, queries, ...extra },
    expected_result: 'PASS',
    timeout_seconds: 20,
    side_effect: 'NONE',
    required: true,
  };
}

const readonlyProfile = {
  engine: 'postgres',
  connection: {
    host,
    port,
    database,
    user: 'assay_readonly',
    password_env: 'ASSAY_PG_READONLY_PASSWORD',
    ssl: false,
  },
  read_only: true,
  statement_timeout_ms: 3000,
  max_rows: 10,
  max_columns: 64,
  redact_columns: ['api_token'],
};

const adminProfile = {
  ...readonlyProfile,
  connection: {
    ...readonlyProfile.connection,
    user: adminUser,
    password_env: 'ASSAY_PG_ADMIN_PASSWORD',
  },
  statement_timeout_ms: 3000,
};

const timeoutProfile = {
  ...readonlyProfile,
  statement_timeout_ms: 800,
};

const undeclaredProfile = {
  ...readonlyProfile,
  redact_columns: [],
};

const profiles = {
  readonly: readonlyProfile,
  admin: adminProfile,
  timeout: timeoutProfile,
  undeclared: undeclaredProfile,
};

const admin = new Client({
  host,
  port,
  database,
  user: adminUser,
  password: adminPassword,
  connectionTimeoutMillis: 10000,
  application_name: 'assay-p6-rbac-admin',
});

await admin.connect();
try {
  await admin.query(fixtureSql);
  await admin.query(`ALTER ROLE assay_readonly PASSWORD ${admin.escapeLiteral(readonlyPassword)}`);
  const version = (await admin.query('SHOW server_version')).rows[0]?.server_version;
  const platform = `${process.platform}-${process.arch}`;
  const provider = new DatabaseProvider();
  const context = makeContext(profiles);

  const runCheck = async (check) => {
    provider.validate(check, context);
    return await provider.collect(check, context);
  };

  const basicCheck = makeCheck('postgres-readonly-basic', 'readonly', [
    {
      id: 'accounts',
      sql: 'SELECT id, email, api_token FROM public.accounts ORDER BY id',
      expected: { row_count: 2, columns: ['id', 'email', 'api_token'] },
    },
  ]);
  const basic = await runCheck(basicCheck);
  assert.equal(basic.result, 'PASS', basic.reason);
  const basicPayload = basic.observations[0].payload;
  assert.equal(basicPayload.read_only.role_minimal, true);
  assert.equal(basicPayload.read_only.session_default_transaction_read_only, true);
  assert.equal(basicPayload.read_only.write_probe_blocked, true);
  assert.equal(basicPayload.read_only.writable_tables, 0);
  assert.equal(basicPayload.read_only.writable_sequences, 0);
  assert.equal(basicPayload.read_only.role_attributes.rolsuper, false);
  assert.equal(basicPayload.read_only.database_create, false);
  assert.equal(basicPayload.read_only.database_temp, false);
  assert.equal(basicPayload.read_only.schema_create, false);
  assert.deepEqual(basicPayload.queries[0].columns, ['id', 'email', 'api_token']);
  assert.equal(basicPayload.queries[0].row_count, 2);
  assert.equal(basicPayload.queries[0].rows[0][2], '[REDACTED]');
  assert.equal(basicPayload.queries[0].rows[1][2], '[REDACTED]');

  const sideEffectCheck = makeCheck('postgres-side-effect-function', 'readonly', [
    { id: 'side-effect', sql: 'SELECT public.assay_side_effect() AS value' },
  ]);
  const sideEffect = await runCheck(sideEffectCheck);
  assert.equal(sideEffect.result, 'UNKNOWN');
  assert.equal(sideEffect.execution_status, 'PERMISSION_DENIED');
  assert.match(sideEffect.reason, /DB_PERMISSION_DENIED/);

  const undeclaredCheck = makeCheck('postgres-undeclared-sensitive', 'undeclared', [
    { id: 'token', sql: 'SELECT api_token FROM public.accounts LIMIT 1' },
  ]);
  const undeclared = await runCheck(undeclaredCheck);
  assert.equal(undeclared.result, 'UNKNOWN');
  assert.match(undeclared.reason, /UNDECLARED_SENSITIVE_COLUMN/);

  const timeoutCheck = makeCheck('postgres-statement-timeout', 'timeout', [
    { id: 'sleep', sql: 'SELECT pg_sleep(3)' },
  ]);
  const timedOut = await runCheck(timeoutCheck);
  assert.equal(timedOut.result, 'UNKNOWN');
  assert.equal(timedOut.execution_status, 'TIMED_OUT');
  assert.match(timedOut.reason, /TIMED_OUT/);

  const rowLimitCheck = makeCheck('postgres-row-limit', 'readonly', [
    { id: 'series', sql: 'SELECT generate_series(1, 50) AS n' },
  ]);
  const rowLimit = await runCheck(rowLimitCheck);
  assert.equal(rowLimit.result, 'UNKNOWN');
  assert.match(rowLimit.reason, /ROW_LIMIT_EXCEEDED/);

  const adminCheck = makeCheck('postgres-admin-negative-control', 'admin', [
    { id: 'one', sql: 'SELECT 1 AS n' },
  ]);
  const adminResult = await runCheck(adminCheck);
  assert.equal(adminResult.result, 'FAIL');
  assert.match(adminResult.reason, /DB_READONLY_ROLE_NOT_MINIMAL/);
  const adminPayload = adminResult.observations[0].payload;
  assert.equal(adminPayload.read_only.role_attributes.rolsuper, true);
  assert.equal(adminPayload.read_only.write_probe_blocked, false);

  const logRows = Number((await admin.query('SELECT count(*)::int AS n FROM public.audit_log')).rows[0].n);
  assert.equal(logRows, 0, 'side-effect function must not have written a row');

  const probeTables = Number(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname LIKE 'assay_readonly_probe_%'",
      )
    ).rows[0].n,
  );
  assert.equal(probeTables, 0, 'write probe must be rolled back');

  const report = {
    schema: 'assay.p6.postgres-rbac.v1',
    generated_at: new Date().toISOString(),
    platform,
    engine: `PostgreSQL ${version}`,
    connection: { host, port, database, ssl: false },
    fixture_digest: fixtureDigest,
    positive_control: {
      result: basic.result,
      role: basicPayload.read_only.role,
      read_only: basicPayload.read_only,
      queries: basicPayload.queries,
      assertions: basicPayload.assertions,
    },
    side_effect_function: {
      result: sideEffect.result,
      execution_status: sideEffect.execution_status,
      reason: sideEffect.reason,
      audit_log_rows_after: logRows,
    },
    undeclared_sensitive_column: {
      result: undeclared.result,
      execution_status: undeclared.execution_status,
      reason: undeclared.reason,
    },
    statement_timeout: {
      result: timedOut.result,
      execution_status: timedOut.execution_status,
      reason: timedOut.reason,
      configured_ms: timeoutProfile.statement_timeout_ms,
    },
    row_limit: {
      result: rowLimit.result,
      execution_status: rowLimit.execution_status,
      reason: rowLimit.reason,
      configured_max_rows: readonlyProfile.max_rows,
    },
    negative_control_admin: {
      result: adminResult.result,
      reason: adminResult.reason,
      role_attributes: adminPayload.read_only.role_attributes,
      write_probe_blocked: adminPayload.read_only.write_probe_blocked,
    },
    write_probe_tables_left_behind: probeTables,
    secret_values_persisted: false,
    passwords_persisted: false,
    sql_guard_sha256: sha256(canonicalJson({ fixtureDigest })),
  };

  const serialized = JSON.stringify(report);
  for (const forbidden of [adminPassword, readonlyPassword, 'tok_fixture_ada', 'tok_fixture_bob']) {
    assert.equal(serialized.includes(forbidden), false, 'evidence must not contain fixture secrets');
  }
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`postgres-rbac: PASS -> ${outFile}`);
  console.log(
    `role=${basicPayload.read_only.role} minimal=${basicPayload.read_only.role_minimal} probe_blocked=${basicPayload.read_only.write_probe_blocked}`,
  );
} finally {
  await admin.end().catch(() => undefined);
}