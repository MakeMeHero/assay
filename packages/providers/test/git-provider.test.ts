import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { captureProtectedBaseline, GitProvider } from '../src/index.js';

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
  // Untracked files are real workspace changes: expect_changed=false and missing expected_changed_paths must not pass.
  assert.equal((await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: false }), ctx)).result, 'FAIL');
  assert.equal(
    (await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expected_changed_paths: ['notes.txt'] }), ctx)).result,
    'PASS',
  );

  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 2;\n');
  const diff = await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: true }), ctx);
  assert.equal(diff.result, 'PASS');
  const payload = diff.observations[0]?.payload as { actual: string[] };
  assert.deepEqual(payload.actual, ['notes.txt', 'src/a.js']);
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
  const payload = denied.observations[0]?.payload as {
    baseline_commit: string;
    violations: string[];
    diff: string;
    untracked_violations: string[];
  };
  assert.match(payload.baseline_commit, /^[a-f0-9]{40}$/);
  assert.deepEqual(payload.violations, ['src/a.js']);
  assert.match(payload.diff, /src\/a\.js/);
  assert.match(payload.diff, /export const a = 3/);
  assert.deepEqual(payload.untracked_violations, []);
});

test('protected paths support ./dir/** syntax and report untracked additions', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  const check = gitCheck({ operation: 'protected_paths', paths: ['./maintainer-tests/**'] });
  assert.equal((await provider.collect(check, ctx)).result, 'PASS');
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(workspace, 'maintainer-tests', 'new.test.js'), 'test\n');
  const denied = await provider.collect(check, ctx);
  assert.equal(denied.result, 'FAIL');
  const payload = denied.observations[0]?.payload as {
    violations: string[];
    untracked_violations: string[];
    diff: string;
  };
  assert.deepEqual(payload.violations, ['maintainer-tests/new.test.js']);
  assert.deepEqual(payload.untracked_violations, ['maintainer-tests/new.test.js']);
  assert.equal(payload.diff, '');
});

test('protected paths without a Git baseline fail closed as UNKNOWN', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not available');
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-git-empty-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  git(workspace, ['init', '-b', 'main']);
  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\n');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const ctx: ProviderContext = {
    workspace,
    allowed_roots: [root],
    pack_dir: root,
    run_id: 'run_git',
    task_id: 'git-test',
    pack: makePack(),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
  const result = await new GitProvider().collect(
    gitCheck({ operation: 'protected_paths', paths: ['src/**'] }),
    ctx,
  );
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'PROVIDER_ERROR');
  assert.equal(result.observations[0]?.collection_error?.code, 'NO_GIT_BASELINE');
});

test('protected paths in a nested workspace are reported relative to the workspace', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not available');
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-git-nested-'));
  const workspace = path.join(root, 'sub', 'workspace');
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'assay@example.invalid']);
  git(root, ['config', 'user.name', 'Assay Test']);
  await writeFile(path.join(workspace, 'maintainer-tests', 'baseline.test.js'), 'baseline\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const ctx: ProviderContext = {
    workspace,
    allowed_roots: [root],
    pack_dir: root,
    run_id: 'run_git',
    task_id: 'git-test',
    pack: makePack(),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
  const provider = new GitProvider();
  const check = gitCheck({ operation: 'protected_paths', paths: ['./maintainer-tests/**'] });
  assert.equal((await provider.collect(check, ctx)).result, 'PASS');
  await writeFile(path.join(workspace, 'maintainer-tests', 'baseline.test.js'), 'changed\n');
  const denied = await provider.collect(check, ctx);
  assert.equal(denied.result, 'FAIL');
  const payload = denied.observations[0]?.payload as { violations: string[]; diff: string };
  assert.deepEqual(payload.violations, ['maintainer-tests/baseline.test.js']);
  assert.match(payload.diff, /maintainer-tests\/baseline\.test\.js/);
});

test('protected_paths with explicit params.base catches committed test tampering', async (t) => {
  const { workspace, ctx } = await setup(t);
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(workspace, 'maintainer-tests', 'accept.test.js'), 'test("a", () => {});\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-m', 'add protected test']);
  const baseCommit = git(workspace, ['rev-parse', 'HEAD']);

  const provider = new GitProvider();
  await writeFile(path.join(workspace, 'maintainer-tests', 'accept.test.js'), 'test("weakened", () => {});\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-m', 'weaken protected test']);

  const pinned = gitCheck({ operation: 'protected_paths', paths: ['./maintainer-tests/**'], base: baseCommit });
  const result = await provider.collect(pinned, ctx);
  assert.equal(result.result, 'FAIL');
  const payload = result.observations[0]?.payload as {
    baseline: string;
    baseline_commit: string;
    violations: string[];
    diff: string;
  };
  assert.equal(payload.baseline, baseCommit);
  assert.equal(payload.baseline_commit, baseCommit);
  assert.deepEqual(payload.violations, ['maintainer-tests/accept.test.js']);
  assert.match(payload.diff, /weakened/);

  const uncommitted = await provider.collect(
    gitCheck({ operation: 'protected_paths', paths: ['./maintainer-tests/**'] }),
    ctx,
  );
  assert.equal(uncommitted.result, 'PASS', 'default HEAD worktree mode cannot see commits; params.base pins the baseline');

  assert.equal((await provider.collect(pinned, ctx)).result, 'FAIL');
  await writeFile(path.join(workspace, 'maintainer-tests', 'extra.test.js'), 'new file\n');
  const withUntracked = await provider.collect(pinned, ctx);
  assert.equal(withUntracked.result, 'FAIL');
  assert.deepEqual(
    (withUntracked.observations[0]?.payload as { untracked_violations: string[] }).untracked_violations,
    ['maintainer-tests/extra.test.js'],
  );
});

test('protected_paths with params.base rejects an invalid revision as UNKNOWN NO_GIT_BASELINE', async (t) => {
  const { ctx } = await setup(t);
  const provider = new GitProvider();
  const result = await provider.collect(
    gitCheck({ operation: 'protected_paths', paths: ['src/**'], base: 'does-not-exist-ref' }),
    ctx,
  );
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.observations[0]?.collection_error?.code, 'NO_GIT_BASELINE');
  assert.throws(
    () => provider.validate(gitCheck({ operation: 'protected_paths', paths: ['src/**'], base: '--stat' })),
    /params\.base/,
  );
});

test('status, diff and protected_paths handle paths with spaces and non-ASCII names', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  const rel = 'src/测试 模块.js';
  await writeFile(path.join(workspace, rel), 'export const v = 1;\n');
  const diff = await provider.collect(gitCheck({ operation: 'diff', base: 'HEAD', expect_changed: false }), ctx);
  assert.equal(diff.result, 'FAIL');
  assert.deepEqual((diff.observations[0]?.payload as { actual: string[] }).actual, [rel]);
  const denied = await provider.collect(gitCheck({ operation: 'protected_paths', paths: ['src/**'] }), ctx);
  assert.equal(denied.result, 'FAIL');
  assert.deepEqual((denied.observations[0]?.payload as { violations: string[] }).violations, [rel]);
});

test('protected_paths with baseline_dirty snapshot preserves unchanged task-start dirty files only', async (t) => {
  const { workspace, ctx } = await setup(t);
  const provider = new GitProvider();
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  const tracked = path.join(workspace, 'maintainer-tests', 'tracked.test.js');
  await writeFile(tracked, 'export const original = true;\n');
  git(workspace, ['add', 'maintainer-tests']);
  git(workspace, ['commit', '-m', 'add maintainer suite']);

  // Pre-existing user dirty state BEFORE task start: modified tracked test + untracked fixture
  const userContent = 'export const original = false; // user pre-edit\n';
  await writeFile(tracked, userContent);
  await writeFile(path.join(workspace, 'maintainer-tests', 'user-fixture.txt'), 'pre-existing fixture\n');

  const snapshot = captureProtectedBaseline(workspace, ['./maintainer-tests/**']);
  assert.ok(snapshot, 'git repo baseline snapshot should be captured');
  const check = gitCheck({
    operation: 'protected_paths',
    paths: ['./maintainer-tests/**'],
    base: snapshot.base,
    baseline_dirty: snapshot.baselineDirty,
  });
  provider.validate(check);

  const initial = await provider.collect(check, ctx);
  assert.equal(initial.result, 'PASS', 'untouched pre-existing dirty files must not cause false FAIL');
  const initialPayload = initial.observations[0]?.payload as { preserved_baseline_paths: string[] };
  assert.deepEqual(initialPayload.preserved_baseline_paths, [
    'maintainer-tests/tracked.test.js',
    'maintainer-tests/user-fixture.txt',
  ]);

  // Agent further edits a file the user had already modified -> violation
  await writeFile(tracked, `${userContent}// agent further edit\n`);
  const furtherEdit = await provider.collect(check, ctx);
  assert.equal(furtherEdit.result, 'FAIL');
  const furtherPayload = furtherEdit.observations[0]?.payload as {
    violations: string[];
    preserved_baseline_paths: string[];
    untracked_violations: string[];
  };
  assert.deepEqual(furtherPayload.violations, ['maintainer-tests/tracked.test.js']);
  assert.deepEqual(furtherPayload.preserved_baseline_paths, ['maintainer-tests/user-fixture.txt']);
  assert.deepEqual(furtherPayload.untracked_violations, [], 'untouched user fixture is not an untracked violation');

  // Agent commits user's pre-existing edit without changing bytes -> content unchanged -> PASS
  await writeFile(tracked, userContent);
  git(workspace, ['add', 'maintainer-tests/tracked.test.js']);
  git(workspace, ['commit', '-m', 'commit pre-existing dirty state']);
  assert.equal((await provider.collect(check, ctx)).result, 'PASS');

  // Agent commits tampering of the protected test -> FAIL even though worktree == HEAD
  await writeFile(tracked, 'export const original = true;\n');
  git(workspace, ['add', 'maintainer-tests/tracked.test.js']);
  git(workspace, ['commit', '-m', 'agent tamper']);
  assert.equal((await provider.collect(check, ctx)).result, 'FAIL');
  await writeFile(tracked, userContent);

  // Agent creates a new protected file -> FAIL
  await writeFile(path.join(workspace, 'maintainer-tests', 'agent-added.test.js'), 'pass();\n');
  const added = await provider.collect(check, ctx);
  assert.equal(added.result, 'FAIL');
  assert.deepEqual(
    (added.observations[0]?.payload as { untracked_violations: string[] }).untracked_violations,
    ['maintainer-tests/agent-added.test.js'],
  );

  // Deleting a file that was already deleted at task start stays PASS; recreating it fails
  await rm(path.join(workspace, 'maintainer-tests', 'user-fixture.txt'));
  await rm(tracked);
  git(workspace, ['commit', '-am', 'delete pre-dirty tracked']);
  assert.equal((await provider.collect(check, ctx)).result, 'FAIL', 'deleting a dirty-at-snapshot file changes its hash');
  assert.throws(
    () =>
      provider.validate(
        gitCheck({ operation: 'protected_paths', paths: ['src/**'], baseline_dirty: { 'src/a.js': 'not-a-hash' } }),
      ),
    /baseline_dirty/,
  );
});
