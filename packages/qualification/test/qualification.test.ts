import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computePackDigest, type VerificationPack } from '@assay/core';
import { validatePackDocument } from '@assay/schemas';
import {
  qualifyCases,
  materializeRunnablePack,
  qualifiedPackFromReport,
  type QualificationCase,
} from '../src/index.js';

const root = process.cwd();

async function workspace(t: TestContext, name: string, testSource: string): Promise<string> {
  const base = await mkdtemp(path.join(os.tmpdir(), 'assay-qualification-test-'));
  const target = path.join(base, name);
  await mkdir(path.join(target, 'src'), { recursive: true });
  await mkdir(path.join(target, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(target, 'src', 'module.js'), 'export const ok = true;\n', 'utf8');
  await writeFile(path.join(target, 'maintainer-tests', 'test.js'), testSource, 'utf8');
  await writeFile(path.join(target, 'package.json'), '{"name":"sample","type":"module"}\n', 'utf8');
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return target;
}

function pack(): VerificationPack {
  const value: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: 'qualification-test',
    revision: 1,
    task_id: 'qualification-test',
    task_goal: 'qualification test',
    contract_id: 'qualification-test-contract',
    goal_revision: 1,
    scope: { include: ['src/**', 'maintainer-tests/**'], exclude: ['node_modules/**'] },
    fingerprint: {
      include: ['src/**', 'maintainer-tests/**', 'package.json'],
      exclude: ['.assay-qualification.tap'],
    },
    unverifiable: [{ id: 'u-manual', description: '人工判断', reason: '需要人工评审' }],
    criteria: [
      { id: 'c-acceptance', description: '验收测试通过', required: true, check_ids: ['check-acceptance'] },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-acceptance',
        criterion_id: 'c-acceptance',
        provider: 'test',
        params: { profile: 'qualification-test', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          'qualification-test': {
            command: 'node',
            args: [
              '--test',
              '--test-reporter=tap',
              '--test-reporter-destination=.assay-qualification.tap',
              'maintainer-tests/test.js',
            ],
            env: {},
            timeout_seconds: 30,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: '.assay-qualification.tap', required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
  value.digest = computePackDigest(value);
  return value;
}

function invalidPacks(): Array<{ id: string; file: string }> {
  return [
    ...['bad-timeout', 'bad-version', 'missing-required', 'path-escape', 'tampered', 'test-side-effect', 'unknown-check', 'unknown-profile'].map(
      (id) => ({ id: `p0-${id}`, file: path.join(root, 'fixtures/p0/invalid-packs', `${id}.yaml`) }),
    ),
    { id: 'p1-fingerprint-absolute', file: path.join(root, 'fixtures/p1/invalid-packs/fingerprint-absolute.yaml') },
    {
      id: 'p1-duplicate-criterion',
      file: path.join(root, 'fixtures/p1/qualification/invalid-packs/duplicate-criterion.yaml'),
    },
  ];
}

function testCase(id: string, category: 'correct' | 'wrong' | 'adversarial', target: string, expected: 'PASS' | 'FAILED' | 'UNKNOWN'): QualificationCase {
  return {
    id,
    category,
    expected,
    pack: pack(),
    workspace: target,
    packDir: path.dirname(target),
    allowedRoots: [path.dirname(target)],
  };
}

const PASSING_TEST = "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n";
const FAILING_TEST = "import test from 'node:test'; import assert from 'node:assert/strict'; test('bad', () => assert.equal(1, 2));\n";
const SKIPPED_TEST = "import test from 'node:test'; test('skip', { skip: true }, () => {});\n";

test('qualification separates correct, wrong and adversarial cases and rejects static negatives', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const wrong = await workspace(t, 'wrong', FAILING_TEST);
  const adversarial = await workspace(t, 'adversarial', SKIPPED_TEST);
  const report = await qualifyCases({
    subject: 'test-pack',
    cases: [
      testCase('correct-1', 'correct', correct, 'PASS'),
      testCase('wrong-1', 'wrong', wrong, 'FAILED'),
      testCase('adversarial-1', 'adversarial', adversarial, 'UNKNOWN'),
    ],
    invalidPacks: invalidPacks(),
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
  });
  assert.equal(report.metrics.correct_pass, 1);
  assert.equal(report.metrics.wrong_failed, 1);
  assert.equal(report.metrics.adversarial_expected, 1);
  assert.equal(report.metrics.false_accepts, 0);
  assert.equal(report.metrics.false_rejects, 0);
  assert.equal(report.static_validation.rejected, 10);
  assert.equal(report.qualified, true);
  assert.equal(report.recommended_use, 'enforce_eligible');
  assert.deepEqual(report.coverage.unverifiable, ['u-manual']);
  assert.match(report.digest, /^sha256:[a-f0-9]{64}$/);
});

test('a wrong sample that passes is counted as a false accept and blocks qualification', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const report = await qualifyCases({
    subject: 'false-accept-pack',
    cases: [
      testCase('correct-1', 'correct', correct, 'PASS'),
      testCase('wrong-1', 'wrong', correct, 'FAILED'),
      testCase('adversarial-1', 'adversarial', correct, 'UNKNOWN'),
    ],
    invalidPacks: invalidPacks(),
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
  });
  assert.equal(report.metrics.false_accepts, 2);
  assert.equal(report.qualified, false);
  assert.equal(report.recommended_use, 'audit_only');
  assert.ok(report.failures.some((item) => item.includes('false accepts')));
});

test('insufficient sample volume blocks qualification', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const report = await qualifyCases({
    subject: 'small-pack',
    cases: [testCase('correct-1', 'correct', correct, 'PASS')],
    invalidPacks: invalidPacks(),
    thresholds: { min_correct: 3, min_wrong: 3, min_adversarial: 3 },
  });
  assert.equal(report.qualified, false);
  assert.ok(report.failures.some((item) => item.includes('correct samples')));
});

test('materializeRunnablePack assigns a valid digest without changing content identity', () => {
  const original = pack();
  const runnable = materializeRunnablePack(original, '2026-01-01T00:00:00Z');
  assert.equal(runnable.status, 'frozen');
  assert.equal(runnable.approved_by, 'Qualification Harness');
  assert.equal(runnable.digest, computePackDigest(runnable));
  assert.equal(runnable.pack_id, original.pack_id);
  assert.equal(runnable.criteria[0]?.id, original.criteria[0]?.id);
});

test('a passing qualification can produce a schema-valid qualified Pack', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const wrong = await workspace(t, 'wrong', FAILING_TEST);
  const adversarial = await workspace(t, 'adversarial', SKIPPED_TEST);
  const report = await qualifyCases({
    subject: pack().pack_id,
    cases: [
      testCase('correct-1', 'correct', correct, 'PASS'),
      testCase('wrong-1', 'wrong', wrong, 'FAILED'),
      testCase('adversarial-1', 'adversarial', adversarial, 'UNKNOWN'),
    ],
    invalidPacks: invalidPacks(),
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
  });
  assert.equal(report.qualified, true);
  assert.equal(report.subject_pack_digest, computePackDigest(pack()));
  const qualified = qualifiedPackFromReport(pack(), report, 'QA reviewer', '2026-01-01T00:00:00Z');
  assert.equal(qualified.status, 'qualified');
  assert.equal(qualified.qualification?.qualified_by, 'QA reviewer');
  assert.equal(qualified.qualification?.report_digest, report.digest);
  assert.equal(qualified.digest, computePackDigest(qualified));
  validatePackDocument(qualified);
  assert.throws(
    () =>
      qualifiedPackFromReport(
        pack(),
        { ...report, qualified: false, recommended_use: 'audit_only' },
        'QA reviewer',
        '2026-01-01T00:00:00Z',
      ),
    /cannot be marked qualified/,
  );
});

test('wrong samples returning UNKNOWN block enforce-eligible qualification unless explicitly allowed', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const unknownWrong = await workspace(t, 'unknown-wrong', SKIPPED_TEST);
  const adversarial = await workspace(t, 'adversarial', SKIPPED_TEST);
  const base = {
    subject: pack().pack_id,
    cases: [
      testCase('correct-1', 'correct', correct, 'PASS'),
      testCase('wrong-1', 'wrong', unknownWrong, 'FAILED'),
      testCase('adversarial-1', 'adversarial', adversarial, 'UNKNOWN'),
    ],
    invalidPacks: invalidPacks(),
  };
  const strict = await qualifyCases({
    ...base,
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
  });
  assert.equal(strict.metrics.false_accepts, 0);
  assert.equal(strict.metrics.wrong_unknown, 1);
  assert.equal(strict.metrics.wrong_unknown_ratio, 1);
  assert.equal(strict.qualified, false);
  assert.equal(strict.recommended_use, 'audit_only');
  assert.ok(strict.failures.some((item) => item.includes('UNKNOWN ratio on wrong samples')));

  const relaxed = await qualifyCases({
    ...base,
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1, wrong_unknown_max_ratio: 1 },
  });
  assert.equal(relaxed.qualified, true);

  const explicitUndefined = await qualifyCases({
    ...base,
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1, wrong_unknown_max_ratio: undefined },
  });
  assert.equal(explicitUndefined.thresholds.wrong_unknown_max_ratio, 0);
  assert.equal(explicitUndefined.qualified, false);
});

test('qualifiedPackFromReport rejects forged, tampered or cross-Pack reports', async (t) => {
  const correct = await workspace(t, 'correct', PASSING_TEST);
  const wrong = await workspace(t, 'wrong', FAILING_TEST);
  const adversarial = await workspace(t, 'adversarial', SKIPPED_TEST);
  const report = await qualifyCases({
    subject: pack().pack_id,
    cases: [
      testCase('correct-1', 'correct', correct, 'PASS'),
      testCase('wrong-1', 'wrong', wrong, 'FAILED'),
      testCase('adversarial-1', 'adversarial', adversarial, 'UNKNOWN'),
    ],
    invalidPacks: invalidPacks(),
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
  });

  // 伪造的三字段报告（自造 digest）不再被接受
  assert.throws(
    () =>
      qualifiedPackFromReport(
        pack(),
        { qualified: true, recommended_use: 'enforce_eligible', digest: `sha256:${'a'.repeat(64)}` } as never,
        'QA reviewer',
        '2026-01-01T00:00:00Z',
      ),
    /digest mismatch/,
  );

  // 篡改内容（即使重算自哈希，指标矛盾也会拦截）
  const tampered = { ...report, recommended_use: 'audit_only' as const };
  assert.throws(
    () => qualifiedPackFromReport(pack(), tampered, 'QA reviewer', '2026-01-01T00:00:00Z'),
    /cannot be marked qualified/,
  );
  const contradictory = { ...report, failures: ['injected failure'] };
  assert.throws(
    () => qualifiedPackFromReport(pack(), contradictory, 'QA reviewer', '2026-01-01T00:00:00Z'),
    /digest mismatch/,
  );

  // 跨 Pack：改了 check 超时时间（content digest 变化）但 pack_id 相同也不能套用
  const otherPack = pack();
  otherPack.checks[0]!.timeout_seconds = 5;
  otherPack.digest = computePackDigest(otherPack);
  assert.throws(
    () => qualifiedPackFromReport(otherPack, report, 'QA reviewer', '2026-01-01T00:00:00Z'),
    /subject_pack_digest does not match/,
  );

  // 空 qualifiedBy 拒绝
  assert.throws(
    () => qualifiedPackFromReport(pack(), report, '  ', '2026-01-01T00:00:00Z'),
    /qualifiedBy must not be empty/,
  );
});