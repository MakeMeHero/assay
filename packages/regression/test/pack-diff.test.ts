import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '@assay/core';
import { diffPacks } from '../src/pack-diff.js';
import { makePack } from './helpers.js';

test('pack diff flags new required conditions as breaking and assesses historical PASS runs', () => {
  const before = makePack('diff-pack');
  const after = makePack('diff-pack', { revision: 2, extraRequiredCheck: true });
  const report = diffPacks(before, after, {
    historicalRuns: [
      { run_id: 'run_pass_1', verdict: 'PASS' },
      { run_id: 'run_fail_1', verdict: 'FAILED' },
    ],
  });
  assert.equal(report.breaking, true);
  assert.equal(report.rerun_samples_required, true);
  assert.equal(report.impact.available, true);
  assert.equal(report.impact.historical_runs, 2);
  assert.deepEqual(report.impact.affected_pass_runs, ['run_pass_1']);
  assert.equal(report.changes.some((item) => item.kind === 'check_added' && item.severity === 'breaking'), true);
});

test('pack diff marks removed required conditions as coverage narrowing, not breaking', () => {
  const before = makePack('diff-pack', { extraRequiredCheck: true });
  const after = makePack('diff-pack', { revision: 2 });
  const report = diffPacks(before, after, {
    historicalRuns: [{ run_id: 'run_pass_1', verdict: 'PASS' }],
  });
  assert.equal(report.coverage_narrowed, true);
  assert.equal(report.breaking, false);
  assert.deepEqual(report.impact.affected_pass_runs, []);
  assert.equal(report.changes.some((item) => item.kind === 'check_removed'), true);
});

test('pack diff requires sample reruns for provider and expectation changes', () => {
  const before = makePack('diff-pack');
  const changedExpectation = makePack('diff-pack', { revision: 2, expectedResult: 'FAIL' });
  const expectationDiff = diffPacks(before, changedExpectation);
  assert.equal(expectationDiff.breaking, true);
  assert.equal(
    expectationDiff.changes.some((item) => item.kind === 'check_expected_result' && item.severity === 'breaking'),
    true,
  );

  const changedProvider = makePack('diff-pack', { revision: 3 });
  changedProvider.providers.test!.profiles['p4-test']!.timeout_seconds = 5;
  const providerDiff = diffPacks(before, changedProvider);
  assert.equal(providerDiff.rerun_samples_required, true);
  assert.equal(providerDiff.changes.some((item) => item.kind === 'providers_changed'), true);
});

test('pack diff treats same-revision content changes as immutability violations', () => {
  const before = makePack('diff-pack');
  const after = makePack('diff-pack', { extraRequiredCheck: true });
  const report = diffPacks(before, after);
  assert.equal(report.breaking, true);
  assert.equal(report.changes.some((item) => item.kind === 'pack_same_revision'), true);

  const identical = diffPacks(before, makePack('diff-pack'));
  assert.equal(identical.breaking, false);
  assert.equal(identical.changes.some((item) => item.kind === 'pack_same_revision'), false);
});

test('exclude-pattern changes use the correct coverage direction', () => {
  const before = makePack('diff-pack');
  const narrower = makePack('diff-pack', { revision: 2 });
  narrower.fingerprint!.exclude.push('generated/**');
  const narrowedReport = diffPacks(before, narrower);
  assert.equal(narrowedReport.coverage_narrowed, true);
  assert.equal(
    narrowedReport.changes.some(
      (item) => item.kind === 'fingerprint.exclude_narrowed' && item.severity === 'coverage_narrowed',
    ),
    true,
  );

  const wider = makePack('diff-pack', { revision: 3 });
  wider.fingerprint!.exclude = [];
  wider.scope.exclude = [];
  const widenedReport = diffPacks(narrower, wider);
  assert.equal(widenedReport.changes.some((item) => item.kind === 'fingerprint.exclude_widened'), true);
  assert.equal(widenedReport.rerun_samples_required, true);
});

test('pack diff is read-only and never rewrites verdict semantics', () => {
  const before = makePack('diff-pack');
  const after = makePack('diff-pack', { revision: 2, extraRequiredCheck: true });
  const beforeText = canonicalJson(before);
  const afterText = canonicalJson(after);
  diffPacks(before, after, { historicalRuns: [{ run_id: 'run_pass_1', verdict: 'PASS' }] });
  assert.equal(canonicalJson(before), beforeText);
  assert.equal(canonicalJson(after), afterText);
});