import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { computePackDigest, type Evidence, type VerificationPack, type Verdict } from '@assay/core';
import { loadPackFile } from '@assay/schemas';
import { StorageError, Store } from '../src/index.js';

const root = process.cwd();

function fixturePack(): VerificationPack {
  return loadPackFile(path.join(root, 'fixtures/p0/packs/discount.yaml'), { requireFrozen: true });
}

function seed(store: Store, pack: VerificationPack): string {
  store.ensureTaskForPack(pack, [root], 'tester');
  store.ensureContractForPack(pack);
  store.registerPack(pack, 'tester');
  return store.createRun(pack, 'enforce');
}

function sampleEvidence(runId: string): Evidence {
  return {
    spec_version: '0.1.0',
    evidence_id: 'ev_test_1',
    run_id: runId,
    task_id: 'p0-discount',
    pack_id: 'p0-discount',
    pack_revision: 1,
    provider: 'file',
    provider_version: '0.1.0',
    observer: 'test',
    subject: 'answer.json',
    observed_at: '2026-01-01T00:00:00Z',
    collection_method: 'test',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload_ref: `${runId}/ev_test_1.json`,
    payload_digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  };
}

function sampleVerdict(runId: string): Verdict {
  return {
    spec_version: '0.1.0',
    run_id: runId,
    task_id: 'p0-discount',
    goal_revision: 1,
    pack_id: 'p0-discount',
    pack_revision: 1,
    pack_digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    verdict: 'UNKNOWN',
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: 0,
      failed: 0,
      unknown: 1,
      uncovered_criteria: ['c-maintainer-acceptance'],
      optional_unknown_checks: [],
    },
    evidence_scope: {
      run_id: runId,
      evidence_ids: [],
      providers: [],
      observed_at_start: null,
      observed_at_end: null,
      includes_self_reported: false,
      workspace_fingerprint: null,
      fingerprint_version: null,
      fingerprint_scope_digest: null,
      fingerprint_coverage_gaps: [],
      freshness: 'P0_NOT_EVALUATED',
    },
    created_at: '2026-01-01T00:00:00Z',
  };
}

test('schema enables foreign keys and enforces run/pack bindings', () => {
  const store = new Store(':memory:');
  try {
    assert.equal(store.db.pragma('foreign_keys', { simple: true }), 1);
    assert.throws(() => store.createRun(fixturePack(), 'enforce'));
  } finally {
    store.close();
  }
});

test('frozen pack revision is immutable', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    seed(store, pack);
    const copy = structuredClone(pack);
    copy.criteria[0]!.description = 'changed';
    copy.digest = computePackDigest(copy);
    assert.throws(
      () => store.registerPack(copy, 'tester'),
      (error) => error instanceof StorageError && error.code === 'PACK_IMMUTABLE_VIOLATION',
    );
    assert.ok(store.listAudit().some((entry) => entry.action === 'PACK_IMMUTABLE_VIOLATION'));
  } finally {
    store.close();
  }
});

test('frozen pack can transition to qualified without changing revision', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    seed(store, pack);
    const qualified = structuredClone(pack);
    qualified.status = 'qualified';
    qualified.qualification = {
      qualified_at: '2026-01-01T00:00:00Z',
      qualified_by: 'QA reviewer',
      report_digest: `sha256:${'a'.repeat(64)}`,
      recommended_use: 'enforce_eligible',
    };
    qualified.digest = computePackDigest(qualified);
    assert.equal(qualified.digest, pack.digest);
    store.registerPack(qualified, 'qualifier');
    const snapshot = store.getPackSnapshot(pack.pack_id, pack.revision);
    assert.equal(snapshot?.status, 'qualified');
    assert.equal(snapshot?.qualification?.qualified_by, 'QA reviewer');
    assert.ok(store.listAudit().some((entry) => entry.action === 'PACK_QUALIFIED'));

    const downgraded = structuredClone(qualified);
    downgraded.status = 'frozen';
    delete downgraded.qualification;
    downgraded.digest = computePackDigest(downgraded);
    assert.throws(
      () => store.registerPack(downgraded, 'tester'),
      (error) => error instanceof StorageError && error.code === 'PACK_IMMUTABLE_VIOLATION',
    );
  } finally {
    store.close();
  }
});

test('goal revision changes invalidate old packs', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    seed(store, pack);
    store.updateTaskGoal(pack.task_id, 'a new goal', pack.goal_revision + 1, 'maintainer');
    assert.throws(
      () => store.ensureTaskForPack(pack, [root], 'tester'),
      (error) => error instanceof StorageError && error.code === 'TASK_GOAL_MISMATCH',
    );
    assert.ok(store.listAudit().some((entry) => entry.action === 'TASK_GOAL_MISMATCH'));
    const task = store.getTask(pack.task_id);
    assert.equal(task?.goal_revision, 2);
    assert.equal(task?.goal, 'a new goal');
  } finally {
    store.close();
  }
});

test('result_evidence unique constraint and verdict preservation', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    const evidence = sampleEvidence(runId);
    store.insertEvidence(evidence);
    store.insertResult({
      run_id: runId,
      check_id: 'check-maintainer-test',
      result: 'PASS',
      execution_status: 'COMPLETED',
      reason: 'ok',
    });
    store.linkResultEvidence(runId, 'check-maintainer-test', evidence.evidence_id, 'supporting');
    assert.throws(
      () => store.linkResultEvidence(runId, 'check-maintainer-test', evidence.evidence_id, 'supporting'),
    );
    const loaded = store.getEvidence(evidence.evidence_id);
    assert.equal(loaded?.task_id, pack.task_id);
    assert.equal(loaded?.workspace_fingerprint, null);

    const verdict = sampleVerdict(runId);
    store.saveVerdict(verdict);
    store.addOverride(runId, 'human reviewer', 'manual review requested');
    assert.equal(store.getVerdict(runId)?.verdict, 'UNKNOWN');
    const overrides = store.listOverrides(runId);
    assert.equal(overrides.length, 1);
    assert.equal(overrides[0]?.original_verdict, 'UNKNOWN');
    assert.ok(store.listAudit().some((entry) => entry.action === 'HUMAN_OVERRIDDEN'));
    assert.equal(store.getReport(runId)?.checks.length, 1);
  } finally {
    store.close();
  }
});

test('task state machine rejects impossible transitions', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const task = store.ensureTaskForPack(pack, [root], 'tester');
    assert.throws(
      () => store.transitionTask(task.task_id, 'VERIFIED_CLOSED'),
      (error) => error instanceof StorageError && error.code === 'INVALID_TASK_TRANSITION',
    );
    store.transitionTask(task.task_id, 'COMPLETION_REQUESTED');
    store.transitionTask(task.task_id, 'VERIFYING');
    store.transitionTask(task.task_id, 'NEEDS_REVIEW');
    assert.equal(store.getTask(task.task_id)?.state, 'NEEDS_REVIEW');
  } finally {
    store.close();
  }
});

test('fingerprint records are stored per evidence and listed for the run', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    store.insertEvidence(sampleEvidence(runId));
    store.insertFingerprint({
      fingerprint_id: 'fp_test_1',
      run_id: runId,
      evidence_id: 'ev_test_1',
      fingerprint: `whf-1:${'a'.repeat(64)}`,
      version: 'whf-1',
      scope_digest: `sha256:${'b'.repeat(64)}`,
      file_count: 3,
      coverage_gaps: ['SYMLINK_NOT_FOLLOWED:src/linked.js'],
      created_at: '2026-01-01T00:00:01Z',
    });
    const records = store.listFingerprints(runId);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.evidence_id, 'ev_test_1');
    assert.equal(records[0]?.version, 'whf-1');
    assert.deepEqual(records[0]?.coverage_gaps, ['SYMLINK_NOT_FOLLOWED:src/linked.js']);
    const migration = store.db
      .prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
      .get() as { version: number };
    assert.equal(migration.version, 2);
  } finally {
    store.close();
  }
});
