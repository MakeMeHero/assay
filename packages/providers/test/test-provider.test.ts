import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Check, ProviderContext, TestProfile, VerificationPack } from '@assay/core';
import { TestProvider } from '../src/index.js';

function makePack(profile: TestProfile, name = 'p'): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'test-provider',
    revision: 1,
    task_id: 'test-provider',
    task_goal: 'test provider',
    contract_id: 'test-provider-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: { test: { profiles: { [name]: profile } } },
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function profile(overrides: Partial<TestProfile> = {}): TestProfile {
  return {
    command: 'node',
    args: ['--test'],
    env: {},
    timeout_seconds: 30,
    allow_network: false,
    report: { format: 'tap', path: 'report.tap', required: true },
    ...overrides,
  };
}

function testCheck(timeoutSeconds = 30): Check {
  return {
    id: 'chk-test',
    criterion_id: 'c1',
    provider: 'test',
    params: { profile: 'p', expected_exit_code: 0 },
    expected_result: 'PASS',
    timeout_seconds: timeoutSeconds,
    side_effect: 'TEST_SIDE_EFFECTS',
    required: true,
  };
}

async function setup(t: TestContext, profileSpec: TestProfile): Promise<{ workspace: string; ctx: ProviderContext }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-test-provider-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, 'test'), { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return {
    workspace,
    ctx: {
      workspace,
      allowed_roots: [root],
      pack_dir: root,
      run_id: 'run_test_provider',
      task_id: 'test-provider',
      pack: makePack(profileSpec),
      signal: new AbortController().signal,
      now: () => new Date().toISOString(),
    },
  };
}

test('test provider runs an approved profile and parses a TAP report', async (t) => {
  const spec = profile({
    args: ['--test', '--test-reporter=tap', '--test-reporter-destination=report.tap', 'test/pass.test.js'],
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(path.join(workspace, 'test', 'pass.test.js'), "import test from 'node:test'; test('ok', () => {});\n");
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'PASS');
  assert.equal(result.execution_status, 'COMPLETED');
  const payload = result.observations[0]?.payload as { report: { found: boolean; summary: { failures: number } } };
  assert.equal(payload.report.found, true);
  assert.equal(payload.report.summary.failures, 0);
});

test('test provider reports real test failures as FAIL', async (t) => {
  const spec = profile({
    args: ['--test', '--test-reporter=tap', '--test-reporter-destination=report.tap', 'test/fail.test.js'],
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'fail.test.js'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('bad', () => assert.equal(1, 2));\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'FAIL');
  assert.equal(result.execution_status, 'COMPLETED');
});

test('missing required report yields UNKNOWN + NOT_RUN', async (t) => {
  const spec = profile({ args: ['-e', 'process.exit(0)'] });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'REPORT_MISSING');
});

test('stale pre-existing report is rejected by coarse mtime', async (t) => {
  const spec = profile({ args: ['-e', 'process.exit(0)'] });
  const { workspace, ctx } = await setup(t, spec);
  const report = path.join(workspace, 'report.tap');
  await writeFile(report, 'TAP version 13\n1..0\n# fail 0\n');
  const past = new Date(Date.now() - 3600 * 1000);
  await utimes(report, past, past);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'STALE_REPORT');
});

test('hanging test times out and returns UNKNOWN + TIMED_OUT', async (t) => {
  const spec = profile({
    args: ['--test', 'test/hang.test.js'],
    timeout_seconds: 1,
    report: { format: 'tap', path: 'report.tap', required: false },
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'hang.test.js'),
    "import test from 'node:test'; test('hang', async () => { await new Promise((r) => setTimeout(r, 30000)); });\n",
  );
  const started = Date.now();
  const result = await new TestProvider().collect(testCheck(2), ctx);
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'TIMED_OUT');
});

test('cancellation terminates the test process tree as UNKNOWN', async (t) => {
  const spec = profile({
    args: ['--test', 'test/hang.test.js'],
    timeout_seconds: 30,
    report: { format: 'tap', path: 'report.tap', required: false },
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'hang.test.js'),
    "import test from 'node:test'; test('hang', async () => { await new Promise((r) => setTimeout(r, 30000)); });\n",
  );
  const controller = new AbortController();
  const started = Date.now();
  const pending = new TestProvider().collect(testCheck(30), { ...ctx, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  const result = await pending;
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'TIMED_OUT');
  assert.equal(result.observations[0]?.collection_error?.code, 'RUN_CANCELLED');
});

test('environment is cleared and secrets in output are redacted', async (t) => {
  const spec = profile({
    args: ['-e', "console.log('password=hunter2'); console.log(Object.keys(process.env).sort().join(','))"],
    env: { ALLOWED_FLAG: 'yes' },
    report: { format: 'tap', path: 'report.tap', required: false },
  });
  const { ctx } = await setup(t, spec);
  process.env.ASSAY_PARENT_SECRET = 'must-not-leak';
  t.after(() => {
    delete process.env.ASSAY_PARENT_SECRET;
  });
  const result = await new TestProvider().collect(testCheck(), ctx);
  const payload = result.observations[0]?.payload as { stdout: string; env_keys: string[] };
  assert.match(payload.stdout, /password=<redacted>/);
  assert.doesNotMatch(payload.stdout, /hunter2/);
  assert.ok(payload.env_keys.includes('ALLOWED_FLAG'));
  assert.ok(!payload.env_keys.includes('ASSAY_PARENT_SECRET'));
  assert.equal(result.observations[0]?.redaction_status, 'REDACTED');
});

const tapRun = ['--test', '--test-reporter=tap', '--test-reporter-destination=report.tap'];

test('empty acceptance suite cannot PASS when min_tests is declared: UNKNOWN + NOT_RUN', async (t) => {
  const spec = profile({ args: [...tapRun, 'test/empty.test.js'], min_tests: 4 });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(path.join(workspace, 'test', 'empty.test.js'), '');
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'VACUOUS_TEST_REPORT');
});

test('too few executed tests below min_tests cannot PASS', async (t) => {
  const spec = profile({ args: [...tapRun, 'test/partial.test.js'], min_tests: 4 });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'partial.test.js'),
    "import test from 'node:test';\nfor (const name of ['a', 'b', 'c', 'd']) test(name, name === 'c' || name === 'd' ? { skip: true } : {}, () => {});\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
});

test('all-skipped acceptance suite cannot PASS: UNKNOWN + NOT_RUN', async (t) => {
  const spec = profile({ args: [...tapRun, 'test/skip.test.js'] });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'skip.test.js'),
    "import test from 'node:test';\nfor (const name of ['a', 'b']) test(name, { skip: true }, () => { throw new Error('x'); });\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  const payload = result.observations[0]?.payload as { report: { summary: { tests: number; skipped: number } } };
  assert.equal(payload.report.summary.tests, 2);
  assert.equal(payload.report.summary.skipped, 2);
});

test('nonzero exit with zero tests is UNKNOWN, not a business FAIL', async (t) => {
  const spec = profile({
    args: ['-e', "require('node:fs').writeFileSync('report.tap', 'TAP version 13\\n1..0\\n# tests 0\\n# fail 0\\n'); process.exit(1)"],
  });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
});

test('a suite with at least one executed passing test still PASSes', async (t) => {
  const spec = profile({ args: [...tapRun, 'test/mixed.test.js'] });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'mixed.test.js'),
    "import test from 'node:test';\ntest('runs', () => {});\ntest('skipped', { skip: true }, () => {});\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'PASS');
  assert.equal(result.execution_status, 'COMPLETED');
});

test('JUnit and JSON reports with every test skipped are vacuous', async (t) => {
  const junit = profile({
    args: ['-e', "require('node:fs').writeFileSync('report.out', '<testsuite tests=\"2\" failures=\"0\" errors=\"0\"><testcase><skipped/></testcase><testcase><skipped/></testcase></testsuite>'); process.exit(0)"],
    report: { format: 'junit-xml', path: 'report.out', required: true },
  });
  const json = profile({
    args: ['-e', "require('node:fs').writeFileSync('report.json', '{\"tests\":2,\"failures\":0,\"skipped\":2}'); process.exit(0)"],
    report: { format: 'json', path: 'report.json', required: true },
  });
  const first = await setup(t, junit);
  assert.equal((await new TestProvider().collect(testCheck(), first.ctx)).result, 'UNKNOWN');
  const second = await setup(t, json);
  assert.equal((await new TestProvider().collect(testCheck(), second.ctx)).result, 'UNKNOWN');
});

test('reports are normalized to suite/case/status entries', async (t) => {
  const tap = profile({
    args: ['-e', "require('node:fs').writeFileSync('report.tap', 'TAP version 13\\n1..2\\nok 1 - first\\nnot ok 2 - second\\n# fail 1\\n'); process.exit(1)"],
  });
  const { ctx } = await setup(t, tap);
  await writeFile(path.join(ctx.workspace, 'src.js'), '');
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'FAIL');
  const payload = result.observations[0]?.payload as {
    report: { summary: { cases: Array<{ case: string; status: string }> } };
  };
  assert.deepEqual(
    payload.report.summary.cases.map((item) => [item.case, item.status]),
    [
      ['first', 'passed'],
      ['second', 'failed'],
    ],
  );
});

test('JSON reports without numeric counts derive failures from case statuses', async (t) => {
  const spec = profile({
    args: [
      '-e',
      "require('node:fs').writeFileSync('report.json', JSON.stringify({tests:[{name:'a',status:'passed'},{name:'b',status:'failed'}]})); process.exit(0)",
    ],
    report: { format: 'json', path: 'report.json', required: true },
  });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'FAIL');
});

test('nonzero exit with an all-pass report is a runner anomaly, not a business failure', async (t) => {
  const spec = profile({
    args: [
      '-e',
      "require('node:fs').writeFileSync('report.tap', 'TAP version 13\\n1..1\\nok 1 - fine\\n'); process.exit(1)",
    ],
  });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'PROVIDER_ERROR');
  assert.equal(result.observations[0]?.collection_error?.code, 'RUNNER_EXIT_MISMATCH');
});

test('an explicit contract exit-code condition may turn a nonzero exit into FAIL', async (t) => {
  const spec = profile({
    args: [
      '-e',
      "require('node:fs').writeFileSync('report.tap', 'TAP version 13\\n1..1\\nok 1 - fine\\n'); process.exit(1)",
    ],
  });
  const { ctx } = await setup(t, spec);
  const check = { ...testCheck(), params: { profile: 'p', expected_exit_code: 0, exit_code_is_contract: true } };
  const result = await new TestProvider().collect(check, ctx);
  assert.equal(result.result, 'FAIL');
  assert.equal(result.execution_status, 'COMPLETED');
});

test('a declared fingerprint scope is written to the observation and evidence', async (t) => {
  const spec = profile({
    args: [...tapRun, 'test/pass.test.js'],
  });
  const { workspace, ctx } = await setup(t, spec);
  ctx.pack.fingerprint = { include: ['src/**'], exclude: [] };
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'discount.js'), 'export const discount = 1;\n');
  await writeFile(path.join(workspace, 'test', 'pass.test.js'), "import test from 'node:test'; test('ok', () => {});\n");
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'PASS');
  const observation = result.observations[0];
  assert.match(observation?.workspace_fingerprint ?? '', /^whf-1:[a-f0-9]{64}$/);
  assert.equal(observation?.fingerprint?.version, 'whf-1');
  assert.ok((observation?.fingerprint?.coverage_gaps.length ?? 0) >= 0);
});

test('changes to fingerprinted files during the test yield UNKNOWN', async (t) => {
  const spec = profile({
    args: [
      '-e',
      "const fs=require('node:fs'); fs.appendFileSync('src/discount.js','// changed during test\\n'); fs.writeFileSync('report.tap','TAP version 13\\n1..1\\nok 1 - fine\\n'); process.exit(0)",
    ],
  });
  const { workspace, ctx } = await setup(t, spec);
  ctx.pack.fingerprint = { include: ['src/**'], exclude: [] };
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'discount.js'), 'export const discount = 1;\n');
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'PROVIDER_ERROR');
  assert.equal(result.observations[0]?.collection_error?.code, 'WORKSPACE_CHANGED_DURING_TEST');
});

test('a fingerprint scope that matches no files fails closed', async (t) => {
  const spec = profile({
    args: [...tapRun, 'test/pass.test.js'],
  });
  const { workspace, ctx } = await setup(t, spec);
  ctx.pack.fingerprint = { include: ['missing/**'], exclude: [] };
  await writeFile(path.join(workspace, 'test', 'pass.test.js'), "import test from 'node:test'; test('ok', () => {});\n");
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'FINGERPRINT_EMPTY_SCOPE');
});

test('TAP not ok with # TODO honors the directive instead of reporting FAIL', async (t) => {
  const spec = profile({
    args: [...tapRun, 'test/todo.test.mjs'],
    min_tests: 1,
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'todo.test.mjs'),
    "import { test } from 'node:test'; test('passes', () => {}); test('known issue', { todo: true }, () => { throw new Error('todo'); });\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'PASS');
  assert.equal(result.execution_status, 'COMPLETED');
  const payload = result.observations[0]?.payload as {
    report: { summary: { failures: number; todo: number; cases: Array<{ case: string; status: string }> } };
  };
  assert.equal(payload.report.summary.failures, 0);
  assert.equal(payload.report.summary.todo, 1);
  assert.deepEqual(payload.report.summary.cases.find((item) => item.case === 'known issue'), {
    suite: '',
    case: 'known issue',
    status: 'skipped',
  });
});

test('an all-TODO TAP suite counts zero verified executed tests as vacuous', async (t) => {
  const spec = profile({
    args: [...tapRun, 'test/alltodo.test.mjs'],
    min_tests: 1,
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'alltodo.test.mjs'),
    "import { test } from 'node:test'; test('todo only', { todo: true }, () => { throw new Error('todo'); });\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'VACUOUS_TEST_REPORT');
});

test('nested describe suites use summary test counts rather than root plan minus inner skipped', async (t) => {
  const spec = profile({
    args: [...tapRun, 'test/suite.test.mjs'],
    min_tests: 1,
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(
    path.join(workspace, 'test', 'suite.test.mjs'),
    "import { describe, test } from 'node:test'; describe('suite', () => { for (let i = 0; i < 5; i++) test('skip' + i, { skip: true }, () => {}); test('real', () => {}); });\n",
  );
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'PASS');
  const payload = result.observations[0]?.payload as { report: { summary: { tests: number; skipped: number } } };
  assert.equal(payload.report.summary.tests, 6);
  assert.equal(payload.report.summary.skipped, 5);
});

test('failures past 1MB in a TAP report are never silently truncated away', async (t) => {
  const script =
    "const fs = require('node:fs');" +
    "const tap = 'TAP version 13\\n' + 'ok 1 - pad\\n'.repeat(95000) + 'not ok 50001 - REAL FAILURE\\n# fail 1\\n';" +
    "fs.writeFileSync('report.tap', tap); process.exit(0)";
  const spec = profile({ args: ['-e', script] });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'FAIL');
  assert.equal(result.execution_status, 'COMPLETED');
});

test('reports above the hard byte limit fail closed as UNKNOWN REPORT_TOO_LARGE', async (t) => {
  const script = "require('node:fs').writeFileSync('report.tap', '# pad\\n'.repeat(6000000) + 'ok 1 - x\\n1..1\\n'); process.exit(0)";
  const spec = profile({ args: ['-e', script] });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'PROVIDER_ERROR');
  assert.equal(result.observations[0]?.collection_error?.code, 'REPORT_TOO_LARGE');
});

test('a touched future-dated pre-existing report cannot be reused when the runner writes none', async (t) => {
  const spec = profile({ args: ['-e', 'process.exit(0)'] });
  const { workspace, ctx } = await setup(t, spec);
  const report = path.join(workspace, 'report.tap');
  await writeFile(report, 'TAP version 13\n1..1\nok 1 - stale\n# fail 0\n');
  const future = new Date(Date.now() + 3600 * 1000);
  await utimes(report, future, future);
  const result = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'NOT_RUN');
  assert.equal(result.observations[0]?.collection_error?.code, 'STALE_REPORT');
});

test('test crashes before report with syntax/module errors are FAIL COMPLETED, while bare exit mismatch stays UNKNOWN', async (t) => {
  const spec = profile({
    args: ['test/broken.test.mjs'],
  });
  const { workspace, ctx } = await setup(t, spec);
  await writeFile(path.join(workspace, 'test', 'broken.test.mjs'), "import { nonexistent } from './missing-module-xyz.js';\n", 'utf8');
  const crashed = await new TestProvider().collect(testCheck(), ctx);
  assert.equal(crashed.result, 'FAIL');
  assert.equal(crashed.execution_status, 'COMPLETED');

  // Bare non-zero exit with empty report/no failure diagnostics is not misclassified as code failure when silent
  const silentSpec = profile({
    args: ['-e', 'process.exit(42)'],
    report: { format: 'tap', path: 'never-created.tap', required: false },
  });
  const { ctx: ctx2 } = await setup(t, silentSpec);
  const silent = await new TestProvider().collect(testCheck(), ctx2);
  assert.equal(silent.result, 'UNKNOWN');
});

test('sanitized test environment retains PATH so child processes can spawn external tools', async (t) => {
  const spec = profile({
    args: ['-e', "console.log('path-present=' + Boolean(process.env.PATH)); console.log('ok 1 - env'); console.log('1..1'); process.exit(0)"],
  });
  const { ctx } = await setup(t, spec);
  const result = await new TestProvider().collect(testCheck(), ctx);
  const payload = result.observations[0]?.payload as { env_keys: string[]; stdout: string };
  assert.ok(payload.env_keys.includes('PATH'));
  assert.ok(payload.stdout.includes('path-present=true'));
  assert.ok(!payload.env_keys.includes('ASSAY_PARENT_SECRET'));
});
