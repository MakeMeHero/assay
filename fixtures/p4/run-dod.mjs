#!/usr/bin/env node
/**
 * P4 DoD runner.
 *
 * Verifies replay (evidence and environment), failure-to-dataset accumulation,
 * Pack diff impact, CI exit codes / JUnit / isolation, evaluation export, and
 * the zero-business-write boundary. External gaps (remote PR display and a
 * vendor-hosted evaluation platform) are reported explicitly, never inferred.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const fixtureRoot = path.join(repo, 'fixtures/p4');
const cli = path.join(repo, 'packages/cli/dist/index.js');

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const storage = await load('packages/storage/dist/index.js');
const regression = await load('packages/regression/dist/index.js');

const tempRoots = [];
const scenarios = [];

function tempRoot(prefix) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function scenario(id, title, fn) {
  try {
    const details = await fn();
    scenarios.push({ id, title, ok: true, details: details ?? null });
    process.stdout.write(`ok   ${id}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scenarios.push({ id, title, ok: false, details: { error: message } });
    process.stdout.write(`FAIL ${id}: ${message}\n`);
  }
}

function runCli(cwd, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 300000,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function runCliAsync(cwd, args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: { ...process.env, ASSAY_CONFIG: '' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function parseJsonOutput(output) {
  const start = output.indexOf('{');
  if (start < 0) throw new Error(`no JSON in output:\n${output}`);
  return JSON.parse(output.slice(start));
}

function packYaml(pack) {
  return stringifyYaml(pack, { lineWidth: 0 });
}

function makeCiPack(id, options = {}) {
  const reportPath = `.assay-p4-ci.tap`;
  const pack = {
    spec_version: '0.2.0',
    pack_id: id,
    revision: 1,
    task_id: id,
    task_goal: `P4 CI fixture ${id}`,
    contract_id: `${id}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**', 'maintainer-tests/**'], exclude: ['node_modules/**'] },
    fingerprint: { include: ['src/**', 'maintainer-tests/**', 'package.json'], exclude: [reportPath] },
    unverifiable: [{ id: 'u-manual', description: '人工语义判断', reason: '需要人工评审' }],
    criteria: [{ id: 'c-acceptance', description: 'acceptance test passes', required: true, check_ids: ['check-acceptance'] }],
    invariants: [],
    checks: [
      {
        id: 'check-acceptance',
        criterion_id: 'c-acceptance',
        provider: 'test',
        params: { profile: 'p4-ci', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          'p4-ci': {
            command: 'node',
            args:
              options.providerArgs ??
              ['--test', '--test-reporter=tap', `--test-reporter-destination=${reportPath}`, 'maintainer-tests/test.js'],
            env: {},
            timeout_seconds: 45,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: reportPath, required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'P4 Fixture Maintainer',
    approved_at: '2026-12-13T12:00:00Z',
  };
  pack.digest = core.computePackDigest(pack);
  return pack;
}

function makeWorkspace(root, name, body) {
  const workspace = path.join(root, name);
  mkdirSync(path.join(workspace, 'src'), { recursive: true });
  mkdirSync(path.join(workspace, 'maintainer-tests'), { recursive: true });
  writeFileSync(path.join(workspace, 'src', 'module.js'), `${body.source}\n`, 'utf8');
  writeFileSync(path.join(workspace, 'maintainer-tests', 'test.js'), `${body.test}\n`, 'utf8');
  writeFileSync(
    path.join(workspace, 'package.json'),
    `${JSON.stringify({ name, private: true, type: 'module' }, null, 2)}\n`,
    'utf8',
  );
  return workspace;
}

const PASSING = {
  source: 'export function add(a, b) { return a + b; }',
  test: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/module.js';\ntest('adds', () => assert.equal(add(1, 2), 3));",
};
const FAILING = {
  source: 'export function add(a, b) { return a - b; }',
  test: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/module.js';\ntest('adds', () => assert.equal(add(1, 2), 3));",
};

function listFiles(directory, base = directory) {
  const output = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...listFiles(absolute, base));
    else if (entry.isFile()) output.push(path.relative(base, absolute).split(path.sep).join('/'));
  }
  return output.sort();
}

function workspaceDigest(directory) {
  const hash = core.sha256;
  return hash(listFiles(directory).map((file) => [file, readFileSync(path.join(directory, file)).toString('base64')]));
}

function projectWithConfig(root, workspaceRoots) {
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '.assay/evidence',
        workspace_roots: workspaceRoots,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return project;
}

async function runScenarioChecks() {
  const manifest = JSON.parse(readFileSync(path.join(fixtureRoot, 'scenarios/manifest.json'), 'utf8'));
  const results = [];
  let providerCalls = 0;
  for (const entry of manifest.scenarios) {
    const result = await regression.replayScenario(path.join(fixtureRoot, 'scenarios', entry.id));
    providerCalls += result.provider_calls;
    results.push({
      id: entry.id,
      stage: entry.stage,
      replay_mode: entry.replay_mode,
      expected: entry.expected_verdict,
      actual: result.actual_verdict,
      status: result.status,
      verdict_match: result.verdict_match,
      failed_conditions_match: result.failed_conditions_match,
      check_results_match: result.check_results_match,
      provider_calls: result.provider_calls,
      business_writes: result.business_writes,
      limited_reason: result.limited_reason,
      side_effects: result.side_effects,
    });
    if (entry.replay_mode === 'evidence') {
      assert.equal(result.status, 'REPLAYED', `${entry.id}: ${result.status}`);
      assert.equal(result.verdict_match, true, `${entry.id}: verdict mismatch`);
      assert.equal(result.failed_conditions_match, true, `${entry.id}: failed-condition mismatch`);
      assert.equal(result.check_results_match, true, `${entry.id}: check-result mismatch`);
      assert.equal(result.provider_calls, 0, `${entry.id}: evidence replay called a Provider`);
      assert.equal(result.business_writes, 0, `${entry.id}: business write during replay`);
    } else {
      assert.equal(result.status, 'REPRODUCED', `${entry.id}: ${result.status}`);
      assert.equal(result.expected_verdict, 'FAILED', `${entry.id}: environment fixture must be a real FAILED`);
      assert.equal(result.actual_verdict, 'FAILED');
      assert.ok(result.provider_calls > 0, `${entry.id}: environment replay did not call Providers`);
      assert.equal(result.business_writes, 0);
      assert.equal(result.side_effects?.isolated_workspace, true);
      assert.equal(result.side_effects?.cleaned_up, true);
    }
  }

  // Missing workspace bundle must degrade, not guess.
  const limitedRoot = tempRoot('assay-p4-limited-');
  const limitedDir = path.join(limitedRoot, 'scenario');
  cpSync(path.join(fixtureRoot, 'scenarios/p1-discount-negative-wrong-environment'), limitedDir, { recursive: true });
  const limitedFile = path.join(limitedDir, 'scenario.yaml');
  const limitedDoc = parseYaml(readFileSync(limitedFile, 'utf8'));
  limitedDoc.env_snapshot.workspace_bundle = null;
  limitedDoc.env_snapshot.unreproducible = [];
  writeFileSync(limitedFile, packYaml(limitedDoc), 'utf8');
  const limited = await regression.replayScenario(limitedDir);
  assert.equal(limited.status, 'REPLAY_LIMITED');
  assert.equal(limited.actual_verdict, 'UNKNOWN');
  assert.equal(limited.provider_calls, 0);
  assert.match(limited.limited_reason ?? '', /WORKSPACE_BUNDLE_MISSING/);

  const unreproDir = path.join(limitedRoot, 'unrepro');
  cpSync(path.join(fixtureRoot, 'scenarios/p1-discount-negative-wrong-environment'), unreproDir, { recursive: true });
  const unreproFile = path.join(unreproDir, 'scenario.yaml');
  const unreproDoc = parseYaml(readFileSync(unreproFile, 'utf8'));
  unreproDoc.env_snapshot.unreproducible = ['external_service:not_captured'];
  writeFileSync(unreproFile, packYaml(unreproDoc), 'utf8');
  const unrepro = await regression.replayScenario(unreproDir);
  assert.equal(unrepro.status, 'REPLAY_LIMITED');
  assert.equal(unrepro.actual_verdict, 'UNKNOWN');
  assert.equal(unrepro.provider_calls, 0);

  // Tampered frozen evidence must be rejected.
  const tamperDir = path.join(limitedRoot, 'tamper');
  cpSync(path.join(fixtureRoot, 'scenarios/p1-discount-negative-wrong-evidence'), tamperDir, { recursive: true });
  const tamperBundleFile = path.join(tamperDir, 'evidence-bundle.json');
  const tamperBundle = JSON.parse(readFileSync(tamperBundleFile, 'utf8'));
  tamperBundle.results[0].result = 'PASS';
  writeFileSync(tamperBundleFile, JSON.stringify(tamperBundle), 'utf8');
  let tamperCode = null;
  try {
    await regression.replayScenario(tamperDir);
  } catch (error) {
    tamperCode = error.code ?? null;
  }
  assert.equal(tamperCode, 'SCENARIO_BUNDLE_DIGEST_MISMATCH');

  const evidenceResults = results.filter((item) => item.replay_mode === 'evidence');
  return {
    scenarios_total: results.length,
    evidence_scenarios: evidenceResults.length,
    evidence_consistent: evidenceResults.filter((item) => item.status === 'REPLAYED').length,
    environment_reproduced: results.filter((item) => item.replay_mode === 'environment' && item.status === 'REPRODUCED').length,
    provider_calls_for_evidence: evidenceResults.reduce((sum, item) => sum + item.provider_calls, 0),
    business_writes: results.reduce((sum, item) => sum + item.business_writes, 0),
    limited_missing_snapshot: { status: limited.status, verdict: limited.actual_verdict, provider_calls: limited.provider_calls },
    limited_unreproducible: { status: unrepro.status, verdict: unrepro.actual_verdict, provider_calls: unrepro.provider_calls },
    tamper_rejected: tamperCode,
    results,
    provider_calls_total: providerCalls,
  };
}

async function runSampleChecks() {
  const library = await regression.loadSampleLibrary(path.join(fixtureRoot, 'samples'));
  assert.ok(library.total >= 30, `sample total ${library.total} < 30`);
  for (const category of ['known_good', 'known_bad', 'adversarial']) {
    assert.ok(library.counts[category] > 0, `category ${category} has no samples`);
  }
  assert.equal(library.total, library.samples.length);
  const secretPatterns = [
    /sk-[A-Za-z0-9_-]{16,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /D:\\Study\\Code/i,
    /\/home\/[A-Za-z0-9._-]+\//,
  ];
  const problems = [];
  for (const item of library.samples) {
    const document = item.document;
    if (document.redaction.status !== 'completed') problems.push(`${document.sample_id}: redaction not completed`);
    if (!document.approved_by || !document.approved_at) problems.push(`${document.sample_id}: missing approval`);
    if (document.sample_origin === 'real' && !document.source_run) problems.push(`${document.sample_id}: real without source_run`);
    if ((document.sample_origin === 'synthetic' || document.sample_origin === 'injected') && !document.source_run) {
      problems.push(`${document.sample_id}: ${document.sample_origin} sample lost its source run`);
    }
    for (const file of ['evidence-bundle.json', 'sample.json']) {
      const text = readFileSync(path.join(item.directory, file), 'utf8');
      for (const pattern of secretPatterns) {
        if (pattern.test(text)) problems.push(`${document.sample_id}: ${file} leaks ${pattern}`);
      }
    }
  }
  assert.deepEqual(problems, []);

  // Association with the Pack Qualification sample pool: materialize one
  // sample per category and confirm the category/expected mapping.
  const associationRoot = tempRoot('assay-p4-qualification-');
  const association = [];
  for (const category of ['known_good', 'known_bad', 'adversarial']) {
    const sample = library.samples.find((item) => item.document.category === category);
    const materialized = await regression.materializeQualificationSample(sample, associationRoot);
    const expectedCategory = category === 'known_good' ? 'correct' : category === 'known_bad' ? 'wrong' : 'adversarial';
    assert.equal(materialized.category, expectedCategory);
    assert.equal(materialized.expected, sample.document.expected_verdict);
    association.push({ sample_id: materialized.id, category: materialized.category, expected: materialized.expected });
  }

  return {
    total: library.total,
    counts: library.counts,
    origins: library.origins,
    real_count: library.real_count,
    synthetic_count: library.origins.synthetic,
    injected_count: library.origins.injected,
    reproducibility: library.reproducibility,
    qualification_association: association,
    secret_scan: 'clean',
  };
}

async function runCiChecks() {
  const root = tempRoot('assay-p4-ci-');
  const workspaces = {
    pass: makeWorkspace(root, 'pass', PASSING),
    fail: makeWorkspace(root, 'fail', FAILING),
  };
  const project = projectWithConfig(root, [root]);
  const packs = {
    pass: makeCiPack('p4-dod-pass'),
    fail: makeCiPack('p4-dod-fail'),
    unknown: makeCiPack('p4-dod-unknown', { providerArgs: ['-e', 'process.exit(0)'] }),
  };
  const packDir = path.join(project, 'packs');
  mkdirSync(packDir, { recursive: true });
  for (const [name, pack] of Object.entries(packs)) {
    writeFileSync(path.join(packDir, `${name}.yaml`), packYaml(pack), 'utf8');
  }

  const sourceBefore = workspaceDigest(workspaces.pass);
  const passResult = runCli(project, [
    'ci',
    '--pack',
    'packs/pass.yaml',
    '--workspace',
    workspaces.pass,
    '--report',
    'junit-pass.xml',
    '--json',
  ]);
  assert.equal(passResult.status, 0, passResult.stderr);
  const passJson = parseJsonOutput(passResult.stdout);
  assert.equal(passJson.verdict, 'PASS');
  assert.equal(passJson.pipeline_decision, 'pass');
  assert.equal(passJson.isolated, true);
  assert.equal(passJson.source_unchanged, true);
  assert.equal(passJson.side_effects.cleaned_up, true);
  assert.deepEqual(passJson.side_effects.test_side_effect_checks, ['check-acceptance']);
  assert.equal(workspaceDigest(workspaces.pass), sourceBefore);
  assert.equal(existsSync(path.join(workspaces.pass, '.assay-p4-ci.tap')), false);

  const junit = readFileSync(path.join(project, 'junit-pass.xml'), 'utf8');
  assert.match(junit, /name="assay.verdict" value="PASS"/);
  assert.match(junit, /name="assay.pipeline_decision" value="pass"/);

  const failResult = runCli(project, [
    'ci',
    '--pack',
    'packs/fail.yaml',
    '--workspace',
    workspaces.fail,
    '--report',
    'junit-fail.xml',
    '--json',
  ]);
  assert.equal(failResult.status, 1, failResult.stderr);
  const failJson = parseJsonOutput(failResult.stdout);
  assert.equal(failJson.verdict, 'FAILED');
  assert.equal(failJson.pipeline_decision, 'block');
  assert.deepEqual(failJson.failed_conditions, ['check-acceptance']);
  const failJunit = readFileSync(path.join(project, 'junit-fail.xml'), 'utf8');
  assert.match(failJunit, /<failure message="test report records 1 failures and 0 errors"/);
  assert.match(failJunit, /name="assay.failed_conditions" value="check-acceptance"/);

  const unknownResult = runCli(project, [
    'ci',
    '--pack',
    'packs/unknown.yaml',
    '--workspace',
    workspaces.pass,
    '--report',
    'junit-unknown.xml',
    '--json',
  ]);
  assert.equal(unknownResult.status, 2, unknownResult.stderr);
  const unknownJson = parseJsonOutput(unknownResult.stdout);
  assert.equal(unknownJson.verdict, 'UNKNOWN');
  assert.equal(unknownJson.pipeline_decision, 'block');
  assert.match(readFileSync(path.join(project, 'junit-unknown.xml'), 'utf8'), /<error /);

  // Policy must never change the verdict or exit code.
  writeFileSync(
    path.join(project, 'permissive.json'),
    `${JSON.stringify({ spec_version: '0.1', block_on: [] }, null, 2)}\n`,
    'utf8',
  );
  const permissive = runCli(project, [
    'ci',
    '--pack',
    'packs/unknown.yaml',
    '--workspace',
    workspaces.pass,
    '--policy',
    'permissive.json',
    '--json',
  ]);
  assert.equal(permissive.status, 2, permissive.stderr);
  const permissiveJson = parseJsonOutput(permissive.stdout);
  assert.equal(permissiveJson.verdict, 'UNKNOWN');
  assert.equal(permissiveJson.pipeline_decision, 'pass');

  const toolError = runCli(project, ['ci', '--pack', 'packs/missing.yaml', '--workspace', workspaces.pass]);
  assert.equal(toolError.status, 3, toolError.stderr);

  const columns = [failJson, unknownJson].map((item) =>
    regression.renderCiColumns({
      verdict: item.verdict,
      pipeline_decision: item.pipeline_decision,
      failed_conditions: item.failed_conditions,
    }),
  );

  return {
    exit_codes: { PASS: passResult.status, FAILED: failResult.status, UNKNOWN: unknownResult.status, TOOL_ERROR: toolError.status },
    policy_preserved_verdict: permissiveJson.verdict === 'UNKNOWN' && permissiveResultExit(permissive) === 2,
    junit_ok: true,
    isolation: {
      isolated: passJson.isolated,
      source_unchanged: passJson.source_unchanged,
      cleaned_up: passJson.side_effects.cleaned_up,
      business_writes: 0,
    },
    columns,
    run_id: passJson.run_id,
    project,
    fail_run_id: failJson.run_id,
  };
}

function permissiveResultExit(result) {
  return result.status;
}

async function runRealRepoCi() {
  const realRoot = 'D:/Study/Code/itsdangerous';
  const configPath = path.join(realRoot, 'assay.config.json');
  if (!existsSync(configPath)) {
    return { skipped: true, reason: 'D:/Study/Code/itsdangerous not present on this platform' };
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const database = path.resolve(realRoot, config.database);
  if (!existsSync(database)) return { skipped: true, reason: 'real itsdangerous database missing' };
  const store = new storage.Store(database);
  let pack;
  try {
    const packRow = store.db.prepare('SELECT id, revision FROM packs ORDER BY revision DESC LIMIT 1').get();
    pack = store.getPackSnapshot(packRow.id, packRow.revision);
  } finally {
    store.close();
  }
  const root = tempRoot('assay-p4-real-ci-');
  const project = projectWithConfig(root, [realRoot]);
  const packFile = path.join(project, 'real-pack.json');
  writeFileSync(packFile, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
  const result = runCli(project, [
    'ci',
    '--pack',
    packFile,
    '--workspace',
    realRoot,
    '--exclude',
    '.venv,.pytest_cache,__pycache__,.assay,.assay-shadow,.git',
    '--report',
    'junit-real.xml',
    '--json',
  ]);
  const parsed = parseJsonOutput(result.stdout);
  assert.ok([0, 1, 2].includes(result.status), result.stderr);
  assert.equal(parsed.verdict, result.status === 0 ? 'PASS' : result.status === 1 ? 'FAILED' : 'UNKNOWN');
  return {
    skipped: false,
    repo: 'pallets/itsdangerous',
    workspace: realRoot,
    verdict: parsed.verdict,
    pipeline_decision: parsed.pipeline_decision,
    exit_code: result.status,
    isolated: parsed.isolated,
    source_unchanged: parsed.source_unchanged,
    failed_conditions: parsed.failed_conditions,
    columns: regression.renderCiColumns(parsed),
  };
}

async function runExportChecks(runId, project) {
  let received = null;
  let receivedDigest = null;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      received = JSON.parse(text);
      receivedDigest = core.sha256(text);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          received: true,
          display: {
            verdict: received.post?.[0]?.outputs?.verdict ?? null,
            coverage: received.post?.[0]?.outputs?.coverage ?? null,
          },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  try {
    const result = await runCliAsync(project, [
      'export',
      'run',
      runId,
      '--target',
      'langsmith',
      '--endpoint',
      `http://127.0.0.1:${port}/runs/batch`,
      '--json',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(received, 'receiver did not receive a payload');
    const receipt = parseJsonOutput(result.stdout);
    assert.equal(receipt.accepted, true);
    const display = regression.receiverDisplay({
      target: 'langsmith',
      content_type: 'application/json',
      body: received,
      summary: {
        verdict: received.post[0].outputs.verdict,
        coverage: `${received.post[0].outputs.coverage.passed}/${received.post[0].outputs.coverage.total_checks} passed`,
        failed_conditions: received.post[0].outputs.failed_conditions,
        failed_checks: received.post[0].outputs.coverage.failed,
        unknown_checks: received.post[0].outputs.coverage.unknown,
      },
    });
    assert.equal(display.verdict, 'PASS');
    assert.match(display.coverage, /1\/1 passed/);
    const evidence = {
      target: 'langsmith-compatible',
      vendor_hosted: false,
      receiver: 'local-contract-receiver',
      receipt,
      receiver_display: display,
      payload_digest: receivedDigest,
      boundary:
        'Payload follows the LangSmith batch-ingestion contract and was accepted by a local receiver; no vendor-hosted workspace was contacted (no credentials in this environment).',
    };
    writeFileSync(path.join(fixtureRoot, 'export-report.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    return evidence;
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

async function runPackDiffChecks(project, packId, runId) {
  const root = tempRoot('assay-p4-diff-');
  const before = makeCiPack(packId);
  const after = structuredClone(before);
  after.revision = 2;
  after.checks.push({
    id: 'check-extra',
    criterion_id: 'c-extra',
    provider: 'file',
    params: { mode: 'exists', path: 'src/module.js' },
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  });
  after.criteria.push({ id: 'c-extra', description: 'extra required condition', required: true, check_ids: ['check-extra'] });
  after.digest = core.computePackDigest(after);
  const beforeFile = path.join(root, 'before.yaml');
  const afterFile = path.join(root, 'after.yaml');
  writeFileSync(beforeFile, packYaml(before), 'utf8');
  writeFileSync(afterFile, packYaml(after), 'utf8');

  const store = new storage.Store(path.join(project, '.assay/assay.db'));
  let verdictsBefore;
  try {
    verdictsBefore = store.listRuns().map((run) => [run.id, store.getVerdict(run.id)?.verdict ?? null]);
  } finally {
    store.close();
  }
  const result = runCli(project, ['pack', 'diff', beforeFile, afterFile, '--pack-id', packId, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = parseJsonOutput(result.stdout);
  assert.equal(report.breaking, true);
  assert.equal(report.rerun_samples_required, true);
  assert.equal(report.changes.some((change) => change.kind === 'check_added' && change.severity === 'breaking'), true);
  const storeAfter = new storage.Store(path.join(project, '.assay/assay.db'));
  let verdictsAfter;
  try {
    verdictsAfter = storeAfter.listRuns().map((run) => [run.id, storeAfter.getVerdict(run.id)?.verdict ?? null]);
  } finally {
    storeAfter.close();
  }
  assert.deepEqual(verdictsAfter, verdictsBefore, 'pack diff must not rewrite historical verdicts');
  return {
    breaking: report.breaking,
    coverage_narrowed: report.coverage_narrowed,
    rerun_samples_required: report.rerun_samples_required,
    historical_runs: report.impact.historical_runs,
    affected_pass_runs: report.impact.affected_pass_runs,
    verdicts_unchanged: true,
    pack: `${packId}@1 -> ${packId}@2`,
    run_id: runId,
  };
}

async function main() {
  const report = {
    stage: 'P4',
    generated_at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    scenarios: null,
    samples: null,
    ci: null,
    real_repo_ci: null,
    export: null,
    pack_diff: null,
    summary: null,
  };

  await scenario('p4-evidence-and-environment-replay', 'all versioned scenarios replay and limited states degrade', async () => {
    report.scenarios = await runScenarioChecks();
    return report.scenarios;
  });

  await scenario('p4-sample-library', '>=30 redacted approved samples across three categories', async () => {
    report.samples = await runSampleChecks();
    return report.samples;
  });

  await scenario('p4-ci', 'verdict exit codes, JUnit, policy and one-shot workspace', async () => {
    report.ci = await runCiChecks();
    return report.ci;
  });

  await scenario('p4-real-repo-ci', 'CI on a real itsdangerous checkout', async () => {
    report.real_repo_ci = await runRealRepoCi();
    return report.real_repo_ci;
  });

  await scenario('p4-export', 'LangSmith-compatible export accepted and displayed', async () => {
    if (!report.ci) throw new Error('CI scenario did not produce a run');
    report.export = await runExportChecks(report.ci.run_id, report.ci.project);
    return report.export;
  });

  await scenario('p4-pack-diff', 'breaking change detection and historical impact without re-judging', async () => {
    if (!report.ci) throw new Error('CI scenario did not produce a project');
    report.pack_diff = await runPackDiffChecks(report.ci.project, 'p4-dod-pass', report.ci.run_id);
    return report.pack_diff;
  });

  let zeroWrite = null;
  await scenario('p4-zero-business-write', 'no business writes, zero evidence-replay Provider calls, isolated side effects', async () => {
    const scenarioCalls = report.scenarios?.provider_calls_for_evidence ?? -1;
    const replayWrites = report.scenarios?.business_writes ?? -1;
    const ciIsolated = report.ci?.isolation?.isolated === true;
    const sourceUnchanged = report.ci?.isolation?.source_unchanged === true;
    assert.equal(scenarioCalls, 0);
    assert.equal(replayWrites, 0);
    assert.equal(ciIsolated, true);
    assert.equal(sourceUnchanged, true);
    zeroWrite = {
      evidence_replay_provider_calls: scenarioCalls,
      replay_business_writes: replayWrites,
      ci_isolated: ciIsolated,
      ci_source_unchanged: sourceUnchanged,
      test_side_effects_isolated: report.ci?.isolation?.cleaned_up === true,
    };
    return zeroWrite;
  });

  const scenarioOk = scenarios.every((item) => item.ok);
  const evidenceOk =
    report.scenarios &&
    report.scenarios.evidence_scenarios > 0 &&
    report.scenarios.evidence_consistent === report.scenarios.evidence_scenarios &&
    report.scenarios.provider_calls_for_evidence === 0 &&
    report.scenarios.environment_reproduced >= 1 &&
    report.scenarios.limited_missing_snapshot?.status === 'REPLAY_LIMITED' &&
    report.scenarios.limited_unreproducible?.status === 'REPLAY_LIMITED' &&
    report.scenarios.tamper_rejected === 'SCENARIO_BUNDLE_DIGEST_MISMATCH';
  const samplesOk =
    report.samples &&
    report.samples.total >= 30 &&
    Object.values(report.samples.counts).every((count) => count > 0) &&
    report.samples.secret_scan === 'clean';
  const ciOk =
    report.ci &&
    report.ci.exit_codes.PASS === 0 &&
    report.ci.exit_codes.FAILED === 1 &&
    report.ci.exit_codes.UNKNOWN === 2 &&
    report.ci.exit_codes.TOOL_ERROR === 3 &&
    report.ci.policy_preserved_verdict === true &&
    report.ci.junit_ok === true &&
    report.ci.isolation.source_unchanged === true;
  const exportOk = report.export?.vendor_hosted === false && report.export?.receiver_display?.verdict === 'PASS';
  const diffOk = report.pack_diff?.breaking === true && report.pack_diff?.verdicts_unchanged === true;
  const zeroWriteOk = zeroWrite?.evidence_replay_provider_calls === 0 && zeroWrite?.replay_business_writes === 0;

  const externalGaps = [];
  externalGaps.push(
    '远程 PR 展示未执行：当前仅生成与 PR 评论等价的本地两列表格；仓库仅有 master 线性开发约束，未创建分支或远端 PR',
  );
  externalGaps.push(
    '供应商托管的评测平台未实机接收：本地已完成 LangSmith 兼容批量摄入契约与接收端显示验证；无 LANGSMITH_API_KEY/工作区可核实',
  );

  const localDodOk = scenarioOk && evidenceOk && samplesOk && ciOk && exportOk && diffOk && zeroWriteOk;
  report.summary = {
    evidence_replay_ok: evidenceOk,
    environment_replay_ok: (report.scenarios?.environment_reproduced ?? 0) >= 1,
    limited_degradation_ok:
      report.scenarios?.limited_missing_snapshot?.status === 'REPLAY_LIMITED' &&
      report.scenarios?.limited_unreproducible?.status === 'REPLAY_LIMITED',
    samples_ok: samplesOk,
    sample_total: report.samples?.total ?? 0,
    sample_real_count: report.samples?.real_count ?? 0,
    ci_local_ok: ciOk,
    real_repo_ci_ok: report.real_repo_ci?.skipped === false,
    real_repo_ci_verdict: report.real_repo_ci?.verdict ?? null,
    export_contract_ok: exportOk,
    pack_diff_ok: diffOk,
    zero_business_write_ok: zeroWriteOk,
    local_dod_ok: localDodOk,
    external_verification_gaps: externalGaps,
    stage_exit_ready: localDodOk && externalGaps.length === 0,
    blocking_gaps: localDodOk ? externalGaps : [...externalGaps, 'local DoD has failing checks'],
    zero_write: zeroWrite,
  };

  mkdirSync(fixtureRoot, { recursive: true });
  const outFile = path.join(fixtureRoot, 'dod-report.json');
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const ciColumnsFile = path.join(fixtureRoot, 'ci-pr-report.md');
  const lines = [
    '# P4 CI 验证结论（本地等价 PR 表格）',
    '',
    '| 仓库 | 验证结论 | 失败条件 | 流水线决定 |',
    '|---|---|---|---|',
    ...(report.ci?.columns ?? []).map((row) => row.replace(/^\| /, '| CI fixture | ')),
  ];
  if (report.real_repo_ci && !report.real_repo_ci.skipped) {
    lines.push(
      `| ${report.real_repo_ci.repo} | ${report.real_repo_ci.verdict} | ${report.real_repo_ci.failed_conditions.join(', ') || '<none>'} | ${report.real_repo_ci.pipeline_decision} |`,
    );
  } else {
    lines.push('| real repo | skipped | <none> | <none> |');
  }
  lines.push('', '> 远端 PR 未创建；本表为 CI 输出的等价展示。');
  writeFileSync(ciColumnsFile, `${lines.join('\n')}\n`, 'utf8');
  process.stdout.write(`P4 DoD report: ${outFile}\n`);
  process.stdout.write(
    `${JSON.stringify({
      local_dod_ok: report.summary.local_dod_ok,
      stage_exit_ready: report.summary.stage_exit_ready,
      evidence_consistent: report.scenarios?.evidence_consistent,
      evidence_total: report.scenarios?.evidence_scenarios,
      environment_reproduced: report.scenarios?.environment_reproduced,
      samples: report.samples?.total,
      real_samples: report.samples?.real_count,
      ci_exit_codes: report.ci?.exit_codes,
      real_repo_ci: report.real_repo_ci?.verdict ?? 'skipped',
      export_contract_ok: report.summary.export_contract_ok,
      pack_diff_ok: report.summary.pack_diff_ok,
      external_gaps: externalGaps.length,
    })}\n`,
  );
  if (!localDodOk) process.exitCode = 1;
}

try {
  await main();
} finally {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
}