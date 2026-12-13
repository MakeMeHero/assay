import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCredentialDigest,
  computeRevocationSnapshotDigest,
  type ConsumptionContract,
  type ResultCredential,
  type RevocationSnapshot,
} from '@assay/core';
import {
  SchemaValidationError,
  validateConsumptionContractDocument,
  validateCredentialDocument,
  validateRevocationSnapshotDocument,
} from '../src/index.js';

const ISSUED_AT = '2026-01-01T00:00:00.000Z';
const EXPIRES_AT = '2026-01-02T00:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const CREDENTIAL_ID = ['cred', 'schemafixture01'].join('_');

function signCredential(unsigned: Omit<ResultCredential, 'signature'>): ResultCredential {
  return {
    ...unsigned,
    signature: {
      alg: 'ed25519',
      key_id: 'local-01',
      purpose: unsigned.credential_type,
      payload_digest: computeCredentialDigest(unsigned),
      value: 'c2lnbmF0dXJl',
    },
  };
}

function machineCredential(): ResultCredential {
  return signCredential({
    credential_version: '0.2',
    credential_id: CREDENTIAL_ID,
    registry_id: 'assay-local',
    credential_type: 'MACHINE_PASS',
    task_id: 'task-1',
    goal_revision: 1,
    pack: { id: 'pack-1', revision: 1, digest: DIGEST, spec_version: '0.2.0' },
    run: { run_id: 'run-1', created_at: ISSUED_AT },
    verdict: 'PASS',
    usage_scope: 'EXPERIENCE_SOURCE',
    coverage: {
      verified: [{ criterion: 'discount-core', check: 'check-1', provider: 'test' }],
      self_reported: [],
      unverified: ['dimension=perf: 性能未评估'],
      excluded: ['dimension=scope-exclude: vendor/**'],
    },
    context_requirements: [
      { dimension: 'workspace-fingerprint', workspace_fingerprint: 'whf-1:abc', required: true },
    ],
    evidence_digests: [DIGEST],
    issued_at: ISSUED_AT,
    expires_at: EXPIRES_AT,
    issuer: 'assay-local',
  });
}

function signSnapshot(unsigned: Omit<RevocationSnapshot, 'signature'>): RevocationSnapshot {
  return {
    ...unsigned,
    signature: {
      alg: 'ed25519',
      key_id: 'local-01',
      purpose: 'REVOCATION_SNAPSHOT',
      payload_digest: computeRevocationSnapshotDigest(unsigned),
      value: 'c2lnbmF0dXJl',
    },
  };
}

function snapshot(overrides: Partial<Omit<RevocationSnapshot, 'signature'>> = {}): RevocationSnapshot {
  return signSnapshot({
    snapshot_version: '1.0.0',
    snapshot_id: 'snap_schema1',
    registry_id: 'assay-local',
    sequence: 1,
    issued_at: ISSUED_AT,
    next_update_before: '2026-01-01T00:05:00.000Z',
    previous_snapshot_id: null,
    previous_snapshot_digest: null,
    entries: [],
    issuer: 'assay-local',
    ...overrides,
  });
}

test('credential schema accepts a complete MACHINE_PASS document', () => {
  const credential = validateCredentialDocument(machineCredential());
  assert.equal(credential.credential_type, 'MACHINE_PASS');
});

test('credential schema requires unverified and excluded lists even when empty', () => {
  const credential = machineCredential() as unknown as Record<string, unknown>;
  const coverage = credential.coverage as Record<string, unknown>;
  delete coverage.unverified;
  assert.throws(() => validateCredentialDocument(credential), SchemaValidationError);
});

test('MACHINE_PASS rejects human attestation and non-PASS verdicts', () => {
  const withAttestation = machineCredential();
  withAttestation.attestation = {
    by: 'Reviewer',
    reason: 'manual',
    attested_at: ISSUED_AT,
    original_verdict: 'PASS',
  };
  assert.throws(() => validateCredentialDocument(withAttestation), SchemaValidationError);

  const failed = machineCredential();
  failed.verdict = 'FAILED';
  assert.throws(() => validateCredentialDocument(failed), SchemaValidationError);
});

test('HUMAN_ATTESTATION requires attestation and CURRENT_TASK scope', () => {
  const unsigned = machineCredential();
  delete (unsigned as Partial<ResultCredential>).signature;
  const human = signCredential({
    ...(unsigned as Omit<ResultCredential, 'signature'>),
    credential_type: 'HUMAN_ATTESTATION',
    usage_scope: 'CURRENT_TASK',
  });
  assert.throws(
    () => validateCredentialDocument({ ...human, signature: { ...human.signature, purpose: 'HUMAN_ATTESTATION' } }),
    SchemaValidationError,
  );
  const validHuman = signCredential({
    ...(human as Omit<ResultCredential, 'signature'>),
    attestation: {
      by: 'Reviewer',
      reason: 'manual',
      attested_at: ISSUED_AT,
      original_verdict: 'PASS',
    },
  });
  assert.equal(validateCredentialDocument(validHuman).credential_type, 'HUMAN_ATTESTATION');
  const experience = signCredential({
    ...(validHuman as Omit<ResultCredential, 'signature'>),
    usage_scope: 'EXPERIENCE_SOURCE',
  });
  assert.throws(() => validateCredentialDocument(experience), SchemaValidationError);
});

test('credential digest and signature purpose are checked', () => {
  const digestMismatch = machineCredential();
  digestMismatch.signature.payload_digest = DIGEST;
  assert.throws(() => validateCredentialDocument(digestMismatch), SchemaValidationError);

  const purposeMismatch = signCredential({
    ...(machineCredential() as Omit<ResultCredential, 'signature'>),
    context_requirements: [
      { dimension: 'workspace-fingerprint', workspace_fingerprint: 'whf-1:abc', required: true },
    ],
  });
  purposeMismatch.signature.purpose = 'HUMAN_ATTESTATION';
  assert.throws(() => validateCredentialDocument(purposeMismatch), SchemaValidationError);
});

test('EXPERIENCE_SOURCE requires a required workspace-fingerprint dimension', () => {
  const credential = signCredential({
    ...(machineCredential() as Omit<ResultCredential, 'signature'>),
    context_requirements: [{ dimension: 'pack', value: DIGEST, required: true }],
  });
  assert.throws(() => validateCredentialDocument(credential), SchemaValidationError);
});

test('revocation snapshot schema enforces interval, chain metadata and uniqueness', () => {
  assert.equal(validateRevocationSnapshotDocument(snapshot()).sequence, 1);
  assert.throws(
    () =>
      validateRevocationSnapshotDocument(
        snapshot({ next_update_before: '2026-01-01T00:05:01.000Z' }),
      ),
    SchemaValidationError,
  );
  assert.throws(
    () =>
      validateRevocationSnapshotDocument(
        snapshot({ previous_snapshot_id: 'snap_prev', previous_snapshot_digest: DIGEST }),
      ),
    SchemaValidationError,
  );
  assert.throws(
    () =>
      validateRevocationSnapshotDocument(
        snapshot({ sequence: 2, previous_snapshot_id: null, previous_snapshot_digest: null }),
      ),
    SchemaValidationError,
  );
  const entry = {
    credential_id: 'cred_1',
    status: 'revoked' as const,
    revoked_at: ISSUED_AT,
    reason: 'defect',
    revoked_by: 'QA',
    derived_artifacts: [],
  };
  assert.throws(
    () => validateRevocationSnapshotDocument(snapshot({ entries: [entry, entry] })),
    SchemaValidationError,
  );
});

test('consumption contract makes unverified/excluded participation machine-readable', () => {
  const contract: ConsumptionContract = {
    contract_version: '1.0.0',
    downstream_id: 'claude-mem',
    downstream_version: '0.1.0',
    credential_versions: ['0.2'],
    allowed_usage_scopes: ['CURRENT_TASK', 'EXPERIENCE_SOURCE'],
    required_dimensions: [{ dimension: 'discount-core', required: true }],
    long_term_memory: true,
    on_unverified: 'reject',
    on_excluded: 'reject',
    on_snapshot_stale: 'reject',
    on_snapshot_gap: 'reject',
  };
  assert.equal(validateConsumptionContractDocument(contract).long_term_memory, true);
  assert.throws(
    () => validateConsumptionContractDocument({ ...contract, on_unverified: 'reference_only' }),
    SchemaValidationError,
  );
  assert.throws(
    () =>
      validateConsumptionContractDocument({
        ...contract,
        required_dimensions: [
          { dimension: 'discount-core', required: true },
          { dimension: 'discount-core', required: true },
        ],
      }),
    SchemaValidationError,
  );
});