#!/usr/bin/env node
/**
 * P6 PostgreSQL control-plane runtime verification.
 *
 * Provisions a disposable PostgreSQL database, applies the shipped enterprise
 * schema, then runs the same store, HTTP control plane and worker used by the
 * SQLite path against PostgreSQL. It also proves the RLS policies with a
 * non-owner role and scans the database for lease plaintext.
 *
 * Required environment:
 *   ASSAY_PG_ADMIN_PASSWORD
 *   ASSAY_PG_CONTROL_PASSWORD
 *   ASSAY_PG_RLS_PASSWORD
 * Optional: ASSAY_PG_HOST / ASSAY_PG_PORT / ASSAY_PG_ADMIN_USER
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
    : path.join(here, `postgres-control-plane-${process.platform}.json`);

const host = process.env.ASSAY_PG_HOST ?? '127.0.0.1';
const port = Number(process.env.ASSAY_PG_PORT ?? '55432');
const adminUser = process.env.ASSAY_PG_ADMIN_USER ?? 'postgres';
const adminPassword = process.env.ASSAY_PG_ADMIN_PASSWORD;
const controlPassword = process.env.ASSAY_PG_CONTROL_PASSWORD;
const rlsPassword = process.env.ASSAY_PG_RLS_PASSWORD;
const database = 'assay_control_p6';
const controlUser = 'assay_cp';
const rlsUser = 'assay_rls_probe';

if (!adminPassword || !controlPassword || !rlsPassword) {
  console.error('ASSAY_PG_ADMIN_PASSWORD, ASSAY_PG_CONTROL_PASSWORD and ASSAY_PG_RLS_PASSWORD are required');
  process.exit(2);
}

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const enterprise = await load('packages/enterprise/dist/index.js');
const { EnterpriseStore, PostgresEnterpriseDatabase, EnterpriseError, ControlPlaneWorker, createControlPlaneServer } =
  enterprise;

const schemaSql = readFileSync(path.join(repo, 'packages/enterprise/sql/postgres.sql'), 'utf8');

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function connectionString(user, password, db = database) {
  const encoded = encodeURIComponent(password);
  return `postgresql://${user}:${encoded}@${host}:${port}/${db}`;
}

function clock(start = '2026-01-01T00:00:00.000Z') {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value = new Date(Date.parse(value) + ms).toISOString();
      return value;
    },
  };
}

async function rejectsWith(promiseFactory, code) {
  try {
    await promiseFactory();
  } catch (error) {
    if (error instanceof EnterpriseError && error.code === code) return true;
    throw error;
  }
  throw new Error(`expected ${code} but the operation succeeded`);
}

const admin = new Client({
  host,
  port,
  database: 'postgres',
  user: adminUser,
  password: adminPassword,
  connectionTimeoutMillis: 10000,
  application_name: 'assay-p6-control-admin',
});
await admin.connect();

let controlClient;
let rlsClient;
let store;
let server;
try {
  const serverVersion = (await admin.query('SHOW server_version')).rows[0]?.server_version;
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  for (const [role, password] of [
    [controlUser, controlPassword],
    [rlsUser, rlsPassword],
  ]) {
    await admin.query(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
          CREATE ROLE ${role} LOGIN;
        END IF;
      END
    $$`);
    await admin.query(
      `ALTER ROLE ${role} WITH LOGIN PASSWORD ${admin.escapeLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
    );
  }
  await admin.query(`CREATE DATABASE ${database} OWNER ${controlUser}`);

  controlClient = new Client({
    connectionString: connectionString(controlUser, controlPassword),
    connectionTimeoutMillis: 10000,
    application_name: 'assay-p6-control-owner',
  });
  await controlClient.connect();
  await controlClient.query(schemaSql);
  await controlClient.query(`GRANT USAGE ON SCHEMA public TO ${rlsUser}`);
  await controlClient.query(`GRANT SELECT, INSERT ON enterprise_artifacts TO ${rlsUser}`);

  const databaseAdapter = await PostgresEnterpriseDatabase.open(connectionString(controlUser, controlPassword));
  const time = clock();
  store = new EnterpriseStore(databaseAdapter, { now: time.now, masterKey: Buffer.alloc(32, 7) });
  assert.equal(store.engine, 'postgres');

  const a = await store.createTenant({ name: 'postgres-tenant-a' });
  const b = await store.createTenant({ name: 'postgres-tenant-b' });
  const actorA = await store.authenticate(a.token);
  const actorB = await store.authenticate(b.token);

  const artifactIds = [];
  for (const kind of ['data', 'evidence', 'pack', 'key']) {
    const artifact = await store.putArtifact(actorA, kind, `${kind}-pg`, { value: `${kind}-pg-secret` });
    artifactIds.push(artifact.artifact_id);
  }
  const job = await store.createJob(actorA, 'verify', { object_id: 'PG-1' });
  const runnerA = await store.registerRunner(actorA, 'pg-runner-a');
  const runnerAActor = await store.authenticate(runnerA.token);
  await store.heartbeat(runnerAActor);
  await store.claimJob(runnerAActor);

  let crossTenantDenials = 0;
  for (const artifactId of artifactIds) {
    await rejectsWith(() => store.getArtifact(actorB, artifactId), 'TENANT_MISMATCH');
    crossTenantDenials += 1;
  }
  await rejectsWith(() => store.getJob(actorB, job.job_id), 'TENANT_MISMATCH');
  crossTenantDenials += 1;
  assert.equal((await store.listArtifacts(actorB)).length, 0);
  assert.equal((await store.listJobs(actorB)).length, 0);
  const deniedAudit = (await store.listAuditForTenant(b.tenant.tenant_id)).filter(
    (entry) => entry.outcome === 'denied' && entry.detail?.reason === 'TENANT_MISMATCH',
  );
  assert.equal(deniedAudit.length, 5);

  const revokedRunner = await store.revokeRunner(actorA, runnerA.runner.runner_id);
  assert.equal(revokedRunner.status, 'revoked');
  await rejectsWith(() => store.authenticate(runnerA.token), 'UNAUTHENTICATED');

  const s1 = await store.registerRunner(actorA, 'pg-secret-runner-1');
  const s2 = await store.registerRunner(actorA, 'pg-secret-runner-2');
  const s1Actor = await store.authenticate(s1.token);
  const s2Actor = await store.authenticate(s2.token);
  const issued = await store.issueSecret(s1Actor, 'database-readonly', 60);
  await rejectsWith(() => store.redeemSecret(s2Actor, issued.lease.lease_id), 'FORBIDDEN');
  const redeemed = await store.redeemSecret(s1Actor, issued.lease.lease_id);
  assert.equal(redeemed.secret, issued.secret);
  await rejectsWith(() => store.redeemSecret(s1Actor, issued.lease.lease_id), 'CONFLICT');
  const expiring = await store.issueSecret(s1Actor, 'database-readonly', 30);
  time.advance(31_000);
  await rejectsWith(() => store.redeemSecret(s1Actor, expiring.lease.lease_id), 'LEASE_EXPIRED');
  time.advance(-31_000);

  const raceLease = await store.issueSecret(s1Actor, 'database-readonly', 60);
  const race = await Promise.allSettled([
    store.redeemSecret(s1Actor, raceLease.lease.lease_id),
    store.redeemSecret(s1Actor, raceLease.lease.lease_id),
  ]);
  const raceFulfilled = race.filter((item) => item.status === 'fulfilled');
  const raceRejected = race.filter((item) => item.status === 'rejected');
  assert.equal(raceFulfilled.length, 1);
  assert.equal(raceRejected.length, 1);
  assert.equal(raceRejected[0].reason instanceof EnterpriseError && raceRejected[0].reason.code === 'CONFLICT', true);

  const concurrentArtifacts = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      store.putArtifact(actorA, 'evidence', `concurrent-${index}`, { index }),
    ),
  );
  assert.equal(concurrentArtifacts.length, 8);

  const plaintextScan = await controlClient.query(
    `SELECT count(*)::int AS n
       FROM (
         SELECT ciphertext AS value FROM secret_leases
         UNION ALL SELECT iv FROM secret_leases
         UNION ALL SELECT tag FROM secret_leases
         UNION ALL SELECT secret_digest FROM secret_leases
         UNION ALL SELECT hint FROM secret_leases
         UNION ALL SELECT detail_json::text FROM enterprise_audit
         UNION ALL SELECT content_json::text FROM enterprise_artifacts
         UNION ALL SELECT payload_json::text FROM enterprise_jobs
         UNION ALL SELECT coalesce(result_json::text, '') FROM enterprise_jobs
       ) scanned
      WHERE position($1 in value) > 0`,
    [issued.secret],
  );
  assert.equal(Number(plaintextScan.rows[0].n), 0);

  await store.putArtifact(actorA, 'report', 'old-report', { n: 1 }, { created_at: '2025-01-01T00:00:00.000Z' });
  await store.putArtifact(actorA, 'report', 'new-report', { n: 2 }, { created_at: '2026-01-20T00:00:00.000Z' });
  await store.putArtifact(actorB, 'report', 'other-report', { n: 3 }, { created_at: '2025-01-01T00:00:00.000Z' });
  await store.setRetention(actorA, 'report', 30);
  time.advance(Date.parse('2026-02-01T00:00:00.000Z') - Date.parse(time.now()));
  const retention = await store.applyRetention(actorA);
  assert.deepEqual(retention, [{ kind: 'report', retention_days: 30, purged: 1 }]);
  assert.deepEqual(
    (await store.listArtifacts(actorA, 'report')).map((artifact) => artifact.ref),
    ['new-report'],
  );
  assert.equal((await store.listArtifacts(actorB, 'report')).length, 1);

  const exportA = await store.exportAudit(actorA);
  assert.equal(store.verifyAuditExport(exportA.ndjson).ok, true);
  const exportB = await store.exportAudit(actorB);
  assert.ok(exportB.entries.every((entry) => entry.tenant_id === b.tenant.tenant_id));

  // HTTP control plane + worker on the PostgreSQL-backed store.
  const demoRunner = await store.registerRunner(actorA, 'pg-demo-runner');
  const demoActor = await store.authenticate(demoRunner.token);
  await store.heartbeat(demoActor);
  server = await createControlPlaneServer(store, { host: '127.0.0.1' });
  const auth = { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' };
  const created = await fetch(`${server.url}/v1/jobs`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'enterprise-api', payload: { object_id: 'PG-2' } }),
  });
  assert.equal(created.status, 201);
  const demoJob = (await created.json()).job;
  const worker = new ControlPlaneWorker({
    baseUrl: server.url,
    token: demoRunner.token,
    runnerId: demoRunner.runner.runner_id,
    handler: (claimed) => ({ verdict: 'PASS', detail: { object_id: claimed.payload.object_id } }),
  });
  const outcomes = await worker.run({ maxJobs: 1 });
  assert.deepEqual(outcomes, [{ claimed: true, job_id: demoJob.job_id, verdict: 'PASS' }]);
  const readDemo = await fetch(`${server.url}/v1/jobs/${demoJob.job_id}`, { headers: auth });
  assert.equal(readDemo.status, 200);
  const completedDemo = (await readDemo.json()).job;
  assert.equal(completedDemo.status, 'completed');
  const httpAudit = await fetch(`${server.url}/v1/audit/export`, { headers: auth });
  assert.equal(httpAudit.status, 200);
  assert.equal(store.verifyAuditExport(await httpAudit.text()).ok, true);

  // RLS is verified with a non-owner role. The control-plane connection owns
  // the tables, so production deployments must use a non-owner role and set
  // assay.tenant_id per request for this second layer to apply.
  await controlClient.query(
    `INSERT INTO enterprise_artifacts (id, tenant_id, kind, ref, content_json, content_digest, created_at, expires_at)
     VALUES ('art_rls_a', $1, 'evidence', 'rls-a', '{}'::jsonb, $2, now(), NULL),
            ('art_rls_b', $2, 'evidence', 'rls-b', '{}'::jsonb, $3, now(), NULL)`,
    [a.tenant.tenant_id, b.tenant.tenant_id, sha256('rls')],
  );

  rlsClient = new Client({
    connectionString: connectionString(rlsUser, rlsPassword),
    connectionTimeoutMillis: 10000,
    application_name: 'assay-p6-rls-probe',
  });
  await rlsClient.connect();
  const countAs = async (tenantId) => {
    await rlsClient.query('SELECT set_config($1, $2, false)', ['assay.tenant_id', tenantId]);
    return Number(
      (await rlsClient.query("SELECT count(*)::int AS n FROM enterprise_artifacts WHERE ref LIKE 'rls-%'")).rows[0].n,
    );
  };
  const countA = await countAs(a.tenant.tenant_id);
  const countB = await countAs(b.tenant.tenant_id);
  assert.equal(countA, 1);
  assert.equal(countB, 1);
  await rlsClient.query('SELECT set_config($1, $2, false)', ['assay.tenant_id', '']);
  const countUnset = Number(
    (await rlsClient.query("SELECT count(*)::int AS n FROM enterprise_artifacts WHERE ref LIKE 'rls-%'")).rows[0].n,
  );
  assert.equal(countUnset, 0);

  let crossTenantInsertBlocked = false;
  try {
    await rlsClient.query('BEGIN');
    await rlsClient.query('SELECT set_config($1, $2, true)', ['assay.tenant_id', a.tenant.tenant_id]);
    await rlsClient.query(
      `INSERT INTO enterprise_artifacts (id, tenant_id, kind, ref, content_json, content_digest, created_at, expires_at)
       VALUES ('art_rls_cross', $1, 'evidence', 'rls-cross', '{}'::jsonb, $2, now(), NULL)`,
      [b.tenant.tenant_id, sha256('cross')],
    );
    await rlsClient.query('ROLLBACK');
  } catch (error) {
    crossTenantInsertBlocked = error.code === '42501';
    await rlsClient.query('ROLLBACK').catch(() => undefined);
  }
  assert.equal(crossTenantInsertBlocked, true);

  await rlsClient.query('BEGIN');
  await rlsClient.query('SELECT set_config($1, $2, true)', ['assay.tenant_id', a.tenant.tenant_id]);
  await rlsClient.query(
    `INSERT INTO enterprise_artifacts (id, tenant_id, kind, ref, content_json, content_digest, created_at, expires_at)
     VALUES ('art_rls_own', $1, 'evidence', 'rls-own', '{}'::jsonb, $2, now(), NULL)`,
    [a.tenant.tenant_id, sha256('own')],
  );
  const ownVisible = Number(
    (await rlsClient.query("SELECT count(*)::int AS n FROM enterprise_artifacts WHERE ref = 'rls-own'")).rows[0].n,
  );
  await rlsClient.query('ROLLBACK');
  assert.equal(ownVisible, 1);

  const schemaTables = Number(
    (
      await controlClient.query(
        "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('tenants','enterprise_principals','enterprise_runners','enterprise_jobs','enterprise_artifacts','secret_leases','enterprise_retention','enterprise_audit')",
      )
    ).rows[0].n,
  );
  const rlsTables = Number(
    (
      await controlClient.query(
        "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relrowsecurity = true",
      )
    ).rows[0].n,
  );

  const report = {
    schema: 'assay.p6.postgres-control-plane.v1',
    generated_at: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    engine: `PostgreSQL ${serverVersion}`,
    runtime_engine: store.engine,
    database,
    ddl_digest: sha256(schemaSql),
    metrics: {
      tenants: 2,
      cross_tenant_denials: crossTenantDenials,
      cross_tenant_audit_denials: deniedAudit.length,
      runner_revoked: true,
      secret_cross_runner_blocked: true,
      secret_single_use_blocked: true,
      secret_concurrent_redemption_single_winner: true,
      secret_expiry_blocked: true,
      secret_plaintext_rows: Number(plaintextScan.rows[0].n),
      retention_purged: retention[0].purged,
      retention_tenant_scoped: true,
      audit_chain_valid: true,
      http_demo_job_status: completedDemo.status,
      worker_verdict: outcomes[0].verdict,
      http_audit_chain_valid: true,
    },
    rls: {
      schema_tables: schemaTables,
      tables_with_rls: rlsTables,
      read_isolation_counts: { tenant_a: countA, tenant_b: countB, tenant_unset: countUnset },
      cross_tenant_insert_blocked: crossTenantInsertBlocked,
      own_tenant_insert_visible_in_transaction: ownVisible,
      runtime_connection_is_table_owner: true,
      enforcement_verified_with: 'assay_rls_probe non-owner role',
      residual_risk:
        'the control-plane runtime connects as the table owner, which bypasses RLS; production must use a non-owner role and set assay.tenant_id per request',
    },
    evidence_hygiene: {
      tokens_persisted: false,
      passwords_persisted: false,
      lease_plaintext_persisted: false,
    },
  };

  const serialized = JSON.stringify(report);
  for (const forbidden of [
    adminPassword,
    controlPassword,
    rlsPassword,
    a.token,
    b.token,
    runnerA.token,
    s1.token,
    s2.token,
    demoRunner.token,
    issued.secret,
  ]) {
    assert.equal(serialized.includes(forbidden), false, 'evidence must not contain credentials or lease plaintext');
  }
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`postgres-control-plane: PASS -> ${outFile}`);
  console.log(
    `engine=${store.engine} denials=${crossTenantDenials} audit_chain=valid rls_tables=${rlsTables} rls_read=${countA}/${countB}/${countUnset}`,
  );
} finally {
  if (server) await server.close().catch(() => undefined);
  if (store) await store.close().catch(() => undefined);
  if (controlClient) await controlClient.end().catch(() => undefined);
  if (rlsClient) await rlsClient.end().catch(() => undefined);
  await admin.end().catch(() => undefined);
}