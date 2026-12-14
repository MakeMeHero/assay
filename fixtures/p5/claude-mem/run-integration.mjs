#!/usr/bin/env node
/**
 * P5 real downstream integration: Assay -> Claude-Mem.
 *
 * The run:
 *   1. seeds a frozen Pack and a PASS run with independent evidence;
 *   2. issues an EXPERIENCE_SOURCE MACHINE_PASS credential and a fresh
 *      signed revocation snapshot;
 *   3. rejects four invalid write attempts before any memory exists;
 *   4. writes the verified experience through the real Claude-Mem MCP
 *      `save_memory` tool, reads it back through `dumb_search` /
 *      `get_observations`, and proves idempotency by credential + dimension;
 *   5. revokes the credential, advances the snapshot, appends a revocation
 *      tombstone, and proves the recall gate no longer returns experience;
 *   6. deletes only this dedicated project's records and verifies they are gone.
 *
 * Requires a running local Claude-Mem installation. This is an opt-in
 * integration check, not part of `verify:platform`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ClaudeMemMcpClient,
  McpError,
  claudeMemPaths,
  discoverMcpServer,
  displayPath,
} from './mcp-client.mjs';
import {
  ClaudeMemObservationStore,
  EXPERIENCE_KIND,
  REVOCATION_KIND,
  memoryKeyFor,
  readRecordsThroughMcp,
  recallVerifiedExperience,
  rememberRevocationMarker,
  rememberVerifiedExperience,
  targetContextFor,
} from './consumer.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const keep = process.argv.includes('--keep');

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const storage = await load('packages/storage/dist/index.js');
const credential = await load('packages/credential/dist/index.js');

const ISSUER = 'p5-claude-mem-integration';
const TASK_ID = 'p5-claude-mem-integration-task';
const PACK_ID = 'p5-claude-mem-integration-pack';
const CRITERION_ID = 'claude-mem-discount-core';
const CHECK_ID = 'claude-mem-acceptance-check';
const WORKSPACE_FINGERPRINT = 'whf-1:0123456789abcdef';
const SCOPE_DIGEST = `sha256:${'1'.repeat(64)}`;
const EVIDENCE_DIGEST = `sha256:${'2'.repeat(64)}`;
const PROJECT = 'assay-p5-integration';

const startedAt = new Date().toISOString();
const now = startedAt;
const recallBeforeNow = new Date(Date.parse(now) + 1000).toISOString();
const revokedAt = new Date(Date.parse(now) + 2000).toISOString();
const recallAfterNow = new Date(Date.parse(now) + 3000).toISOString();

function makePack(approvedAt) {
  const pack = {
    spec_version: '0.2.0',
    pack_id: PACK_ID,
    revision: 1,
    task_id: TASK_ID,
    task_goal: 'Real Claude-Mem downstream integration fixture',
    contract_id: `${PACK_ID}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**'], exclude: ['vendor/**'] },
    fingerprint: { include: ['src/**'], exclude: [] },
    unverifiable: [
      {
        id: 'performance-impact',
        description: 'performance impact not evaluated',
        reason: 'no benchmark host',
      },
    ],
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
  pack.digest = core.computePackDigest(pack);
  pack.status = 'frozen';
  pack.approved_by = ISSUER;
  pack.approved_at = approvedAt;
  return pack;
}

function seedPassRun(store, pack, observedAt) {
  store.ensureTaskForPack(pack, [process.cwd()], ISSUER);
  store.ensureContractForPack(pack);
  store.registerPack(pack, ISSUER);
  const runId = store.createRun(pack, 'audit');
  const evidenceId = `ev_${runId}_integration`;
  store.insertEvidence({
    spec_version: '0.2.0',
    evidence_id: evidenceId,
    run_id: runId,
    task_id: TASK_ID,
    pack_id: PACK_ID,
    pack_revision: 1,
    provider: 'test',
    provider_version: '0.1.0',
    observer: 'p5-claude-mem-integration',
    subject: 'report.json',
    observed_at: observedAt,
    collection_method: 'test-run',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: WORKSPACE_FINGERPRINT,
    payload_ref: `${runId}/evidence.json`,
    payload_digest: EVIDENCE_DIGEST,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  });
  store.insertResult({
    run_id: runId,
    check_id: CHECK_ID,
    result: 'PASS',
    execution_status: 'COMPLETED',
    reason: 'integration fixture PASS',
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
      evidence_ids: [evidenceId],
      providers: ['test'],
      observed_at_start: observedAt,
      observed_at_end: observedAt,
      includes_self_reported: false,
      workspace_fingerprint: WORKSPACE_FINGERPRINT,
      fingerprint_version: 'whf-1',
      fingerprint_scope_digest: SCOPE_DIGEST,
      fingerprint_coverage_gaps: [],
      freshness: 'FRESH',
    },
    created_at: observedAt,
  });
  return runId;
}

function sanitize(text, projectDir) {
  let value = String(text);
  if (projectDir) value = value.split(projectDir).join('<temp-project>');
  value = value.split(os.homedir()).join('~');
  return value;
}

function check(list, id, ok, detail = null) {
  list.push({ id, ok: Boolean(ok), detail });
  return Boolean(ok);
}

async function main() {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'assay-p5-claude-mem-'));
  const evidencePath = path.join(here, `evidence-${process.platform}.json`);
  const checks = [];
  const observationIds = [];
  const report = {
    integration_version: '1.0.0',
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    assay: {
      issuer: ISSUER,
      credential_version: core.CREDENTIAL_VERSION,
      task_id: TASK_ID,
      pack_id: PACK_ID,
    },
    claude_mem: {},
    project: { name: PROJECT },
    dimension: CRITERION_ID,
    checks,
  };
  let mcp = null;
  let memory = null;
  let assayStore = null;

  try {
    const server = discoverMcpServer();
    const paths = claudeMemPaths();
    report.claude_mem = {
      server: 'claude-mem',
      server_source: server.source,
      server_version: server.version,
      mcp_server: displayPath(server.path, paths.home),
      db: displayPath(paths.dbPath, paths.home),
      project: PROJECT,
    };
    mcp = new ClaudeMemMcpClient({ server });
    await mcp.start();
    report.claude_mem.server_info = mcp.serverInfo;
    report.claude_mem.protocol_version = mcp.protocolVersion;
    check(checks, 'mcp_handshake', mcp.serverInfo?.name === 'claude-mem', mcp.serverInfo);
    if (mcp.serverInfo?.name !== 'claude-mem') {
      throw new Error(`Unexpected MCP server: ${JSON.stringify(mcp.serverInfo)}`);
    }

    const pack = makePack(now);
    const store = new storage.Store(path.join(projectDir, '.assay', 'assay.db'), () => now);
    assayStore = store;
    const keys = new credential.KeyStore(path.join(projectDir, '.assay', 'keys'), () => now);
    const runId = seedPassRun(store, pack, now);
    const cred = credential.issueCredential({
      store,
      keys,
      runId,
      usageScope: 'EXPERIENCE_SOURCE',
      expiresInSeconds: 3600,
      now,
      issuer: ISSUER,
    });
    const snapshot1 = credential.createRevocationSnapshot({
      store,
      keys,
      now,
      intervalSeconds: 300,
      issuer: ISSUER,
    });
    const trustedKeys = keys.publicKeys();
    const dimension = CRITERION_ID;
    const targetContext = targetContextFor(cred);
    const memoryKey = memoryKeyFor(cred.credential_id, dimension);

    report.credential = cred;
    report.snapshot_before = snapshot1;
    report.target_context = targetContext;
    report.memory_key = memoryKey;
    report.trusted_key_ids = [...trustedKeys.keys()];

    check(
      checks,
      'machine_pass_issued',
      cred.credential_type === 'MACHINE_PASS' && cred.verdict === 'PASS',
      { credential_type: cred.credential_type, verdict: cred.verdict },
    );
    check(
      checks,
      'dimension_verified',
      cred.coverage.verified.some(
        (item) => item.criterion === dimension || item.check === dimension,
      ),
      cred.coverage.verified,
    );
    check(
      checks,
      'coverage_boundaries_present',
      cred.coverage.unverified.length > 0 && cred.coverage.excluded.length > 0,
      {
        verified: cred.coverage.verified.length,
        self_reported: cred.coverage.self_reported.length,
        unverified: cred.coverage.unverified,
        excluded: cred.coverage.excluded,
      },
    );
    check(
      checks,
      'snapshot_fresh_window',
      Date.parse(snapshot1.next_update_before) - Date.parse(snapshot1.issued_at) <= 300_000,
      {
        issued_at: snapshot1.issued_at,
        next_update_before: snapshot1.next_update_before,
      },
    );

    memory = new ClaudeMemObservationStore(paths.dbPath, { readonly: false });
    const preexisting = memory.listByProject(PROJECT);
    const foreign = preexisting.filter(
      (record) =>
        record.metadata?.assay_kind !== EXPERIENCE_KIND &&
        record.metadata?.assay_kind !== REVOCATION_KIND,
    );
    if (foreign.length > 0) {
      throw new Error(
        `Dedicated Claude-Mem project ${PROJECT} contains ${foreign.length} record(s) not created by this integration; refusing to delete them`,
      );
    }
    report.preflight = {
      existing_records: preexisting.length,
      deleted_records: 0,
      deleted_sessions: 0,
    };
    if (preexisting.length > 0) {
      report.preflight.deleted_records = memory.deleteObservations(
        preexisting.map((record) => record.id),
      );
      report.preflight.deleted_sessions = memory.deleteManualSessions(PROJECT);
    }
    check(
      checks,
      'dedicated_project_clean',
      memory.countByProject(PROJECT) === 0,
      report.preflight,
    );

    const baseline = memory.countByProject(PROJECT);
    report.write_gate = { baseline_observations: baseline, negative_cases: [] };
    const negativeCases = [
      { id: 'missing-snapshot', snapshot: null, trustedKeys },
      { id: 'missing-trust-material', snapshot: snapshot1, trustedKeys: undefined },
      {
        id: 'unverified-dimension',
        snapshot: snapshot1,
        trustedKeys,
        dimension: 'performance-impact',
      },
      {
        id: 'context-mismatch',
        snapshot: snapshot1,
        trustedKeys,
        targetContext: { ...targetContext, 'workspace-fingerprint': 'whf-1:other' },
      },
    ];
    for (const item of negativeCases) {
      const attemptedDimension = item.dimension ?? dimension;
      const result = await rememberVerifiedExperience({
        mcp,
        memory,
        project: PROJECT,
        credential: cred,
        dimension: attemptedDimension,
        targetContext: item.targetContext ?? targetContext,
        snapshot: item.snapshot,
        trustedKeys: item.trustedKeys,
        now: recallBeforeNow,
      });
      const attemptedKey = memoryKeyFor(cred.credential_id, attemptedDimension);
      const records = memory.findByKey(PROJECT, attemptedKey);
      report.write_gate.negative_cases.push({
        id: item.id,
        written: result.written,
        usable: result.decision.usable,
        reason: result.decision.reason,
        attempted_memory_key: attemptedKey,
        records_after: records.length,
      });
      if (result.written || result.decision.usable || records.length !== 0) {
        throw new Error(`Write gate failed for ${item.id}: ${result.decision.reason}`);
      }
    }
    check(
      checks,
      'write_gated_by_assert_usable_for',
      report.write_gate.negative_cases.every(
        (item) => !item.written && !item.usable && item.records_after === 0,
      ),
      report.write_gate.negative_cases,
    );
    check(
      checks,
      'write_gate_no_project_records',
      memory.countByProject(PROJECT) === baseline,
      { baseline, after: memory.countByProject(PROJECT) },
    );

    const first = await rememberVerifiedExperience({
      mcp,
      memory,
      project: PROJECT,
      credential: cred,
      dimension,
      targetContext,
      snapshot: snapshot1,
      trustedKeys,
      now: recallBeforeNow,
    });
    assert.ok(first.written && Number.isInteger(first.observation_id));
    observationIds.push(first.observation_id);

    const second = await rememberVerifiedExperience({
      mcp,
      memory,
      project: PROJECT,
      credential: cred,
      dimension,
      targetContext,
      snapshot: snapshot1,
      trustedKeys,
      now: recallBeforeNow,
    });
    report.write = {
      first,
      second,
      experience_records: memory.findByKey(PROJECT, memoryKey, EXPERIENCE_KIND).length,
    };
    check(
      checks,
      'write_succeeded',
      first.written === true && first.decision.usable === true && first.decision.reason === 'USABLE',
      { observation_id: first.observation_id, reason: first.decision.reason },
    );
    check(
      checks,
      'idempotent_by_credential_dimension',
      second.written === false &&
        second.idempotent === true &&
        second.observation_id === first.observation_id &&
        second.memory_key === memoryKey &&
        report.write.experience_records === 1,
      {
        first_id: first.observation_id,
        second_id: second.observation_id,
        second_written: second.written,
        records: report.write.experience_records,
      },
    );

    const initialRead = await readRecordsThroughMcp({
      mcp,
      memory,
      project: PROJECT,
      memoryKey,
    });
    const dbExperience = memory.findByKey(PROJECT, memoryKey, EXPERIENCE_KIND)[0];
    assert.ok(dbExperience);
    const requiredFields = {
      credential_id: dbExperience.metadata.credential_id === cred.credential_id,
      dimension: dbExperience.metadata.dimension === dimension,
      coverage:
        JSON.stringify(dbExperience.metadata.coverage) === JSON.stringify(cred.coverage),
      context_requirements:
        JSON.stringify(dbExperience.metadata.context_requirements) ===
        JSON.stringify(cred.context_requirements),
      expires_at: dbExperience.metadata.expires_at === cred.expires_at,
      snapshot_sequence: dbExperience.metadata.snapshot.sequence === snapshot1.sequence,
      snapshot_issued_at: dbExperience.metadata.snapshot.issued_at === snapshot1.issued_at,
      snapshot_next_update_before:
        dbExperience.metadata.snapshot.next_update_before === snapshot1.next_update_before,
      key_id: dbExperience.metadata.key_id === cred.signature.key_id,
      credential_type: dbExperience.metadata.credential_type === 'MACHINE_PASS',
      embedded_credential:
        dbExperience.metadata.credential?.credential_id === cred.credential_id,
    };
    report.write.readback = {
      source: initialRead.source,
      search_ids: initialRead.search.ids,
      search_text: initialRead.search.text,
      get_observations_text: initialRead.text,
      mcp_records: initialRead.observations.map((record) => ({
        id: record.id,
        metadata: record.metadata,
      })),
      db_record: {
        id: dbExperience.id,
        title: dbExperience.title,
        metadata: dbExperience.metadata,
      },
      required_fields: requiredFields,
    };
    check(
      checks,
      'readback_via_mcp',
      initialRead.source === 'mcp' &&
        initialRead.search.ids.includes(first.observation_id) &&
        initialRead.observations.some(
          (record) =>
            record.id === first.observation_id &&
            record.metadata?.credential_id === cred.credential_id &&
            record.metadata?.dimension === dimension,
        ),
      {
        source: initialRead.source,
        search_ids: initialRead.search.ids,
        observation_id: first.observation_id,
      },
    );
    check(
      checks,
      'required_metadata_present',
      Object.values(requiredFields).every(Boolean),
      requiredFields,
    );

    let smartSearch = null;
    try {
      smartSearch = await mcp.trySmartSearch({ query: memoryKey, project: PROJECT });
    } catch (error) {
      smartSearch = {
        available: false,
        ids: [],
        text: '',
        error: sanitize(error.message, projectDir),
      };
    }
    report.write.readback.smart_search = smartSearch;
    check(
      checks,
      'smart_search_supplementary',
      smartSearch.available ? smartSearch.ids.includes(first.observation_id) : true,
      {
        available: smartSearch.available,
        ids: smartSearch.ids,
        error: smartSearch.error ?? null,
      },
    );

    const beforeRecords = memory.findByKey(PROJECT, memoryKey);
    const recallBefore = recallVerifiedExperience({
      records: beforeRecords,
      credential: cred,
      targetContext,
      snapshot: snapshot1,
      trustedKeys,
      now: recallBeforeNow,
    });
    report.recall = {
      before_revocation: recallBefore,
    };
    check(
      checks,
      'recall_before_revocation_usable',
      recallBefore.usable === true && recallBefore.reason === 'USABLE',
      recallBefore,
    );

    const revoked = credential.revokeCredential({
      store,
      keys,
      credentialId: cred.credential_id,
      reason: 'downstream integration: credential withdrawn',
      by: ISSUER,
      now: revokedAt,
      createSnapshot: true,
      intervalSeconds: 300,
    });
    const snapshot2 = revoked.snapshot;
    assert.ok(snapshot2);
    report.snapshot_after = snapshot2;
    const revokedDecision = credential.assertUsableFor(cred, {
      dimension,
      target_context: targetContext,
      revocation_snapshot: snapshot2,
      previous_snapshot: snapshot1,
      trusted_keys: trustedKeys,
      now: recallAfterNow,
    });
    report.revocation = {
      credential_status: revoked.credential.status,
      revocation: revoked.revocation,
      snapshot: snapshot2,
      gate: revokedDecision,
    };
    check(
      checks,
      'revocation_snapshot_advanced',
      snapshot2.sequence === snapshot1.sequence + 1 &&
        snapshot2.previous_snapshot_id === snapshot1.snapshot_id &&
        snapshot2.previous_snapshot_digest === core.computeRevocationSnapshotDigest(snapshot1) &&
        Date.parse(snapshot2.next_update_before) - Date.parse(snapshot2.issued_at) <= 300_000,
      {
        sequence: snapshot2.sequence,
        previous_snapshot_id: snapshot2.previous_snapshot_id,
        interval_ms:
          Date.parse(snapshot2.next_update_before) - Date.parse(snapshot2.issued_at),
      },
    );
    check(
      checks,
      'revocation_propagates',
      revokedDecision.usable === false && revokedDecision.reason === 'CREDENTIAL_REVOKED',
      revokedDecision,
    );

    const markerInput = {
      credential: cred,
      dimension,
      memoryKey,
      revocation: revoked.revocation,
      snapshot: snapshot2,
      decision: revokedDecision,
    };
    const marker = await rememberRevocationMarker({
      mcp,
      memory,
      project: PROJECT,
      ...markerInput,
    });
    assert.ok(marker.written && Number.isInteger(marker.observation_id));
    observationIds.push(marker.observation_id);
    const markerAgain = await rememberRevocationMarker({
      mcp,
      memory,
      project: PROJECT,
      ...markerInput,
    });
    report.revocation.marker = {
      first: marker,
      second: markerAgain,
      records: memory.findByKey(PROJECT, memoryKey, REVOCATION_KIND).length,
    };
    check(
      checks,
      'revocation_marker_idempotent',
      markerAgain.written === false &&
        markerAgain.idempotent === true &&
        markerAgain.observation_id === marker.observation_id &&
        report.revocation.marker.records === 1,
      {
        first_id: marker.observation_id,
        second_id: markerAgain.observation_id,
        second_written: markerAgain.written,
        records: report.revocation.marker.records,
      },
    );

    const afterRead = await readRecordsThroughMcp({
      mcp,
      memory,
      project: PROJECT,
      memoryKey,
    });
    const afterRecords = memory.findByKey(PROJECT, memoryKey);
    const recallAfter = recallVerifiedExperience({
      records: afterRecords,
      credential: cred,
      targetContext,
      snapshot: snapshot2,
      previousSnapshot: snapshot1,
      trustedKeys,
      now: recallAfterNow,
    });
    const naiveReuseAfter = afterRecords.some(
      (record) => record.metadata?.assay_kind === EXPERIENCE_KIND,
    );
    report.recall.after_revocation = {
      ...recallAfter,
      read_source: afterRead.source,
      read_ids: afterRead.observations.map((record) => record.id),
      read_text: afterRead.text,
      records: afterRecords.map((record) => ({
        id: record.id,
        kind: record.metadata?.assay_kind,
        memory_key: record.metadata?.memory_key,
      })),
      naive_reuse_after: naiveReuseAfter,
    };
    check(
      checks,
      'readback_after_revocation_via_mcp',
      afterRead.search.ids.includes(first.observation_id) &&
        afterRead.search.ids.includes(marker.observation_id) &&
        afterRead.observations.some(
          (record) => record.metadata?.assay_kind === REVOCATION_KIND,
        ),
      {
        source: afterRead.source,
        ids: afterRead.search.ids,
        experience_id: first.observation_id,
        marker_id: marker.observation_id,
      },
    );
    check(
      checks,
      'recall_refuses_after_revocation',
      recallAfter.usable === false &&
        recallAfter.reason === 'CREDENTIAL_REVOKED' &&
        recallAfter.revocation_marker_id === marker.observation_id,
      recallAfter,
    );
    check(
      checks,
      'naive_reuse_contrast',
      naiveReuseAfter === true && recallAfter.usable === false,
      {
        naive_reuse_after: naiveReuseAfter,
        contract_reuse_after: recallAfter.usable,
        contract_reason: recallAfter.reason,
      },
    );

    const cleanup = {
      skipped: keep,
      deleted_observations: 0,
      deleted_sessions: 0,
      db_remaining: null,
      mcp_search: null,
      mcp_read: null,
      ok: false,
    };
    if (!keep) {
      cleanup.deleted_observations = memory.deleteObservations(observationIds);
      cleanup.deleted_sessions = memory.deleteManualSessions(PROJECT);
      cleanup.db_remaining = memory.countByProject(PROJECT);
      const cleanupSearch = await mcp.dumbSearch({
        query: memoryKey,
        project: PROJECT,
      });
      const cleanupRead = await mcp.getObservations({
        ids: observationIds,
        project: PROJECT,
      });
      cleanup.mcp_search = {
        ids: cleanupSearch.ids,
        empty: cleanupSearch.empty,
        text: cleanupSearch.text,
      };
      cleanup.mcp_read = { empty: cleanupRead.empty, text: cleanupRead.text };
      cleanup.ok =
        cleanup.db_remaining === 0 && cleanupSearch.empty && cleanupRead.empty;
    } else {
      cleanup.ok = true;
    }
    report.cleanup = cleanup;
    check(checks, 'cleanup_verified', cleanup.ok, cleanup);
  } catch (error) {
    report.error = {
      name: error?.name ?? 'Error',
      code: error?.code ?? null,
      message: sanitize(error?.message ?? String(error), projectDir),
    };
    const unavailable =
      error instanceof McpError &&
      ['MCP_SERVER_NOT_FOUND', 'MCP_NOT_RUNNING', 'MCP_SERVER_EXITED', 'MCP_SPAWN_FAILED'].includes(
        error.code,
      );
    process.exitCode = unavailable ? 2 : 1;
  } finally {
    if (!keep && memory && observationIds.length > 0) {
      try {
        const remaining = memory.findByKey(PROJECT, report.memory_key ?? '');
        const stillPresent = remaining.filter((record) =>
          observationIds.includes(record.id),
        );
        if (stillPresent.length > 0) {
          report.cleanup_after_error = {
            deleted_observations: memory.deleteObservations(
              stillPresent.map((record) => record.id),
            ),
            deleted_sessions: memory.deleteManualSessions(PROJECT),
            db_remaining: memory.countByProject(PROJECT),
          };
          report.cleanup_after_error.ok = report.cleanup_after_error.db_remaining === 0;
        }
      } catch (cleanupError) {
        report.cleanup_after_error = {
          ok: false,
          error: sanitize(cleanupError.message, projectDir),
        };
      }
    }
    if (mcp) mcp.close();
    if (memory) memory.close();
    if (assayStore) {
      try {
        assayStore.close();
      } catch {
        // best effort
      }
    }
    rmSync(projectDir, { recursive: true, force: true });
    report.finished_at = new Date().toISOString();
    report.checks = checks;
    report.ok = !report.error && checks.every((item) => item.ok);
    mkdirSync(here, { recursive: true });
    const targetPath = report.ok
      ? evidencePath
      : path.join(here, `evidence-${process.platform}-failure.json`);
    writeFileSync(targetPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `${JSON.stringify({
        ok: report.ok,
        evidence: displayPath(targetPath),
        checks: checks.map((item) => `${item.id}:${item.ok ? 'ok' : 'FAILED'}`),
        error: report.error?.code ?? null,
      })}\n`,
    );
    if (!report.ok && process.exitCode === undefined) process.exitCode = 1;
  }
}

await main();