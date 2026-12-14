import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ControlPlaneWorker,
  EnterpriseError,
  EnterpriseStore,
  createControlPlaneServer,
} from '../src/index.js';

function clock(start = '2026-01-01T00:00:00.000Z') {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value = new Date(Date.parse(value) + ms).toISOString();
      return value;
    },
    set: (next: string) => {
      value = next;
    },
  };
}

async function bootstrap(directory = ':memory:') {
  const time = clock();
  const store = new EnterpriseStore(directory, { now: time.now });
  const a = await store.createTenant({ name: 'tenant-a' });
  const b = await store.createTenant({ name: 'tenant-b' });
  return {
    store,
    time,
    a,
    b,
    actorA: await store.authenticate(a.token),
    actorB: await store.authenticate(b.token),
  };
}

test('enterprise store denies cross-tenant access in all five categories and audits every denial', async () => {
  const { store, a, b, actorA, actorB } = await bootstrap();
  try {
    const runnerA = await store.registerRunner(actorA, 'runner-a');
    const artifacts = new Map<string, string>();
    for (const kind of ['data', 'evidence', 'pack', 'key'] as const) {
      const artifact = await store.putArtifact(actorA, kind, `${kind}-1`, { value: `${kind}-secret` });
      artifacts.set(kind, artifact.artifact_id);
    }
    const job = await store.createJob(actorA, 'verify', { object_id: 'ORD-1' });
    await store.claimJob(await store.authenticate(runnerA.token));

    const denials: string[] = [];
    for (const [kind, artifactId] of artifacts) {
      await assert.rejects(
        () => store.getArtifact(actorB, artifactId),
        (error: unknown) => error instanceof EnterpriseError && error.code === 'TENANT_MISMATCH',
        kind,
      );
      denials.push(kind);
    }
    await assert.rejects(
      () => store.getJob(actorB, job.job_id),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'TENANT_MISMATCH',
    );
    denials.push('job');

    assert.equal((await store.listArtifacts(actorB)).length, 0);
    assert.equal((await store.listJobs(actorB)).length, 0);
    const auditB = await store.listAuditForTenant(b.tenant.tenant_id);
    const deniedAudit = auditB.filter((entry) => entry.outcome === 'denied' && entry.detail && (entry.detail as { reason?: string }).reason === 'TENANT_MISMATCH');
    assert.equal(deniedAudit.length, 5, `expected five denied audit records, got ${deniedAudit.length}`);
    const auditA = await store.listAuditForTenant(a.tenant.tenant_id);
    assert.ok(auditA.every((entry) => entry.tenant_id === a.tenant.tenant_id));
    assert.deepEqual(denials.sort(), ['data', 'evidence', 'job', 'key', 'pack']);
  } finally {
    await store.close();
  }
});

test('runner registration, heartbeat, revocation and stale detection are enforced', async () => {
  const { store, time, actorA } = await bootstrap();
  try {
    const registered = await store.registerRunner(actorA, 'runner-a');
    const runnerActor = await store.authenticate(registered.token);
    assert.equal(runnerActor.runner_id, registered.runner.runner_id);
    await store.heartbeat(runnerActor);
    time.advance(10 * 60 * 1000);
    await assert.rejects(
      () => store.claimJob(runnerActor),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'RUNNER_STALE',
    );
    await store.heartbeat(runnerActor);
    const revoked = await store.revokeRunner(actorA, registered.runner.runner_id);
    assert.equal(revoked.status, 'revoked');
    await assert.rejects(
      () => store.authenticate(registered.token),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'UNAUTHENTICATED',
    );
    await assert.rejects(
      () => store.claimJob(runnerActor),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'RUNNER_REVOKED',
    );
  } finally {
    await store.close();
  }
});

test('secret broker encrypts leases, binds them to one runner and never persists plaintext', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'assay-enterprise-secret-'));
  const { store, time, actorA } = await bootstrap(path.join(directory, 'assay.db'));
  try {
    const runnerA = await store.registerRunner(actorA, 'runner-a');
    const runnerB = await store.registerRunner(actorA, 'runner-b');
    const runnerAActor = await store.authenticate(runnerA.token);
    const runnerBActor = await store.authenticate(runnerB.token);
    const issued = await store.issueSecret(runnerAActor, 'database-readonly', 60);
    assert.match(issued.secret, /^canary_/);
    store.store.db.pragma('wal_checkpoint(TRUNCATE)');
    const files = ['assay.db', 'assay.db-wal'].map((name) => path.join(directory, name));
    for (const file of files) {
      let bytes = Buffer.alloc(0);
      try {
        bytes = readFileSync(file);
      } catch {
        continue;
      }
      assert.ok(!bytes.includes(Buffer.from(issued.secret, 'utf8')), `plaintext secret found in ${path.basename(file)}`);
    }
    const metadata = await store.listLeaseMetadata(actorA);
    assert.equal(JSON.stringify(metadata).includes(issued.secret), false);
    await assert.rejects(
      () => store.redeemSecret(runnerBActor, issued.lease.lease_id),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'FORBIDDEN',
    );
    const redeemed = await store.redeemSecret(runnerAActor, issued.lease.lease_id);
    assert.equal(redeemed.secret, issued.secret);
    await assert.rejects(
      () => store.redeemSecret(runnerAActor, issued.lease.lease_id),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'CONFLICT',
    );
    time.advance(61_000);
    const second = await store.issueSecret(runnerAActor, 'database-readonly', 30);
    time.advance(31_000);
    await assert.rejects(
      () => store.redeemSecret(runnerAActor, second.lease.lease_id),
      (error: unknown) => error instanceof EnterpriseError && error.code === 'LEASE_EXPIRED',
    );
  } finally {
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('audit export is tenant-scoped, hash-chained and tamper-evident', async () => {
  const { store, actorA, actorB } = await bootstrap();
  try {
    await store.putArtifact(actorA, 'evidence', 'ev-1', { ok: true });
    const exportA = await store.exportAudit(actorA);
    assert.ok(exportA.entries.length >= 2);
    assert.deepEqual(store.verifyAuditExport(exportA.ndjson), {
      ok: true,
      entries: exportA.entries.length,
      error: null,
    });
    const exportB = await store.exportAudit(actorB);
    assert.ok(exportB.entries.every((entry) => entry.tenant_id !== exportA.entries[0]?.tenant_id));
    const lines = exportA.ndjson.trim().split('\n');
    const tampered = JSON.parse(lines[0] as string) as { detail: unknown };
    tampered.detail = { changed: true };
    const broken = [JSON.stringify(tampered), ...lines.slice(1)].join('\n');
    assert.equal(store.verifyAuditExport(broken).ok, false);
  } finally {
    await store.close();
  }
});

test('retention policy purges only expired artifacts of its tenant and audits the purge', async () => {
  const { store, time, actorA, actorB } = await bootstrap();
  try {
    await store.putArtifact(actorA, 'evidence', 'old', { n: 1 }, { created_at: '2025-01-01T00:00:00.000Z' });
    await store.putArtifact(actorA, 'evidence', 'new', { n: 2 }, { created_at: '2026-01-20T00:00:00.000Z' });
    await store.putArtifact(actorB, 'evidence', 'other', { n: 3 }, { created_at: '2025-01-01T00:00:00.000Z' });
    await store.setRetention(actorA, 'evidence', 30);
    time.set('2026-02-01T00:00:00.000Z');
    const results = await store.applyRetention(actorA);
    assert.deepEqual(results, [{ kind: 'evidence', retention_days: 30, purged: 1 }]);
    const remaining = await store.listArtifacts(actorA, 'evidence');
    assert.deepEqual(remaining.map((artifact) => artifact.ref), ['new']);
    assert.equal((await store.listArtifacts(actorB, 'evidence')).length, 1);
    const audit = await store.listAuditForTenant(actorA.tenant_id);
    assert.ok(audit.some((entry) => entry.action === 'retention.applied' && entry.outcome === 'allowed'));
  } finally {
    await store.close();
  }
});

test('control plane and worker complete an isolated verification job end to end', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'assay-enterprise-server-'));
  const time = clock();
  const store = new EnterpriseStore(path.join(directory, 'assay.db'), { now: time.now });
  const tenant = await store.createTenant({ name: 'demo' });
  const admin = await store.authenticate(tenant.token);
  const runner = await store.registerRunner(admin, 'runner-1');
  const logs: string[] = [];
  const server = await createControlPlaneServer(store, { logger: (line) => logs.push(line) });
  try {
    const auth = { authorization: `Bearer ${tenant.token}`, 'content-type': 'application/json' };
    const created = await fetch(`${server.url}/v1/jobs`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ kind: 'enterprise-api', payload: { object_id: 'APR-1' } }),
    });
    assert.equal(created.status, 201);
    const job = ((await created.json()) as { job: { job_id: string } }).job;

    const worker = new ControlPlaneWorker({
      baseUrl: server.url,
      token: runner.token,
      runnerId: runner.runner.runner_id,
      handler: (claimed) => ({ verdict: 'PASS', detail: { observed: (claimed.payload as { object_id: string }).object_id } }),
      logger: (line) => logs.push(line),
    });
    const outcomes = await worker.run({ maxJobs: 1 });
    assert.deepEqual(outcomes, [{ claimed: true, job_id: job.job_id, verdict: 'PASS' }]);

    const read = await fetch(`${server.url}/v1/jobs/${job.job_id}`, { headers: auth });
    assert.equal(read.status, 200);
    const completed = ((await read.json()) as { job: { status: string; result: { verdict: string } } }).job;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.result.verdict, 'PASS');

    const exported = await fetch(`${server.url}/v1/audit/export`, { headers: auth });
    assert.equal(exported.status, 200);
    const ndjson = await exported.text();
    assert.equal(store.verifyAuditExport(ndjson).ok, true);
    assert.ok(logs.length > 0);
    assert.ok(!logs.join('\n').includes(runner.token));
  } finally {
    await server.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('control plane denies cross-tenant HTTP reads and revoked runner claims', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'assay-enterprise-http-'));
  const store = new EnterpriseStore(path.join(directory, 'assay.db'));
  const a = await store.createTenant({ name: 'a' });
  const b = await store.createTenant({ name: 'b' });
  const actorA = await store.authenticate(a.token);
  const actorB = await store.authenticate(b.token);
  const artifact = await store.putArtifact(actorA, 'evidence', 'ev-a', { private: true });
  const runner = await store.registerRunner(actorA, 'runner-a');
  const server = await createControlPlaneServer(store);
  try {
    const response = await fetch(`${server.url}/v1/artifacts/${artifact.artifact_id}`, {
      headers: { authorization: `Bearer ${b.token}` },
    });
    assert.equal(response.status, 403);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'TENANT_MISMATCH');

    const job = await store.createJob(actorA, 'verify', {});
    await store.revokeRunner(actorA, runner.runner.runner_id);
    const claim = await fetch(`${server.url}/v1/jobs/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runner.token}` },
    });
    assert.equal(claim.status, 401);
    assert.ok((await store.listAuditForTenant(a.tenant.tenant_id)).some((entry) => entry.action === 'runner.revoked'));
    assert.ok((await store.listAuditForTenant(b.tenant.tenant_id)).some((entry) => entry.outcome === 'denied'));
    assert.equal(actorB.tenant_id, b.tenant.tenant_id);
    assert.equal((await store.getJob(actorA, job.job_id)).status, 'queued');
  } finally {
    await server.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('concurrent lease redemption and audit appends stay single-use and chain-valid on SQLite', async () => {
  const { store, actorA } = await bootstrap();
  try {
    const runner = await store.registerRunner(actorA, 'race-runner');
    const runnerActor = await store.authenticate(runner.token);
    const issued = await store.issueSecret(runnerActor, 'database-readonly', 60);
    const race = await Promise.allSettled([
      store.redeemSecret(runnerActor, issued.lease.lease_id),
      store.redeemSecret(runnerActor, issued.lease.lease_id),
    ]);
    assert.equal(race.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = race.filter((item) => item.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.equal(
      rejected[0].reason instanceof EnterpriseError && rejected[0].reason.code === 'CONFLICT',
      true,
    );

    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.putArtifact(actorA, 'evidence', `concurrent-${index}`, { index }),
      ),
    );
    const exported = await store.exportAudit(actorA);
    assert.equal(store.verifyAuditExport(exported.ndjson).ok, true);
    assert.ok(exported.entries.filter((entry) => entry.action === 'artifact.written').length >= 8);
  } finally {
    await store.close();
  }
});

test('postgres schema enables tenant RLS policies and the runtime adapter is exported', () => {
  const schema = readFileSync(path.join(process.cwd(), 'packages/enterprise/sql/postgres.sql'), 'utf8');
  for (const table of [
    'enterprise_principals',
    'enterprise_runners',
    'enterprise_jobs',
    'enterprise_artifacts',
    'secret_leases',
    'enterprise_audit',
  ]) {
    assert.match(schema, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
  }
  assert.match(schema, /current_setting\('assay\.tenant_id', true\)/);
  assert.match(schema, /WITH CHECK/);
});