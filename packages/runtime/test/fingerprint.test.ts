import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { VerificationPack } from '@assay/core';
import {
  FingerprintError,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  createFingerprintDigestCache,
  packFingerprintScope,
} from '../src/index.js';

async function workspace(t: TestContext): Promise<{ root: string; workspace: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-fingerprint-'));
  const target = path.join(root, 'workspace');
  await mkdir(target, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace: target };
}

function options(root: string, workspace: string, include = ['**/*.js', '**/*.json']) {
  return {
    workspace,
    allowedRoots: [root],
    include,
    environmentDigest: 'sha256:test-environment',
  };
}

function samplePack(): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'fingerprint-pack',
    revision: 1,
    task_id: 'fingerprint-task',
    task_goal: 'fingerprint',
    contract_id: 'fingerprint-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: ['.assay-test-report.tap'] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      test: {
        profiles: {
          main: {
            command: 'node',
            args: ['--test'],
            env: { FLAG: '1' },
            timeout_seconds: 30,
            allow_network: false,
            report: { format: 'tap', path: '.assay-test-report.tap', required: true },
            min_tests: 1,
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };
}

test('workspace fingerprint is stable across repeated computations', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await mkdir(path.join(target, 'src'), { recursive: true });
  await writeFile(path.join(target, 'src', 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(target, 'package.json'), '{"name":"sample"}\n');
  const first = await computeWorkspaceFingerprint(options(root, target));
  for (let index = 0; index < 10; index += 1) {
    const current = await computeWorkspaceFingerprint(options(root, target));
    assert.equal(current.fingerprint, first.fingerprint);
    assert.equal(current.scope_digest, first.scope_digest);
  }
  assert.match(first.fingerprint, /^whf-1:[a-f0-9]{64}$/);
  assert.equal(first.version, 'whf-1');
  assert.equal(first.file_count, 2);
});

test('same-size content change with restored mtime still changes the fingerprint', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await mkdir(path.join(target, 'src'), { recursive: true });
  const file = path.join(target, 'src', 'a.js');
  await writeFile(file, 'aaaa');
  const before = await stat(file);
  const first = await computeWorkspaceFingerprint(options(root, target));
  await writeFile(file, 'bbbb');
  await utimes(file, before.atime, before.mtime);
  const second = await computeWorkspaceFingerprint(options(root, target));
  assert.notEqual(second.fingerprint, first.fingerprint);
});

test('digest cache reuses unchanged files but still detects same-size edits with restored mtime', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await mkdir(path.join(target, 'src'), { recursive: true });
  const file = path.join(target, 'src', 'a.js');
  await writeFile(file, 'aaaa');
  const cache = createFingerprintDigestCache();
  const first = await computeWorkspaceFingerprint({ ...options(root, target), digestCache: cache });
  assert.equal(cache.size, 1);
  const again = await computeWorkspaceFingerprint({ ...options(root, target), digestCache: cache });
  assert.equal(again.fingerprint, first.fingerprint);

  const before = await stat(file);
  await writeFile(file, 'bbbb');
  await utimes(file, before.atime, before.mtime);
  const changed = await computeWorkspaceFingerprint({ ...options(root, target), digestCache: cache });
  assert.notEqual(changed.fingerprint, first.fingerprint);
});

test('built-in ignores and configured excludes do not contribute to the fingerprint', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await mkdir(path.join(target, 'src'), { recursive: true });
  await mkdir(path.join(target, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(target, 'dist'), { recursive: true });
  await mkdir(path.join(target, '.assay'), { recursive: true });
  await mkdir(path.join(target, 'tmp'), { recursive: true });
  await writeFile(path.join(target, 'src', 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(target, 'src', 'ignored.tmp'), 'tmp');
  await writeFile(path.join(target, 'node_modules', 'pkg', 'index.js'), 'dep');
  await writeFile(path.join(target, 'dist', 'bundle.js'), 'built');
  await writeFile(path.join(target, '.assay', 'assay.db'), 'db');
  await writeFile(path.join(target, 'tmp', 'scratch.js'), 'tmp');
  const result = await computeWorkspaceFingerprint({
    ...options(root, target, ['**/*']),
    exclude: ['src/ignored.tmp'],
  });
  assert.equal(result.file_count, 1);
});

test('symlinks are not followed and are reported as coverage gaps', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await mkdir(path.join(target, 'src'), { recursive: true });
  await writeFile(path.join(target, 'src', 'a.js'), 'export const a = 1;\n');
  const outside = path.join(root, 'outside.js');
  await writeFile(outside, 'outside');
  try {
    await symlink(outside, path.join(target, 'src', 'linked.js'), 'file');
  } catch {
    t.skip('symlink creation is not permitted on this platform');
    return;
  }
  const result = await computeWorkspaceFingerprint(options(root, target));
  assert.equal(result.file_count, 2);
  assert.ok(result.coverage_gaps.includes('SYMLINK_NOT_FOLLOWED:src/linked.js'));
  await writeFile(outside, 'outside changed');
  const changed = await computeWorkspaceFingerprint(options(root, target));
  assert.equal(changed.fingerprint, result.fingerprint, 'linked target content must not affect the fingerprint');
});

test('empty include and workspace outside allowed roots fail closed', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await assert.rejects(
    computeWorkspaceFingerprint(options(root, target, [])),
    (error: unknown) => error instanceof FingerprintError && error.code === 'EMPTY_INCLUDE',
  );
  const other = await mkdtemp(path.join(os.tmpdir(), 'assay-fingerprint-outside-'));
  t.after(async () => {
    await rm(other, { recursive: true, force: true });
  });
  await assert.rejects(
    computeWorkspaceFingerprint({
      workspace: other,
      allowedRoots: [root],
      include: ['**/*'],
      environmentDigest: 'sha256:test-environment',
    }),
    (error: unknown) => error instanceof FingerprintError && error.code === 'WORKSPACE_OUTSIDE_ALLOWED_ROOTS',
  );
});

test('a scope that matches no files is reported as a coverage gap', async (t) => {
  const { root, workspace: target } = await workspace(t);
  await writeFile(path.join(target, 'only.txt'), 'x');
  const result = await computeWorkspaceFingerprint(options(root, target, ['missing/**']));
  assert.equal(result.file_count, 0);
  assert.ok(result.coverage_gaps.includes('NO_FILES_MATCHED'));
});

test('pack fingerprint scope adds test report paths to the excludes', () => {
  const scope = packFingerprintScope(samplePack());
  assert.deepEqual(scope?.include, ['src/**']);
  assert.deepEqual(scope?.exclude, ['.assay-test-report.tap', '.assay-test-report.tap']);
});

test('pack environment digest covers profile configuration and is stable', () => {
  const pack = samplePack();
  const first = computePackEnvironmentDigest(pack);
  const second = computePackEnvironmentDigest(samplePack());
  assert.equal(first, second);
  pack.providers.test!.profiles.main.env.FLAG = '2';
  assert.notEqual(computePackEnvironmentDigest(pack), first);
});
test('directory junction with child-glob include is recorded as symlink entry and coverage gap', async (t) => {
  const { root, workspace: target } = await workspace(t);
  const ext = path.join(root, 'ext-target');
  await mkdir(ext, { recursive: true });
  await writeFile(path.join(ext, 'impl.mjs'), 'export const v = 1;\n');
  try {
    await symlink(ext, path.join(target, 'src-linked'), 'junction');
  } catch {
    t.skip('directory junction creation is not permitted on this platform');
    return;
  }
  const opts = { ...options(root, target), include: ['src-linked/**'] };
  const first = await computeWorkspaceFingerprint(opts);
  assert.equal(first.file_count, 1, 'link node itself must be fingerprinted');
  assert.ok(first.coverage_gaps.includes('SYMLINK_NOT_FOLLOWED:src-linked'));

  // Retargeting the junction itself changes fingerprint
  const ext2 = path.join(root, 'ext-target-2');
  await mkdir(ext2, { recursive: true });
  await writeFile(path.join(ext2, 'impl.mjs'), 'export const v = 1;\n');
  await rm(path.join(target, 'src-linked'));
  await symlink(ext2, path.join(target, 'src-linked'), 'junction');
  const retargeted = await computeWorkspaceFingerprint(opts);
  assert.notEqual(retargeted.fingerprint, first.fingerprint, 'junction target path change must change fingerprint');
});
