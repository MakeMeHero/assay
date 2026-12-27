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

test('file provider rejects path traversal and bounds in-memory reads', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'big.txt'), 'x'.repeat(2048), 'utf8');
  await writeFile(path.join(workspace, 'big.json'), `{"a":${JSON.stringify('y'.repeat(2048))}}`, 'utf8');
  const provider = new FileProvider();
  await assert.rejects(
    () => provider.collect(fileCheck({ mode: 'exists', path: '../../../outside.txt' }), ctx),
    (error) => error instanceof ProviderPermissionError,
  );
  // An oversized text file is searched as a byte stream: a hit is a PASS, a miss cannot be
  // proven (other encodings are not decoded in streaming mode) and stays UNKNOWN.
  const streamed = await provider.collect(fileCheck({ mode: 'text_contains', path: 'big.txt', contains: 'x' }), ctx);
  assert.equal(streamed.result, 'PASS');
  const tooLarge = await provider.collect(fileCheck({ mode: 'text_contains', path: 'big.txt', contains: 'zz' }), ctx);
  assert.equal(tooLarge.result, 'UNKNOWN');
  assert.equal(tooLarge.execution_status, 'PROVIDER_ERROR');
  assert.equal(tooLarge.observations[0]?.collection_error?.code, 'FILE_TOO_LARGE');
  const unparseable = await provider.collect(fileCheck({ mode: 'json_field', path: 'big.json', pointer: '/a' }), ctx);
  assert.equal(unparseable.result, 'UNKNOWN');
  assert.equal(unparseable.observations[0]?.collection_error?.code, 'FILE_TOO_LARGE');
  // Hashing is streamed and never capped.
  const digest = createHash('sha256').update('x'.repeat(2048)).digest('hex');
  const hashed = await provider.collect(fileCheck({ mode: 'sha256', path: 'big.txt', expected: `sha256:${digest}` }), ctx);
  assert.equal(hashed.result, 'PASS');
});

test('file provider decodes UTF-16, BOM, GB18030 and CRLF text like the tools that write them', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'utf16.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('export const 版本 = 1;\n', 'utf16le')]));
  await writeFile(path.join(workspace, 'crlf.txt'), 'first line\r\nsecond line\r\nthird line\r\n');
  // "错误: done" in GBK (错 = B4ED, 误 = CEF3): not valid UTF-8, decoded as GB18030.
  await writeFile(path.join(workspace, 'gbk.txt'), Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0x64, 0x6f, 0x6e, 0x65]));
  await writeFile(path.join(workspace, 'bom.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok": true}', 'utf8')]));
  const provider = new FileProvider();
  const utf16 = await provider.collect(fileCheck({ mode: 'text_contains', path: 'utf16.txt', contains: '版本 = 1' }), ctx);
  assert.equal(utf16.result, 'PASS');
  assert.equal((utf16.observations[0]?.payload as { encoding: string }).encoding, 'utf-16le');
  const crlf = await provider.collect(fileCheck({ mode: 'text_contains', path: 'crlf.txt', contains: 'first line\nsecond line' }), ctx);
  assert.equal(crlf.result, 'PASS');
  const gbk = await provider.collect(fileCheck({ mode: 'text_contains', path: 'gbk.txt', contains: '错误' }), ctx);
  assert.equal(gbk.result, 'PASS');
  assert.equal((gbk.observations[0]?.payload as { encoding: string }).encoding, 'gb18030');
  const bom = await provider.collect(fileCheck({ mode: 'json_field', path: 'bom.json', pointer: '/ok', expected: true }), ctx);
  assert.equal(bom.result, 'PASS');
});

test('sensitive path detection leaves templates, docs and source alone', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, '.env.example'), 'DATABASE_URL=\n');
  await writeFile(path.join(workspace, 'secrets.test.ts'), 'export const rules = [];\n');
  await writeFile(path.join(workspace, '.env.production'), 'TOKEN=real\n');
  const provider = new FileProvider();
  assert.equal((await provider.collect(fileCheck({ mode: 'text_contains', path: '.env.example', contains: 'DATABASE_URL' }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(fileCheck({ mode: 'text_contains', path: 'secrets.test.ts', contains: 'rules' }), ctx)).result, 'PASS');
  const denied = await provider.collect(fileCheck({ mode: 'text_contains', path: '.env.production', contains: 'TOKEN' }), ctx);
  assert.equal(denied.result, 'UNKNOWN');
  assert.equal(denied.observations[0]?.collection_error?.code, 'SENSITIVE_PATH_DENIED');
});

test('exists distinguishes a file from a directory of the same name', async (t) => {
  const { workspace, ctx } = await setup(t);
  await mkdir(path.join(workspace, 'dist', 'app.js'), { recursive: true });
  const provider = new FileProvider();
  const wrongType = await provider.collect(fileCheck({ mode: 'exists', path: 'dist/app.js' }), ctx);
  assert.equal(wrongType.result, 'FAIL');
  assert.match(wrongType.reason, /is a directory, expected a file/);
  assert.equal((await provider.collect(fileCheck({ mode: 'exists', path: 'dist/app.js', type: 'directory' }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(fileCheck({ mode: 'exists', path: 'dist' }), ctx)).result, 'PASS');
  assert.equal((await provider.collect(fileCheck({ mode: 'exists', path: 'src/a.js', type: 'directory' }), ctx)).result, 'FAIL');
});

test('json_field compares integers beyond Number.MAX_SAFE_INTEGER by their digits', async (t) => {
  const { workspace, ctx } = await setup(t);
  await writeFile(path.join(workspace, 'id.json'), '{"id": 9007199254740993}', 'utf8');
  const provider = new FileProvider();
  const exact = await provider.collect(fileCheck({ mode: 'json_field', path: 'id.json', pointer: '/id', expected: '9007199254740993' }), ctx);
  assert.equal(exact.result, 'PASS');
  const offByOne = await provider.collect(fileCheck({ mode: 'json_field', path: 'id.json', pointer: '/id', expected: '9007199254740992' }), ctx);
  assert.equal(offByOne.result, 'FAIL');
  // A JSON number in the pack has already lost the digits, so equality would be meaningless.
  const lossy = await provider.collect(fileCheck({ mode: 'json_field', path: 'id.json', pointer: '/id', expected: 9007199254740992 }), ctx);
  assert.equal(lossy.result, 'UNKNOWN');
  assert.equal(lossy.observations[0]?.collection_error?.code, 'JSON_NUMBER_PRECISION');
  assert.equal((await provider.collect(fileCheck({ mode: 'json_field', path: 'id.json', pointer: '/id', expected: 123 }), ctx)).result, 'FAIL');
});

test('mtime refuses ambiguous thresholds and untrustworthy future timestamps', async (t) => {
  const { workspace, ctx } = await setup(t);
  const file = path.join(workspace, 'fresh.txt');
  await writeFile(file, 'fresh', 'utf8');
  const provider = new FileProvider();
  await assert.rejects(
    () => provider.validate(fileCheck({ mode: 'mtime', path: 'fresh.txt', newer_than: '2026-01-01T00:00:00' }), ctx),
    /explicit timezone/,
  );
  await assert.rejects(
    () => provider.validate(fileCheck({ mode: 'mtime', path: 'fresh.txt', newer_than: '2026-01-01' }), ctx),
    /explicit timezone/,
  );
  const future = new Date(Date.now() + 2 * 24 * 3600 * 1000);
  await utimes(file, future, future);
  const skewed = await provider.collect(fileCheck({ mode: 'mtime', path: 'fresh.txt', max_age_seconds: 3600 }), ctx);
  assert.equal(skewed.result, 'UNKNOWN');
  assert.equal(skewed.observations[0]?.collection_error?.code, 'MTIME_IN_FUTURE');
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
