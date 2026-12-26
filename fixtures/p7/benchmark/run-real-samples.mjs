#!/usr/bin/env node
/**
 * Runs the 3 real itsdangerous samples from P4 with a reproducible Python venv.
 * Frozen source Pack snapshots are never edited: the environment adapter creates
 * a new, separately digested execution Pack and records both digests.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { newId } from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier, adaptPackForPython, ensurePytestEnvironment } from '@assay/runtime';
import { loadPackDocument } from '@assay/schemas';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const outFile = path.resolve(repo, option('--out', path.join(here, process.platform === 'win32' ? 'real-report.json' : `real-report-${process.platform}.json`)));
const pythonEnv = ensurePytestEnvironment({
  basePython: option('--python', process.env.ASSAY_PYTHON),
  cacheDir: path.resolve(repo, option('--cache-dir', path.join(os.tmpdir(), 'assay-portable-python'))),
});

function sha256(data) {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : numerator / denominator;
}

async function materialize(bundle, workspace) {
  let bytes = 0;
  for (const file of bundle.files) {
    const target = path.resolve(workspace, file.path);
    if (target !== workspace && !target.startsWith(`${workspace}${path.sep}`)) {
      throw new Error(`workspace bundle path escapes: ${file.path}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    const data = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content;
    bytes += Buffer.byteLength(data);
    await writeFile(target, data);
  }
  return bytes;
}

async function runOne(sampleId) {
  const sampleDir = path.join(repo, 'fixtures/p4/samples', sampleId);
  const scenario = YAML.parse(await readFile(path.join(sampleDir, 'scenario.yaml'), 'utf8'));
  const sample = await readJson(path.join(sampleDir, 'sample.json'));
  const workspaceText = await readFile(path.join(sampleDir, 'workspace-bundle.json'), 'utf8');
  const bundle = JSON.parse(workspaceText);
  const sourcePack = loadPackDocument(scenario.pack_snapshot);
  if (scenario.expected_verdict !== sample.expected_verdict) {
    throw new Error(`${sampleId}: scenario/sample expected verdict mismatch`);
  }
  if (sample.sample_origin !== 'real') {
    throw new Error(`${sampleId}: sample is not marked real`);
  }

  const profileName = sourcePack.checks.find((check) => check.provider === 'test')?.params.profile;
  if (typeof profileName !== 'string') throw new Error(`${sampleId}: missing test profile reference`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p7-real-bench-'));
  const started = Date.now();
  try {
    const workspace = path.join(root, 'workspace');
    const bytes = await materialize(bundle, workspace);
    if (bundle.file_count !== bundle.files.length || bundle.total_bytes !== bytes) {
      throw new Error(`${sampleId}: workspace bundle count/bytes mismatch`);
    }
    const pack = loadPackDocument(
      adaptPackForPython(sourcePack, pythonEnv.command, pythonEnv.env, {
        profile: profileName,
        idSuffix: `py${pythonEnv.python_version.replace('.', '_')}`,
      }),
    );
    const store = new EvidenceStore(path.join(root, 'evidence'), [workspace], pack.evidence_policy.max_payload_bytes);
    await store.init();
    const verifier = new Verifier({
      pack,
      workspace,
      allowedRoots: [workspace],
      packDir: root,
      runId: newId('run'),
      evidenceStore: store,
      providers: createDefaultProviders(),
    });
    const outcome = await verifier.run();
    return {
      id: sampleId,
      expected: scenario.expected_verdict,
      actual: outcome.verdict.verdict,
      match: outcome.verdict.verdict === scenario.expected_verdict,
      status: 'EXECUTED',
      duration_ms: Date.now() - started,
      source_sample_digest: sha256(JSON.stringify(sample)),
      source_workspace_digest: sha256(workspaceText),
      source_pack_digest: sourcePack.digest,
      execution_pack_digest: pack.digest,
      python: pythonEnv.python_version,
      checks: outcome.outcomes.map((item) => ({
        id: item.check.id,
        result: item.record.result,
        execution_status: item.record.execution_status,
        reason: item.record.reason,
      })),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const manifest = await readJson(path.join(repo, 'fixtures/p4/samples/manifest.json'));
const realIds = manifest.real_samples ?? [];
if (realIds.length !== 3) throw new Error(`expected 3 real samples, found ${realIds.length}`);

const samples = [];
for (const id of realIds) {
  try {
    samples.push(await runOne(id));
  } catch (error) {
    samples.push({
      id,
      expected: 'UNKNOWN',
      actual: 'UNKNOWN',
      match: false,
      status: 'ERROR',
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

const knownGood = samples.filter((item) => item.expected === 'PASS');
const knownBad = samples.filter((item) => item.expected === 'FAILED');
const falseAllows = knownBad.filter((item) => item.actual === 'PASS').length;
const falseRejects = knownGood.filter((item) => item.actual === 'FAILED').length;
const unknownKnownGood = knownGood.filter((item) => item.actual === 'UNKNOWN').length;
const matches = samples.filter((item) => item.match).length;
const ok = samples.length === 3 && matches === 3 && falseAllows === 0 && samples.every((item) => item.status === 'EXECUTED');

const report = {
  benchmark_version: 'p7-real-benchmark-v2',
  generated_at: new Date().toISOString(),
  sample_set_version: 'p4-real-itsdangerous-v1',
  source_manifest: 'fixtures/p4/samples/manifest.json',
  legacy_host_report: 'fixtures/p7/benchmark/real-report-win32-host-legacy.json',
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    runner: 'fixtures/p7/benchmark/run-real-samples.mjs',
    runtime: '@assay/runtime Verifier with File/Git/Test providers',
    python: pythonEnv.python_version,
    pytest: pythonEnv.pytest_version,
    python_environment: pythonEnv.venv_dir,
    host_dependency: `managed venv pytest==${pythonEnv.pytest_version}; frozen source Pack digest preserved separately`,
  },
  counts: {
    total: samples.length,
    known_good: knownGood.length,
    known_bad: knownBad.length,
    adversarial: 0,
    real: samples.length,
    synthetic: 0,
  },
  origins: { real: samples.length, synthetic: 0, injected: 0 },
  metrics: {
    expected_match_rate: { numerator: matches, denominator: samples.length, value: ratio(matches, samples.length) },
    false_allow_rate: { numerator: falseAllows, denominator: knownBad.length, value: ratio(falseAllows, knownBad.length) },
    false_reject_rate: { numerator: falseRejects, denominator: knownGood.length, value: ratio(falseRejects, knownGood.length) },
    unknown_rate_known_good: { numerator: unknownKnownGood, denominator: knownGood.length, value: ratio(unknownKnownGood, knownGood.length) },
  },
  samples,
  limitations: [
    'Only 3 real samples from one repository; this is not a statistically meaningful benchmark on its own.',
    'The managed environment is provisioned locally with Python and pinned pytest, not an immutable OCI image digest.',
    'This is not a hidden split and not an independent external reproduction.',
    'The synthetic 130-sample public benchmark remains a separate synthetic evidence set.',
  ],
  ok,
};

await mkdir(path.dirname(outFile), { recursive: true });
await writeFile(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok, out: outFile, counts: report.counts, metrics: report.metrics, samples: samples.map((item) => ({ id: item.id, expected: item.expected, actual: item.actual, match: item.match })) }, null, 2));
process.exit(ok ? 0 : 1);
