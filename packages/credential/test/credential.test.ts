import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computePackDigest,
  computeRevocationSnapshotDigest,
  type Evidence,
  type ResultCredential,
  type RevocationSnapshot,
  type VerificationPack,
  type Verdict,
} from '@assay/core';
import { Store } from '@assay/storage';
import {
  assertUsableFor,
  createRevocationSnapshot,
  CredentialError,
  issueCredential,
  KeyStore,
  revokeCredential,
  signEd25519,
  verifyCredential,
  verifyRevocationSnapshot,
  revocationSnapshotSigningInput,
} from '../src/index.js';

function errorCode(expected: string): (error: unknown) => boolean {
  return (error) => error instanceof CredentialError && error.code === expected;
}

const ROOT = process.cwd();
const TASK_ID = 'p5-task';
const PACK_ID = 'p5-pack';
const CHECK_ID = 'check-acceptance';
const CRITERION_ID = 'discount-core';
const WORKSPACE_FINGERPRINT = 'whf-1:0123456789abcdef';
const SCOPE_DIGEST = `sha256:${'1'.repeat(64)}`;
const EVIDENCE_DIGEST = `sha256:${'2'.repeat(64)}`;
const ISSUED_AT = '2026-01-01T00:00:00.000Z';
const ONE_MINUTE = 60_000;

function makePack(): VerificationPack {
  const pack: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: PACK_ID,
    revision: 1,
    task_id: TASK_ID,
    task_goal: 'P5 credential fixture',
    contract_id: `${PACK_ID}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**'], exclude: ['vendor/**'] },
    fingerprint: { include: ['src/**'], exclude: [] },
    unverifiable: [{ id: 'perf', description: '性能影响未评估', reason: '无基准环境' }],
    criteria: [
      {
        id: CRITERION_ID,
        description: 'negative discount rejected',
        required: true,
        check_ids: [CHECK_ID],
      },
    ],
    invariants: [],
    checks: [
      {
        id: CHECK_ID,
        criterion_id: CRITERION_ID,
        provider: 'test',
        params: { profile: 'default' },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          default: {
            command: 'node',
            args: ['-e', ''],
            env: {},
            timeout_seconds: 60,
            allow_network: false,
            report: { format: 'json', path: 'report.json', required: false },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };
  pack.digest = computePackDigest(pack);
  pack.status = 'frozen';
  pack.approved_by = 'fixture';
  pack.approved_at = ISSUED_AT;
  return pack;
}

function makeEvidence(runId: string, options: { selfReported?: boolean } = {}): Evidence {
  return {
    spec_version: '0.2.0',
    evidence_id: `ev_${runId}_${options.selfReported ? 'self' : 'local'}`,
    run_id: runId,
    task_id: TASK_ID,
    pack_id: PACK_ID,
    pack_revision: 1,
    provider: 'test',
    provider_version: '0.1.0',
    observer: 'p5-test',
    subject: 'report.json',
    observed_at: ISSUED_AT,
    collection_method: 'test-run',
    provenance: options.selfReported ? 'SELF_REPORTED' : 'LOCAL_OBSERVED',
    workspace_fingerprint: WORKSPACE_FINGERPRINT,
    payload_ref: `${runId}/evidence.json`,
    payload_digest: EVIDENCE_DIGEST,
    independently_observed: !options.selfReported,
    self_reported: Boolean(options.selfReported),
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  };
}

function seedRun(store: Store, pack: VerificationPack, options: { selfReported?: boolean } = {}): string {
  store.ensureTaskForPack(pack, [ROOT], 'tester');
  store.ensureContractForPack(pack);
  store.registerPack(pack, 'tester');
  const runId = store.createRun(pack, 'audit');
  const evidence = makeEvidence(runId, options);
  store.insertEvidence(evidence);
  store.insertResult({
    run_id: runId,
    check_id: CHECK_ID,
    result: 'PASS',
    execution_status: 'COMPLETED',
    reason: 'acceptance test passed',
  });
  store.linkResultEvidence(runId, CHECK_ID, evidence.evidence_id, 'supporting');
  const verdict: Verdict = {
    spec_version: '0.2.0',
    run_id: runId,
    task_id: TASK_ID,
    goal_revision: 1,
    pack_id: PACK_ID,
    pack_revision: 1,
    pack_digest: pack.digest as string,
    verdict: 'PASS',
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: 1,
      failed: 0,
      unknown: 0,
      uncovered_criteria: [],
      optional_unknown_checks: [],
    },
    evidence_scope: {
      run_id: runId,
      evidence_ids: [evidence.evidence_id],
      providers: ['test'],
      observed_at_start: ISSUED_AT,
      observed_at_end: ISSUED_AT,
      includes_self_reported: Boolean(options.selfReported),
      workspace_fingerprint: WORKSPACE_FINGERPRINT,
      fingerprint_version: 'whf-1',
      fingerprint_scope_digest: SCOPE_DIGEST,
      fingerprint_coverage_gaps: [],
      freshness: 'FRESH',
    },
    created_at: ISSUED_AT,
  };
  store.saveVerdict(verdict);
  return runId;
}

function contextFor(credential: ResultCredential): Record<string, string> {
  return Object.fromEntries(
    credential.context_requirements.map((item) => [
      item.dimension,
      (item.value ?? item.workspace_fingerprint ?? item.profile_digest) as string,
    ]),
  );
}

function timeAt(offsetMs: number): string {
  return new Date(Date.parse(ISSUED_AT) + offsetMs).toISOString();
}

function tempKeyDir(t: TestContext): KeyStore {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assay-p5-keys-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new KeyStore(dir, () => ISSUED_AT);
}

test('key generation writes a protected private file and rotation keeps old keys verifiable', (t) => {
  const keys = tempKeyDir(t);
  const first = keys.generate({ passphrase: 'correct horse battery staple' });
  assert.equal(first.status, 'active');
  if (process.platform !== 'win32') {
    const mode = statSync(keys.privateKeyPath(first.key_id)).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  assert.throws(
    () => keys.loadPrivate(first.key_id, 'wrong passphrase'),
    errorCode('KEY_DECRYPT_FAILED'),
  );
  assert.ok(keys.loadPrivate(first.key_id, 'correct horse battery staple'));
  assert.throws(() => keys.generate(), errorCode('ACTIVE_KEY_EXISTS'));
  const rotated = keys.rotate();
  assert.equal(rotated.active.status, 'active');
  assert.equal(rotated.retired?.key_id, first.key_id);
  assert.equal(keys.publicKeys().size, 2);
});

test('MACHINE_PASS credential verifies offline and is usable only with matching context and fresh snapshot', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    assert.equal(credential.credential_type, 'MACHINE_PASS');
    assert.equal(credential.verdict, 'PASS');
    assert.equal(credential.coverage.verified[0]?.check, CHECK_ID);
    assert.ok(credential.coverage.unverified.some((entry) => entry.startsWith('dimension=perf:')));
    assert.ok(credential.coverage.excluded.some((entry) => entry.startsWith('dimension=scope-exclude:')));

    const snapshot = createRevocationSnapshot({
      store,
      keys,
      now: ISSUED_AT,
      intervalSeconds: 300,
    });
    const at = timeAt(ONE_MINUTE);
    const verified = verifyCredential(credential, {
      trustedKeys: keys.publicKeys(),
      now: at,
      snapshot,
    });
    assert.equal(verified.usable, true, verified.reasons.join(', '));

    const usable = assertUsableFor(credential, {
      dimension: CRITERION_ID,
      target_context: contextFor(credential),
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(usable.usable, true, usable.reason);

    const mismatched = assertUsableFor(credential, {
      dimension: CRITERION_ID,
      target_context: { ...contextFor(credential), 'workspace-fingerprint': 'whf-1:other' },
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(mismatched.usable, false);
    assert.equal(mismatched.reason, 'CONTEXT_MISMATCH');

    const missingDimension = assertUsableFor(credential, {
      dimension: CRITERION_ID,
      target_context: { 'workspace-fingerprint': WORKSPACE_FINGERPRINT },
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(missingDimension.reason, 'CONTEXT_DIMENSION_MISSING');

    const unverified = assertUsableFor(credential, {
      dimension: 'perf',
      target_context: contextFor(credential),
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(unverified.reason, 'DIMENSION_UNVERIFIED');

    const excluded = assertUsableFor(credential, {
      dimension: 'scope-exclude',
      target_context: contextFor(credential),
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(excluded.reason, 'DIMENSION_EXCLUDED');

    const noSnapshot = assertUsableFor(credential, {
      dimension: CRITERION_ID,
      target_context: contextFor(credential),
      revocation_snapshot: null,
      trusted_keys: keys.publicKeys(),
      now: at,
    });
    assert.equal(noSnapshot.reason, 'MISSING_INPUT');

    const staleSnapshot = verifyCredential(credential, {
      trustedKeys: keys.publicKeys(),
      now: timeAt(10 * ONE_MINUTE),
      snapshot,
    });
    assert.equal(staleSnapshot.usable, false);
    assert.ok(staleSnapshot.reasons.includes('REVOCATION_SNAPSHOT_STALE'));
  } finally {
    store.close();
  }
});

test('tampering with any signed field fails offline verification', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    const snapshot = createRevocationSnapshot({ store, keys, now: ISSUED_AT });
    const mutations: Array<(copy: ResultCredential) => void> = [
      (copy) => { copy.credential_id = 'cred_tampered'; },
      (copy) => { copy.task_id = 'other-task'; },
      (copy) => { copy.goal_revision = 2; },
      (copy) => { copy.pack.digest = `sha256:${'f'.repeat(64)}`; },
      (copy) => { copy.run.run_id = 'other-run'; },
      (copy) => { copy.verdict = 'FAILED'; },
      (copy) => { copy.usage_scope = 'CURRENT_TASK'; },
      (copy) => { copy.coverage.verified[0]!.check = 'other-check'; },
      (copy) => { copy.coverage.unverified.push('dimension=injected: tampered'); },
      (copy) => { copy.context_requirements[0]!.value = 'whf-1:tampered'; },
      (copy) => { copy.evidence_digests[0] = `sha256:${'e'.repeat(64)}`; },
      (copy) => { copy.issued_at = '2025-12-31T00:00:00.000Z'; },
      (copy) => { copy.expires_at = '2027-01-01T00:00:00.000Z'; },
      (copy) => { copy.issuer = 'other-issuer'; },
    ];
    for (const mutate of mutations) {
      const copy = structuredClone(credential);
      mutate(copy);
      const result = verifyCredential(copy, {
        trustedKeys: keys.publicKeys(),
        now: ISSUED_AT,
        snapshot,
      });
      assert.equal(
        result.signature_valid && result.digest_valid && result.schema_valid && result.purpose_valid,
        false,
        `tampering was not detected: ${mutate.toString()}`,
      );
    }
  } finally {
    store.close();
  }
});

test('expiry and snapshot freshness are enforced independently', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      now: ISSUED_AT,
      expiresInSeconds: 60,
    });
    const snapshot = createRevocationSnapshot({ store, keys, now: timeAt(2 * ONE_MINUTE) });
    const result = verifyCredential(credential, {
      trustedKeys: keys.publicKeys(),
      now: timeAt(2 * ONE_MINUTE),
      snapshot,
    });
    assert.equal(result.expired, true);
    assert.equal(result.usable, false);
    assert.ok(result.reasons.includes('CREDENTIAL_EXPIRED'));
    assert.throws(
      () => createRevocationSnapshot({ store, keys, now: ISSUED_AT, intervalSeconds: 301 }),
      errorCode('SNAPSHOT_INTERVAL_INVALID'),
    );
  } finally {
    store.close();
  }
});

test('revocation cascades derived artifacts and snapshot chains detect gaps', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    store.addDerivedArtifact({ credential_id: credential.credential_id, kind: 'skill', ref: 'skill://discount' });
    store.addDerivedArtifact({ credential_id: credential.credential_id, kind: 'memory', ref: 'memory://fact-1' });
    const first = createRevocationSnapshot({ store, keys, now: ISSUED_AT });
    const revoked = revokeCredential({
      store,
      keys,
      credentialId: credential.credential_id,
      reason: 'validator defect',
      by: 'QA',
      now: timeAt(ONE_MINUTE),
    });
    assert.equal(revoked.credential.status, 'revoked');
    assert.ok(revoked.snapshot);
    const snapshot = revoked.snapshot as RevocationSnapshot;
    assert.equal(snapshot.sequence, first.sequence + 1);
    const entry = snapshot.entries.find((item) => item.credential_id === credential.credential_id);
    assert.ok(entry);
    assert.deepEqual(
      entry.derived_artifacts.map((item) => `${item.kind}:${item.ref}`).sort(),
      ['memory:memory://fact-1', 'skill:skill://discount'],
    );

    const decision = assertUsableFor(credential, {
      dimension: CRITERION_ID,
      target_context: contextFor(credential),
      revocation_snapshot: snapshot,
      previous_snapshot: first,
      trusted_keys: keys.publicKeys(),
      now: timeAt(ONE_MINUTE),
    });
    assert.equal(decision.usable, false);
    assert.equal(decision.reason, 'CREDENTIAL_REVOKED');
    assert.equal(decision.derived_artifacts.length, 2);

    const privateKey = keys.loadPrivate(keys.getActive()!.key_id);
    const forged: RevocationSnapshot = {
      ...snapshot,
      sequence: snapshot.sequence + 2,
      snapshot_id: 'snap_forged_gap',
      previous_snapshot_id: snapshot.snapshot_id,
      previous_snapshot_digest: computeRevocationSnapshotDigest(snapshot),
      issued_at: timeAt(2 * ONE_MINUTE),
      next_update_before: timeAt(2 * ONE_MINUTE + 300_000),
      signature: {
        ...snapshot.signature,
        payload_digest: '',
        value: '',
      },
    };
    forged.signature.payload_digest = computeRevocationSnapshotDigest(forged);
    forged.signature.value = signEd25519(privateKey, revocationSnapshotSigningInput(forged));
    const gap = verifyRevocationSnapshot(forged, {
      trustedKeys: keys.publicKeys(),
      now: timeAt(2 * ONE_MINUTE),
      previousSnapshot: snapshot,
    });
    assert.equal(gap.valid, false);
    assert.ok(gap.reasons.includes('REVOCATION_SNAPSHOT_GAP'));
  } finally {
    store.close();
  }
});

test('revocation snapshots follow the credential registry', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    const credential = issueCredential({
      store,
      keys,
      runId,
      usageScope: 'EXPERIENCE_SOURCE',
      registryId: 'tenant-a',
      now: ISSUED_AT,
    });
    assert.equal(credential.registry_id, 'tenant-a');
    const revoked = revokeCredential({
      store,
      keys,
      credentialId: credential.credential_id,
      reason: 'validator defect',
      by: 'QA',
      now: timeAt(ONE_MINUTE),
    });
    assert.ok(revoked.snapshot);
    assert.equal(revoked.snapshot?.registry_id, 'tenant-a');
    assert.ok(
      revoked.snapshot?.entries.some((entry) => entry.credential_id === credential.credential_id),
    );
    const otherRegistry = createRevocationSnapshot({
      store,
      keys,
      registryId: 'assay-local',
      now: timeAt(2 * ONE_MINUTE),
    });
    assert.equal(
      otherRegistry.entries.some((entry) => entry.credential_id === credential.credential_id),
      false,
    );
  } finally {
    store.close();
  }
});

test('human attestation stays type-separated from machine PASS', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack);
  const keys = tempKeyDir(t);
  try {
    store.addOverride(runId, 'Reviewer', 'manual acceptance after review');
    assert.throws(
      () => issueCredential({ store, keys, runId, now: ISSUED_AT }),
      errorCode('HUMAN_OVERRIDDEN_CANNOT_ISSUE_MACHINE_PASS'),
    );
    const attestation = issueCredential({
      store,
      keys,
      runId,
      attestationBy: 'Reviewer',
      now: ISSUED_AT,
    });
    assert.equal(attestation.credential_type, 'HUMAN_ATTESTATION');
    assert.equal(attestation.usage_scope, 'CURRENT_TASK');
    assert.equal(attestation.verdict, 'PASS');
    assert.equal(attestation.attestation?.by, 'Reviewer');
    assert.equal(attestation.signature.purpose, 'HUMAN_ATTESTATION');

    const snapshot = createRevocationSnapshot({ store, keys, now: ISSUED_AT });
    const verified = verifyCredential(attestation, {
      trustedKeys: keys.publicKeys(),
      now: ISSUED_AT,
      snapshot,
    });
    assert.equal(verified.usable, true, verified.reasons.join(', '));

    const decision = assertUsableFor(attestation, {
      dimension: CRITERION_ID,
      target_context: contextFor(attestation),
      revocation_snapshot: snapshot,
      trusted_keys: keys.publicKeys(),
      now: ISSUED_AT,
    });
    assert.equal(decision.usable, false);
    assert.equal(decision.reason, 'NOT_MACHINE_PASS');
  } finally {
    store.close();
  }
});

test('self-reported evidence cannot produce a MACHINE_PASS credential', (t) => {
  const pack = makePack();
  const store = new Store(':memory:');
  const runId = seedRun(store, pack, { selfReported: true });
  const keys = tempKeyDir(t);
  try {
    assert.throws(
      () => issueCredential({ store, keys, runId, now: ISSUED_AT }),
      errorCode('MACHINE_PASS_REQUIRES_INDEPENDENT_COVERAGE'),
    );
  } finally {
    store.close();
  }
});