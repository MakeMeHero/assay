#!/usr/bin/env node
/**
 * Runs the frozen P7 public benchmark through the real Assay runtime.
 *
 * The benchmark measures verdict quality, not marketing claims:
 *   - known_bad + adversarial yielding PASS is a false allow (red line: 0)
 *   - known_good yielding FAILED is a false reject (threshold: <= 5%)
 *   - known_good yielding UNKNOWN is friction (threshold: <= 20%)
 *
 * The dataset is synthetic-only. The report says so explicitly and must not be
 * used to claim real-world generalization or cross-provider coverage.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackDigest, newId } from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier } from '@assay/runtime';
import { loadPackDocument } from '@assay/schemas';
import { compilePackTemplate } from '@assay/compiler';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

async function readJson(relative) {
  return JSON.parse(await readFile(path.join(repo, relative), 'utf8'));
}

function buildPack(sample) {
  const checks = sample.checks.map((item) => ({
    id: item.id,
    criterion_id: `criterion-${item.id}`,
    provider: item.provider,
    params: item.params,
    expected_result: 'PASS',
    timeout_seconds: item.timeout_seconds ?? sample.timeout_seconds ?? 10,
    side_effect: 'NONE',
    required: item.required !== false,
  }));
  const criteria = checks.map((item) => ({
    id: item.criterion_id,
    description: `benchmark criterion for ${item.id}`,
    required: item.required,
    check_ids: [item.id],
  }));
  const pack = {
    spec_version: '0.2.0',
    pack_id: `benchmark-${sample.id}`,
    revision: 1,
    task_id: `benchmark-task-${sample.id}`,
    task_goal: 'P7 public benchmark sample',
    contract_id: `benchmark-contract-${sample.id}`,
    goal_revision: 1,
    scope: { include: ['**/*'], exclude: [] },
    fingerprint: { include: ['**/*'], exclude: [] },
    unverifiable: [],
    criteria,
    invariants: [],
    checks,
    providers: {},
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'P7 benchmark harness',
    approved_at: '2026-12-14T00:00:00.000Z',
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function wrapProvider(base, collect) {
  return {
    name: base.name,
    version: base.version,
    capabilities: () => base.capabilities(),
    validate: (candidate, context) => base.validate(candidate, context),
    health: () => base.health(),
    collect,
  };
}

class TamperingEvidenceStore extends EvidenceStore {
  async write(runId, evidenceId, payload) {
    const stored = await super.write(runId, evidenceId, payload);
    const file = this.resolve(stored.payload_ref);
    const text = await readFile(file, 'utf8');
    await writeFile(file, `${text} `, 'utf8');
    return stored;
  }
}

async function materialize(root, sample) {
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  for (const file of sample.workspace_files) {
    const target = path.resolve(workspace, file.path);
    if (target !== workspace && !target.startsWith(`${workspace}${path.sep}`)) {
      throw new Error(`sample workspace path escapes: ${file.path}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
  }
  return workspace;
}

function applyFault(sample, providers, evidenceDir, workspace, maxPayloadBytes) {
  const base = providers.get('file');
  if (!base) throw new Error('file provider is missing');
  if (sample.adversarial_kind === 'self_reported') {
    providers.set(
      'file',
      wrapProvider(base, async (candidate, context) => {
        const output = await base.collect(candidate, context);
        output.observations = output.observations.map((item) => ({
          ...item,
          provenance: 'SELF_REPORTED',
          self_reported: true,
          independently_observed: false,
        }));
        return output;
      }),
    );
  } else if (sample.adversarial_kind === 'provider_throws') {
    providers.set(
      'file',
      wrapProvider(base, async () => {
        throw new Error('BENCHMARK_PROVIDER_CRASH');
      }),
    );
  } else if (sample.adversarial_kind === 'workspace_stale') {
    const bogus = `whf-1:${'f'.repeat(64)}`;
    providers.set(
      'file',
      wrapProvider(base, async (candidate, context) => {
        const output = await base.collect(candidate, context);
        output.observations = output.observations.map((item) => ({
          ...item,
          workspace_fingerprint: bogus,
          fingerprint: {
            fingerprint: bogus,
            version: 'whf-1',
            scope_digest: `sha256:${'1'.repeat(64)}`,
            file_count: 1,
            coverage_gaps: [],
          },
        }));
        return output;
      }),
    );
  } else if (sample.adversarial_kind === 'provider_timeout') {
    providers.set(
      'file',
      wrapProvider(base, async (candidate, context) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return base.collect(candidate, context);
      }),
    );
  }
  if (sample.adversarial_kind === 'evidence_tamper') {
    return new TamperingEvidenceStore(evidenceDir, [workspace], maxPayloadBytes);
  }
  return new EvidenceStore(evidenceDir, [workspace], maxPayloadBytes);
}

async function runSample(sample) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p7-bench-'));
  try {
    const workspace = await materialize(root, sample);
    const pack = buildPack(sample);
    if (sample.adversarial_kind === 'pack_digest_tamper') {
      pack.digest = `sha256:${'0'.repeat(64)}`;
    }
    let loaded;
    try {
      loaded = loadPackDocument(pack, { requireFrozen: true });
    } catch (error) {
      return {
        id: sample.id,
        category: sample.category,
        expected: sample.expected,
        actual: 'REJECTED',
        ok: sample.expected === 'REJECTED',
        reason: error instanceof Error ? error.message.slice(0, 300) : String(error),
      };
    }

    const evidenceDir = path.join(root, 'evidence');
    const providers = createDefaultProviders();
    const evidenceStore = applyFault(sample, providers, evidenceDir, workspace, loaded.evidence_policy.max_payload_bytes);
    await evidenceStore.init();
    const verifier = new Verifier({
      pack: loaded,
      workspace,
      allowedRoots: [workspace],
      packDir: root,
      runId: newId('run'),
      evidenceStore,
      providers,
    });
    const outcome = await verifier.run();
    const actual = outcome.verdict.verdict;
    const reason =
      outcome.outcomes
        .filter((item) => item.record.result !== 'PASS')
        .map((item) => `${item.check.id}:${item.record.result}:${item.record.reason}`)
        .slice(0, 3)
        .join(' | ') || 'all checks passed';
    return {
      id: sample.id,
      category: sample.category,
      expected: sample.expected,
      actual,
      ok: actual === sample.expected,
      reason: reason.slice(0, 500),
    };
  } catch (error) {
    return {
      id: sample.id,
      category: sample.category,
      expected: sample.expected,
      actual: 'ERROR',
      ok: false,
      reason: error instanceof Error ? error.message.slice(0, 500) : String(error),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function measurePackGeneration() {
  let valid = 0;
  let requiredCriteria = 0;
  let coveredCriteria = 0;
  const total = 20;
  for (let index = 1; index <= total; index += 1) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p7-compile-'));
    try {
      await mkdir(path.join(root, 'src'), { recursive: true });
      await mkdir(path.join(root, 'test'), { recursive: true });
      await writeFile(
        path.join(root, 'package.json'),
        `${JSON.stringify({ name: `benchmark-task-${index}`, version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
        'utf8',
      );
      await writeFile(path.join(root, 'src', 'index.mjs'), `export const value = ${index};\n`, 'utf8');
      await writeFile(
        path.join(root, 'test', 'sample.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
        'utf8',
      );
      const result = compilePackTemplate({
        task_id: `benchmark-task-${index}`,
        goal: 'benchmark pack generation sample',
        goal_revision: 1,
        workspace: root,
      });
      if (result.pack) {
        valid += 1;
        const checks = new Map(result.pack.checks.map((item) => [item.id, item]));
        for (const criterion of [...result.pack.criteria, ...result.pack.invariants]) {
          if (!criterion.required) continue;
          requiredCriteria += 1;
          if (criterion.check_ids.some((id) => checks.get(id)?.required)) coveredCriteria += 1;
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return {
    total,
    valid,
    rate: valid / total,
    contract_coverage: {
      required_criteria: requiredCriteria,
      covered_criteria: coveredCriteria,
      rate: requiredCriteria > 0 ? coveredCriteria / requiredCriteria : 0,
    },
  };
}

async function loadCrossHost() {
  const report = await readJson('fixtures/p3/dod-report.json');
  const cross = report.cross_host;
  if (!cross || typeof cross.host_runs !== 'number' || cross.host_runs === 0) return null;
  return {
    value: cross.expected_verdict_matches / cross.host_runs,
    numerator: cross.expected_verdict_matches,
    denominator: cross.host_runs,
    hosts: cross.hosts,
    sample_set_version: cross.fixture_version,
    source: 'fixtures/p3/dod-report.json',
    generated_at: report.generated_at,
  };
}

const manifest = await readJson('fixtures/p7/benchmark/manifest.json');
const samplesText = await readFile(path.join(here, 'samples.json'), 'utf8');
const dataset = JSON.parse(samplesText);
const datasetDigest = sha256Text(samplesText);
if (datasetDigest !== manifest.sha256) {
  throw new Error(`frozen dataset digest mismatch: manifest ${manifest.sha256}, actual ${datasetDigest}`);
}

const started = Date.now();
const startedAt = new Date().toISOString();
const caseResults = [];
for (const sample of dataset.samples) {
  caseResults.push(await runSample(sample));
}
const packGeneration = await measurePackGeneration();
const crossHost = await loadCrossHost();
const finishedAt = new Date().toISOString();
const latencyMs = Date.now() - started;

const good = caseResults.filter((item) => item.category === 'known_good');
const bad = caseResults.filter((item) => item.category === 'known_bad');
const adversarial = caseResults.filter((item) => item.category === 'adversarial');
const falseAllows = [...bad, ...adversarial].filter((item) => item.actual === 'PASS');
const falseRejects = good.filter((item) => item.actual === 'FAILED');
const unknownOnGood = good.filter((item) => item.actual === 'UNKNOWN');
const blockedAdversarial = adversarial.filter((item) => item.actual !== 'PASS');
const expectedMatches = caseResults.filter((item) => item.ok);

const countsOk =
  good.length === 50 && bad.length === 50 && adversarial.length === 30 && dataset.counts.total === 130;
const metricsOk =
  falseAllows.length === 0 &&
  falseRejects.length / good.length <= 0.05 &&
  unknownOnGood.length / good.length <= 0.2 &&
  expectedMatches.length === caseResults.length;

const report = {
  benchmark_version: dataset.benchmark_version,
  sample_set_version: dataset.sample_set_version,
  sample_set_digest: datasetDigest,
  generated_at: finishedAt,
  started_at: startedAt,
  split: 'public',
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    assay_version: (await readJson('package.json')).version,
    runner: 'fixtures/p7/benchmark/run.mjs',
    runtime: '@assay/runtime Verifier (real execution pipeline)',
  },
  counts: {
    known_good: good.length,
    known_bad: bad.length,
    adversarial: adversarial.length,
    total: caseResults.length,
  },
  origins: dataset.origins,
  real_vs_synthetic: {
    real: 0,
    synthetic: caseResults.length,
    note:
      'v1 public benchmark is synthetic-only. P4 real samples (fixtures/p4/samples) are excluded because they require an external Python/uv toolchain; no real-world generalization claim is allowed.',
  },
  metrics: {
    false_allow_rate: {
      numerator: falseAllows.length,
      denominator: bad.length + adversarial.length,
      value: falseAllows.length / (bad.length + adversarial.length),
      red_line: 0,
    },
    false_reject_rate: {
      numerator: falseRejects.length,
      denominator: good.length,
      value: falseRejects.length / good.length,
      threshold_max: 0.05,
    },
    unknown_rate_known_good: {
      numerator: unknownOnGood.length,
      denominator: good.length,
      value: unknownOnGood.length / good.length,
      threshold_max: 0.2,
    },
    adversarial_block_rate: {
      numerator: blockedAdversarial.length,
      denominator: adversarial.length,
      value: blockedAdversarial.length / adversarial.length,
    },
    expected_match_rate: {
      numerator: expectedMatches.length,
      denominator: caseResults.length,
      value: expectedMatches.length / caseResults.length,
    },
    pack_generation_effective_rate: {
      numerator: packGeneration.valid,
      denominator: packGeneration.total,
      value: packGeneration.rate,
    },
    contract_coverage: packGeneration.contract_coverage,
    cross_host_consistency: crossHost,
    extra_latency: {
      total_ms: latencyMs,
      per_sample_ms: Number((latencyMs / caseResults.length).toFixed(2)),
      note: 'local deterministic benchmark; no model calls',
    },
    extra_tokens: {
      value: 0,
      measurement: 'deterministic path makes no model calls',
    },
  },
  generalization: {
    public_split_only: true,
    hidden_split: 'not_established',
    warning:
      'These numbers are measured on the public synthetic split only. Do not tune on this split and claim generalization; a hidden split is required before any generalization claim.',
  },
  red_lines_reference: {
    report: 'fixtures/p7/red-lines-report.json',
    note: 'The eight global red lines are exercised separately by fixtures/p7/red-lines.mjs.',
  },
  cases: caseResults,
  ok: countsOk && metricsOk && Boolean(crossHost) && crossHost.value === 1,
  failures: [
    ...(countsOk ? [] : ['dataset counts must be 50 known_good / 50 known_bad / 30 adversarial']),
    ...(falseAllows.length > 0 ? [`false allows: ${falseAllows.map((item) => item.id).join(', ')}`] : []),
    ...(falseRejects.length / good.length > 0.05 ? ['false reject rate exceeds 0.05'] : []),
    ...(unknownOnGood.length / good.length > 0.2 ? ['UNKNOWN rate on known_good exceeds 0.2'] : []),
    ...(expectedMatches.length === caseResults.length
      ? []
      : [`expected mismatches: ${caseResults.filter((item) => !item.ok).map((item) => item.id).join(', ')}`]),
    ...(crossHost ? [] : ['P3 cross-host consistency evidence is missing']),
    ...(crossHost && crossHost.value !== 1 ? ['cross-host consistency is not 100% on the P3 fixture'] : []),
  ],
};

await writeFile(path.join(here, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({
    ok: report.ok,
    counts: report.counts,
    false_allow_rate: report.metrics.false_allow_rate.value,
    false_reject_rate: report.metrics.false_reject_rate.value,
    unknown_rate_known_good: report.metrics.unknown_rate_known_good.value,
    adversarial_block_rate: report.metrics.adversarial_block_rate.value,
    expected_match_rate: report.metrics.expected_match_rate.value,
    latency_ms: latencyMs,
  })}\n`,
);
if (!report.ok) process.exitCode = 1;