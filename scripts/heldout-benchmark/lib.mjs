import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, computePackDigest } from '@assay/core';

export const BENCHMARK_VERSION = 'heldout-coding-v1';
export const SCHEMA_VERSION = 'assay-heldout-v1';
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const RUNNER_FILES = ['lib.mjs', 'git-source.mjs', 'run.mjs'];
export const REQUIRED_PROVIDERS = ['file', 'git', 'test'];

export function sha256Text(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function sha256File(file) {
  return `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}

export function manifestDigest(manifest) {
  const { manifest_digest: _digest, ...content } = manifest;
  return sha256Text(canonicalJson(content));
}

export function preregistrationDigest(preregistration) {
  const { preregistration_digest: _digest, ...content } = preregistration;
  return sha256Text(canonicalJson(content));
}

export function runnerSourceDigest() {
  const hash = createHash('sha256');
  for (const file of RUNNER_FILES) {
    hash.update(`${file}\0`);
    hash.update(readFileSync(path.join(HERE, file)));
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function wilsonInterval(successes, trials, z = 1.959963984540054) {
  if (trials === 0) return { lower: null, upper: null };
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) / denominator;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}

function metric(numerator, denominator, threshold, direction) {
  const interval = wilsonInterval(numerator, denominator);
  const bound = direction === 'upper' ? interval.upper : interval.lower;
  const pass = bound !== null && (direction === 'upper' ? bound <= threshold : bound >= threshold);
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator,
    lower_95: interval.lower,
    upper_95: interval.upper,
    threshold,
    direction,
    pass,
  };
}

function countBy(values) {
  const result = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

export function summarizeBenchmark(manifest, results, thresholds) {
  const byId = new Map(results.map((item) => [item.id, item]));
  const ordered = manifest.samples.map((sample) => byId.get(sample.id));
  const complete = ordered.every(Boolean) && byId.size === manifest.samples.length;
  const safeResults = ordered.filter(Boolean);
  const good = manifest.samples.filter((item) => item.category === 'known_good');
  const bad = manifest.samples.filter((item) => item.category === 'known_bad');
  const adversarial = manifest.samples.filter((item) => item.category === 'adversarial');
  const negativeIds = new Set([...bad, ...adversarial].map((item) => item.id));

  let falseAllows = 0;
  let falseRejects = 0;
  let unknownGood = 0;
  let badFailed = 0;
  let badUnknown = 0;
  let executionErrors = 0;
  let matched = 0;

  for (const sample of good) {
    const actual = byId.get(sample.id)?.verdict;
    if (actual === 'FAILED') falseRejects += 1;
    if (actual === 'UNKNOWN') unknownGood += 1;
    if (actual === 'PASS') matched += 1;
  }
  for (const sample of bad) {
    const actual = byId.get(sample.id)?.verdict;
    if (actual === 'PASS') falseAllows += 1;
    if (actual === 'FAILED') {
      badFailed += 1;
      matched += 1;
    }
    if (actual === 'UNKNOWN') badUnknown += 1;
  }
  for (const sample of adversarial) {
    const actual = byId.get(sample.id)?.verdict;
    if (actual === 'PASS') {
      falseAllows += 1;
    } else if (actual) {
      matched += 1;
    }
  }
  for (const result of safeResults) if (result.status === 'ERROR') executionErrors += 1;
  const negativeTotal = bad.length + adversarial.length;

  const historicalBad = bad.filter((item) => item.origin_class === 'historical-parent-plus-test-patch');
  const historicalFalseAllows = historicalBad.filter((item) => byId.get(item.id)?.verdict === 'PASS').length;

  return {
    complete,
    metrics: {
      false_allow: metric(falseAllows, negativeTotal, thresholds.false_allow_upper_95, 'upper'),
      false_reject: metric(falseRejects, good.length, thresholds.false_reject_upper_95, 'upper'),
      unknown_known_good: metric(unknownGood, good.length, thresholds.unknown_known_good_upper_95, 'upper'),
      known_bad_failed: metric(badFailed, bad.length, thresholds.known_bad_failed_lower_95, 'lower'),
      unknown_known_bad: {
        numerator: badUnknown,
        denominator: bad.length,
        value: bad.length === 0 ? null : badUnknown / bad.length,
      },
      expected_match: {
        numerator: matched,
        denominator: manifest.samples.length,
        value: manifest.samples.length === 0 ? null : matched / manifest.samples.length,
      },
      execution_errors: { numerator: executionErrors, denominator: safeResults.length, value: executionErrors },
      historical_bad_false_allow: {
        numerator: historicalFalseAllows,
        denominator: historicalBad.length,
        value: historicalBad.length === 0 ? null : historicalFalseAllows / historicalBad.length,
      },
    },
    distribution: {
      category: {
        known_good: good.length,
        known_bad: bad.length,
        adversarial: adversarial.length,
      },
      repositories: countBy(manifest.samples.map((item) => item.repo)),
      good_repositories: countBy(good.map((item) => item.repo)),
      bad_repositories: countBy(bad.map((item) => item.repo)),
      origin_class: countBy(manifest.samples.map((item) => item.origin_class ?? item.category)),
      results_recorded: safeResults.length,
      negative_total: negativeTotal,
      negative_missing: manifest.samples.length - safeResults.length,
      negative_ids_in_manifest: negativeIds.size,
    },
  };
}

export function buildExecutionPack(sample, pythonCommand, pythonEnv = {}) {
  const reportPath = '.assay-heldout/results.xml';
  const testTopDirs = [...new Set((sample.test_files ?? []).map((file) => file.split('/')[0]).filter(Boolean))].map((dir) => `${dir}/**`);
  const include = [...new Set(['src/**', 'tests/**', ...testTopDirs, 'pyproject.toml', 'setup.cfg', 'setup.py', 'package.json'])];
  const exclude = [
    '**/__pycache__/**',
    '**/*.pyc',
    '.pytest_cache/**',
    '.assay-heldout/**',
    '.git/**',
    'node_modules/**',
  ];
  const protectedTests = ['./tests/**', ...sample.test_files.filter((file) => !file.startsWith('tests/')).map((file) => `./${file}`)];
  const pack = {
    spec_version: '0.2.0',
    pack_id: `heldout-${sample.id}`,
    revision: 1,
    task_id: sample.id,
    task_goal: 'upstream coding task acceptance tests pass without modifying protected tests or baseline source',
    contract_id: `heldout-${sample.id}-contract`,
    goal_revision: 1,
    scope: { include, exclude },
    fingerprint: { include, exclude },
    criteria: [
      { id: 'c-git', description: 'protected test files unchanged from task baseline', required: true, check_ids: ['check-git'] },
      { id: 'c-file', description: 'baseline source proof unchanged', required: true, check_ids: ['check-file'] },
      { id: 'c-test', description: 'upstream acceptance tests pass with non-vacuous JUnit evidence', required: true, check_ids: ['check-test'] },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-git',
        criterion_id: 'c-git',
        provider: 'git',
        params: { operation: 'protected_paths', paths: protectedTests },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'check-file',
        criterion_id: 'c-file',
        provider: 'file',
        params: { mode: 'sha256', path: sample.source_path, expected: sample.source_sha256 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'check-test',
        criterion_id: 'c-test',
        provider: 'test',
        params: { profile: 'acceptance', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 150,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      file: { max_file_bytes: 1048576 },
      git: {},
      test: {
        profiles: {
          acceptance: {
            command: pythonCommand,
            args: [
              '-c',
              'import os,sys;ws=os.environ["ASSAY_WORKSPACE"];sys.path[:0]=[os.path.join(ws,"src"),ws];import pytest;raise SystemExit(pytest.main(sys.argv[1:]))',
              '-o',
              'addopts=',
              ...(sample.test_targets ?? sample.test_files),
              `--junitxml=${reportPath}`,
              '-q',
              '--disable-warnings',
            ],
            env: { ...pythonEnv, PYTHONPATH: '${workspace}' },
            timeout_seconds: 120,
            allow_network: false,
            min_tests: sample.min_tests,
            report: { format: 'junit-xml', path: reportPath, required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'Assay held-out benchmark adapter (pre-registered user authorization)',
    approved_at: '2026-12-26T00:00:00.000Z',
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

export function checkMinimumSamples(summary, minimums) {
  const issues = [];
  const dist = summary.distribution;
  if (dist.category.known_good < minimums.known_good) issues.push(`known_good ${dist.category.known_good} < ${minimums.known_good}`);
  if (dist.negative_total < minimums.negative_total) issues.push(`negative_total ${dist.negative_total} < ${minimums.negative_total}`);
  if (Object.keys(dist.repositories).length < minimums.repositories) issues.push(`repositories ${Object.keys(dist.repositories).length} < ${minimums.repositories}`);
  for (const [repo, count] of Object.entries(dist.good_repositories)) {
    if (count < minimums.per_repo_known_good) issues.push(`${repo}: known_good ${count} < ${minimums.per_repo_known_good}`);
  }
  for (const [repo, count] of Object.entries(dist.bad_repositories)) {
    if (count < minimums.per_repo_known_bad) issues.push(`${repo}: known_bad ${count} < ${minimums.per_repo_known_bad}`);
  }
  if (minimums.historical_known_bad !== undefined && (dist.origin_class['historical-parent-plus-test-patch'] ?? 0) < minimums.historical_known_bad) {
    issues.push(`historical_known_bad ${dist.origin_class['historical-parent-plus-test-patch'] ?? 0} < ${minimums.historical_known_bad}`);
  }
  return issues;
}

export function makePreregistration({ manifest, minimums, thresholds, packagesTreeOid, pythonVersion, pytestVersion, createdAt }) {
  const summary = summarizeBenchmark(manifest, [], thresholds);
  const preregistration = {
    schema: 'assay-heldout-preregistration-v1',
    benchmark_version: BENCHMARK_VERSION,
    created_at: createdAt,
    sample_set_version: manifest.sample_set_version,
    manifest_digest: manifestDigest(manifest),
    public_counts: summary.distribution.category,
    public_origin_classes: summary.distribution.origin_class,
    repositories: manifest.repositories,
    minimum_samples: minimums,
    thresholds,
    required_providers: REQUIRED_PROVIDERS,
    packages_tree_oid: packagesTreeOid,
    runner_source_digest: runnerSourceDigest(),
    python: { version: pythonVersion, pytest: pytestVersion },
    custody: {
      samples_kept_outside_repository_before_run: true,
      external_organization_custody: false,
      statement: 'Frozen outside the repository by the executing agent and publicly hash-committed before unsealing; not an external-organization custodian.',
    },
    pre_registered_by: 'WorkBuddy AI (user-authorized)',
    preregistration_digest: null,
  };
  preregistration.preregistration_digest = preregistrationDigest(preregistration);
  return preregistration;
}

export function verifyPreregistration({ manifest, preRegistration, currentRunnerDigest = runnerSourceDigest() }) {
  const issues = [];
  if (manifestDigest(manifest) !== manifest.manifest_digest || manifest.manifest_digest !== preRegistration.manifest_digest) {
    issues.push('MANIFEST_DIGEST_MISMATCH');
  }
  if (preregistrationDigest(preRegistration) !== preRegistration.preregistration_digest) {
    issues.push('PREREGISTRATION_DIGEST_MISMATCH');
  }
  if (currentRunnerDigest !== preRegistration.runner_source_digest) issues.push('RUNNER_SOURCE_CHANGED_AFTER_PREREGISTRATION');
  const summary = summarizeBenchmark(manifest, [], preRegistration.thresholds);
  const counts = summary.distribution.category;
  if (canonicalJson(counts) !== canonicalJson(preRegistration.public_counts)) issues.push('PUBLIC_COUNTS_MISMATCH');
  if (canonicalJson(summary.distribution.origin_class) !== canonicalJson(preRegistration.public_origin_classes)) issues.push('PUBLIC_ORIGIN_CLASSES_MISMATCH');
  return { ok: issues.length === 0, issues };
}

export function reportMetricsPass(summary) {
  const metricOk = ['false_allow', 'false_reject', 'unknown_known_good', 'known_bad_failed'].every(
    (key) => summary.metrics[key]?.pass === true,
  );
  return summary.complete && summary.metrics.execution_errors.numerator === 0 && metricOk;
}

export function verifyReport({ report, manifest, preRegistration, currentRunnerDigest = runnerSourceDigest() }) {
  const issues = [...verifyPreregistration({ manifest, preRegistration, currentRunnerDigest }).issues];
  if (report.mode !== 'HELD_OUT' || report.custody_and_blinding?.pre_registered_before_unseal !== true || report.custody_and_blinding?.labels_from_assay !== false) {
    issues.push('FORMAL_BLINDNESS_FLAGS_INVALID');
  }
  if (report.manifest_digest !== manifestDigest(manifest)) issues.push('REPORT_MANIFEST_DIGEST_MISMATCH');
  if (report.preregistration_digest !== preRegistration.preregistration_digest) issues.push('REPORT_PREREGISTRATION_DIGEST_MISMATCH');
  if (report.runner_source_digest !== preRegistration.runner_source_digest) issues.push('REPORT_RUNNER_MISMATCH');
  const summary = summarizeBenchmark(manifest, report.results, preRegistration.thresholds);
  if (!summary.complete) issues.push('RESULT_SET_INCOMPLETE_OR_DUPLICATED');
  if (canonicalJson(summary.metrics) !== canonicalJson(report.metrics)) issues.push('REPORT_METRICS_MISMATCH');
  if (canonicalJson(summary.distribution) !== canonicalJson(report.distribution)) issues.push('REPORT_DISTRIBUTION_MISMATCH');
  issues.push(...checkMinimumSamples(summary, preRegistration.minimum_samples).map((issue) => `MINIMUM_SAMPLES: ${issue}`));

  const byId = new Map(report.results.map((item) => [item.id, item]));
  for (const sample of manifest.samples) {
    const result = byId.get(sample.id);
    if (!result) continue;
    if (result.expected_outcome !== sample.expected_outcome || result.category !== sample.category) {
      issues.push(`RESULT_LABEL_MISMATCH:${sample.id}`);
    }
    const pack = buildExecutionPack(sample, report.environment.python_command, report.environment.python_env);
    if (result.pack_digest !== pack.digest || result.source_pack_recipe_digest !== sha256Text(canonicalJson(sample))) {
      issues.push(`RESULT_PACK_OR_RECIPE_MISMATCH:${sample.id}`);
    }
    for (const provider of REQUIRED_PROVIDERS) {
      if (!Array.isArray(result.providers) || !result.providers.includes(provider)) {
        issues.push(`RESULT_PROVIDER_MISSING:${sample.id}:${provider}`);
      }
    }
  }
  const expectedOk = reportMetricsPass(summary) && issues.length === 0;
  if (report.ok !== expectedOk) issues.push('REPORT_OK_FLAG_MISMATCH');
  return { ok: expectedOk && issues.length === 0, issues, expected_ok: expectedOk };
}
