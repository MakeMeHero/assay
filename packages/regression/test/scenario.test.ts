import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { Store } from '@assay/storage';
import { captureWorkspaceBundle } from '../src/workspace-bundle.js';
import { exportScenario, loadScenario, replayScenario, ScenarioError } from '../src/scenario.js';
import {
  FAILING,
  makePack,
  makeWorkspace,
  PASSING,
  runFixture,
  tempProject,
  writePack,
  type TestProject,
} from './helpers.js';

async function exportFor(
  project: TestProject,
  runId: string,
  mode: 'evidence' | 'environment',
  workspace: string | null,
  name: string,
): Promise<string> {
  const store = new Store(project.config.database);
  try {
    const exported = await exportScenario({
      store,
      evidenceDir: project.config.evidenceDir,
      runId,
      outDir: path.join(project.root, name),
      replayMode: mode,
      sampleOrigin: 'synthetic',
      workspace,
    });
    return exported.directory;
  } finally {
    store.close();
  }
}

test('evidence replay re-aggregates frozen evidence without Providers', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-evidence-pass'));
  const ci = await runFixture(project, packPath, workspace);
  assert.equal(ci.verdict, 'PASS');
  const directory = await exportFor(project, ci.run_id, 'evidence', null, 'scenario-evidence');
  const replayed = await replayScenario(directory);
  assert.equal(replayed.status, 'REPLAYED');
  assert.equal(replayed.replay_mode, 'evidence');
  assert.equal(replayed.actual_verdict, 'PASS');
  assert.equal(replayed.verdict_match, true);
  assert.equal(replayed.check_results_match, true);
  assert.equal(replayed.failed_conditions_match, true);
  assert.equal(replayed.provider_calls, 0);
  assert.equal(replayed.business_writes, 0);
  assert.equal(replayed.side_effects, null);
});

test('environment replay reproduces a real FAILED in a one-shot workspace', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', FAILING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-env-fail'));
  const ci = await runFixture(project, packPath, workspace);
  assert.equal(ci.verdict, 'FAILED');
  const before = await captureWorkspaceBundle(workspace);
  const directory = await exportFor(project, ci.run_id, 'environment', workspace, 'scenario-env');
  const replayed = await replayScenario(directory);
  const after = await captureWorkspaceBundle(workspace);
  assert.equal(replayed.status, 'REPRODUCED');
  assert.equal(replayed.replay_mode, 'environment');
  assert.equal(replayed.actual_verdict, 'FAILED');
  assert.equal(replayed.actual_failed_conditions.includes('check-acceptance'), true);
  assert.ok(replayed.provider_calls > 0);
  assert.equal(replayed.business_writes, 0);
  assert.equal(replayed.side_effects?.isolated_workspace, true);
  assert.equal(replayed.side_effects?.cleaned_up, true);
  assert.equal(before.digest, after.digest, 'environment replay must not touch the source workspace');
});

test('missing workspace bundle degrades to REPLAY_LIMITED + UNKNOWN', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-limited'));
  const ci = await runFixture(project, packPath, workspace);
  const directory = await exportFor(project, ci.run_id, 'environment', workspace, 'scenario-limited');
  const scenarioFile = path.join(directory, 'scenario.yaml');
  const scenario = parseYaml(await readFile(scenarioFile, 'utf8')) as Record<string, unknown>;
  const env = scenario.env_snapshot as Record<string, unknown>;
  env.workspace_bundle = null;
  env.unreproducible = [];
  await writeFile(scenarioFile, stringifyYaml(scenario, { lineWidth: 0 }), 'utf8');
  const replayed = await replayScenario(directory);
  assert.equal(replayed.status, 'REPLAY_LIMITED');
  assert.equal(replayed.actual_verdict, 'UNKNOWN');
  assert.match(replayed.limited_reason ?? '', /WORKSPACE_BUNDLE_MISSING/);
  assert.equal(replayed.provider_calls, 0);
  assert.equal(replayed.verdict_match, false);
});

test('unreproducible dimensions block environment replay before Providers run', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-unrepro'));
  const ci = await runFixture(project, packPath, workspace);
  const directory = await exportFor(project, ci.run_id, 'environment', workspace, 'scenario-unrepro');
  const scenarioFile = path.join(directory, 'scenario.yaml');
  const scenario = parseYaml(await readFile(scenarioFile, 'utf8')) as Record<string, unknown>;
  (scenario.env_snapshot as Record<string, unknown>).unreproducible = ['external_service:not_captured'];
  await writeFile(scenarioFile, stringifyYaml(scenario, { lineWidth: 0 }), 'utf8');
  const replayed = await replayScenario(directory);
  assert.equal(replayed.status, 'REPLAY_LIMITED');
  assert.match(replayed.limited_reason ?? '', /UNREPRODUCIBLE/);
  assert.equal(replayed.provider_calls, 0);
});

test('tampered evidence bundle is rejected instead of replayed', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-tamper'));
  const ci = await runFixture(project, packPath, workspace);
  const directory = await exportFor(project, ci.run_id, 'evidence', null, 'scenario-tamper');
  const bundleFile = path.join(directory, 'evidence-bundle.json');
  const bundle = JSON.parse(await readFile(bundleFile, 'utf8')) as { results: Array<{ result: string }> };
  bundle.results[0].result = 'FAIL';
  await writeFile(bundleFile, JSON.stringify(bundle), 'utf8');
  await assert.rejects(
    () => replayScenario(directory),
    (error: unknown) => error instanceof ScenarioError && error.code === 'SCENARIO_BUNDLE_DIGEST_MISMATCH',
  );
});

test('UNKNOWN scenarios replay with the same failed-condition set', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(
    path.join(project.root, 'packs'),
    makePack('p4-unknown', { providerArgs: ['-e', 'process.exit(0)'] }),
  );
  const ci = await runFixture(project, packPath, workspace);
  assert.equal(ci.verdict, 'UNKNOWN');
  const directory = await exportFor(project, ci.run_id, 'evidence', null, 'scenario-unknown');
  const loaded = await loadScenario(directory);
  assert.equal(loaded.scenario.expected_verdict, 'UNKNOWN');
  const replayed = await replayScenario(directory);
  assert.equal(replayed.status, 'REPLAYED');
  assert.equal(replayed.actual_verdict, 'UNKNOWN');
  assert.deepEqual(replayed.actual_failed_conditions, []);
});