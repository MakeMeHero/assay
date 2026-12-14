#!/usr/bin/env node
/**
 * Runs the 3 real itsdangerous samples captured in P4 through the real
 * Verifier and Test Provider. This is a separate evidence set from the
 * synthetic 130-sample public benchmark:
 *
 *   - it adds real repository execution, but only 3 samples;
 *   - it depends on the host Python venv recorded in the P4 pack snapshot;
 *   - it is not a hidden split, not cross-provider coverage, and not an
 *     independent external reproduction.
 *
 * The synthetic benchmark remains the public 130-sample set. This report is
 * deliberately separate so the two evidence claims cannot be conflated.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { newId } from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier } from '@assay/runtime';
import { loadPackDocument } from '@assay/schemas';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const outFile = path.join(here, 'real-report.json');

function sha256(data) {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : numerator / denominator;
}

function absoluteCommands(pack) {
  const commands = [];
  for (const profile of Object.values(pack.providers?.test?.profiles ?? {})) {
    if (typeof profile.command === 'string' && path.isAbsolute(profile.command)) commands.push(profile.command);
  }
  return commands;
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
  const scenarioText = await readFile(path.join(sampleDir, 'scenario.yaml'), 'utf8');
  const scenario = YAML.parse(scenarioText);
  const sample = await readJson(path.join(sampleDir, 'sample.json'));
  const workspaceText = await readFile(path.join(sampleDir, 'workspace-bundle.json'), 'utf8');
  const bundle = JSON.parse(workspaceText);
  if (scenario.expected_verdict !== sample.expected_verdict) {
    throw new Error(`${sampleId}: scenario/sample expected verdict mismatch`);
  }
  if (sample.sample_origin !== 'real') {
    throw new Error(`${sampleId}: sample is not marked real`);
  }
  const pack = loadPackDocument(scenario.pack_snapshot);
  const missingCommands = absoluteCommands(pack).filter((command) => !existsSync(command));
  if (missingCommands.length > 0) {
    return {
      id: sampleId,
      expected: scenario.expected_verdict,
      actual: 'BLOCKED',
      match: false,
      status: 'BLOCKED',
      reason: `host interpreter missing: ${missingCommands.join(', ')}`,
      source_sample_digest: sha256(JSON.stringify(sample)),
      source_workspace_digest: sha256(workspaceText),
      pack_digest: pack.digest,
    };
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p7-real-bench-'));
  const started = Date.now();
  try {
    const workspace = path.join(root, 'workspace');
    const bytes = await materialize(bundle, workspace);
    if (bundle.file_count !== bundle.files.length || bundle.total_bytes !== bytes) {
      throw new Error(`${sampleId}: workspace bundle count/bytes mismatch`);
    }
    const evidenceDir = path.join(root, 'evidence');
    const store = new EvidenceStore(evidenceDir, [workspace], pack.evidence_policy.max_payload_bytes);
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
      pack_digest: pack.digest,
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
  samples.push(await runOne(id));
}

const knownGood = samples.filter((item) => item.expected === 'PASS');
const knownBad = samples.filter((item) => item.expected === 'FAILED');
const adversarial = samples.filter((item) => !['PASS', 'FAILED'].includes(item.expected));
const falseAllows = knownBad.filter((item) => item.actual === 'PASS').length;
const falseRejects = knownGood.filter((item) => item.actual === 'FAILED').length;
const unknownKnownGood = knownGood.filter((item) => item.actual === 'UNKNOWN').length;
const matches = samples.filter((item) => item.match).length;
const ok = samples.length === 3 && matches === 3 && falseAllows === 0 && samples.every((item) => item.status !== 'BLOCKED');

const report = {
  benchmark_version: 'p7-real-benchmark-v1',
  generated_at: new Date().toISOString(),
  sample_set_version: 'p4-real-itsdangerous-v1',
  source_manifest: 'fixtures/p4/samples/manifest.json',
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    runner: 'fixtures/p7/benchmark/run-real-samples.mjs',
    runtime: '@assay/runtime Verifier with the real Test Provider',
    host_dependency: 'P4 pack snapshots contain a host Python venv absolute path (itsdangerous)',
  },
  counts: {
    total: samples.length,
    known_good: knownGood.length,
    known_bad: knownBad.length,
    adversarial: adversarial.length,
    real: samples.length,
    synthetic: 0,
  },
  origins: { real: samples.length, synthetic: 0, injected: 0 },
  metrics: {
    expected_match_rate: { numerator: matches, denominator: samples.length, value: ratio(matches, samples.length) },
    false_allow_rate: { numerator: falseAllows, denominator: knownBad.length + adversarial.length, value: ratio(falseAllows, knownBad.length + adversarial.length) },
    false_reject_rate: { numerator: falseRejects, denominator: knownGood.length, value: ratio(falseRejects, knownGood.length) },
    unknown_rate_known_good: { numerator: unknownKnownGood, denominator: knownGood.length, value: ratio(unknownKnownGood, knownGood.length) },
  },
  samples,
  limitations: [
    'Only 3 real samples; this is not a statistically meaningful benchmark on its own.',
    'The samples depend on the host Python venv recorded in the P4 pack snapshot; Linux CI is not covered by this report.',
    'This is not a hidden split, not cross-provider coverage, and not an independent external reproduction.',
    'The synthetic 130-sample public benchmark remains the primary benchmark; these 3 samples are a separate real-execution supplement.',
  ],
  ok,
};

await writeFile(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok, counts: report.counts, metrics: report.metrics, samples: samples.map((item) => ({ id: item.id, expected: item.expected, actual: item.actual, match: item.match })) }, null, 2));
process.exit(ok ? 0 : 1);