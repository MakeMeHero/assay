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

test('typescript workspace tests run through tsx when it is installed, otherwise through native type stripping', async (t) => {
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
  // tsx is not installed in this workspace: Node ≥ 23.6 strips erasable types natively, so no
  // loader is injected (an unresolvable `--import tsx` used to fail every TypeScript run).
  assert.ok(!profile.args.includes('tsx'));
  assert.ok(profile.args.includes('packages/demo/test/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.ok(result.pack.fingerprint?.include.includes('packages/demo/**'));
  assert.ok(!result.pack.unverifiable?.some((item) => item.id === 'u-test-discovery'));

  // With tsx resolvable from the workspace it is preferred: it runs every TypeScript dialect.
  await mkdir(path.join(root, 'node_modules', 'tsx'), { recursive: true });
  await writeFile(path.join(root, 'node_modules', 'tsx', 'package.json'), '{"name":"tsx","version":"4.0.0"}\n');
  const withTsx = compilePackTemplate({
    task_id: 'mono-ts-tsx',
    goal: 'TypeScript monorepo 测试通过',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(withTsx.pack);
  const tsxProfile = withTsx.pack.providers.test?.profiles['project-tests'];
  assert.deepEqual(tsxProfile?.args.slice(0, 2), ['--import', 'tsx']);
});

test('TypeScript suites that import .ts files through .js specifiers need tsx installed', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  // A pure TypeScript project: no compiled src/index.js sits next to src/index.ts.
  await rm(path.join(root, 'src', 'index.js'));
  await writeFile(path.join(root, 'src', 'index.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
  await writeFile(
    path.join(root, 'src', 'index.test.ts'),
    "import test from 'node:test';\nimport { add } from './index.js';\ntest('adds', () => {});\n",
  );
  // Node's native type stripping keeps "./index.js" as written and cannot find the module.
  const result = compilePackTemplate({ task_id: 'ts-remap', goal: 'ts', goal_revision: 1, workspace: root });
  assert.equal(result.pack, null);
  assert.ok(result.issues.some((issue) => /tsx/.test(issue.message) && /index\.js/.test(issue.message)));

  // Without the .js → .ts remap, native stripping is enough.
  await writeFile(
    path.join(root, 'src', 'index.test.ts'),
    "import test from 'node:test';\nimport { add } from './index.ts';\ntest('adds', () => {});\n",
  );
  const native = compilePackTemplate({ task_id: 'ts-native', goal: 'ts', goal_revision: 1, workspace: root });
  assert.ok(native.pack);
  assert.ok(!native.pack.providers.test?.profiles['project-tests']?.args.includes('tsx'));
});

test('the project test runner decides how suites are executed', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), `${JSON.stringify({ name: 'jest-app', devDependencies: { jest: '^29.0.0' } })}\n`);
  await writeFile(path.join(root, 'src', 'sum.test.js'), "const { sum } = require('../src/sum');\ntest('adds', () => { expect(sum(1, 2)).toBe(3); });\n");

  // Declared but not installed: refuse to compile instead of feeding the suite to node --test.
  const missing = compilePackTemplate({ task_id: 'jest-missing', goal: 'jest', goal_revision: 1, workspace: root });
  assert.equal(missing.pack, null);
  assert.ok(missing.issues.some((issue) => /jest/.test(issue.message) && /安装依赖/.test(issue.message)));

  // Installed: the profile drives jest itself and reads its JSON report.
  const deps = path.join(root, 'node_modules', 'jest', 'bin');
  await mkdir(deps, { recursive: true });
  await writeFile(path.join(deps, 'jest.js'), '// jest entry\n');
  const installed = compilePackTemplate({ task_id: 'jest-app', goal: 'jest', goal_revision: 1, workspace: root });
  assert.ok(installed.pack);
  const profile = installed.pack.providers.test?.profiles['project-tests'];
  assert.ok(profile);
  assert.equal(profile.args[0], path.join(deps, 'jest.js'));
  assert.ok(profile.args.includes('--json'));
  assert.equal(profile.report.format, 'json');
  assert.ok(!profile.args.includes('--test'));
  // Dynamic discovery: no frozen file list, excluded dirs/specs handled via ignore patterns.
  assert.ok(profile.args.some((arg) => arg.startsWith('--testPathIgnorePatterns') || arg.includes('maintainer-tests')));
  assert.ok(!profile.args.includes('src/sum.test.js'), 'jest profile must rediscover tests instead of freezing files');
});

test('project tests are discovered in arbitrary directories and included in the fingerprint', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'app'), { recursive: true });
  await writeFile(path.join(root, 'app', 'page.test.js'), "import test from 'node:test';\n", 'utf8');
  const result = compilePackTemplate({
    task_id: 'arbitrary-dir',
    goal: '任意目录下的测试都要被发现',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  assert.ok(result.coverage.test_files.includes('app/page.test.js'));
  const profile = result.pack.providers.test?.profiles['project-tests'];
  assert.ok(profile?.args.includes('app/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.ok(result.pack.fingerprint?.include.includes('app/**'));
});

test('vitest and mocha profiles discover tests dynamically with exclusions', async (t) => {
  for (const runner of ['vitest', 'mocha'] as const) {
    const root = await workspace(t);
    await writeBase(root);
    await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: `${runner}-app`, devDependencies: { [runner]: '^1.0.0' } }),
      'utf8',
    );
    const entry = runner === 'vitest' ? 'node_modules/vitest/vitest.mjs' : 'node_modules/mocha/bin/mocha.js';
    await mkdir(path.join(root, path.dirname(entry)), { recursive: true });
    await writeFile(path.join(root, entry), '// runner\n', 'utf8');
    await writeFile(path.join(root, 'src', 'unit.test.ts'), 'test\n', 'utf8');
    await writeFile(path.join(root, 'maintainer-tests', 'acceptance.test.js'), 'test\n', 'utf8');
    await writeFile(path.join(root, 'src', 'browser.e2e.spec.ts'), "import { test } from '@playwright/test';\n", 'utf8');
    const result = compilePackTemplate({
      task_id: `${runner}-dynamic`,
      goal: '动态发现项目测试',
      goal_revision: 1,
      workspace: root,
    });
    assert.ok(result.pack, `${runner}: ${result.issues.map((issue) => issue.message).join('; ')}`);
    const profile = result.pack.providers.test?.profiles['project-tests'];
    assert.ok(profile);
    assert.ok(profile.args[0] === path.join(root, entry));
    assert.ok(!profile.args.includes('src/unit.test.ts'), `${runner} must not freeze the file list`);
    if (runner === 'vitest') {
      assert.ok(profile.args.some((arg) => arg.startsWith('--exclude=') && arg.includes('maintainer-tests')));
      assert.ok(profile.args.some((arg) => arg.startsWith('--exclude=') && arg.includes('node_modules')));
    } else {
      const ignoreIndex = profile.args.indexOf('--ignore');
      assert.ok(ignoreIndex >= 0);
      assert.ok(profile.args.includes('maintainer-tests/**'));
      assert.ok(profile.args.includes('dist/**'));
      assert.ok(profile.args.includes('coverage/**'));
      assert.ok(profile.args.some((arg) => arg.includes('**/*.{test,spec}')));
    }
  }
});

test('browser specs are reported as unverifiable instead of being run under node --test', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'unit.test.js'), "import test from 'node:test';\n");
  await writeFile(path.join(root, 'src', 'login.e2e.spec.ts'), "import { test } from '@playwright/test';\n");
  const result = compilePackTemplate({ task_id: 'e2e', goal: 'e2e', goal_revision: 1, workspace: root });
  assert.ok(result.pack);
  assert.ok(result.coverage.test_files.includes('src/unit.test.js'));
  assert.ok(!result.coverage.test_files.includes('src/login.e2e.spec.ts'));
  const gap = result.pack.unverifiable?.find((item) => item.id === 'u-e2e-specs');
  assert.ok(gap);
  assert.match(gap.reason, /login\.e2e\.spec\.ts/);
  const profile = result.pack.providers.test?.profiles['project-tests'];
  assert.ok(!profile?.args.includes('src/login.e2e.spec.ts'));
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
  assert.ok(projectProfile.args.includes('test/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.ok(projectProfile.args.includes('__tests__/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.ok(projectProfile.args.includes('spec/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.ok(projectProfile.args.includes('*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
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
test('project regression rediscovers tests added after compilation', async (t) => {
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'acceptance.test.js'), "import test from 'node:test'; test('m', () => {});\n", 'utf8');
  await writeFile(path.join(root, 'src', 'unit.test.js'), "import test from 'node:test'; test('u', () => {});\n", 'utf8');

  const before = compilePackTemplate({
    task_id: 'rediscover-project-tests',
    goal: '新增项目失败测试必须执行',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(before.pack);
  const beforeProfile = before.pack.providers.test?.profiles['project-tests'];
  assert.ok(beforeProfile);
  assert.ok(!beforeProfile.args.includes('src/added.test.js'));

  await writeFile(path.join(root, 'src', 'added.test.js'), "import test from 'node:test'; test('added', () => { throw new Error('fail'); });\n", 'utf8');
  const after = compilePackTemplate({
    task_id: 'rediscover-project-tests',
    goal: '新增项目失败测试必须执行',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(after.pack);
  const afterProfile = after.pack.providers.test?.profiles['project-tests'];
  assert.ok(afterProfile);
  assert.ok(afterProfile.args.includes('src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'));
  assert.equal(afterProfile.min_tests, 2);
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
  // A Git-ignored file under the protected prefix: git status can never report it, so the
  // compiler must pin its content.
  await writeFile(path.join(root, '.gitignore'), 'maintainer-tests/*.env\n', 'utf8');
  await writeFile(path.join(root, 'maintainer-tests', 'local.env'), 'TOKEN=original\n', 'utf8');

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
  const hidden = maintainerCheck.params.hidden_baseline as Record<string, string | null>;
  assert.match(hidden['maintainer-tests/local.env'] ?? '', /^sha256:[0-9a-f]{64}$/);

  const lockCheck = result.pack.checks.find((item) => item.id === 'check-protected-lockfiles');
  assert.ok(lockCheck);
  assert.equal(lockCheck.params.base, headCommit);
});

test('compiled protected_paths checks snapshot every protected file in a repository without commits', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = await workspace(t);
  await writeBase(root);
  await mkdir(path.join(root, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(root, 'maintainer-tests', 'accept.test.js'), 'test\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  const result = compilePackTemplate({
    task_id: 'git-unborn',
    goal: 'unborn repo',
    goal_revision: 1,
    workspace: root,
  });
  assert.ok(result.pack);
  const check = result.pack.checks.find((item) => item.id === 'check-protected-maintainer-tests');
  assert.ok(check);
  // No commit to pin, so verification relies on the content snapshot of every protected file.
  assert.equal(check.params.base, undefined);
  const dirty = check.params.baseline_dirty as Record<string, string | null>;
  assert.match(dirty['maintainer-tests/accept.test.js'] ?? '', /^sha256:[0-9a-f]{64}$/);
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
