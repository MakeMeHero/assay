import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { ProviderPermissionError } from '@assay/runtime';
import { FileProvider } from '../src/index.js';

function pack(): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'file-test',
    revision: 1,
    task_id: 'file-test',
    task_goal: 'file provider test',
    contract_id: 'file-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: { file: { max_file_bytes: 1024 } },
    evidence_policy: { max_payload_bytes: 4096, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

async function setup(t: TestContext): Promise<{ workspace: string; root: string; ctx: ProviderContext }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-file-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    workspace,
    ctx: {
      workspace,
      allowed_roots: [root],
      pack_dir: root,
      run_id: 'run_file',
      task_id: 'file-test',
      pack: pack(),
      signal: new AbortController().signal,
      now: () => '2026-01-01T00:00:00Z',
    },
  };
}

function fileCheck(params: Record<string, unknown>): Check {
  return {
    id: 'chk',
    criterion_id: 'c1',
    provider: 'file',
    params,
    expected_result: 'PASS',
    timeout_seconds: 5,
    side_effect: 'NONE',
    required: true,
  };
}

test('file provider observes existence, hash, text, JSON, size and mtime', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'src', 'data.json'), JSON.stringify({ a: [1, 2], name: 'assay' }));
  const hash = `sha256:${createHash('sha256').update(await import('node:fs/promises').then((fs) => fs.readFile(path.join(workspace, 'src', 'data.json')))).digest('hex')}`;
  const provider = new FileProvider();

  const exists = await provider.collect(fileCheck({ mode: 'exists', path: 'src/data.json' }), ctx);
  assert.equal(exists.result, 'PASS');

  const missing = await provider.collect(fileCheck({ mode: 'exists', path: 'src/missing.js' }), ctx);
  assert.equal(missing.result, 'FAIL');

  const hashed = await provider.collect(fileCheck({ mode: 'sha256', path: 'src/data.json', expected: hash }), ctx);
  assert.equal(hashed.result, 'PASS');

  const text = await provider.collect(
    fileCheck({ mode: 'text_contains', path: 'src/data.json', contains: '"name":"assay"' }),
    ctx,
  );
  assert.equal(text.result, 'PASS');

  const json = await provider.collect(
    fileCheck({ mode: 'json_field', path: 'src/data.json', pointer: '/a/1', expected: 2 }),
    ctx,
  );
  assert.equal(json.result, 'PASS');

  const size = await provider.collect(
    fileCheck({ mode: 'size', path: 'src/data.json', min_bytes: 1, max_bytes: 1024 }),
    ctx,
  );
  assert.equal(size.result, 'PASS');

  const mtime = await provider.collect(
    fileCheck({ mode: 'mtime', path: 'src/data.json', max_age_seconds: 3600 }),
    ctx,
  );
  assert.equal(mtime.result, 'PASS');
});

test('file provider treats invalid JSON as a failed assertion', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'broken.json'), '{nope', 'utf8');
  const result = await new FileProvider().collect(
    fileCheck({ mode: 'json_field', path: 'broken.json', pointer: '/a', expected: 1 }),
    ctx,
  );
  assert.equal(result.result, 'FAIL');
  assert.equal(result.execution_status, 'COMPLETED');
});

test('file provider denies sensitive files unless explicitly allowed', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, '.env'), 'TOKEN=abc\n', 'utf8');
  const provider = new FileProvider();
  const denied = await provider.collect(
    fileCheck({ mode: 'text_contains', path: '.env', contains: 'TOKEN' }),
    ctx,
  );
  assert.equal(denied.result, 'UNKNOWN');
  assert.equal(denied.execution_status, 'PERMISSION_DENIED');
  assert.equal(denied.observations[0]?.collection_error?.code, 'SENSITIVE_PATH_DENIED');

  const allowed = await provider.collect(
    fileCheck({ mode: 'text_contains', path: '.env', contains: 'TOKEN', allow_sensitive: true }),
    ctx,
  );
  assert.equal(allowed.result, 'PASS');
});

test('file provider rejects path traversal and oversized reads', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'big.txt'), 'x'.repeat(2048), 'utf8');
  const provider = new FileProvider();
  await assert.rejects(
    () => provider.collect(fileCheck({ mode: 'exists', path: '../../../outside.txt' }), ctx),
    (error) => error instanceof ProviderPermissionError,
  );
  const tooLarge = await provider.collect(
    fileCheck({ mode: 'text_contains', path: 'big.txt', contains: 'x' }),
    ctx,
  );
  assert.equal(tooLarge.result, 'UNKNOWN');
  assert.equal(tooLarge.execution_status, 'PROVIDER_ERROR');
  assert.equal(tooLarge.observations[0]?.collection_error?.code, 'FILE_TOO_LARGE');
});

test('mtime older than threshold fails the assertion', async (t) => {
  const { workspace, ctx } = await setup(t);
  const file = path.join(workspace, 'old.txt');
  await writeFile(file, 'old', 'utf8');
  const past = new Date(Date.now() - 7200 * 1000);
  await utimes(file, past, past);
  const result = await new FileProvider().collect(
    fileCheck({ mode: 'mtime', path: 'old.txt', max_age_seconds: 60 }),
    ctx,
  );
  assert.equal(result.result, 'FAIL');
});
