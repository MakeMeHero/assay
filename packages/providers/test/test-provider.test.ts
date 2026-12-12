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
