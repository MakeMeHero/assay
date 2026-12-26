import test from 'node:test';
import assert from 'node:assert/strict';
import type { Evidence, VerificationPack, Verdict } from '@assay/core';
import { buildReportV1, renderReportV1, suggestionFor, type ReportV1Check } from '../src/report-v1.js';

function pack(): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'report-pack',
    revision: 3,
    task_id: 'report-task',
    task_goal: 'report v1',
    contract_id: 'report-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    unverifiable: [
      { id: 'u-manual', description: '界面主观满意度', reason: '主观判断，需要人工评审' },
    ],
    criteria: [
      { id: 'c-pass', description: '通过的独立检查', required: true, check_ids: ['check-pass'] },
      { id: 'c-fail', description: '失败的条件', required: true, check_ids: ['check-fail'] },
      { id: 'c-self', description: '仅自述的条件', required: true, check_ids: ['check-self'] },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-pass',
        criterion_id: 'c-pass',
        provider: 'test',
        params: { profile: 'p' },
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
      {
        id: 'check-fail',
        criterion_id: 'c-fail',
        provider: 'file',
        params: { mode: 'exists', path: 'src/a.js' },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'check-self',
        criterion_id: 'c-self',
        provider: 'file',
        params: { mode: 'exists', path: 'src/b.js' },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: true,
      },
    ],
    providers: {},
    evidence_policy: { max_payload_bytes: 65536, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: `sha256:${'a'.repeat(64)}`,
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    spec_version: '0.2.0',
    evidence_id: 'ev_1',
    run_id: 'run_1',
    task_id: 'report-task',
    pack_id: 'report-pack',
    pack_revision: 3,
    provider: 'file',
    provider_version: '0.1.0',
    observer: 'test',
    subject: 'src/a.js',
    observed_at: '2026-01-01T00:00:00Z',
    collection_method: 'test',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload_ref: 'run_1/ev_1.json',
    payload_digest: `sha256:${'b'.repeat(64)}`,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
    ...overrides,
  };
}

function check(overrides: Partial<ReportV1Check> & Pick<ReportV1Check, 'check_id'>): ReportV1Check {
  return {
    result: 'PASS',
    execution_status: 'COMPLETED',
    reason: 'ok',
    evidence: [evidence()],
    ...overrides,
  };
}

function verdict(overrides: Partial<Verdict> = {}): Verdict {
  return {
    spec_version: '0.2.0',
    run_id: 'run_1',
    task_id: 'report-task',
    goal_revision: 1,
    pack_id: 'report-pack',
    pack_revision: 3,
    pack_digest: `sha256:${'a'.repeat(64)}`,
    verdict: 'FAILED',
    coverage: {
      total_checks: 3,
      required_checks: 3,
      optional_checks: 0,
      passed: 1,
      failed: 1,
      unknown: 1,
      uncovered_criteria: [],
      optional_unknown_checks: [],
    },
    evidence_scope: {
      run_id: 'run_1',
      evidence_ids: ['ev_1'],
      providers: ['file'],
      observed_at_start: '2026-01-01T00:00:00Z',
      observed_at_end: '2026-01-01T00:00:01Z',
      includes_self_reported: true,
      workspace_fingerprint: `whf-1:${'c'.repeat(64)}`,
      fingerprint_version: 'whf-1',
      fingerprint_scope_digest: `sha256:${'d'.repeat(64)}`,
      fingerprint_coverage_gaps: ['SYMLINK_NOT_FOLLOWED:src/link.js'],
      freshness: 'STALE',
    },
    created_at: '2026-01-01T00:00:02Z',
    ...overrides,
  };
}

function build(checks: ReportV1Check[], overrides: Partial<Verdict> = {}) {
  return buildReportV1({
    run: {
      run_id: 'run_1',
      task_id: 'report-task',
      goal_revision: 1,
      pack_id: 'report-pack',
      pack_revision: 3,
      pack_digest: `sha256:${'a'.repeat(64)}`,
      mode: 'enforce',
      started_at: '2026-01-01T00:00:00Z',
      finished_at: '2026-01-01T00:00:02Z',
    },
    pack: pack(),
    verdict: verdict(overrides),
    checks,
    overrides: [],
  });
}

test('report v1 separates verified, self-reported, unverifiable and failed/unknown sections', () => {
  const model = build([
    check({ check_id: 'check-pass' }),
    check({ check_id: 'check-fail', result: 'FAIL', reason: 'file does not exist' }),
    check({
      check_id: 'check-self',
      result: 'UNKNOWN',
      execution_status: 'NOT_RUN',
      reason: 'SELF_REPORT_ONLY: no independent evidence',
      evidence: [evidence({ evidence_id: 'ev_self', self_reported: true, provenance: 'SELF_REPORTED', independently_observed: false })],
    }),
  ]);
  assert.deepEqual(model.sections.verified.map((item) => item.criterion_id), ['c-pass']);
  assert.deepEqual(model.sections.selfReported.map((item) => item.criterion_id), ['c-self']);
  assert.equal(model.sections.unverifiable.length, 2);
  assert.ok(model.sections.unverifiable.some((item) => item.id === 'u-manual'));
  assert.ok(model.sections.unverifiable.some((item) => item.source === 'coverage_gap'));
  assert.deepEqual(model.sections.failedOrUnknown.map((item) => item.criterion_id), ['c-fail']);
  assert.match(model.sections.failedOrUnknown[0]?.suggestion ?? '', /修复失败条件/);

  const text = renderReportV1(model);
  assert.match(text, /\[FAILED\] report-pack@3/);
  assert.match(text, /① 已独立验证 \(1\)/);
  assert.match(text, /② 仅 Agent 自述 \(1\)/);
  assert.match(text, /③ 无法自动验证 \(2\)/);
  assert.match(text, /④ 失败或未知 \(1\)/);
  assert.match(text, /u-manual: 界面主观满意度/);
  assert.match(text, /SYMLINK_NOT_FOLLOWED/);
});

test('section ③ is always rendered and writes 无 when empty', () => {
  const model = build([check({ check_id: 'check-pass' })], {});
  model.sections.unverifiable = [];
  const text = renderReportV1(model);
  assert.match(text, /③ 无法自动验证 \(0\)\n  无/);
});

test('a required criterion without any recorded check appears as missing', () => {
  const model = build([check({ check_id: 'check-pass' })]);
  const missing = model.sections.failedOrUnknown.find((item) => item.check_id === '<missing>');
  assert.ok(missing);
  assert.equal(missing.criterion_id, 'c-fail');
  assert.equal(missing.result, 'MISSING');
});

test('suggestions map stale evidence and missing git baseline to actionable text', () => {
  assert.match(
    suggestionFor(check({ check_id: 'x', result: 'UNKNOWN', reason: 'STALE_EVIDENCE: mismatch' })),
    /最终工作区状态重新运行测试/,
  );
  assert.match(
    suggestionFor(check({ check_id: 'y', result: 'UNKNOWN', reason: 'NO_GIT_BASELINE: no HEAD' })),
    /建立 Git 基线/,
  );
  assert.match(
    suggestionFor(check({ check_id: 'z', execution_status: 'TIMED_OUT', result: 'UNKNOWN', reason: 'timeout' })),
    /超时/,
  );
});
test('criterion with one passing and one failing required check never appears in verified section', () => {
  const basePack = pack();
  const extended = {
    ...basePack,
    criteria: basePack.criteria.map((criterion) =>
      criterion.id === 'c-pass'
        ? { ...criterion, check_ids: ['check-pass', 'check-fail-same'] }
        : criterion,
    ),
    checks: [
      ...basePack.checks,
      {
        ...basePack.checks[1]!,
        id: 'check-fail-same',
        criterion_id: 'c-pass',
      },
    ],
  };
  const model = buildReportV1({
    run: {
      run_id: 'run_1',
      task_id: 'report-task',
      goal_revision: 1,
      pack_id: 'report-pack',
      pack_revision: 3,
      pack_digest: `sha256:${'a'.repeat(64)}`,
      mode: 'enforce',
      started_at: '2026-01-01T00:00:00Z',
      finished_at: '2026-01-01T00:00:02Z',
    },
    pack: extended,
    verdict: verdict(),
    checks: [
      check({ check_id: 'check-pass' }),
      check({ check_id: 'check-fail-same', result: 'FAIL', reason: 'failing half of criterion' }),
      check({ check_id: 'check-fail', result: 'FAIL', reason: 'file does not exist' }),
      check({
        check_id: 'check-self',
        result: 'UNKNOWN',
        execution_status: 'NOT_RUN',
        evidence: [evidence({ evidence_id: 'ev_self2', self_reported: true, provenance: 'SELF_REPORTED', independently_observed: false })],
      }),
    ],
    overrides: [],
  });
  assert.ok(!model.sections.verified.some((item) => item.criterion_id === 'c-pass'));
  assert.ok(model.sections.failedOrUnknown.some((item) => item.check_id === 'check-fail-same'));
  assert.deepEqual(model.sections.failedOrUnknown.filter((item) => item.criterion_id === 'c-pass').length, 1);
});
