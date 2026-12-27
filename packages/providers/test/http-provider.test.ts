import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { ProviderConfigError } from '@assay/runtime';
import { HttpProvider } from '../src/index.js';

interface HttpPackOptions {
  allowed_origins: string[];
  allow_private?: boolean;
  allow_insecure_http?: boolean;
  max_redirects?: number;
  max_response_bytes?: number;
}

function makePack(http: HttpPackOptions): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'http-test',
    revision: 1,
    task_id: 'http-test',
    task_goal: 'http provider',
    contract_id: 'http-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: { http },
    evidence_policy: { max_payload_bytes: 65536, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function httpCheck(params: Record<string, unknown>): Check {
  return {
    id: 'chk-http',
    criterion_id: 'c1',
    provider: 'http',
    params,
    expected_result: 'PASS',
    timeout_seconds: 5,
    side_effect: 'NONE',
    required: true,
  };
}

async function startServer(t: TestContext): Promise<{ server: Server; base: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, nested: { value: 7 }, items: [1, 2] }));
      return;
    }
    if (url.pathname === '/text') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('assay works');
      return;
    }
    if (url.pathname === '/error') {
      response.writeHead(503, { 'content-type': 'text/plain' });
      response.end('bad');
      return;
    }
    if (url.pathname === '/redirect') {
      response.writeHead(302, { location: '/ok' });
      response.end();
      return;
    }
    if (url.pathname === '/redirect-escape') {
      const port = (server.address() as AddressInfo).port;
      response.writeHead(302, { location: `http://localhost:${port}/ok` });
      response.end();
      return;
    }
    if (url.pathname === '/slow') {
      const timer = setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"slow":true}');
      }, 5000);
      timer.unref();
      return;
    }
    if (url.pathname === '/moved') {
      response.writeHead(301, { location: '/ok' });
      response.end();
      return;
    }
    if (url.pathname === '/waf') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><title>Checking your browser</title></html>');
      return;
    }
    if (url.pathname === '/broken-json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"paid": ');
      return;
    }
    if (url.pathname === '/bom') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"paid":true}', 'utf8')]));
      return;
    }
    if (url.pathname === '/big') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: Array.from({ length: 6000 }, (_, index) => ({ id: index, pad: 'x'.repeat(20) })) }));
      return;
    }
    if (url.pathname === '/paid') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"paid":false}');
      return;
    }
    // Single-page app: every unknown path serves the same shell as the root.
    if (url.pathname === '/' || url.pathname === '/dashboard') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><nav>Dashboard Settings</nav><main>Home</main></html>');
      return;
    }
    if (url.pathname === '/real-dashboard') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><nav>Dashboard Settings</nav><main>Dashboard content</main></html>');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

function context(pack: VerificationPack, base: string, signal?: AbortSignal): ProviderContext {
  return {
    workspace: process.cwd(),
    allowed_roots: [process.cwd()],
    pack_dir: process.cwd(),
    run_id: 'run_http',
    task_id: 'http-test',
    pack,
    signal: signal ?? new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

function baseOptions(base: string): HttpPackOptions {
  return {
    allowed_origins: [base],
    allow_private: true,
    allow_insecure_http: true,
    max_redirects: 2,
    max_response_bytes: 65536,
  };
}

test('http provider observes status, JSON pointer and text without storing the body', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();

  const ok = await provider.collect(httpCheck({ url: `${base}/ok`, expected_status: 200 }), context(pack, base));
  assert.equal(ok.result, 'PASS');
  const payload = ok.observations[0]?.payload as Record<string, unknown>;
  assert.equal(payload.status, 200);
  assert.equal(payload.credentials_used, false);
  assert.equal(payload.cookies_used, false);
  assert.equal(typeof payload.body_sha256, 'string');
  assert.equal('body' in payload, false);
  assert.equal(ok.observations[0]?.provenance, 'EXTERNAL_OBSERVED');
  assert.equal(ok.observations[0]?.redaction_status, 'REDACTED');

  const json = await provider.collect(
    httpCheck({ url: `${base}/ok`, json_pointer: '/nested/value', json_expected: 7 }),
    context(pack, base),
  );
  assert.equal(json.result, 'PASS');

  const text = await provider.collect(
    httpCheck({ url: `${base}/text`, text_contains: 'works' }),
    context(pack, base),
  );
  assert.equal(text.result, 'PASS');
});

test('http assertion mismatches are FAIL, not UNKNOWN', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();
  const status = await provider.collect(
    httpCheck({ url: `${base}/error`, expected_status: 200 }),
    context(pack, base),
  );
  assert.equal(status.result, 'FAIL');
  assert.equal(status.execution_status, 'COMPLETED');

  const json = await provider.collect(
    httpCheck({ url: `${base}/ok`, json_pointer: '/nested/value', json_expected: 9 }),
    context(pack, base),
  );
  assert.equal(json.result, 'FAIL');
});

test('redirects are followed only when the target origin is allowlisted', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();
  const followed = await provider.collect(httpCheck({ url: `${base}/redirect`, expected_status: 200 }), context(pack, base));
  assert.equal(followed.result, 'PASS');
  const escaped = await provider.collect(
    httpCheck({ url: `${base}/redirect-escape`, expected_status: 200 }),
    context(pack, base),
  );
  assert.equal(escaped.result, 'UNKNOWN');
  assert.equal(escaped.execution_status, 'PERMISSION_DENIED');
});

test('private addresses are blocked unless explicitly enabled', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack({ ...baseOptions(base), allow_private: false });
  const result = await new HttpProvider().collect(
    httpCheck({ url: `${base}/ok`, expected_status: 200 }),
    context(pack, base),
  );
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'PERMISSION_DENIED');
  assert.equal(result.observations[0]?.collection_error?.code, 'SSRF_BLOCKED');
});

test('aborted HTTP request yields UNKNOWN + TIMED_OUT', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  t.after(() => clearTimeout(timer));
  const result = await new HttpProvider().collect(
    httpCheck({ url: `${base}/slow`, expected_status: 200 }),
    context(pack, base, controller.signal),
  );
  assert.equal(result.result, 'UNKNOWN');
  assert.equal(result.execution_status, 'TIMED_OUT');
});

test('invalid HTTP configuration is rejected before collection', async (t) => {
  const { base } = await startServer(t);
  const provider = new HttpProvider();
  const wrongPack = makePack({ ...baseOptions(base), allowed_origins: ['https://example.com'] });
  assert.throws(
    () => provider.validate(httpCheck({ url: `${base}/ok`, expected_status: 200 }), { pack: wrongPack, workspace: '.', allowed_roots: ['.'] }),
    (error) => error instanceof ProviderConfigError,
  );
  const pack = makePack(baseOptions(base));
  assert.throws(
    () => provider.validate(httpCheck({ url: `${base}/ok` }), { pack, workspace: '.', allowed_roots: ['.'] }),
    (error) => error instanceof ProviderConfigError,
  );
  assert.throws(
    () => provider.validate(httpCheck({ url: `http://user:pass@127.0.0.1:1/ok`, expected_status: 200 }), { pack, workspace: '.', allowed_roots: ['.'] }),
    (error) => error instanceof ProviderConfigError,
  );
});

test('assertNotPrivateUrl resolves domain names instead of rejecting non-IP strings as private', async () => {
  const { assertNotPrivateUrl } = await import('../src/http-provider.js');
  const fakeLookup = async (hostname: string) => {
    if (hostname === 'internal.example.com') return [{ address: '10.0.0.5', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  await assertNotPrivateUrl(new URL('https://api.example.com/v1/orders'), false, 'address', fakeLookup);
  await assertNotPrivateUrl(new URL('https://8.8.8.8/v1'), false, 'address', async () => {
    throw new Error('DNS should not be called for IP literals');
  });
  await assert.rejects(
    assertNotPrivateUrl(new URL('https://internal.example.com/v1'), false, 'address', fakeLookup),
    /private address blocked/,
  );
  await assert.rejects(
    assertNotPrivateUrl(new URL('http://localhost:3000/api'), false, 'address', fakeLookup),
    /private address blocked/,
  );
  await assert.rejects(
    assertNotPrivateUrl(new URL('http://192.168.1.10/api'), false, 'address', fakeLookup),
    /private address blocked/,
  );
  await assertNotPrivateUrl(new URL('http://localhost:3000/api'), true, 'address', fakeLookup);
});

test('http configuration that cannot be evaluated is rejected up front', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();
  const validate = (params: Record<string, unknown>) =>
    provider.validate(httpCheck({ url: `${base}/ok`, ...params }), { pack, workspace: '.', allowed_roots: ['.'] });
  // A pointer alone only proves presence: {"paid": false} satisfies "/paid".
  assert.throws(() => validate({ json_pointer: '/paid' }), /json_expected/);
  assert.doesNotThrow(() => validate({ json_pointer: '/paid', json_expected: true }));
  assert.doesNotThrow(() => validate({ json_pointer: '/paid', json_exists_only: true }));
  assert.throws(() => validate({ text_contains: '   ' }), /blank/);
  assert.throws(() => validate({ method: 'HEAD', text_contains: 'x' }), /HEAD/);
  assert.throws(() => validate({ method: 'HEAD', json_pointer: '/a', json_expected: 1 }), /HEAD/);
  assert.throws(() => validate({ expected_status: 301 }), /follow_redirects/);
  assert.doesNotThrow(() => validate({ expected_status: 301, follow_redirects: false }));
  assert.throws(() => validate({ follow_redirects: 'no' }), /follow_redirects/);
});

test('responses that do not reach the asserted state are UNKNOWN, not FAIL', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();
  const ctx = context(pack, base);
  const run = (params: Record<string, unknown>) => provider.collect(httpCheck({ url: `${base}${String(params.path)}`, ...params, path: undefined }), ctx);

  const waf = await run({ path: '/waf', json_pointer: '/paid', json_expected: true });
  assert.equal(waf.result, 'UNKNOWN');
  assert.equal(waf.observations[0]?.collection_error?.code, 'RESPONSE_NOT_JSON');
  // A JSON endpoint that answers broken JSON is a real failure of the service.
  const broken = await run({ path: '/broken-json', json_pointer: '/paid', json_expected: true });
  assert.equal(broken.result, 'FAIL');
  const maintenance = await run({ path: '/error', json_pointer: '/ok', json_expected: true });
  assert.equal(maintenance.result, 'UNKNOWN');
  assert.equal(maintenance.observations[0]?.collection_error?.code, 'HTTP_SERVER_ERROR');
  // An explicit status expectation turns the same 503 into a plain FAIL.
  const explicit = await run({ path: '/error', expected_status: 200 });
  assert.equal(explicit.result, 'FAIL');
  const truncated = await run({ path: '/big', json_pointer: '/items/5999/id', json_expected: 5999 });
  assert.equal(truncated.result, 'UNKNOWN');
  assert.equal(truncated.observations[0]?.collection_error?.code, 'RESPONSE_TRUNCATED');
});

test('HTTP provider observes redirects, BOM-prefixed JSON and SPA fallbacks faithfully', async (t) => {
  const { base } = await startServer(t);
  const pack = makePack(baseOptions(base));
  const provider = new HttpProvider();
  const ctx = context(pack, base);
  const run = (path: string, params: Record<string, unknown> = {}) =>
    provider.collect(httpCheck({ url: `${base}${path}`, ...params }), ctx);

  const moved = await run('/moved', { expected_status: 301, follow_redirects: false });
  assert.equal(moved.result, 'PASS');
  assert.deepEqual(
    (moved.observations[0]?.payload as { redirects: string[] }).redirects,
    [`${base}/ok`],
  );
  assert.equal((await run('/moved', { expected_status: 200 })).result, 'PASS');

  const bom = await run('/bom', { json_pointer: '/paid', json_expected: true });
  assert.equal(bom.result, 'PASS');

  // "/dashboard" is the SPA shell: byte-identical to "/", so the nav label proves nothing.
  const shell = await run('/dashboard', { text_contains: 'Dashboard' });
  assert.equal(shell.result, 'FAIL');
  const names = (shell.observations[0]?.payload as { assertions: Array<{ name: string }> }).assertions.map((item) => item.name);
  assert.deepEqual(names, ['text_contains', 'spa_fallback']);
  // A page with its own content passes.
  const real = await run('/real-dashboard', { text_contains: 'Dashboard' });
  assert.equal(real.result, 'PASS');
  // Explicit presence-only pointer is allowed and verified.
  assert.equal((await run('/paid', { json_pointer: '/paid', json_exists_only: true })).result, 'PASS');
  assert.equal((await run('/paid', { json_pointer: '/missing', json_exists_only: true })).result, 'FAIL');
});
