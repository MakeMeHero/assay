import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compilePackTemplate, compilePackWithDraft } from '../src/index.js';

async function workspace(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-compiler-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeBase(root: string): Promise<void> {
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"sample","type":"module"}\n', 'utf8');
  await writeFile(path.join(root, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');
}

test('template compiler generates a valid draft Pack with maintainer protection', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'acceptance.test.js'), 'test\n', 'utf8');
  await writeFile(path.join(root, 'package-lock.json'), '{}\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'compiled-task',
    goal: '实现并验证示例行为',
    goal_revision: 1,
    workspace: root,
  });
  assert.deepEqual(result.issues, []);
  assert.ok(result.pack);
  const pack = result.pack;
  assert.equal(pack.spec_version, '0.2.0');
  assert.equal(pack.status, 'draft');
  assert.equal(pack.digest, null);
  assert.ok(pack.fingerprint?.include.includes('src/**'));
  assert.ok(pack.fingerprint?.include.includes('maintainer-tests/**'));
  assert.ok(pack.fingerprint?.include.includes('package.json'));
  assert.ok(pack.fingerprint?.include.includes('package-lock.json'));
  assert.ok(pack.invariants.some((item) => item.id === 'i-protected-maintainer-tests'));
  assert.ok(pack.checks.some((item) => item.provider === 'git' && item.params.operation === 'protected_paths'));
  assert.ok(pack.unverifiable?.some((item) => item.id === 'u-goal-semantics'));
  assert.deepEqual(result.coverage.test_files, ['maintainer-tests/acceptance.test.js']);
  assert.equal(result.coverage.maintainer_tests_protected, true);
});

test('maintainer entry scripts are used when the suite has no test-pattern files', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'run-cases.mjs'), 'test\n', 'utf8');
  await writeFile(path.join(root, 'maintainer-tests', 'cases.json'), '[]\n', 'utf8');
  await writeFile(path.join(root, 'maintainer-tests', 'notes.md'), 'cases\n', 'utf8');
  await mkdir(path.join(root, 'test'), { recursive: true });
  await writeFile(path.join(root, 'test', 'unit.test.js'), 'test\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'maintainer-entry',
    goal: '入口脚本承载维护者验收',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  // Only scripts are executable test entries in maintainer-tests; data/docs are never passed to node --test.
  // Project tests run in their own profile instead of being dropped.
  assert.deepEqual(result.coverage.test_files, ['maintainer-tests/run-cases.mjs', 'test/unit.test.js']);
  const profile = result.pack.providers.test?.profiles['maintainer-acceptance'];
  assert.ok(profile);
  assert.deepEqual(profile.args.slice(3), ['maintainer-tests/run-cases.mjs']);
  assert.equal(profile.min_tests, 1);
  assert.ok(result.pack.providers.test?.profiles['project-tests']);
  assert.ok(!result.pack.unverifiable?.some((item) => item.id === 'u-test-discovery'));
  assert.equal(result.coverage.maintainer_tests_protected, true);
});

test('test-pattern files take precedence over maintainer entry scripts', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'acceptance.test.js'), 'test\n', 'utf8');
  await writeFile(path.join(root, 'maintainer-tests', 'helper.mjs'), 'export const nothing = 1;\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'maintainer-precedence',
    goal: '已有测试文件时不纳入辅助脚本',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.deepEqual(result.coverage.test_files, ['maintainer-tests/acceptance.test.js']);
  assert.deepEqual(
    result.pack.providers.test?.profiles['maintainer-acceptance'].args.slice(3),
    ['maintainer-tests/acceptance.test.js'],
  );
});

test('a maintainer directory without scripts falls back to project tests', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'cases.json'), '[]\n', 'utf8');
  await mkdir(path.join(root, 'test'), { recursive: true });
  await writeFile(path.join(root, 'test', 'unit.test.js'), 'test\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'maintainer-data-only',
    goal: '维护者目录只有数据文件时回退到项目测试',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.deepEqual(result.coverage.test_files, ['test/unit.test.js']);
  assert.ok(result.pack.providers.test?.profiles['project-tests']);
  assert.equal(result.coverage.maintainer_tests_protected, true);
});

test('without maintainer-tests the compiler uses project tests and marks the gap', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'test'), { recursive: true });
  await writeFile(path.join(root, 'test', 'unit.test.js'), 'test\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'project-task',
    goal: '项目测试通过',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.equal(result.pack.invariants.length, 0);
  assert.ok(result.pack.unverifiable?.some((item) => item.id === 'u-maintainer-tests'));
  assert.ok(result.pack.fingerprint?.include.includes('test/**'));
  assert.equal(result.coverage.maintainer_tests_protected, false);
});

test('no test files still produces a conservative draft with a discovery gap', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  const result = compilePackTemplate({
    task_id: 'bare-task',
    goal: '没有测试文件时仍可生成草案',
    goal_revision: 2,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.equal(result.pack.goal_revision, 2);
  assert.ok(result.pack.unverifiable?.some((item) => item.id === 'u-test-discovery'));
  const profile = result.pack.providers.test?.profiles['project-tests'];
  assert.ok(profile);
  assert.equal(profile.min_tests, 1);
  assert.deepEqual(profile.args.slice(3), []);
});

test('typescript workspace tests are discovered and run through tsx', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'packages', 'demo', 'test'), { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'mono', type: 'module', workspaces: ['packages/*'] })}\n`,
    'utf8',
  );
  await writeFile(path.join(root, 'packages', 'demo', 'test', 'demo.test.ts'), 'test\n', 'utf8');
  const result = compilePackTemplate({
    task_id: 'mono-ts',
    goal: 'TypeScript monorepo 测试通过',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.deepEqual(result.coverage.test_files, ['packages/demo/test/demo.test.ts']);
  const profile = result.pack.providers.test?.profiles['project-tests'];
  assert.ok(profile);
  assert.deepEqual(profile.args.slice(0, 2), ['--import', 'tsx']);
  assert.ok(profile.args.includes('packages/demo/test/demo.test.ts'));
  assert.ok(result.pack.fingerprint?.include.includes('packages/demo/**'));
  assert.ok(!result.pack.unverifiable?.some((item) => item.id === 'u-test-discovery'));
});

test('a workspace without package.json fails compilation with a path-specific issue', async (t) => {
  const root = await workspace(t);
  const result = compilePackTemplate({
    task_id: 'no-package',
    goal: '缺少 package.json',
    goal_revision: 1,
    workspace: root,
  });
  assert.equal(result.pack, null);
  assert.ok(result.issues.some((issue) => issue.path === '/workspace/package.json'));
});

test('lockfiles are report-only by default and become a protected invariant on request', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await writeFile(path.join(root, 'package-lock.json'), '{}\n', 'utf8');

  const reportOnly = compilePackTemplate({
    task_id: 'lock-report',
    goal: '锁文件默认只报告',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(reportOnly.pack);
  assert.equal(reportOnly.coverage.lockfile_policy, 'report_only');
  assert.deepEqual(reportOnly.coverage.lockfiles, ['package-lock.json']);
  assert.ok(!reportOnly.pack.invariants.some((item) => item.id === 'i-protected-lockfiles'));

  const protectedResult = compilePackTemplate({
    task_id: 'lock-protected',
    goal: '锁文件禁止修改',
    goal_revision: 1,
    workspace: root,
    forbid_lockfile_changes: true,
  });
  assert.ok(protectedResult.pack);
  assert.equal(protectedResult.coverage.lockfile_policy, 'protected_invariant');
  assert.ok(protectedResult.pack.invariants.some((item) => item.id === 'i-protected-lockfiles'));
  assert.ok(
    protectedResult.pack.checks.some(
      (item) => item.id === 'check-protected-lockfiles' && item.provider === 'git',
    ),
  );
});

test('model-assisted draft can add a validated check and is marked untrusted', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  const result = await compilePackWithDraft(
    {
      task_id: 'draft-ok',
      goal: '模型草案追加文件检查',
      goal_revision: 1,
      workspace: root,
    },
    {
      criteria: [
        {
          id: 'c-source-file',
          description: '源文件存在',
          required: true,
          check_ids: ['check-source-file'],
        },
      ],
      checks: [
        {
          id: 'check-source-file',
          criterion_id: 'c-source-file',
          provider: 'file',
          params: { mode: 'exists', path: 'src/index.js' },
          expected_result: 'PASS',
          timeout_seconds: 10,
          side_effect: 'NONE',
          required: true,
        },
      ],
    },
  );
  assert.deepEqual(result.issues, []);
  assert.ok(result.pack);
  assert.equal(result.coverage.model_assisted, true);
  assert.ok(result.pack.criteria.some((item) => item.id === 'c-source-file'));
  assert.ok(result.pack.checks.some((item) => item.id === 'check-source-file'));
});

test('model-assisted draft fails closed on invalid provider parameters', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  const result = await compilePackWithDraft(
    {
      task_id: 'draft-bad',
      goal: '模型草案使用越界路径',
      goal_revision: 1,
      workspace: root,
    },
    {
      criteria: [
        {
          id: 'c-escape',
          description: '越界路径',
          required: true,
          check_ids: ['check-escape'],
        },
      ],
      checks: [
        {
          id: 'check-escape',
          criterion_id: 'c-escape',
          provider: 'file',
          params: { mode: 'exists', path: '../outside.txt' },
          expected_result: 'PASS',
          timeout_seconds: 10,
          side_effect: 'NONE',
          required: true,
        },
      ],
    },
  );
  assert.equal(result.pack, null);
  assert.equal(result.coverage.model_assisted, true);
  assert.ok(result.issues.some((issue) => issue.path === '/checks/1/params'));
});

test('maintainer tests never replace project tests and fingerprint covers configs and extra test dirs', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  for (const [rel, content] of [
    ['maintainer-tests/accept.test.js', "import { test } from 'node:test'; test('m', () => {});\n"],
    ['test/project.test.js', "import { test } from 'node:test'; test('p', () => {});\n"],
    ['__tests__/hidden.test.js', "import { test } from 'node:test'; test('h', () => {});\n"],
    ['spec/spec.test.js', "import { test } from 'node:test'; test('s', () => {});\n"],
    ['root.test.js', "import { test } from 'node:test'; test('r', () => {});\n"],
  ] as const) {
    await mkdir(path.join(root, path.dirname(rel)), { recursive: true });
    await writeFile(path.join(root, rel), content, 'utf8');
  }
  for (const name of ['tsconfig.json', 'tsconfig.build.json', 'vite.config.ts', 'pack.yaml']) {
    await writeFile(path.join(root, name), '{}\n', 'utf8');
  }

  const result = compilePackTemplate({
    task_id: 'both-suites',
    goal: '维护者验收与项目回归同时通过',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  const pack = result.pack;
  assert.deepEqual(result.coverage.test_files, [
    '__tests__/hidden.test.js',
    'maintainer-tests/accept.test.js',
    'root.test.js',
    'spec/spec.test.js',
    'test/project.test.js',
  ]);
  const maintainerProfile = pack.providers.test?.profiles['maintainer-acceptance'];
  const projectProfile = pack.providers.test?.profiles['project-tests'];
  assert.ok(maintainerProfile && projectProfile);
  assert.ok(maintainerProfile.args.includes('maintainer-tests/accept.test.js'));
  assert.ok(!maintainerProfile.args.includes('test/project.test.js'));
  assert.ok(projectProfile.args.includes('test/project.test.js'));
  assert.ok(projectProfile.args.includes('__tests__/hidden.test.js'));
  assert.ok(projectProfile.args.includes('spec/spec.test.js'));
  assert.ok(projectProfile.args.includes('root.test.js'));
  assert.equal(projectProfile.min_tests, 4);

  const regressionCriterion = pack.criteria.find((item) => item.id === 'c-project-regression');
  assert.equal(regressionCriterion?.required, true);
  const projectCheck = pack.checks.find((item) => item.id === 'check-project-tests');
  assert.equal(projectCheck?.required, true);
  assert.equal(projectCheck?.params.profile, 'project-tests');

  for (const included of [
    'src/**',
    '__tests__/**',
    'spec/**',
    'root.test.js',
    'tsconfig.json',
    'tsconfig.build.json',
    'vite.config.ts',
    'pack.yaml',
  ]) {
    assert.ok(pack.fingerprint?.include.includes(included), `fingerprint missing ${included}`);
  }
});
test('compiled protected_paths checks pin task-start base commit and pre-dirty content snapshot', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'accept.test.js'), 'test\n', 'utf8');
  await writeFile(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@assay.local');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-m', 'init');
  const headCommit = git('rev-parse', 'HEAD');

  // Dirty protected file BEFORE compilePackTemplate runs
  await writeFile(path.join(root, 'maintainer-tests', 'accept.test.js'), '// pre-existing local edit\n', 'utf8');

  const result = compilePackTemplate({
    task_id: 'git-baseline-pin',
    goal: 'pin baseline',
    goal_revision: 1,
    workspace: root,
    forbid_lockfile_changes: true,
  });
  assert.ok(result.pack, JSON.stringify(result.issues));
  const maintainerCheck = result.pack.checks.find((item) => item.id === 'check-protected-maintainer-tests');
  assert.ok(maintainerCheck);
  assert.equal(maintainerCheck.params.base, headCommit);
  const dirty = maintainerCheck.params.baseline_dirty as Record<string, string | null>;
  assert.match(dirty['maintainer-tests/accept.test.js'] ?? '', /^sha256:[0-9a-f]{64}$/);

  const lockCheck = result.pack.checks.find((item) => item.id === 'check-protected-lockfiles');
  assert.ok(lockCheck);
  assert.equal(lockCheck.params.base, headCommit);
});

test('compiled protected_paths checks fall back to worktree mode outside Git repositories', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'accept.test.js'), 'test\n', 'utf8');
  const result = compilePackTemplate({
    task_id: 'no-git-fallback',
    goal: 'no git fallback',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  const check = result.pack.checks.find((item) => item.id === 'check-protected-maintainer-tests');
  assert.ok(check);
  assert.equal(check.params.base, undefined);
  assert.equal(check.params.baseline_dirty, undefined);
});
