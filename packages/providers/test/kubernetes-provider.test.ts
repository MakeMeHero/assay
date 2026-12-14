import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Check, ProviderContext, VerificationPack } from '@assay/core';
import { KubernetesProvider } from '../src/index.js';

const TOKEN_ENV = 'ASSAY_K8S_TEST_TOKEN';
process.env[TOKEN_ENV] = 'test-token';

function makePack(origin: string): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'k8s-test',
    revision: 1,
    task_id: 'k8s-test',
    task_goal: 'kubernetes provider',
    contract_id: 'k8s-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      kubernetes: {
        clusters: {
          mock: {
            api_server: origin,
            token_env: TOKEN_ENV,
            allow_insecure_http: true,
            namespaces: ['payments'],
          },
        },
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
    id: 'chk-k8s',
    criterion_id: 'c1',
    provider: 'kubernetes',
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
    run_id: 'run_k8s',
    task_id: 'k8s-test',
    pack,
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

interface ClusterOptions {
  allowWrite?: boolean;
  deploymentMissing?: boolean;
  readyReplicas?: number;
  imageDigest?: string;
  version?: string;
  configVersion?: string;
  migrationVersion?: string;
  migrationSucceeded?: number;
}

async function startCluster(
  t: TestContext,
  options: ClusterOptions = {},
): Promise<{ base: string; methods: string[]; server: Server }> {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    methods.push(`${request.method} ${url.pathname}`);
    if (request.method === 'POST' && url.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      let body = '';
      request.on('data', (chunk) => {
        body += String(chunk);
      });
      request.on('end', () => {
        const parsed = JSON.parse(body) as {
          spec?: { resourceAttributes?: { verb?: string } };
        };
        const verb = parsed.spec?.resourceAttributes?.verb ?? '';
        const allowed =
          verb === 'get' || verb === 'list' || verb === 'watch' ? true : options.allowWrite === true;
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: { allowed } }));
      });
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405);
      response.end();
      return;
    }
    if (url.pathname === '/apis/apps/v1/namespaces/payments/deployments/payments-api') {
      if (options.deploymentMissing) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"error":"not found"}');
        return;
      }
      const ready = options.readyReplicas ?? 3;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          metadata: { labels: { 'app.kubernetes.io/version': options.version ?? '1.4.2' } },
          spec: {
            replicas: 3,
            template: {
              metadata: { labels: { version: options.version ?? '1.4.2' } },
              spec: {
                containers: [
                  { image: `registry.example.com/payments@${options.imageDigest ?? 'sha256:aaaa'}` },
                ],
              },
            },
          },
          status: {
            readyReplicas: ready,
            updatedReplicas: ready,
            availableReplicas: ready,
            conditions: [
              { type: 'Available', status: 'True' },
              { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' },
            ],
          },
        }),
      );
      return;
    }
    if (url.pathname === '/api/v1/namespaces/payments/configmaps/payments-config') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ metadata: {}, data: { config_version: options.configVersion ?? 'cfg-7' } }));
      return;
    }
    if (url.pathname === '/apis/batch/v1/namespaces/payments/jobs/payments-migrate') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          metadata: { labels: { 'assay/migration-version': options.migrationVersion ?? 'mig-42' } },
          status: { succeeded: options.migrationSucceeded ?? 1 },
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods, server };
}

function params() {
  return {
    cluster: 'mock',
    namespace: 'payments',
    deployment: 'payments-api',
    configmap: 'payments-config',
    migration_job: 'payments-migrate',
    expected: {
      image_digest: 'sha256:aaaa',
      version: '1.4.2',
      replicas: 3,
      config_version: 'cfg-7',
      migration_version: 'mig-42',
    },
  };
}

test('kubernetes provider passes when workload, config and migration state agree', async (t) => {
  const cluster = await startCluster(t);
  const provider = new KubernetesProvider();
  const pack = makePack(cluster.base);
  const result = await provider.collect(check(params()), context(pack));
  assert.equal(result.result, 'PASS', result.reason);
  const payload = result.observations[0]?.payload as { rbac: Array<{ observed: string }>; write_requests_issued: number };
  assert.equal(payload.rbac.filter((item) => item.observed === 'denied').length, 3);
  assert.equal(payload.write_requests_issued, 0);
  assert.ok(!cluster.methods.some((method) => /^(PATCH|PUT|DELETE)/.test(method)));
});

test('kubernetes provider fails when RBAC allows writes', async (t) => {
  const cluster = await startCluster(t, { allowWrite: true });
  const provider = new KubernetesProvider();
  const pack = makePack(cluster.base);
  const result = await provider.collect(check(params()), context(pack));
  assert.equal(result.result, 'FAIL', result.reason);
  assert.match(result.reason, /RBAC_WRITE_ALLOWED/);
});

test('kubernetes provider fails on version/config/migration inconsistency', async (t) => {
  const cluster = await startCluster(t, {
    readyReplicas: 2,
    imageDigest: 'sha256:bbbb',
    version: '1.4.1',
    configVersion: 'cfg-6',
    migrationVersion: 'mig-41',
    migrationSucceeded: 0,
  });
  const provider = new KubernetesProvider();
  const pack = makePack(cluster.base);
  const result = await provider.collect(check(params()), context(pack));
  assert.equal(result.result, 'FAIL', result.reason);
  assert.match(result.reason, /REPLICA_MISMATCH/);
  assert.match(result.reason, /IMAGE_DIGEST_MISMATCH/);
  assert.match(result.reason, /CONFIG_VERSION_MISMATCH/);
  assert.match(result.reason, /MIGRATION_VERSION_MISMATCH/);
  assert.match(result.reason, /MIGRATION_NOT_COMPLETED/);
});

test('kubernetes provider fails when a required resource is absent', async (t) => {
  const cluster = await startCluster(t, { deploymentMissing: true });
  const provider = new KubernetesProvider();
  const pack = makePack(cluster.base);
  const result = await provider.collect(check(params()), context(pack));
  assert.equal(result.result, 'FAIL', result.reason);
  assert.match(result.reason, /RESOURCE_NOT_FOUND/);
});

test('kubernetes provider degrades to UNKNOWN when the token is missing', async (t) => {
  const cluster = await startCluster(t);
  const provider = new KubernetesProvider();
  const pack = makePack(cluster.base);
  const original = process.env[TOKEN_ENV];
  process.env[TOKEN_ENV] = '';
  try {
    const result = await provider.collect(check(params()), context(pack));
    assert.equal(result.result, 'UNKNOWN', result.reason);
    assert.match(result.reason, /KUBERNETES_UNAVAILABLE/);
  } finally {
    process.env[TOKEN_ENV] = original;
  }
});