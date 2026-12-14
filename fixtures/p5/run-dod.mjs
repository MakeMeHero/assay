#!/usr/bin/env node
/**
 * P5 DoD runner.
 *
 * Exercises result credentials, coverage semantics, offline verification,
 * revocation snapshots and downstream usability on >20 constructed
 * counterexamples. External integration with a production memory/Skill system
 * is reported as a residual gap, never inferred from the local reference
 * consumer.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const fixtureRoot = path.join(repo, 'fixtures/p5');

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const storage = await load('packages/storage/dist/index.js');
const schemas = await load('packages/schemas/dist/index.js');
const credential = await load('packages/credential/dist/index.js');

const ISSUED_AT = '2026-01-01T00:00:00.000Z';
const ONE_MINUTE = 60_000;
const CHECK_ID = 'check-acceptance';
const CRITERION_ID = 'discount-core';
const TASK_ID = 'p5-dod-task';
const PACK_ID = 'p5-dod-pack';
const WORKSPACE_FINGERPRINT = 'whf-1:0123456789abcdef';
const SCOPE_DIGEST = `sha256:${'1'.repeat(64)}`;
const EVIDENCE_DIGEST = `sha256:${'2'.repeat(64)}`;
const CLI_ISSUED = '2026-01-02T00:00:00.000Z';

function timeAt(base, offsetMs) {
  return new Date(Date.parse(base) + offsetMs).toISOString();
}

function makePack() {
  const pack = {
    spec_version: '0.2.0',
    pack_id: PACK_ID,
    revision: 1,
    task_id: TASK_ID,
    task_goal: 'P5 DoD fixture',
    contract_id: `${PACK_ID}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**'], exclude: ['vendor/**'] },
    fingerprint: { include: ['src/**'], exclude: [] },
    unverifiable: [{ id: 'perf', description: '性能影响未评估', reason: '无基准环境' }],
    criteria: [
      { id: CRITERION_ID, description: 'negative discount rejected', required: true, check_ids: [CHECK_ID] },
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
  pack.digest = core.computePackDigest(pack);
  pack.status = 'frozen';
  pack.approved_by = 'dod';
  pack.approved_at = ISSUED_AT;
  return pack;
}

function seedRun(store, pack, options = {}) {
  store.ensureTaskForPack(pack, [process.cwd()], 'dod');
  store.ensureContractForPack(pack);
  store.registerPack(pack, 'dod');
  const runId = store.createRun(pack, 'audit');
  const verdictState = options.verdict ?? 'PASS';
  const selfReported = options.selfReported ?? false;
  const fingerprint = options.fingerprint === undefined ? WORKSPACE_FINGERPRINT : options.fingerprint;
  const freshness = options.freshness ?? 'FRESH';
  const evidenceId = `ev_${runId}_${selfReported ? 'self' : 'local'}`;
  store.insertEvidence({
    spec_version: '0.2.0',
    evidence_id: evidenceId,
    run_id: runId,
    task_id: TASK_ID,
    pack_id: PACK_ID,
    pack_revision: 1,
    provider: 'test',
    provider_version: '0.1.0',
    observer: 'p5-dod',
    subject: 'report.json',
    observed_at: ISSUED_AT,
    collection_method: 'test-run',
    provenance: selfReported ? 'SELF_REPORTED' : 'LOCAL_OBSERVED',
    workspace_fingerprint: fingerprint,
    payload_ref: `${runId}/evidence.json`,
    payload_digest: EVIDENCE_DIGEST,
    independently_observed: !selfReported,
    self_reported: selfReported,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  });
  const result = verdictState === 'PASS' ? 'PASS' : verdictState === 'FAILED' ? 'FAIL' : 'UNKNOWN';
  const executionStatus =
    verdictState === 'PASS' || verdictState === 'FAILED' ? 'COMPLETED' : 'PROVIDER_ERROR';
  store.insertResult({
    run_id: runId,
    check_id: CHECK_ID,
    result,
    execution_status: executionStatus,
    reason: `fixture ${verdictState}`,
  });
  store.linkResultEvidence(runId, CHECK_ID, evidenceId, 'supporting');
  store.saveVerdict({
    spec_version: '0.2.0',
    run_id: runId,
    task_id: TASK_ID,
    goal_revision: 1,
    pack_id: PACK_ID,
    pack_revision: 1,
    pack_digest: pack.digest,
    verdict: verdictState,
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: result === 'PASS' ? 1 : 0,
      failed: result === 'FAIL' ? 1 : 0,
      unknown: result === 'UNKNOWN' ? 1 : 0,
      uncovered_criteria: result === 'UNKNOWN' ? [CRITERION_ID] : [],
      optional_unknown_checks: [],
    },
    evidence_scope: {
      run_id: runId,
      evidence_ids: [evidenceId],
      providers: ['test'],
      observed_at_start: ISSUED_AT,
      observed_at_end: ISSUED_AT,
      includes_self_reported: selfReported,
      workspace_fingerprint: fingerprint,
      fingerprint_version: fingerprint ? 'whf-1' : null,
      fingerprint_scope_digest: fingerprint ? SCOPE_DIGEST : null,
      fingerprint_coverage_gaps: [],
      freshness,
    },
    created_at: ISSUED_AT,
  });
  if (options.override) {
    store.addOverride(runId, 'Reviewer', 'manual acceptance after review');
  }
  return runId;
}

function contextFor(cred) {
  return Object.fromEntries(
    cred.context_requirements.map((item) => [
      item.dimension,
      item.value ?? item.workspace_fingerprint ?? item.profile_digest,
    ]),
  );
}

function errorCode(expected) {
  return (error) => error instanceof credential.CredentialError && error.code === expected;
}

function resignCredential(base, mutate, privateKey) {
  const copy = structuredClone(base);
  mutate(copy);
  delete copy.signature;
  copy.signature = {
    alg: 'ed25519',
    key_id: base.signature.key_id,
    purpose: copy.credential_type,
    payload_digest: core.computeCredentialDigest(copy),
    value: '',
  };
  copy.signature.value = credential.signEd25519(privateKey, credential.credentialSigningInput(copy));
  return copy;
}

function resignSnapshot(base, mutate, privateKey) {
  const copy = structuredClone(base);
  mutate(copy);
  delete copy.signature;
  copy.signature = {
    alg: 'ed25519',
    key_id: base.signature.key_id,
    purpose: 'REVOCATION_SNAPSHOT',
    payload_digest: core.computeRevocationSnapshotDigest(copy),
    value: '',
  };
  copy.signature.value = credential.signEd25519(
    privateKey,
    credential.revocationSnapshotSigningInput(copy),
  );
  return copy;
}

function runCli(cwd, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function collectJsonFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectJsonFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(absolute);
  }
  return files;
}

const DOWNSTREAM_REQUIRED_CHECKS = [
  'mcp_handshake',
  'write_gated_by_assert_usable_for',
  'required_metadata_present',
  'readback_via_mcp',
  'readback_after_revocation_via_mcp',
  'idempotent_by_credential_dimension',
  'revocation_snapshot_advanced',
  'revocation_propagates',
  'recall_refuses_after_revocation',
  'cleanup_verified',
];

function loadDownstreamIntegration() {
  const directory = path.join(fixtureRoot, 'claude-mem');
  if (!existsSync(directory)) return null;
  const candidates = readdirSync(directory)
    .filter((name) => /^evidence-.*\.json$/.test(name))
    .sort();
  for (const name of candidates) {
    try {
      const evidence = JSON.parse(readFileSync(path.join(directory, name), 'utf8'));
      const checkMap = Object.fromEntries(
        (evidence.checks ?? []).map((item) => [item.id, item.ok === true]),
      );
      const checksOk = DOWNSTREAM_REQUIRED_CHECKS.every((id) => checkMap[id] === true);
      const ok =
        evidence.ok === true &&
        evidence.credential?.credential_type === 'MACHINE_PASS' &&
        evidence.credential?.verdict === 'PASS' &&
        evidence.write?.first?.written === true &&
        evidence.write?.second?.written === false &&
        evidence.write?.second?.idempotent === true &&
        evidence.recall?.before_revocation?.usable === true &&
        evidence.recall?.after_revocation?.usable === false &&
        evidence.recall?.after_revocation?.reason === 'CREDENTIAL_REVOKED' &&
        evidence.snapshot_after?.sequence >= 2 &&
        evidence.cleanup?.db_remaining === 0 &&
        checksOk;
      if (!ok) continue;
      return {
        ok: true,
        evidence_path: `fixtures/p5/claude-mem/${name}`,
        evidence_platform: evidence.platform ?? null,
        server: evidence.claude_mem?.server ?? null,
        server_version:
          evidence.claude_mem?.server_version ??
          evidence.claude_mem?.server_info?.version ??
          null,
        project: evidence.project?.name ?? evidence.claude_mem?.project ?? null,
        generated_at: evidence.generated_at ?? null,
        observation_ids: {
          experience: evidence.write?.first?.observation_id ?? null,
          revocation: evidence.revocation?.marker?.first?.observation_id ?? null,
        },
        checks: checkMap,
      };
    } catch {
      // Malformed or unrelated evidence does not close the gap.
    }
  }
  return null;
}

async function main() {
  const project = mkdtempSync(path.join(os.tmpdir(), 'assay-p5-dod-'));
  const report = {
    generated_at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    project,
  };
  try {
    writeFileSync(
      path.join(project, 'assay.config.json'),
      `${JSON.stringify(
        {
          spec_version: '0.1.0',
          database: '.assay/assay.db',
          evidence_dir: '.assay/evidence',
          workspace_roots: ['.'],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const pack = makePack();
    const store = new storage.Store(path.join(project, '.assay', 'assay.db'), () => ISSUED_AT);
    const keys = new credential.KeyStore(path.join(project, '.assay', 'keys'), () => ISSUED_AT);
    const key2 = new credential.KeyStore(path.join(project, '.assay', 'keys2'), () => ISSUED_AT);

    const runPass1 = seedRun(store, pack);
    const runPass2 = seedRun(store, pack);
    const runPass3 = seedRun(store, pack);
    const runPass4 = seedRun(store, pack);
    const runPass5 = seedRun(store, pack);
    const runOverride = seedRun(store, pack, { override: true });
    const runSelfReported = seedRun(store, pack, { selfReported: true });
    const runFailed = seedRun(store, pack, { verdict: 'FAILED' });
    const runUnknown = seedRun(store, pack, { verdict: 'UNKNOWN' });
    const runNoFingerprint = seedRun(store, pack, {
      fingerprint: null,
      freshness: 'P0_NOT_EVALUATED',
    });

    const pass1 = credential.issueCredential({
      store,
      keys,
      runId: runPass1,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    const pass2 = credential.issueCredential({
      store,
      keys,
      runId: runPass2,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    const pass3 = credential.issueCredential({
      store,
      keys,
      runId: runPass3,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
    });
    const currentTask = credential.issueCredential({
      store,
      keys,
      runId: runPass4,
      usageScope: 'CURRENT_TASK',
      now: ISSUED_AT,
    });
    const expiring = credential.issueCredential({
      store,
      keys,
      runId: runPass5,
      usageScope: 'EXPERIENCE_SOURCE',
      now: ISSUED_AT,
      expiresInSeconds: 30,
    });
    const human = credential.issueCredential({
      store,
      keys,
      runId: runOverride,
      attestationBy: 'Reviewer',
      now: ISSUED_AT,
    });

    const issuance = {
      machine_pass: pass1.credential_type === 'MACHINE_PASS' && pass1.verdict === 'PASS',
      human_attestation: human.credential_type === 'HUMAN_ATTESTATION' && human.verdict === 'PASS',
      self_reported_refused: (() => {
        try {
          credential.issueCredential({ store, keys, runId: runSelfReported, now: ISSUED_AT });
          return false;
        } catch (error) {
          return errorCode('MACHINE_PASS_REQUIRES_INDEPENDENT_COVERAGE')(error);
        }
      })(),
      failed_refused: (() => {
        try {
          credential.issueCredential({ store, keys, runId: runFailed, now: ISSUED_AT });
          return false;
        } catch (error) {
          return errorCode('MACHINE_PASS_REQUIRES_PASS_VERDICT')(error);
        }
      })(),
      unknown_refused: (() => {
        try {
          credential.issueCredential({ store, keys, runId: runUnknown, now: ISSUED_AT });
          return false;
        } catch (error) {
          return errorCode('MACHINE_PASS_REQUIRES_PASS_VERDICT')(error);
        }
      })(),
      overridden_machine_refused: (() => {
        try {
          credential.issueCredential({ store, keys, runId: runOverride, now: ISSUED_AT });
          return false;
        } catch (error) {
          return errorCode('HUMAN_OVERRIDDEN_CANNOT_ISSUE_MACHINE_PASS')(error);
        }
      })(),
      experience_without_fingerprint_refused: (() => {
        try {
          credential.issueCredential({
            store,
            keys,
            runId: runNoFingerprint,
            usageScope: 'EXPERIENCE_SOURCE',
            now: ISSUED_AT,
          });
          return false;
        } catch (error) {
          return errorCode('EXPERIENCE_SOURCE_REQUIRES_FRESH_EVIDENCE')(error);
        }
      })(),
      human_experience_scope_refused: (() => {
        try {
          credential.issueCredential({
            store,
            keys,
            runId: runOverride,
            attestationBy: 'Reviewer',
            usageScope: 'EXPERIENCE_SOURCE',
            now: ISSUED_AT,
          });
          return false;
        } catch (error) {
          return errorCode('HUMAN_ATTESTATION_SCOPE_INVALID')(error);
        }
      })(),
    };
    report.issuance = issuance;

    const snapshot1 = credential.createRevocationSnapshot({ store, keys, now: ISSUED_AT });
    const snapshotFuture = credential.createRevocationSnapshot({
      store,
      keys,
      now: timeAt(ISSUED_AT, 10 * ONE_MINUTE),
    });
    key2.generate({ key_id: 'local-02' });
    const snapshotUntrusted = credential.createRevocationSnapshot({
      store,
      keys: key2,
      now: timeAt(ISSUED_AT, 2 * ONE_MINUTE),
    });
    const snapshotOtherRegistry = credential.createRevocationSnapshot({
      store,
      keys,
      now: timeAt(ISSUED_AT, 2 * ONE_MINUTE),
      registryId: 'other-registry',
    });

    const privateKey = keys.loadPrivate(keys.getActive().key_id);
    const trustedKeys = keys.publicKeys();
    const trustedKey2Only = key2.publicKeys();

    const baseOptions = () => ({
      dimension: CRITERION_ID,
      target_context: contextFor(pass1),
      revocation_snapshot: snapshot1,
      trusted_keys: trustedKeys,
      now: timeAt(ISSUED_AT, ONE_MINUTE),
    });

    const cases = [];
    function addCase(id, expected, credentialDocument, options, optionsOverride = {}) {
      cases.push({
        id,
        expected,
        credential: credentialDocument,
        options: { ...(options ?? baseOptions()), ...optionsOverride },
        naive_accepts: credentialDocument.verdict === 'PASS',
      });
    }

    addCase('control-usable', 'USABLE', pass1, baseOptions());
    addCase('unverified-dimension', 'DIMENSION_UNVERIFIED', pass1, baseOptions(), {
      dimension: 'perf',
    });
    addCase('excluded-dimension', 'DIMENSION_EXCLUDED', pass1, baseOptions(), {
      dimension: 'scope-exclude',
    });
    addCase('unlisted-dimension', 'DIMENSION_NOT_VERIFIED', pass1, baseOptions(), {
      dimension: 'shipping-core',
    });
    addCase('context-workspace-mismatch', 'CONTEXT_MISMATCH', pass1, baseOptions(), {
      target_context: { ...contextFor(pass1), 'workspace-fingerprint': 'whf-1:other' },
    });
    addCase('context-test-profile-mismatch', 'CONTEXT_MISMATCH', pass1, baseOptions(), {
      target_context: { ...contextFor(pass1), 'test-profile': `sha256:${'9'.repeat(64)}` },
    });
    addCase('context-dimension-missing', 'CONTEXT_DIMENSION_MISSING', pass1, baseOptions(), {
      target_context: { 'workspace-fingerprint': WORKSPACE_FINGERPRINT },
    });
    addCase('expired', 'CREDENTIAL_EXPIRED', expiring, baseOptions());
    addCase('snapshot-stale', 'REVOCATION_SNAPSHOT_STALE', pass1, baseOptions(), {
      now: timeAt(ISSUED_AT, 10 * ONE_MINUTE),
    });
    const gapSnapshot = resignSnapshot(
      snapshot1,
      (copy) => {
        copy.sequence = snapshot1.sequence + 2;
        copy.snapshot_id = 'snap_dod_gap';
        copy.previous_snapshot_id = snapshot1.snapshot_id;
        copy.previous_snapshot_digest = core.computeRevocationSnapshotDigest(snapshot1);
        copy.issued_at = timeAt(ISSUED_AT, ONE_MINUTE);
        copy.next_update_before = timeAt(ISSUED_AT, ONE_MINUTE + 300_000);
      },
      privateKey,
    );
    addCase('snapshot-gap', 'REVOCATION_SNAPSHOT_GAP', pass1, baseOptions(), {
      revocation_snapshot: gapSnapshot,
      previous_snapshot: snapshot1,
    });
    const tamperedSignature = structuredClone(snapshot1);
    tamperedSignature.signature.value = Buffer.from('tampered').toString('base64url');
    addCase('snapshot-signature-tampered', 'REVOCATION_SNAPSHOT_SIGNATURE_INVALID', pass1, baseOptions(), {
      revocation_snapshot: tamperedSignature,
    });
    const wrongDigest = structuredClone(snapshot1);
    wrongDigest.signature.payload_digest = `sha256:${'8'.repeat(64)}`;
    addCase('snapshot-digest-mismatch', 'REVOCATION_SNAPSHOT_DIGEST_MISMATCH', pass1, baseOptions(), {
      revocation_snapshot: wrongDigest,
    });
    const longInterval = resignSnapshot(
      snapshot1,
      (copy) => {
        copy.next_update_before = timeAt(ISSUED_AT, 301_000);
      },
      privateKey,
    );
    addCase('snapshot-interval-too-long', 'REVOCATION_SNAPSHOT_INVALID', pass1, baseOptions(), {
      revocation_snapshot: longInterval,
    });
    addCase('snapshot-untrusted-key', 'REVOCATION_SNAPSHOT_KEY_UNTRUSTED', pass1, baseOptions(), {
      revocation_snapshot: snapshotUntrusted,
      now: timeAt(ISSUED_AT, 3 * ONE_MINUTE),
    });
    addCase('snapshot-wrong-registry', 'REVOCATION_SNAPSHOT_REGISTRY_MISMATCH', pass1, baseOptions(), {
      revocation_snapshot: snapshotOtherRegistry,
      now: timeAt(ISSUED_AT, 3 * ONE_MINUTE),
    });
    addCase('snapshot-not-yet-valid', 'REVOCATION_SNAPSHOT_NOT_YET_VALID', pass1, baseOptions(), {
      revocation_snapshot: snapshotFuture,
    });
    addCase('snapshot-rollback', 'REVOCATION_SNAPSHOT_ROLLBACK', pass1, baseOptions(), {
      previous_snapshot: snapshotFuture,
    });
    addCase('usage-scope-current-task', 'USAGE_SCOPE_NOT_EXPERIENCE_SOURCE', currentTask, baseOptions());
    addCase('human-attestation', 'NOT_MACHINE_PASS', human, baseOptions());
    addCase('missing-snapshot', 'MISSING_INPUT', pass1, baseOptions(), {
      revocation_snapshot: null,
    });
    addCase('missing-trust-material', 'TRUST_MATERIAL_MISSING', pass1, baseOptions(), {
      trusted_keys: undefined,
    });
    const tamperedCredential = structuredClone(pass3);
    tamperedCredential.coverage.verified[0].check = 'other-check';
    addCase('tampered-credential', 'CREDENTIAL_INVALID', tamperedCredential, baseOptions());
    const purposeSwapped = structuredClone(pass3);
    purposeSwapped.signature.purpose = 'HUMAN_ATTESTATION';
    addCase('signature-purpose-swapped', 'CREDENTIAL_INVALID', purposeSwapped, baseOptions());
    addCase('untrusted-credential-key', 'CREDENTIAL_INVALID', pass3, baseOptions(), {
      trusted_keys: trustedKey2Only,
    });

    const preRevocationResults = cases.map((item) => {
      const decision = credential.assertUsableFor(item.credential, item.options);
      return {
        id: item.id,
        expected: item.expected,
        naive_accepts: item.naive_accepts,
        usable: decision.usable,
        reason: decision.reason,
        reasons: decision.reasons,
      };
    });

    store.addDerivedArtifact({
      credential_id: pass1.credential_id,
      kind: 'skill',
      ref: 'skill://discount-core',
    });
    store.addDerivedArtifact({
      credential_id: pass1.credential_id,
      kind: 'memory',
      ref: 'memory://discount-core-fact',
    });
    const revoked = credential.revokeCredential({
      store,
      keys,
      credentialId: pass1.credential_id,
      reason: 'validator defect',
      by: 'QA',
      now: timeAt(ISSUED_AT, 2 * ONE_MINUTE),
    });
    const superseded = credential.revokeCredential({
      store,
      keys,
      credentialId: pass2.credential_id,
      reason: 'pack revision changed semantics',
      by: 'QA',
      status: 'superseded',
      now: timeAt(ISSUED_AT, 2 * ONE_MINUTE),
    });
    const latestSnapshot = superseded.snapshot;
    assert.ok(latestSnapshot);
    addCase('revoked', 'CREDENTIAL_REVOKED', pass1, baseOptions(), {
      revocation_snapshot: latestSnapshot,
      now: timeAt(ISSUED_AT, 3 * ONE_MINUTE),
    });
    addCase('superseded', 'CREDENTIAL_SUPERSEDED', pass2, baseOptions(), {
      revocation_snapshot: latestSnapshot,
      now: timeAt(ISSUED_AT, 3 * ONE_MINUTE),
    });

    const postRevocationResults = cases
      .filter((item) => item.id === 'revoked' || item.id === 'superseded')
      .map((item) => {
        const decision = credential.assertUsableFor(item.credential, item.options);
        return {
          id: item.id,
          expected: item.expected,
          naive_accepts: item.naive_accepts,
          usable: decision.usable,
          reason: decision.reason,
          reasons: decision.reasons,
          derived_artifacts: decision.derived_artifacts,
        };
      });

    const allResults = [...preRevocationResults, ...postRevocationResults];
    const control = allResults.find((item) => item.id === 'control-usable');
    const rejectResults = allResults.filter((item) => item.id !== 'control-usable');
    const mismatches = rejectResults.filter(
      (item) => item.usable || item.reason !== item.expected,
    );
    const wrongReuseNaive = rejectResults.filter((item) => item.naive_accepts).length;
    const wrongReuseContract = rejectResults.filter((item) => item.usable).length;
    report.counterexamples = {
      total: rejectResults.length,
      blocked: rejectResults.length - mismatches.length,
      mismatches,
      wrong_reuse_naive: wrongReuseNaive,
      wrong_reuse_contract: wrongReuseContract,
      control_usable: control?.usable === true,
      results: allResults,
    };

    const tamperTargets = [];
    function tamperRejected(document) {
      const result = credential.verifyCredential(document, {
        trustedKeys,
        now: timeAt(ISSUED_AT, ONE_MINUTE),
        snapshot: snapshot1,
      });
      return (
        !result.schema_valid ||
        !result.digest_valid ||
        !result.purpose_valid ||
        !result.signature_valid ||
        !result.usable
      );
    }
    function collectLeafPaths(root) {
      const paths = [];
      function walk(node, trail) {
        if (Array.isArray(node)) {
          if (node.length === 0) {
            paths.push({ path: trail, kind: 'empty-array' });
            return;
          }
          node.forEach((item, index) => walk(item, [...trail, index]));
          return;
        }
        if (node && typeof node === 'object') {
          for (const key of Object.keys(node)) walk(node[key], [...trail, key]);
          return;
        }
        paths.push({ path: trail, kind: typeof node });
      }
      walk(root, []);
      return paths;
    }
    function applyLeafMutation(root, descriptor) {
      let cursor = root;
      for (let index = 0; index < descriptor.path.length - 1; index += 1) {
        cursor = cursor[descriptor.path[index]];
      }
      const key = descriptor.path.at(-1);
      if (descriptor.kind === 'empty-array') {
        cursor[key].push('tampered');
        return;
      }
      const value = cursor[key];
      if (typeof value === 'string') cursor[key] = `${value}_tampered`;
      else if (typeof value === 'number') cursor[key] = value + 1;
      else if (typeof value === 'boolean') cursor[key] = !value;
      else cursor[key] = 'tampered';
    }
    for (const descriptor of collectLeafPaths(pass3)) {
      const copy = structuredClone(pass3);
      applyLeafMutation(copy, descriptor);
      tamperTargets.push({
        id: descriptor.path.join('.') || '<root>',
        rejected: tamperRejected(copy),
      });
    }
    const attestationInjected = structuredClone(pass3);
    attestationInjected.attestation = {
      by: 'Reviewer',
      reason: 'injected',
      attested_at: ISSUED_AT,
      original_verdict: 'PASS',
    };
    tamperTargets.push({ id: 'attestation-injected', rejected: tamperRejected(attestationInjected) });
    const duplicateVerified = structuredClone(pass3);
    duplicateVerified.coverage.verified.push({ ...duplicateVerified.coverage.verified[0] });
    tamperTargets.push({ id: 'verified-duplicate', rejected: tamperRejected(duplicateVerified) });
    report.tamper = {
      cases: tamperTargets.length,
      rejected: tamperTargets.filter((item) => item.rejected).length,
      details: tamperTargets,
    };

    const chainOk = credential.verifyRevocationSnapshot(snapshotFuture, {
      trustedKeys,
      now: timeAt(ISSUED_AT, 12 * ONE_MINUTE),
      previousSnapshot: snapshot1,
    });
    const revokedEntry = latestSnapshot.entries.find(
      (entry) => entry.credential_id === pass1.credential_id,
    );
    const splitOk =
      pass1.signature.purpose === 'MACHINE_PASS' &&
      human.signature.purpose === 'HUMAN_ATTESTATION' &&
      (() => {
        try {
          schemas.validateCredentialDocument({
            ...structuredClone(pass1),
            attestation: {
              by: 'Reviewer',
              reason: 'manual',
              attested_at: ISSUED_AT,
              original_verdict: 'PASS',
            },
          });
          return false;
        } catch {
          return true;
        }
      })() &&
      (() => {
        try {
          schemas.validateCredentialDocument({
            ...structuredClone(human),
            usage_scope: 'EXPERIENCE_SOURCE',
          });
          return false;
        } catch {
          return true;
        }
      })();
    report.revocation = {
      revoked_status: revoked.credential.status,
      superseded_status: superseded.credential.status,
      snapshot_sequence: latestSnapshot.sequence,
      snapshot_interval_seconds:
        (Date.parse(latestSnapshot.next_update_before) - Date.parse(latestSnapshot.issued_at)) / 1000,
      derived_traceable: revokedEntry?.derived_artifacts.length === 2,
      derived_artifacts: revokedEntry?.derived_artifacts ?? [],
      chain_ok: chainOk.valid,
      chain_reasons: chainOk.reasons,
      registry_unavailable_long_term_memory: 'unusable',
    };
    report.human_attestation = {
      type_separated: human.credential_type === 'HUMAN_ATTESTATION',
      signature_purpose_separated: splitOk,
      schema_separated: splitOk,
      consumer_rejects: postRevocationResults
        .concat(preRevocationResults)
        .some((item) => item.id === 'human-attestation' && item.reason === 'NOT_MACHINE_PASS'),
    };

    const contractPath = path.join(fixtureRoot, 'consumption-contract.claude-mem.json');
    const contract = schemas.validateConsumptionContractDocument(
      JSON.parse(readFileSync(contractPath, 'utf8')),
    );
    let contractRejectsReferenceOnly = false;
    try {
      schemas.validateConsumptionContractDocument({ ...contract, on_unverified: 'reference_only' });
    } catch {
      contractRejectsReferenceOnly = true;
    }
    report.contract = {
      valid: true,
      downstream_id: contract.downstream_id,
      long_term_memory: contract.long_term_memory,
      rejects_reference_only: contractRejectsReferenceOnly,
    };

    store.close();

    const cliRuns = [];
    const cliIssue = runCli(project, [
      'credential',
      'issue',
      '--run',
      runPass5,
      '--usage-scope',
      'EXPERIENCE_SOURCE',
      '--now',
      CLI_ISSUED,
      '--out',
      'cli-credential.json',
    ]);
    cliRuns.push(cliIssue);
    assert.equal(cliIssue.status, 0, `CLI issue failed: ${cliIssue.stderr}`);
    const cliCredential = JSON.parse(readFileSync(path.join(project, 'cli-credential.json'), 'utf8'));
    const cliId = cliCredential.credential_id;

    const cliDerivedSkill = runCli(project, [
      'credential',
      'derived',
      'add',
      cliId,
      '--kind',
      'skill',
      '--ref',
      'skill://cli-discount',
    ]);
    const cliDerivedMemory = runCli(project, [
      'credential',
      'derived',
      'add',
      cliId,
      '--kind',
      'memory',
      '--ref',
      'memory://cli-fact',
    ]);
    cliRuns.push(cliDerivedSkill, cliDerivedMemory);
    assert.equal(cliDerivedSkill.status, 0, cliDerivedSkill.stderr);
    assert.equal(cliDerivedMemory.status, 0, cliDerivedMemory.stderr);

    const cliSnapshotDir = path.join(project, 'cli-revocations');
    const cliSnapshot = runCli(project, [
      'credential',
      'snapshot',
      '--now',
      CLI_ISSUED,
      '--out',
      cliSnapshotDir,
    ]);
    cliRuns.push(cliSnapshot);
    assert.equal(cliSnapshot.status, 0, cliSnapshot.stderr);

    const cliContext = JSON.stringify(contextFor(cliCredential));
    const cliVerifyBefore = runCli(project, [
      'credential',
      'verify',
      path.join(project, 'cli-credential.json'),
      '--keys',
      path.join(project, '.assay', 'keys'),
      '--snapshot',
      path.join(cliSnapshotDir, 'latest.json'),
      '--now',
      timeAt(CLI_ISSUED, ONE_MINUTE),
    ]);
    const cliAssertBefore = runCli(project, [
      'credential',
      'assert',
      path.join(project, 'cli-credential.json'),
      '--dimension',
      CRITERION_ID,
      '--context',
      cliContext,
      '--keys',
      path.join(project, '.assay', 'keys'),
      '--snapshot',
      path.join(cliSnapshotDir, 'latest.json'),
      '--now',
      timeAt(CLI_ISSUED, ONE_MINUTE),
    ]);
    cliRuns.push(cliVerifyBefore, cliAssertBefore);
    assert.equal(cliVerifyBefore.status, 0, `${cliVerifyBefore.stdout}\n${cliVerifyBefore.stderr}`);
    assert.equal(cliAssertBefore.status, 0, `${cliAssertBefore.stdout}\n${cliAssertBefore.stderr}`);

    const cliRevokeAt = timeAt(CLI_ISSUED, 2 * ONE_MINUTE);
    const cliRevoke = runCli(project, [
      'credential',
      'revoke',
      cliId,
      '--reason',
      'validator defect',
      '--by',
      'QA',
      '--now',
      cliRevokeAt,
      '--snapshot-out',
      cliSnapshotDir,
    ]);
    cliRuns.push(cliRevoke);
    assert.equal(cliRevoke.status, 0, cliRevoke.stderr);
    const cliSnapshot1Doc = JSON.parse(readFileSync(path.join(cliSnapshotDir, 'latest.json'), 'utf8'));

    const cliVerifyAfter = runCli(project, [
      'credential',
      'verify',
      path.join(project, 'cli-credential.json'),
      '--keys',
      path.join(project, '.assay', 'keys'),
      '--snapshot',
      path.join(cliSnapshotDir, 'latest.json'),
      '--now',
      timeAt(CLI_ISSUED, 3 * ONE_MINUTE),
    ]);
    const cliAssertAfter = runCli(project, [
      'credential',
      'assert',
      path.join(project, 'cli-credential.json'),
      '--dimension',
      CRITERION_ID,
      '--context',
      cliContext,
      '--keys',
      path.join(project, '.assay', 'keys'),
      '--snapshot',
      path.join(cliSnapshotDir, 'latest.json'),
      '--now',
      timeAt(CLI_ISSUED, 3 * ONE_MINUTE),
    ]);
    const cliAssertNoSnapshot = runCli(project, [
      'credential',
      'assert',
      path.join(project, 'cli-credential.json'),
      '--dimension',
      CRITERION_ID,
      '--context',
      cliContext,
      '--keys',
      path.join(project, '.assay', 'keys'),
      '--now',
      timeAt(CLI_ISSUED, 3 * ONE_MINUTE),
    ]);
    cliRuns.push(cliVerifyAfter, cliAssertAfter, cliAssertNoSnapshot);
    assert.equal(cliVerifyAfter.status, 2, cliVerifyAfter.stdout);
    assert.match(cliVerifyAfter.stdout, /CREDENTIAL_REVOKED/);
    assert.equal(cliAssertAfter.status, 2, cliAssertAfter.stdout);
    assert.match(cliAssertAfter.stdout, /CREDENTIAL_REVOKED/);
    assert.equal(cliAssertNoSnapshot.status, 2, cliAssertNoSnapshot.stdout);
    assert.match(cliAssertNoSnapshot.stdout, /MISSING_INPUT/);
    report.revocation.registry_unavailable_long_term_memory =
      cliAssertNoSnapshot.status === 2 && cliAssertNoSnapshot.stdout.includes('MISSING_INPUT')
        ? 'unusable'
        : 'unexpected';

    const cliSnapshot2 = runCli(project, [
      'credential',
      'snapshot',
      '--now',
      timeAt(CLI_ISSUED, 3 * ONE_MINUTE),
      '--out',
      cliSnapshotDir,
    ]);
    cliRuns.push(cliSnapshot2);
    assert.equal(cliSnapshot2.status, 0, cliSnapshot2.stderr);
    const cliSnapshot2Doc = JSON.parse(readFileSync(path.join(cliSnapshotDir, 'latest.json'), 'utf8'));
    const cliChain = credential.verifyRevocationSnapshot(cliSnapshot2Doc, {
      trustedKeys,
      now: timeAt(CLI_ISSUED, 4 * ONE_MINUTE),
      previousSnapshot: cliSnapshot1Doc,
    });
    const cliContract = runCli(repo, [
      'credential',
      'contract',
      'validate',
      contractPath,
    ]);
    cliRuns.push(cliContract);
    assert.equal(cliContract.status, 0, cliContract.stderr);
    report.cli = {
      issue_ok: cliIssue.status === 0,
      verify_before: cliVerifyBefore.status,
      assert_before: cliAssertBefore.status,
      revoke_ok: cliRevoke.status === 0,
      verify_after: cliVerifyAfter.status,
      assert_after: cliAssertAfter.status,
      assert_without_snapshot: cliAssertNoSnapshot.status,
      snapshot_interval_seconds:
        (Date.parse(cliSnapshot1Doc.next_update_before) - Date.parse(cliSnapshot1Doc.issued_at)) / 1000,
      derived_traceable:
        (cliSnapshot1Doc.entries.find((entry) => entry.credential_id === cliId)?.derived_artifacts ?? [])
          .length === 2,
      snapshot_chain_ok: cliChain.valid,
      contract_validate: cliContract.status === 0,
    };

    const reopened = new storage.Store(path.join(project, '.assay', 'assay.db'), () => ISSUED_AT);
    const auditText = reopened.listAudit().map((entry) => entry.detail).join('\n');
    const records = reopened.listCredentialRecords();
    reopened.close();
    const credentialFiles = collectJsonFiles(path.join(project, '.assay', 'credentials'));
    const cliCredentialFile = path.join(project, 'cli-credential.json');
    const snapshotFiles = collectJsonFiles(cliSnapshotDir);
    const privateKeyText = readFileSync(keys.privateKeyPath(keys.getActive().key_id), 'utf8');
    assert.match(privateKeyText, /BEGIN PRIVATE KEY|private_key_pem/);
    const privateBody = (() => {
      try {
        const parsed = JSON.parse(privateKeyText);
        const pem = parsed.private_key_pem ?? '';
        return pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').slice(0, 48);
      } catch {
        return '';
      }
    })();
    const scanned = [
      ...credentialFiles.map((file) => readFileSync(file, 'utf8')),
      readFileSync(cliCredentialFile, 'utf8'),
      ...snapshotFiles.map((file) => readFileSync(file, 'utf8')),
      ...records.map((record) => JSON.stringify(record.credential)),
      auditText,
      cliRuns.map((run) => `${run.stdout}\n${run.stderr}`).join('\n'),
    ];
    const leaked =
      scanned.some((text) => /BEGIN PRIVATE KEY/.test(text)) ||
      (privateBody.length >= 32 && scanned.some((text) => text.includes(privateBody)));
    const repoPrivateKeyScan = spawnSync(
      'git',
      ['grep', '-l', '-----BEGIN [A-Z ]*PRIVATE KEY-----', '--', '.'],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    );
    const repoMatches = (repoPrivateKeyScan.stdout ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const gitignore = readFileSync(path.join(repo, '.gitignore'), 'utf8');
    report.private_key_scan = {
      artifacts_scanned: scanned.length,
      private_key_file_contains_key_material: true,
      leaked,
      repo_matches: repoMatches,
      gitignore_covers_assay: /(^|\n)\.assay\//.test(gitignore),
      clean: !leaked && repoMatches.length === 0 && /(^|\n)\.assay\//.test(gitignore),
    };

    const usageDoc = readFileSync(path.join(repo, 'doc/P5_凭证使用说明.md'), 'utf8');
    report.docs_honesty = {
      signature_not_authority: usageDoc.includes('签名 ≠ 权威背书'),
      offline_not_live_revocation: usageDoc.includes('离线校验 ≠ 实时撤销可知'),
      ok:
        usageDoc.includes('签名 ≠ 权威背书') &&
        usageDoc.includes('离线校验 ≠ 实时撤销可知'),
    };

    const localDodOk =
      issuance.machine_pass &&
      issuance.human_attestation &&
      issuance.self_reported_refused &&
      issuance.failed_refused &&
      issuance.unknown_refused &&
      issuance.overridden_machine_refused &&
      issuance.experience_without_fingerprint_refused &&
      issuance.human_experience_scope_refused &&
      report.counterexamples.control_usable &&
      report.counterexamples.total >= 20 &&
      report.counterexamples.blocked === report.counterexamples.total &&
      report.counterexamples.wrong_reuse_naive > 0 &&
      report.counterexamples.wrong_reuse_contract === 0 &&
      report.tamper.rejected === report.tamper.cases &&
      report.revocation.revoked_status === 'revoked' &&
      report.revocation.superseded_status === 'superseded' &&
      report.revocation.snapshot_interval_seconds <= 300 &&
      report.revocation.derived_traceable &&
      report.revocation.chain_ok &&
      report.human_attestation.type_separated &&
      report.human_attestation.signature_purpose_separated &&
      report.human_attestation.consumer_rejects &&
      report.contract.valid &&
      report.contract.rejects_reference_only &&
      report.cli.verify_before === 0 &&
      report.cli.assert_before === 0 &&
      report.cli.verify_after === 2 &&
      report.cli.assert_after === 2 &&
      report.cli.assert_without_snapshot === 2 &&
      report.cli.snapshot_interval_seconds <= 300 &&
      report.cli.derived_traceable &&
      report.cli.snapshot_chain_ok &&
      report.cli.contract_validate &&
      report.private_key_scan.clean &&
      report.docs_honesty.ok;

    const downstreamIntegration = loadDownstreamIntegration();
    const externalGaps = downstreamIntegration
      ? []
      : [
          '真实 Claude-Mem / Zep Agent Skills 生产接入未执行：本轮完成机器可读消费契约与本地参考消费者验证，未取得下游书面接入确认',
        ];
    report.downstream_integration = downstreamIntegration ?? {
      ok: false,
      evidence_path: null,
      reason: 'no valid fixtures/p5/claude-mem/evidence-*.json',
    };
    report.summary = {
      credential_verification_ok: report.tamper.rejected === report.tamper.cases,
      coverage_semantics_ok:
        report.counterexamples.total >= 20 &&
        report.counterexamples.blocked === report.counterexamples.total,
      revocation_loop_ok:
        report.revocation.revoked_status === 'revoked' &&
        report.revocation.snapshot_interval_seconds <= 300 &&
        report.revocation.derived_traceable &&
        report.revocation.registry_unavailable_long_term_memory === 'unusable',
      wrong_reuse_before: report.counterexamples.wrong_reuse_naive,
      wrong_reuse_after: report.counterexamples.wrong_reuse_contract,
      wrong_reuse_ok:
        report.counterexamples.wrong_reuse_naive > 0 &&
        report.counterexamples.wrong_reuse_contract === 0,
      human_attestation_separated:
        report.human_attestation.type_separated &&
        report.human_attestation.signature_purpose_separated &&
        report.human_attestation.consumer_rejects,
      private_key_scan_ok: report.private_key_scan.clean,
      docs_honesty_ok: report.docs_honesty.ok,
      downstream_integration_ok: Boolean(downstreamIntegration),
      downstream_integration: downstreamIntegration
        ? {
            evidence_path: downstreamIntegration.evidence_path,
            evidence_platform: downstreamIntegration.evidence_platform,
            server: downstreamIntegration.server,
            server_version: downstreamIntegration.server_version,
            project: downstreamIntegration.project,
          }
        : null,
      local_dod_ok: localDodOk,
      external_verification_gaps: externalGaps,
      stage_exit_ready: localDodOk && externalGaps.length === 0,
      blocking_gaps: localDodOk ? externalGaps : [...externalGaps, 'local DoD has failing checks'],
    };

    mkdirSync(fixtureRoot, { recursive: true });
    const outFile = path.join(fixtureRoot, 'dod-report.json');
    writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`P5 DoD report: ${outFile}\n`);
    process.stdout.write(
      `${JSON.stringify({
        local_dod_ok: report.summary.local_dod_ok,
        stage_exit_ready: report.summary.stage_exit_ready,
        counterexamples: `${report.counterexamples.blocked}/${report.counterexamples.total}`,
        wrong_reuse: `${report.counterexamples.wrong_reuse_naive} -> ${report.counterexamples.wrong_reuse_contract}`,
        tamper: `${report.tamper.rejected}/${report.tamper.cases}`,
        revocation_snapshot_seconds: report.revocation.snapshot_interval_seconds,
        private_key_scan: report.private_key_scan.clean ? 'clean' : 'LEAK',
        docs_honesty: report.docs_honesty.ok,
        downstream_integration: downstreamIntegration ? 'ok' : 'missing',
        external_gaps: externalGaps.length,
      })}\n`,
    );
    if (!localDodOk) process.exitCode = 1;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

await main();