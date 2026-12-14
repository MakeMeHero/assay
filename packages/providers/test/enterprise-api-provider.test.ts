import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { EnterpriseApiProvider } from '../src/index.js';

function makePack(origin: string): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'enterprise-api-test',
    revision: 1,
    task_id: 'enterprise-api-test',
    task_goal: 'enterprise api provider',
    contract_id: 'enterprise-api-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      'enterprise-api': {
        allowed_origins: [origin],
        allow_private: true,
        allow_insecure_http: true,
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
    id: 'chk-api',
    criterion_id: 'c1',
    provider: 'enterprise-api',
    params,
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function context(pack: VerificationPack): ProviderContext {
  return {
    workspace: process.cwd(),
    allowed_roots: [process.cwd()],
    pack_dir: process.cwd(),
    run_id: 'run_api',
    task_id: 'enterprise-api-test',
    pack,
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

async function startApi(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const pathName = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const routes: Record<string, unknown> = {
      '/approvals/APR-1': {
        object_id: 'APR-1',
        status: 'effective',
        submitted_at: '2026-01-01T00:00:00Z',
        effective_at: '2026-01-02T00:00:00Z',
        version: 7,
      },
      '/approvals/APR-1/effective': { object_id: 'APR-1', effective: true, version: 7 },
      '/approvals/APR-2': {
        object_id: 'APR-2',
        status: 'submitted',
        submitted_at: '2026-01-01T00:00:00Z',
        version: 3,
      },
      '/approvals/APR-2/effective': { object_id: 'APR-2', effective: false, version: 3 },
      '/approvals/APR-3': {
        object_id: 'APR-3',
        status: 'effective',
        submitted_at: '2026-01-01T00:00:00Z',
        effective_at: '2026-01-02T00:00:00Z',
        version: 4,
      },
      '/approvals/APR-3/effective': { object_id: 'APR-3', effective: false, version: 4 },
      '/approvals/APR-4': {
        object_id: 'OTHER',
        status: 'effective',
        submitted_at: '2026-01-01T00:00:00Z',
        effective_at: '2026-01-02T00:00:00Z',
        version: 1,
      },
      '/approvals/APR-4/effective': { object_id: 'OTHER', effective: true, version: 1 },
      '/approvals/APR-5': {
        object_id: 'APR-5',
        status: 'effective',
        submitted_at: '2026-01-02T00:00:00Z',
        effective_at: '2026-01-01T00:00:00Z',
        version: 2,
      },
      '/approvals/APR-5/effective': { object_id: 'APR-5', effective: true, version: 2 },
      '/approvals/APR-6': {
        object_id: 'APR-6',
        status: 'submitted',
        submitted_at: '2026-01-01T00:00:00Z',
        effective_at: '2026-01-02T00:00:00Z',
        version: 1,
      },
      '/approvals/APR-6/effective': { object_id: 'APR-6', effective: false, version: 1 },
    };
    if (pathName === '/approvals/broken' || pathName === '/approvals/broken/effective') {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{"error":"boom"}');
      return;
    }
    const body = routes[pathName];
    if (!body) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not found"}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function params(base: string, id: string, expectedState = 'effective') {
  return {
    url: `${base}/approvals/${id}`,
    object_id: id,
    object_id_pointer: '/object_id',
    state_pointer: '/status',
    expected_state: expectedState,
    version_pointer: '/version',
    temporal: {
      submitted_pointer: '/submitted_at',
      effective_pointer: '/effective_at',
      require_effective_after_submitted: true,
    },
    authoritative: {
      url: `${base}/approvals/${id}/effective`,
      state_pointer: '/effective',
      expected_state: expectedState === 'effective',
      version_pointer: '/version',
    },
  };
}

test('enterprise API provider accepts an effective object whose authority agrees', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack(base);
  const result = await provider.collect(check(params(base, 'APR-1')), context(pack));
  assert.equal(result.result, 'PASS', result.reason);
  const payload = result.observations[0]?.payload as { primary: { state: string }; authoritative: { state: boolean } };
  assert.equal(payload.primary.state, 'effective');
  assert.equal(payload.authoritative.state, true);
});

test('enterprise API provider distinguishes submitted from effective', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack(base);
  const submitted = await provider.collect(check(params(base, 'APR-2', 'submitted')), context(pack));
  assert.equal(submitted.result, 'PASS', submitted.reason);
  const effective = await provider.collect(check(params(base, 'APR-2', 'effective')), context(pack));
  assert.equal(effective.result, 'FAIL', effective.reason);
  assert.match(effective.reason, /STATE_MISMATCH/);
});

test('enterprise API provider fails when the authoritative source contradicts', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack(base);
  const result = await provider.collect(check(params(base, 'APR-3')), context(pack));
  assert.equal(result.result, 'FAIL', result.reason);
  assert.match(result.reason, /AUTHORITY_CONTRADICTS/);
});

test('enterprise API provider fails on object identity mismatch and temporal inversion', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack(base);
  const identity = await provider.collect(check(params(base, 'APR-4')), context(pack));
  assert.equal(identity.result, 'FAIL', identity.reason);
  assert.match(identity.reason, /OBJECT_ID_MISMATCH/);
  const temporal = await provider.collect(check(params(base, 'APR-5')), context(pack));
  assert.equal(temporal.result, 'FAIL', temporal.reason);
  assert.match(temporal.reason, /TEMPORAL_INVALID/);
  const contradiction = await provider.collect(check(params(base, 'APR-6', 'submitted')), context(pack));
  assert.equal(contradiction.result, 'FAIL', contradiction.reason);
  assert.match(contradiction.reason, /TEMPORAL_CONTRADICTION/);
});

test('enterprise API provider degrades to UNKNOWN when the authority is unavailable', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack(base);
  const result = await provider.collect(
    check({
      url: `${base}/approvals/broken`,
      object_id: 'broken',
      object_id_pointer: '/object_id',
      state_pointer: '/status',
      expected_state: 'effective',
      authoritative: {
        url: `${base}/approvals/broken/effective`,
        state_pointer: '/effective',
        expected_state: true,
      },
    }),
    context(pack),
  );
  assert.equal(result.result, 'UNKNOWN', result.reason);
  assert.match(result.reason, /PRIMARY_UNAVAILABLE/);
});

test('enterprise API provider rejects origins outside the allowlist', async (t) => {
  const base = await startApi(t);
  const provider = new EnterpriseApiProvider();
  const pack = makePack('http://127.0.0.1:1');
  await assert.rejects(async () => {
    provider.validate(check(params(base, 'APR-1')), { pack });
    return provider.collect(check(params(base, 'APR-1')), context(pack));
  });
});