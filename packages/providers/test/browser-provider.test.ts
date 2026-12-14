import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { BrowserProvider, MockBrowserDriver, type MockBrowserState } from '../src/index.js';

function makePack(origin: string): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'browser-test',
    revision: 1,
    task_id: 'browser-test',
    task_goal: 'browser provider',
    contract_id: 'browser-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      browser: {
        allowed_origins: [origin],
        backend_origins: [origin],
        allow_private: true,
        allow_insecure_http: true,
        max_screenshot_bytes: 65536,
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function check(params: Record<string, unknown>): Check {
  return {
    id: 'chk-browser',
    criterion_id: 'c1',
    provider: 'browser',
    params,
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function context(pack: VerificationPack, signal?: AbortSignal): ProviderContext {
  return {
    workspace: process.cwd(),
    allowed_roots: [process.cwd()],
    pack_dir: process.cwd(),
    run_id: 'run_browser',
    task_id: 'browser-test',
    pack,
    signal: signal ?? new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

async function startBackend(t: TestContext): Promise<{ base: string; server: Server }> {
  const records = new Map<string, unknown>([
    ['/records/ORD-1', { object_id: 'ORD-1', state: 'saved' }],
    ['/records/ORD-2', { object_id: 'ORD-2', state: 'draft' }],
  ]);
  const server = createServer((request, response) => {
    const pathName = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const record = records.get(pathName);
    if (!record) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not found"}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(record));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, server };
}

function state(pageUrl: string, options: Partial<MockBrowserState> = {}): MockBrowserState {
  return {
    url: pageUrl,
    title: 'Order page',
    elements: {
      '#status': { text: 'Saved successfully', visible: true },
    },
    network: [
      { method: 'POST', url: `${pageUrl}/api/orders`, status: 200, resource_type: 'Fetch', encoded_bytes: 120 },
    ],
    screenshot_content: 'Order page\nSaved successfully\ncard=4111111111111111',
    ...options,
  };
}

test('browser provider passes assertions and page/backend cross-validation', async (t) => {
  const backend = await startBackend(t);
  const pageUrl = 'http://app.test/orders/new';
  const driver = new MockBrowserDriver({
    states: [
      state(pageUrl, {
        elements: {
          '#status': { text: 'Saved successfully', visible: true },
          '#order-id': { text: 'ORD-1', visible: true },
          '#card': { text: 'card=4111111111111111', visible: true },
        },
      }),
    ],
  });
  const provider = new BrowserProvider(driver);
  const pack = makePack(backend.base);
  const result = await provider.collect(
    check({
      url: pageUrl,
      assertions: [
        { selector: '#status', visible: true, text_contains: 'Saved' },
        { selector: '#order-id', text_equals: 'ORD-1' },
      ],
      screenshot: { required: true, mask_selectors: ['#card'] },
      network: { expect: [{ url_contains: '/api/orders', method: 'POST', status: 200 }] },
      cross_check: {
        url: `${backend.base}/records/ORD-1`,
        object_id: 'ORD-1',
        object_id_pointer: '/object_id',
        state_path: '/state',
        expected_state: 'saved',
        page_success_selector: '#status',
      },
    }),
    context(pack),
  );
  assert.equal(result.result, 'PASS', result.reason);
  assert.equal(result.execution_status, 'COMPLETED');
  const payload = result.observations[0]?.payload as Record<string, unknown>;
  assert.ok(payload.stable_digest);
  assert.equal((payload.cross_check as Record<string, unknown>).state_matches, true);
});

test('browser provider fails when the page shows success but the backend has no record', async (t) => {
  const backend = await startBackend(t);
  const pageUrl = 'http://app.test/orders/missing';
  const driver = new MockBrowserDriver({
    states: [
      state(pageUrl, {
        elements: {
          '#status': { text: 'Saved successfully', visible: true },
          '#card': { text: 'card=4111111111111111', visible: true },
        },
      }),
    ],
  });
  const provider = new BrowserProvider(driver);
  const pack = makePack(backend.base);
  const result = await provider.collect(
    check({
      url: pageUrl,
      assertions: [{ selector: '#status', text_contains: 'Saved' }],
      screenshot: { required: true, mask_selectors: ['#card'] },
      cross_check: {
        url: `${backend.base}/records/ORD-404`,
        object_id: 'ORD-404',
        object_id_pointer: '/object_id',
        state_path: '/state',
        expected_state: 'saved',
        page_success_selector: '#status',
      },
    }),
    context(pack),
  );
  assert.equal(result.result, 'FAIL', result.reason);
  assert.match(result.reason, /PAGE_BACKEND_MISMATCH/);
});

test('browser screenshot masking removes sensitive values before evidence persistence', async (t) => {
  const backend = await startBackend(t);
  const pageUrl = 'http://app.test/orders/masked';
  const driver = new MockBrowserDriver({
    states: [
      state(pageUrl, {
        elements: {
          '#status': { text: 'Saved successfully', visible: true },
          '#card': { text: 'card=4111111111111111', visible: true },
        },
      }),
    ],
  });
  const provider = new BrowserProvider(driver);
  const pack = makePack(backend.base);
  const result = await provider.collect(
    check({
      url: pageUrl,
      assertions: [{ selector: '#status', text_contains: 'Saved' }],
      screenshot: { required: true, mask_selectors: ['#card'] },
    }),
    context(pack),
  );
  assert.equal(result.result, 'PASS', result.reason);
  const payload = result.observations[0]?.payload as Record<string, unknown>;
  const screenshot = payload.screenshot as { base64: string; masked_selectors: string[] };
  assert.deepEqual(screenshot.masked_selectors, ['#card']);
  const decoded = Buffer.from(screenshot.base64, 'base64').toString('utf8');
  assert.ok(!decoded.includes('4111111111111111'), 'masked screenshot must not contain the card number');
  assert.ok(decoded.includes('[MASKED]'));
});

test('browser session reuse must be declared and must exist', async (t) => {
  const backend = await startBackend(t);
  const pageUrl = 'http://app.test/orders/session';
  const driver = new MockBrowserDriver({
    states: [state(pageUrl)],
    sessions: { checkout: 'session-42' },
  });
  const provider = new BrowserProvider(driver);
  const pack = makePack(backend.base);
  const reused = await provider.collect(
    check({
      url: pageUrl,
      session: { mode: 'reuse', profile: 'checkout' },
      assertions: [{ selector: '#status', visible: true }],
    }),
    context(pack),
  );
  assert.equal(reused.result, 'PASS', reused.reason);
  const payload = reused.observations[0]?.payload as { session: { reused: boolean; profile: string } };
  assert.equal(payload.session.reused, true);
  assert.equal(payload.session.profile, 'checkout');

  const missing = await provider.collect(
    check({
      url: pageUrl,
      session: { mode: 'reuse', profile: 'missing' },
      assertions: [{ selector: '#status', visible: true }],
    }),
    context(pack),
  );
  assert.equal(missing.result, 'UNKNOWN', missing.reason);
  assert.match(missing.reason, /SESSION_NOT_FOUND/);
});

test('browser assertions are stable across ten repeated runs', async (t) => {
  const backend = await startBackend(t);
  const pageUrl = 'http://app.test/orders/stable';
  const driver = new MockBrowserDriver({ states: [state(pageUrl)] });
  const provider = new BrowserProvider(driver);
  const pack = makePack(backend.base);
  const digests = new Set<string>();
  for (let index = 0; index < 10; index += 1) {
    const result = await provider.collect(
      check({
        url: pageUrl,
        assertions: [{ selector: '#status', text_equals: 'Saved successfully' }],
      }),
      context(pack),
    );
    assert.equal(result.result, 'PASS', result.reason);
    const payload = result.observations[0]?.payload as { stable_digest: string };
    digests.add(payload.stable_digest);
  }
  assert.equal(digests.size, 1, 'stable digest must not drift across repeated runs');
});