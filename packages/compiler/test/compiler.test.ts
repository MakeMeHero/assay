import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compilePackTemplate } from '../src/index.js';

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