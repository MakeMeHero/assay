import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { GitProvider } from '../src/index.js';

function makePack(): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'git-test',
    revision: 1,
    task_id: 'git-test',
    task_goal: 'git provider',
    contract_id: 'git-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: { git: {} },
    evidence_policy: { max_payload_bytes: 65536, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function gitCheck(params: Record<string, unknown>): Check {
  return {
    id: 'chk-git',
    criterion_id: 'c1',
    provider: 'git',
    params,
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function setup(t: TestContext): Promise<{ workspace: string; ctx: ProviderContext }> {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not available');
    throw new Error('unreachable');
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-git-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  git(workspace, ['init', '-b', 'main']);
  git(workspace, ['config', 'user.email', 'assay@example.invalid']);
  git(workspace, ['config', 'user.name', 'Assay Test']);
  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-m', 'init']);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return {
    workspace,
    ctx: {
      workspace,
      allowed_roots: [root],
      pack_dir: root,
      run_id: 'run_git',
      task_id: 'git-test',
      pack: makePack(),
      signal: new AbortController().signal,
      now: () => new Date().toISOString(),
    },
  };
}

test('git provider observes HEAD and branch', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  const head = git(workspace, ['rev-parse', 'HEAD']);
  assert.equal((await provider.collect(gitCheck({ operation: 'head', expected: head }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(gitCheck({ operation: 'branch', expected: 'main' }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(gitCheck({ operation: 'head', expected: 'deadbeef' }), ctx)).result, 'FAIL');
});

test('git provider sees untracked and modified files that HEAD misses', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  assert.equal((await provider.collect(gitCheck({ operation: 'status', clean: true }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: false }), ctx)).result, 'PASS');

  await writeFile(path.join(workspace, 'notes.txt'), 'untracked\n');
  assert.equal((await provider.collect(gitCheck({ operation: 'status', clean: true }), ctx)).result, 'FAIL');
  assert.equal((await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: false }), ctx)).result, 'PASS');

  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 2;\n');
  const diff = await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: true }), ctx);
  assert.equal(diff.result, 'PASS');
  const payload = diff.observations[0]?.payload as { actual: string[] };
  assert.deepEqual(payload.actual, ['src/a.js']);
});

test('git provider detects protected path changes', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  assert.equal(
    (await provider.collect(gitCheck({ operation: 'protected_paths', paths: ['src'] }), ctx)).result,
    'PASS',
  );
  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 3;\n');
  const denied = await provider.collect(gitCheck({ operation: 'protected_paths', paths: ['src'] }), ctx);
  assert.equal(denied.result, 'FAIL');
  assert.match(denied.reason, /protected paths changed/);
});
