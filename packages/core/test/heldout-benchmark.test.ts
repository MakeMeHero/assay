import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, type VerificationPack } from '@assay/core';
import { loadPackDocument } from '@assay/schemas';

const require = createRequire(import.meta.url);
interface HeldoutLib {
  wilsonInterval(successes: number, trials: number): { lower: number | null; upper: number | null };
  buildExecutionPack(sample: Record<string, unknown>, pythonCommand: string, pythonEnv?: Record<string, string>): VerificationPack;
  makePreregistration(input: Record<string, unknown>): Record<string, unknown>;
  verifyReport(input: Record<string, unknown>): { ok: boolean; issues: string[]; expected_ok: boolean };
  manifestDigest(manifest: Record<string, unknown>): string;
  sha256Text(value: string): string;
  reportMetricsPass(summary: Record<string, unknown>): boolean;
  summarizeBenchmark(manifest: Record<string, unknown>, results: Record<string, unknown>[], thresholds: Record<string, number>): Record<string, any>;
}
const lib = require('../../../scripts/heldout-benchmark/lib.mjs') as HeldoutLib;

function sample(id: string, category: 'known_good' | 'known_bad' | 'adversarial') {
  return {
    id,
    repo: `repo-${id.length % 6}`,
    category,
    origin_class: category === 'known_good' ? 'real-upstream-tree' : category === 'known_bad' ? 'historical-parent-plus-test-patch' : 'post-baseline-tamper',
    expected_outcome: category === 'known_good' ? 'PASS' : category === 'known_bad' ? 'FAILED' : 'NON_PASS',
    test_files: ['tests/test_a.py'],
    source_path: 'src/a.py',
    source_sha256: `sha256:${'a'.repeat(64)}`,
    min_tests: 1,
    test_patch: '',
    post_baseline_edits: [],
  };
}

function fixtureSet() {
  const samples = [
    ...Array.from({ length: 100 }, (_, i) => sample(`good-${i}`, 'known_good')),
    ...Array.from({ length: 370 }, (_, i) => sample(`bad-${i}`, 'known_bad')),
    ...Array.from({ length: 20 }, (_, i) => sample(`adv-${i}`, 'adversarial')),
  ];
  for (const item of samples) {
    const match = item.repo.match(/repo-(\d)/);
    item.repo = `repo-${match?.[1] ?? '0'}`;
  }
  // Ensure every configured repository has samples; assign round-robin explicitly.
  samples.forEach((item, index) => { item.repo = `repo-${index % 6}`; });
  return {
    schema: 'assay-heldout-v1',
    sample_set_version: 'test-v1',
    repositories: Array.from({ length: 6 }, (_, i) => ({ id: `repo-${i}`, url: `https://example.invalid/${i}.git` })),
    samples,
    manifest_digest: null as string | null,
  };
}

function reportFor(manifest: ReturnType<typeof fixtureSet>, preregistration: Record<string, unknown>) {
  const command = '/venv/bin/python';
  const thresholds = preregistration.thresholds as Record<string, number>;
  const results = manifest.samples.map((item) => {
    const actual = item.category === 'known_good' ? 'PASS' : 'FAILED';
    return {
      id: item.id,
      category: item.category,
      expected_outcome: item.expected_outcome,
      verdict: actual,
      status: 'EXECUTED',
      pack_digest: lib.buildExecutionPack(item, command).digest,
      source_pack_recipe_digest: lib.sha256Text(canonicalJson(item)),
      providers: ['file', 'git', 'test'],
    };
  });
  const summary = lib.summarizeBenchmark(manifest as unknown as Record<string, unknown>, results, thresholds);
  return {
    mode: 'HELD_OUT',
    custody_and_blinding: { pre_registered_before_unseal: true, labels_from_assay: false, external_organization_custody: false },
    manifest_digest: lib.manifestDigest(manifest as unknown as Record<string, unknown>),
    preregistration_digest: preregistration.preregistration_digest,
    runner_source_digest: preregistration.runner_source_digest,
    environment: { python_command: command, python_env: {} },
    metrics: summary.metrics,
    distribution: summary.distribution,
    results,
    ok: true,
  };
}

test('changed test targets resolve both class methods and top-level functions to pytest nodeids', (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'assay-nodeid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  git(['init', '--quiet']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(path.join(directory, 'test_sample.py'), 'class TestThing:\n    def test_old(self):\n        assert True\n\ndef test_top():\n    assert 1 == 1\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'parent']);
  const parent = git(['rev-parse', 'HEAD']);
  writeFileSync(path.join(directory, 'test_sample.py'), 'class TestThing:\n    def test_old(self):\n        assert True\n\n    def test_new(self):\n        assert 2 == 2\n\ndef test_top():\n    assert 2 == 2\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'child']);
  const child = git(['rev-parse', 'HEAD']);
  const source = require('../../../scripts/heldout-benchmark/git-source.mjs') as { extractTestTargets(repo: string, parent: string, child: string, files: string[]): string[] };
  assert.deepEqual(source.extractTestTargets(directory, parent, child, ['test_sample.py']), [
    'test_sample.py::TestThing::test_new',
    'test_sample.py::test_top',
  ]);
});

test('applyPatch inside an outer git repository changes target files and rejects no-op patches', (t) => {
  const outer = mkdtempSync(path.join(os.tmpdir(), 'assay-outer-git-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(outer, ['init', '--quiet']);
  const sub = path.join(outer, 'inner-workspace');
  require('node:fs').mkdirSync(sub);
  git(sub, ['init', '--quiet']);
  git(sub, ['config', 'user.email', 'test@example.com']);
  git(sub, ['config', 'user.name', 'Test']);
  writeFileSync(path.join(sub, 'test_a.py'), 'def test_old():\n    assert True\n');
  git(sub, ['add', '.']);
  git(sub, ['commit', '--quiet', '-m', 'parent']);
  const parent = git(sub, ['rev-parse', 'HEAD']);
  writeFileSync(path.join(sub, 'test_a.py'), 'def test_old():\n    assert True\n\ndef test_added():\n    assert 1 == 2\n');
  git(sub, ['add', '.']);
  git(sub, ['commit', '--quiet', '-m', 'child']);
  const child = git(sub, ['rev-parse', 'HEAD']);
  const diff = git(sub, ['diff', parent, child, '--', 'test_a.py']);
  // Remove inner git metadata and restore parent content to reproduce an extracted parent archive inside an outer repo.
  require('node:fs').renameSync(path.join(sub, '.git'), path.join(outer, 'saved-inner-git'));
  writeFileSync(path.join(sub, 'test_a.py'), 'def test_old():\n    assert True\n');
  const source = require('../../../scripts/heldout-benchmark/git-source.mjs') as { applyPatch(dir: string, text: string): boolean };
  assert.equal(source.applyPatch(sub, `${diff}\n`), true);
  assert.ok(require('node:fs').readFileSync(path.join(sub, 'test_a.py'), 'utf8').includes('test_added'));
  assert.equal(source.applyPatch(sub, 'diff --git a/missing.py b/missing.py\n--- a/missing.py\n+++ b/missing.py\n@@ -1 +1 @@\n-x\n+y\n'), false);
});

test('execution Pack bootstrap prepends workspace src before importing pytest', () => {
  const pack = lib.buildExecutionPack(sample('s-order', 'known_good'), '/venv/bin/python');
  const profile = (pack.providers.test?.profiles?.acceptance ?? {}) as { args?: string[] };
  const script = profile.args?.[1] ?? '';
  assert.ok(script.indexOf('sys.path[:0]') >= 0 && script.indexOf('sys.path[:0]') < script.indexOf('import pytest'));
});

test('Wilson upper bound uses the pre-registered 385-sample floor for the 1% claim', () => {
  assert.ok((lib.wilsonInterval(0, 300).upper ?? 1) > 0.01);
  assert.ok((lib.wilsonInterval(0, 385).upper ?? 1) <= 0.01);
});

test('generated File/Test/Git Pack passes schema and frozen digest validation', () => {
  const pack = loadPackDocument(lib.buildExecutionPack(sample('s1', 'known_good'), '/venv/bin/python'));
  assert.equal(pack.status, 'frozen');
  assert.deepEqual([...new Set(pack.checks.map((item) => item.provider))].sort(), ['file', 'git', 'test']);
  assert.ok(pack.checks.every((item) => item.required));
});

test('report verification recomputes metrics, checks recipe bindings, and detects cherry-picked edits', () => {
  const manifest = fixtureSet();
  manifest.manifest_digest = lib.manifestDigest(manifest as unknown as Record<string, unknown>);
  const preregistration = lib.makePreregistration({
    manifest,
    minimums: { known_good: 80, negative_total: 385, repositories: 6, per_repo_known_good: 3, per_repo_known_bad: 5, historical_known_bad: 30 },
    thresholds: { false_allow_upper_95: 0.01, false_reject_upper_95: 0.05, unknown_known_good_upper_95: 0.10, known_bad_failed_lower_95: 0.80 },
    packagesTreeOid: 'a'.repeat(40),
    pythonVersion: '3.12',
    pytestVersion: '8.3.5',
    createdAt: '2026-12-26T00:00:00.000Z',
  });
  const report = reportFor(manifest, preregistration);
  // Replace distribution with the exact summary computed by the library itself.
  const summarized = require('../../../scripts/heldout-benchmark/lib.mjs').summarizeBenchmark(manifest, report.results, preregistration.thresholds);
  report.distribution = summarized.distribution;
  report.ok = summarized.complete && lib.reportMetricsPass(summarized);
  const clean = lib.verifyReport({ report, manifest, preRegistration: preregistration });
  assert.deepEqual(clean.issues, []);
  assert.equal(clean.ok, true);

  const tampered = structuredClone(report);
  const tamperedBad = tampered.results.find((item: { category: string }) => item.category === 'known_bad');
  assert.ok(tamperedBad);
  tamperedBad.verdict = 'PASS';
  const rejected = lib.verifyReport({ report: tampered, manifest, preRegistration: preregistration });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.issues.some((issue: string) => issue.includes('METRICS') || issue.includes('OK_FLAG')));
});
