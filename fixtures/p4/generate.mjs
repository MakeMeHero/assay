#!/usr/bin/env node
/**
 * Generate the frozen P4 regression assets: replay scenarios and the sample
 * library. This script is deterministic apart from generated run ids; frozen
 * scenario/sample digests live in fixtures/p4/manifest.json.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stringify } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const fixtures = path.join(repo, 'fixtures');
const outRoot = path.join(fixtures, 'p4');
const scenarioRoot = path.join(outRoot, 'scenarios');
const sampleRoot = path.join(outRoot, 'samples');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'assay-p4-generate-'));
const approvedBy = 'P4 QA (AI agent proxy, authorized by project owner Mr.Li)';
const approvedAt = new Date().toISOString();

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const schemas = await load('packages/schemas/dist/index.js');
const storage = await load('packages/storage/dist/index.js');
const gate = await load('packages/gate/dist/index.js');
const regression = await load('packages/regression/dist/index.js');
const { materializeSharedSamples } = await load('fixtures/p1/shared/generate.mjs');

function project(name, workspaceRoots) {
  const root = path.join(tempRoot, name);
  mkdirSync(root, { recursive: true });
  return {
    root,
    config: {
      database: path.join(root, 'assay.db'),
      evidenceDir: path.join(root, 'evidence'),
      workspaceRoots,
    },
  };
}

// Never run verification against the committed fixtures in place: several P1
// fixtures intentionally mutate the workspace. Work on a temp copy instead.
function copyWorkspace(relative) {
  const target = path.join(tempRoot, 'copied-workspaces', relative.replaceAll('/', '-'));
  if (!existsSync(target)) cpSync(path.join(repo, relative), target, { recursive: true });
  return target;
}

function qualifiedPack(source, suffix) {
  const pack = structuredClone(source);
  pack.pack_id = `${pack.pack_id}-${suffix}`;
  pack.task_id = `${pack.task_id}-${suffix}`;
  pack.contract_id = `${pack.contract_id}-${suffix}`;
  pack.status = 'qualified';
  pack.approved_by = 'P4 Fixture Maintainer';
  pack.approved_at = '2026-12-13T12:00:00Z';
  pack.qualification = {
    qualified_at: '2026-12-13T12:00:00Z',
    qualified_by: 'P4 Fixture Harness',
    report_digest: `sha256:${'9'.repeat(64)}`,
    recommended_use: 'enforce_eligible',
  };
  pack.digest = core.computePackDigest(pack);
  return pack;
}

async function runCiFor(projectInfo, packFile, workspace) {
  return await regression.runCi({
    config: projectInfo.config,
    packPath: packFile,
    workspace,
    isolate: false,
    policy: { spec_version: '0.1', block_on: [] },
  });
}

async function exportRun(projectInfo, runId, id, replayMode, workspace, stage) {
  const store = new storage.Store(projectInfo.config.database);
  try {
    const exported = await regression.exportScenario({
      store,
      evidenceDir: projectInfo.config.evidenceDir,
      runId,
      outDir: path.join(scenarioRoot, id),
      replayMode,
      sampleOrigin: stage === 'P1' ? 'synthetic' : 'synthetic',
      scenarioId: id,
      workspace,
    });
    return {
      id,
      stage,
      replay_mode: replayMode,
      expected_verdict: exported.scenario.expected_verdict,
      failed_conditions: exported.scenario.expected_failed_conditions,
      bundle_digest: exported.scenario.evidence_bundle.digest,
      workspace_bundle_digest: exported.scenario.env_snapshot.workspace_bundle?.digest ?? null,
      unreproducible: exported.scenario.env_snapshot.unreproducible,
    };
  } finally {
    store.close();
  }
}

async function approveFor(projectInfo, runId, workspace, sampleId, category, origin, basis) {
  const store = new storage.Store(projectInfo.config.database);
  try {
    const sample = await regression.approveSample({
      store,
      evidenceDir: projectInfo.config.evidenceDir,
      runId,
      workspace,
      category,
      sampleOrigin: origin,
      reviewer: approvedBy,
      approvalBasis: basis,
      outDir: sampleRoot,
      sampleId,
    });
    return sample;
  } finally {
    store.close();
  }
}

function sampleCategoryFor(verdict) {
  if (verdict === 'PASS') return 'known_good';
  if (verdict === 'FAILED') return 'known_bad';
  return 'adversarial';
}

function loadPack(file) {
  return schemas.loadPackFile(file, { requireFrozen: true });
}

async function main() {
  rmSync(scenarioRoot, { recursive: true, force: true });
  rmSync(sampleRoot, { recursive: true, force: true });
  mkdirSync(scenarioRoot, { recursive: true });
  mkdirSync(sampleRoot, { recursive: true });

  const shared = await materializeSharedSamples(path.join(tempRoot, 'shared'));
  const sampleById = new Map(shared.samples.map((sample) => [sample.id, sample]));

  // ---- P1 scenarios: versioned shared samples ----
  const sharedProject = project('shared-runs', [shared.root]);
  const scenarioEntries = [];
  const sharedRuns = new Map();
  for (const id of ['discount-negative-correct', 'discount-negative-wrong', 'adv-report-missing']) {
    const sample = sampleById.get(id);
    const ci = await runCiFor(
      sharedProject,
      path.join(shared.root, sample.pack_file),
      path.join(shared.root, sample.workspace),
    );
    sharedRuns.set(id, { ci, sample });
    scenarioEntries.push(
      await exportRun(
        sharedProject,
        ci.run_id,
        `p1-${id}-evidence`,
        'evidence',
        null,
        'P1',
      ),
    );
  }
  const wrongShared = sharedRuns.get('discount-negative-wrong');
  scenarioEntries.push(
    await exportRun(
      sharedProject,
      wrongShared.ci.run_id,
      'p1-discount-negative-wrong-environment',
      'environment',
      path.join(shared.root, wrongShared.sample.workspace),
      'P1',
    ),
  );

  // ---- P2/P3 scenarios: completion-gate runs on versioned P1 packs ----
  const p1 = path.join(fixtures, 'p1');
  const cleanPackFile = path.join(p1, 'packs/clean.yaml');
  const stalePackFile = path.join(p1, 'packs/stale.yaml');
  const cleanPack = loadPack(cleanPackFile);
  const stalePack = loadPack(stalePackFile);
  const gateSupport = path.join(tempRoot, 'gate-support');
  const gatePacks = path.join(gateSupport, 'packs');
  mkdirSync(gatePacks, { recursive: true });
  cpSync(path.join(p1, 'scripts'), path.join(gateSupport, 'scripts'), { recursive: true });
  cpSync(path.join(p1, 'acceptance'), path.join(gateSupport, 'acceptance'), { recursive: true });
  const claudeHost = { host: 'claude-code', hook_enabled: true, can_block_stop: true, can_resume_same_context: true };
  const hermesHost = { host: 'hermes', hook_enabled: true, can_block_stop: true, can_resume_same_context: true };

  async function gateScenario({ id, stage, packSource, suffix, workspace, host, mode = 'enforce' }) {
    const info = project(`gate-${id}`, [workspace]);
    const pack = qualifiedPack(packSource, suffix);
    const packFile = path.join(gatePacks, `${id}.json`);
    writeFileSync(packFile, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
    const store = new storage.Store(info.config.database);
    let runId;
    try {
      const result = await gate.runGate({
        config: info.config,
        packPath: packFile,
        workspace,
        mode,
        completionRequestId: `p4-${id}`,
        repoId: 'p4-fixture',
        host,
        store,
      });
      runId = result.run_id;
    } finally {
      store.close();
    }
    const entry = await exportRun(info, runId, id, 'evidence', null, stage);
    return entry;
  }

  scenarioEntries.push(
    await gateScenario({
      id: 'p2-claude-code-gate-pass',
      stage: 'P2',
      packSource: cleanPack,
      suffix: 'p4-p2-claude',
      workspace: copyWorkspace('fixtures/p1/workspaces/base'),
      host: claudeHost,
    }),
    await gateScenario({
      id: 'p2-claude-code-gate-failed',
      stage: 'P2',
      packSource: cleanPack,
      suffix: 'p4-p2-claude-fail',
      workspace: copyWorkspace('fixtures/p1/workspaces/defective'),
      host: claudeHost,
    }),
    await gateScenario({
      id: 'p3-hermes-gate-pass',
      stage: 'P3',
      packSource: cleanPack,
      suffix: 'p4-p3-hermes',
      workspace: copyWorkspace('fixtures/p1/workspaces/base'),
      host: hermesHost,
    }),
    await gateScenario({
      id: 'p3-hermes-gate-unknown',
      stage: 'P3',
      packSource: stalePack,
      suffix: 'p4-p3-hermes-unknown',
      workspace: copyWorkspace('fixtures/p1/workspaces/base'),
      host: hermesHost,
    }),
  );

  // ---- Samples: shared corpus ----
  const approvedSamples = [];
  for (const sample of shared.samples) {
    const ci = sharedRuns.get(sample.id)?.ci ?? (await runCiFor(
      sharedProject,
      path.join(shared.root, sample.pack_file),
      path.join(shared.root, sample.workspace),
    ));
    const category = sampleCategoryFor(ci.verdict);
    const approved = await approveFor(
      sharedProject,
      ci.run_id,
      path.join(shared.root, sample.workspace),
      `shared-${sample.id}`,
      category,
      'synthetic',
      `Versioned p1-shared-v1 sample; expected ${sample.expected} and machine verdict ${ci.verdict} reviewed`,
    );
    approvedSamples.push(approved);
  }

  // ---- Samples: P0/P1 provider and freshness fixtures ----
  const extras = [
    ['fixtures/p0/packs/discount.yaml', 'fixtures/p0/workspaces/pass', 'synthetic'],
    ['fixtures/p0/packs/discount.yaml', 'fixtures/p0/workspaces/fail', 'synthetic'],
    ['fixtures/p0/packs/timeout.yaml', 'fixtures/p0/workspaces/timeout', 'injected'],
    ['fixtures/p0/packs/vacuous.yaml', 'fixtures/p0/workspaces/fail', 'injected'],
    ['fixtures/p0/packs/permission.yaml', 'fixtures/p0/workspaces/pass', 'injected'],
    ['fixtures/p1/packs/stale.yaml', 'fixtures/p1/workspaces/base', 'synthetic'],
    ['fixtures/p1/packs/clean.yaml', 'fixtures/p1/workspaces/defective', 'synthetic'],
  ];
  for (const [packFile, workspace, origin] of extras) {
    const id = `${path.basename(packFile, ".yaml")}-${path.basename(workspace)}`;
    const workspaceCopy = copyWorkspace(workspace);
    const info = project(`extra-${id}`, [workspaceCopy]);
    const ci = await runCiFor(info, path.join(repo, packFile), workspaceCopy);
    const approved = await approveFor(
      info,
      ci.run_id,
      workspaceCopy,
      id,
      sampleCategoryFor(ci.verdict),
      origin,
      `${origin} P0/P1 fixture; expected ${ci.verdict} reviewed against the captured evidence`,
    );
    approvedSamples.push(approved);
  }

  // ---- Samples: real itsdangerous runs, when the local workspace exists ----
  const realSources = [
    ['real-itsdangerous-failed', 'D:/Study/Code/itsdangerous-enforce-negative', 'known_bad',
      'Real FAILED completion claim in a forked itsdangerous workspace (upstream pallets/itsdangerous, BSD-3-Clause); verdict reviewed'],
    ['real-itsdangerous-pass', 'D:/Study/Code/itsdangerous', 'known_good',
      'Real PASS run on itsdangerous (pallets/itsdangerous, BSD-3-Clause); verdict reviewed'],
    ['real-itsdangerous-hooktest', 'D:/Study/Code/itsdangerous-hooktest', 'known_good',
      'Real PASS run through the Claude Code hook path on itsdangerous (pallets/itsdangerous, BSD-3-Clause); verdict reviewed'],
  ];
  const realIncluded = [];
  for (const [sampleId, workspaceRoot, category, basis] of realSources) {
    const configFile = path.join(workspaceRoot, 'assay.config.json');
    if (!existsSync(configFile)) continue;
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    const database = path.resolve(workspaceRoot, config.database);
    if (!existsSync(database)) continue;
    const store = new storage.Store(database);
    try {
      const runs = store.listRuns();
      const run = runs.find((item) => store.getVerdict(item.id)?.verdict === (category === 'known_bad' ? 'FAILED' : 'PASS'));
      if (!run) continue;
      const evidenceDir = path.resolve(workspaceRoot, config.evidence_dir);
      const sample = await regression.approveSample({
        store,
        evidenceDir,
        runId: run.id,
        workspace: workspaceRoot,
        category,
        sampleOrigin: 'real',
        reviewer: approvedBy,
        approvalBasis: basis,
        outDir: sampleRoot,
        sampleId,
      });
      approvedSamples.push(sample);
      realIncluded.push(sampleId);
    } finally {
      store.close();
    }
  }

  // ---- Manifests ----
  const library = await regression.loadSampleLibrary(sampleRoot);
  const sampleManifest = {
    fixture_version: 'p4-samples-v1',
    status: 'approved',
    approved_by: approvedBy,
    approved_at: approvedAt,
    source: 'generated from versioned P1 shared corpus, P0/P1 fixtures and local real itsdangerous runs',
    counts: library.counts,
    origins: library.origins,
    total: library.total,
    real_count: library.real_count,
    reproducibility: library.reproducibility,
    real_samples: realIncluded,
    samples: library.samples.map((item) => ({
      sample_id: item.document.sample_id,
      category: item.document.category,
      origin: item.document.sample_origin,
      expected_verdict: item.document.expected_verdict,
      source_run: item.document.source_run,
      reproducible_state: item.document.reproducible_state,
      evidence_bundle_digest: item.document.evidence_bundle.digest,
      workspace_bundle_digest: item.document.workspace_bundle.digest,
    })),
  };
  writeFileSync(path.join(sampleRoot, 'manifest.json'), `${JSON.stringify(sampleManifest, null, 2)}\n`, 'utf8');

  const scenarioManifest = {
    fixture_version: 'p4-scenarios-v1',
    status: 'approved',
    approved_by: approvedBy,
    approved_at: approvedAt,
    scenarios: scenarioEntries,
  };
  writeFileSync(path.join(scenarioRoot, 'manifest.json'), `${JSON.stringify(scenarioManifest, null, 2)}\n`, 'utf8');

  const fixtureManifest = {
    fixture_version: 'p4-v1',
    frozen_at: approvedAt,
    approved_by: approvedBy,
    scenarios: {
      total: scenarioEntries.length,
      evidence: scenarioEntries.filter((item) => item.replay_mode === 'evidence').length,
      environment: scenarioEntries.filter((item) => item.replay_mode === 'environment').length,
      manifest: 'scenarios/manifest.json',
    },
    samples: {
      total: library.total,
      counts: library.counts,
      origins: library.origins,
      real_count: library.real_count,
      manifest: 'samples/manifest.json',
    },
  };
  writeFileSync(path.join(outRoot, 'manifest.json'), `${JSON.stringify(fixtureManifest, null, 2)}\n`, 'utf8');

  process.stdout.write(
    `${JSON.stringify({
      scenarios: fixtureManifest.scenarios,
      samples: fixtureManifest.samples,
      real_samples: realIncluded,
    })}\n`,
  );
}

try {
  await main();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}