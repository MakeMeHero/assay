import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const cli = path.join(repo, 'packages/cli/dist/index.js');

function run(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
}

async function projectWithGit(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-git-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  const init = run(project, ['init']);
  assert.equal(init.status, 0, init.stderr);
  await copyFile(path.join(repo, 'fixtures/p0/packs/discount.yaml'), path.join(project, 'pack.yaml'));
  spawnSync('git', ['init'], { cwd: project, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: project });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: project });
  t.after(async () => rm(root, { recursive: true, force: true }));
  return project;
}

test('hook install --git writes an idempotent pre-push hook', async (t) => {
  const project = await projectWithGit(t);
  const first = run(project, ['hook', 'install', '--git', '--write']);
  assert.equal(first.status, 0, first.stderr);
  const hook = path.join(project, '.git', 'hooks', 'pre-push');
  const content = await readFile(hook, 'utf8');
  assert.match(content, /# assay-managed/);
  assert.match(content, /pack run --pack/);
  assert.match(content, /--mode audit/);
  assert.match(content, /verdict is not PASS/);
  const second = run(project, ['hook', 'install', '--git', '--write']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(hook, 'utf8'), content);

  const executed = spawnSync('sh', [hook], { cwd: project, encoding: 'utf8', timeout: 120000 });
  assert.notEqual(executed.status, 0, 'a non-PASS verdict must block the hook');
});

test('hook install --git refuses to overwrite a foreign hook without --force', async (t) => {
  const project = await projectWithGit(t);
  const hook = path.join(project, '.git', 'hooks', 'pre-push');
  await writeFile(hook, '#!/bin/sh\necho custom\n');
  const refused = run(project, ['hook', 'install', '--git', '--write']);
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /not managed by Assay/);
  const forced = run(project, ['hook', 'install', '--git', '--write', '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(await readFile(hook, 'utf8'), /# assay-managed/);
});