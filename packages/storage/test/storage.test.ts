import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAssayEvent, computePackDigest, eventIdFor, type Evidence, type VerificationPack, type Verdict } from '@assay/core';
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
    assert.equal(migration.version, 10);
  } finally {
    store.close();
  }
});

test('P2 completion requests are idempotent per request id and workspace fingerprint', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    const input = {
      id: 'gcr_1',
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest as string,
      completion_request_id: 'crq-1',
      mode: 'enforce' as const,
      host: 'claude-code',
      workspace_fingerprint: 'whf-1:aaa',
      evidence_scope_digest: null,
      idempotency_key: 'sha256:idem-1',
      run_id: runId,
      verdict: 'PASS' as const,
      action: 'allow' as const,
      enforced: true,
      remediation_round: 0,
      failure_signature: null,
      decision: { action: 'allow' },
      created_at: '2026-01-01T00:00:00Z',
    };
    store.insertCompletionRequest(input);
    const found = store.findCompletionRequest({
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_digest: pack.digest as string,
      completion_request_id: 'crq-1',
      workspace_fingerprint: 'whf-1:aaa',
    });
    assert.equal(found?.id, 'gcr_1');
    assert.equal(found?.enforced, true);
    assert.deepEqual(found?.decision, { action: 'allow' });
    const other = store.findCompletionRequest({
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_digest: pack.digest as string,
      completion_request_id: 'crq-1',
      workspace_fingerprint: 'whf-1:bbb',
    });
    assert.equal(other, null);
    assert.throws(
      () => store.insertCompletionRequest({ ...input, id: 'gcr_2' }),
      (error) => error instanceof StorageError && error.code === 'COMPLETION_REQUEST_EXISTS',
    );
    assert.equal(store.listCompletionRequests(pack.task_id).length, 1);
    assert.equal(store.getCompletionRequestForRun(runId)?.id, 'gcr_1');
  } finally {
    store.close();
  }
});

test('P3 protocol events are idempotent and conflicting payloads are quarantined', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    store.ensureTaskForPack(pack, [root], 'tester');
    const payload = { completion_request_id: 'crq-1', stop_hook_active: false };
    const event = createAssayEvent({
      event_id: eventIdFor({ host: 'mock-host', session_id: 's1', kind: 'agent.completion_requested' }),
      idempotency_key: 'idem-1',
      host: 'mock-host',
      host_version: '1.0.0',
      adapter_version: '0.1.0',
      kind: 'agent.completion_requested',
      occurred_at: '2026-12-13T00:00:00.000Z',
      session_id: 's1',
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      payload,
    });

    const first = store.recordProtocolEvent(event);
    assert.equal(first.status, 'accepted');
    assert.equal(first.event.trust, 'HOST_OBSERVED');
    const duplicate = store.recordProtocolEvent(event);
    assert.equal(duplicate.status, 'duplicate');
    assert.equal(store.listProtocolEvents('s1').length, 1);

    const conflicting = createAssayEvent({
      event_id: event.event_id,
      idempotency_key: event.idempotency_key,
      host: 'mock-host',
      host_version: '1.0.0',
      adapter_version: '0.1.0',
      kind: 'agent.completion_requested',
      occurred_at: '2026-12-13T00:00:01.000Z',
      session_id: 's1',
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      payload: { ...payload, stop_hook_active: true },
    });
    const conflict = store.recordProtocolEvent(conflicting);
    assert.equal(conflict.status, 'conflict');
    assert.equal(store.listProtocolEvents('s1').length, 1);
    assert.equal(
      store.getProtocolEvent(event.event_id, event.idempotency_key)?.payload_digest,
      event.payload_digest,
    );
    const conflicts = store.listProtocolEventConflicts(event.event_id, event.idempotency_key);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.reason, 'PAYLOAD_DIGEST_MISMATCH');
    assert.deepEqual(conflicts[0]?.received_payload, conflicting.payload);
  } finally {
    store.close();
  }
});

test('P2 remediation state and host events persist with dedupe', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    store.ensureTaskForPack(pack, [root], 'tester');
    store.saveRemediationState({
      task_id: pack.task_id,
      rounds_used: 1,
      last_failure_signature: 'sha256:failure-1',
      repeated_signature_count: 0,
      elapsed_ms: 1000,
      tokens: 200,
      updated_at: '2026-01-01T00:00:00Z',
    });
    const state = store.getRemediationState(pack.task_id);
    assert.equal(state?.rounds_used, 1);
    assert.equal(state?.last_failure_signature, 'sha256:failure-1');

    const first = store.recordHostEvent({
      task_id: pack.task_id,
      session_id: 'session-1',
      kind: 'agent.completion_requested',
      source: 'claude-code',
      dedupe_key: 'dedupe-1',
      payload: { completion_request_id: 'crq-1' },
      at: '2026-01-01T00:00:00Z',
    });
    const duplicate = store.recordHostEvent({
      task_id: pack.task_id,
      session_id: 'session-1',
      kind: 'agent.completion_requested',
      source: 'claude-code',
      dedupe_key: 'dedupe-1',
      payload: { completion_request_id: 'crq-1' },
      at: '2026-01-01T00:00:01Z',
    });
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal(store.countHostEvents('session-1', 'agent.completion_requested'), 1);
    assert.equal(store.listHostEvents('session-1').length, 1);
  } finally {
    store.close();
  }
});

test('goal revision clears remediation state and a new Pack revision can reopen a closed task', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    store.ensureTaskForPack(pack, [root], 'tester');
    store.saveRemediationState({
      task_id: pack.task_id,
      rounds_used: 2,
      last_failure_signature: 'sha256:failure-2',
      repeated_signature_count: 1,
      elapsed_ms: 5000,
      tokens: 900,
      updated_at: '2026-01-01T00:00:00Z',
    });
    const updated = store.updateTaskGoal(pack.task_id, 'new goal', pack.goal_revision + 1, 'tester');
    assert.equal(updated.goal, 'new goal');
    assert.equal(updated.state, 'ACTIVE');
    assert.equal(store.getRemediationState(pack.task_id), null);

    store.transitionTask(pack.task_id, 'COMPLETION_REQUESTED');
    store.transitionTask(pack.task_id, 'VERIFYING');
    store.transitionTask(pack.task_id, 'VERIFIED_CLOSED');
    const reopened = store.reactivateTaskForNewPack(pack.task_id, 'tester');
    assert.equal(reopened.state, 'ACTIVE');
    assert.ok(store.listAudit().some((entry) => entry.action === 'TASK_REOPENED_FOR_NEW_PACK'));
  } finally {
    store.close();
  }
});

test('P2 claims are always SELF_REPORTED and human override closes NEEDS_REVIEW', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    store.insertResult({
      run_id: runId,
      check_id: 'check-maintainer-test',
      result: 'UNKNOWN',
      execution_status: 'NOT_RUN',
      reason: 'missing evidence',
    });
    store.saveVerdict(sampleVerdict(runId));
    store.transitionTask(pack.task_id, 'COMPLETION_REQUESTED');
    store.transitionTask(pack.task_id, 'VERIFYING');
    store.transitionTask(pack.task_id, 'NEEDS_REVIEW');

    const claim = store.addClaim({ task_id: pack.task_id, statement: 'I finished the task' });
    assert.equal(claim.provenance, 'SELF_REPORTED');
    assert.equal(store.listClaims(pack.task_id).length, 1);

    store.addOverride(runId, 'human reviewer', 'accepted after manual review');
    assert.equal(store.getTask(pack.task_id)?.state, 'HUMAN_OVERRIDDEN');
    assert.equal(store.getVerdict(runId)?.verdict, 'UNKNOWN');
    assert.ok(store.listAudit().some((entry) => entry.action === 'TASK_HUMAN_OVERRIDDEN'));
    assert.throws(
      () => store.transitionTask(pack.task_id, 'ACTIVE'),
      (error) => error instanceof StorageError && error.code === 'INVALID_TASK_TRANSITION',
    );
  } finally {
    store.close();
  }
});

test('P2 gate shadow review records the human conclusion without touching the verdict', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    store.insertCompletionRequest({
      id: 'gcr_review_1',
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest as string,
      completion_request_id: 'crq-review',
      mode: 'audit',
      host: 'claude-code',
      repo_id: 'repo-a',
      workspace_fingerprint: null,
      evidence_scope_digest: null,
      idempotency_key: 'sha256:review-idem',
      run_id: runId,
      verdict: 'FAILED',
      action: 'allow',
      enforced: false,
      remediation_round: 0,
      failure_signature: null,
      decision: null,
      created_at: '2026-01-01T00:00:00Z',
    });
    const reviewed = store.reviewCompletionRequest({
      completion_request_id: 'crq-review',
      result: 'correct',
      reviewer: 'human reviewer',
      notes: 'the failure is real',
    });
    assert.equal(reviewed.review_result, 'correct');
    assert.equal(reviewed.reviewer, 'human reviewer');
    assert.equal(reviewed.repo_id, 'repo-a');
    assert.equal(store.getVerdict(runId), null);
    assert.ok(store.listAudit().some((entry) => entry.action === 'GATE_SHADOW_REVIEWED'));
    assert.equal(store.listCompletionRequestsForShadow().length, 1);
  } finally {
    store.close();
  }
});

test('shadow review updates only the latest external request and batch lookups map by run', () => {
  const store = new Store(':memory:');
  try {
    const pack = fixturePack();
    const runId = seed(store, pack);
    store.saveVerdict(sampleVerdict(runId));
    const base = {
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest as string,
      completion_request_id: 'crq-review-latest',
      mode: 'audit' as const,
      host: 'claude-code',
      repo_id: 'repo-a',
      workspace_fingerprint: null,
      evidence_scope_digest: null,
      run_id: runId,
      verdict: 'FAILED' as const,
      action: 'allow' as const,
      enforced: false,
      remediation_round: 0,
      failure_signature: null,
      decision: null,
    };
    store.insertCompletionRequest({
      ...base,
      id: 'gcr_latest_1',
      idempotency_key: 'sha256:latest-1',
      created_at: '2026-01-01T00:00:00Z',
    });
    store.insertCompletionRequest({
      ...base,
      id: 'gcr_latest_2',
      idempotency_key: 'sha256:latest-2',
      created_at: '2026-01-02T00:00:00Z',
    });
    const reviewed = store.reviewCompletionRequest({
      completion_request_id: 'crq-review-latest',
      result: 'incorrect',
      reviewer: 'human reviewer',
      notes: 'latest only',
    });
    assert.equal(reviewed.id, 'gcr_latest_2');
    assert.equal(reviewed.review_result, 'incorrect');
    const records = store.listCompletionRequestsByExternalId('crq-review-latest');
    assert.equal(records.length, 2);
    assert.equal(records[0]?.review_result, 'pending');
    assert.equal(records[1]?.review_result, 'incorrect');
    assert.equal(store.getCompletionRequest('gcr_latest_1')?.review_result, 'pending');
    assert.equal(store.listCompletionRequestsByRun().get(runId)?.id, 'gcr_latest_2');
    assert.equal(store.listVerdicts().get(runId)?.verdict, 'UNKNOWN');
  } finally {
    store.close();
  }
});
