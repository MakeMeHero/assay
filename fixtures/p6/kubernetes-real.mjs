#!/usr/bin/env node
/**
 * P6 real Kubernetes verification against an actual k3s API server.
 *
 * The script sits behind a loopback logging proxy so every request the
 * provider makes is independently observed. The proxy only forwards GET
 * requests and SelfSubjectAccessReview POSTs; any resource write is blocked
 * and counted. The provider talks to the proxy; the proxy talks to k3s with
 * the k3s CA and the ServiceAccount token.
 *
 * Prerequisites (documented in fixtures/p6/README.md):
 *   - k3s v1.31.5 with namespace assay-demo, deployment, configmap, job and
 *     read-only/writer ServiceAccounts already applied
 *   - .assay/k8s/ca.crt, .assay/k8s/ro.token, .assay/k8s/rw.token
 *     (or ASSAY_K8S_CA_FILE / ASSAY_K8S_RO_TOKEN_FILE / ASSAY_K8S_RW_TOKEN_FILE)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const platform = process.platform;
const outIndex = process.argv.indexOf('--out');
const outFile =
  outIndex >= 0
    ? path.resolve(process.argv[outIndex + 1])
    : path.join(here, `kubernetes-real-${platform}.json`);

const k8sDir = path.join(repo, '.assay/k8s');
const caFile = process.env.ASSAY_K8S_CA_FILE ?? path.join(k8sDir, 'ca.crt');
const roTokenFile = process.env.ASSAY_K8S_RO_TOKEN_FILE ?? path.join(k8sDir, 'ro.token');
const rwTokenFile = process.env.ASSAY_K8S_RW_TOKEN_FILE ?? path.join(k8sDir, 'rw.token');
const upstreamHost = process.env.ASSAY_K8S_HOST ?? '127.0.0.1';
const upstreamPort = Number(process.env.ASSAY_K8S_PORT ?? '6443');
const skipHostnameCheck = process.env.ASSAY_K8S_SKIP_HOSTNAME_CHECK === '1';

for (const file of [caFile, roTokenFile, rwTokenFile]) {
  if (!existsSync(file)) {
    console.error(`missing ${file}; see fixtures/p6/README.md for the k3s setup steps`);
    process.exit(2);
  }
}

const ca = readFileSync(caFile);
const roToken = readFileSync(roTokenFile, 'utf8').trim();
const rwToken = readFileSync(rwTokenFile, 'utf8').trim();

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function execKubectl(args) {
  const result = spawnSync('docker', ['exec', 'assay-k3s', 'kubectl', ...args], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (result.status !== 0) {
    throw new Error(`kubectl ${args.join(' ')} failed: ${(result.stderr ?? '').slice(0, 500)}`);
  }
  return result.stdout;
}

function execK3sVersion() {
  const result = spawnSync('docker', ['exec', 'assay-k3s', 'k3s', '--version'], {
    encoding: 'utf8',
    timeout: 60000,
  });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

const observedRequests = [];
const proxy = createServer((incoming, outgoing) => {
  const pathName = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
  const method = incoming.method ?? 'GET';
  const isSelfSubjectAccessReview =
    method === 'POST' && pathName === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews';
  const allowed = method === 'GET' || isSelfSubjectAccessReview;
  observedRequests.push({ method, path: pathName, allowed, is_self_subject_access_review: isSelfSubjectAccessReview });
  if (!allowed) {
    outgoing.writeHead(405, { 'content-type': 'application/json' });
    outgoing.end('{"error":"write method blocked by verification proxy"}');
    return;
  }
  const chunks = [];
  incoming.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  incoming.on('end', () => {
    const upstream = httpsRequest(
      {
        host: upstreamHost,
        port: upstreamPort,
        path: incoming.url,
        method,
        ca,
        ...(skipHostnameCheck ? { checkServerIdentity: () => undefined } : {}),
        headers: {
          authorization: incoming.headers.authorization ?? '',
          accept: 'application/json',
          'content-type': incoming.headers['content-type'] ?? 'application/json',
        },
      },
      (upstreamResponse) => {
        outgoing.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(outgoing);
      },
    );
    upstream.on('error', (error) => {
      outgoing.writeHead(502, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ error: error.message.slice(0, 200) }));
    });
    upstream.end(Buffer.concat(chunks));
  });
});

await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const providers = await load('packages/providers/dist/index.js');
const { KubernetesProvider } = providers;

function makePack() {
  return {
    spec_version: '0.2.0',
    pack_id: 'p6-kubernetes-real',
    revision: 1,
    task_id: 'p6-kubernetes-real',
    task_goal: 'real Kubernetes read-only verification',
    contract_id: 'p6-kubernetes-real-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      kubernetes: {
        clusters: {
          'k3s-real': {
            api_server: proxyOrigin,
            token_env: 'ASSAY_P6_K8S_TOKEN',
            allow_insecure_http: true,
            namespaces: ['assay-demo'],
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'p6-kubernetes-real',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function makeContext() {
  return {
    workspace: repo,
    allowed_roots: [repo],
    pack_dir: here,
    run_id: 'p6-kubernetes-real',
    task_id: 'p6-kubernetes-real',
    pack: makePack(),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

function makeCheck(expected = {}) {
  return {
    id: 'kubernetes-real',
    criterion_id: 'c1',
    provider: 'kubernetes',
    params: {
      cluster: 'k3s-real',
      namespace: 'assay-demo',
      deployment: 'assay-demo',
      configmap: 'assay-demo-config',
      migration_job: 'assay-demo-migrate',
      expected: {
        image_digest: 'sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8',
        version: 'v42',
        replicas: 1,
        config_version: 'cfg-42',
        migration_version: 'mig-7',
        ...expected,
      },
    },
    expected_result: 'PASS',
    timeout_seconds: 30,
    side_effect: 'NONE',
    required: true,
  };
}

const provider = new KubernetesProvider();
const context = makeContext();

process.env.ASSAY_P6_K8S_TOKEN = roToken;
const positiveCheck = makeCheck();
provider.validate(positiveCheck, context);
const positive = await provider.collect(positiveCheck, context);
assert.equal(positive.result, 'PASS', positive.reason);
const positivePayload = positive.observations[0].payload;
assert.equal(positivePayload.write_requests_issued, 0);
assert.equal(positivePayload.observed.deployment.ready_replicas, 1);
assert.equal(positivePayload.observed.deployment.image_digest, positiveCheck.params.expected.image_digest);
assert.equal(positivePayload.observed.deployment.version, 'v42');
assert.equal(positivePayload.observed.configmap.config_version, 'cfg-42');
assert.equal(positivePayload.observed.migration_job.migration_version, 'mig-7');
assert.equal(positivePayload.observed.migration_job.succeeded, 1);
const writeProbes = positivePayload.rbac.filter((probe) => probe.expect === 'denied');
assert.ok(writeProbes.length >= 3);
assert.ok(writeProbes.every((probe) => probe.observed === 'denied'));
const readProbes = positivePayload.rbac.filter((probe) => probe.expect === 'allowed');
assert.ok(readProbes.length >= 3);
assert.ok(readProbes.every((probe) => probe.observed === 'allowed'));

process.env.ASSAY_P6_K8S_TOKEN = rwToken;
const writerCheck = makeCheck();
const writer = await provider.collect(writerCheck, context);
assert.equal(writer.result, 'FAIL');
assert.match(writer.reason, /RBAC_WRITE_ALLOWED/);

process.env.ASSAY_P6_K8S_TOKEN = roToken;
const wrongVersion = await provider.collect(makeCheck({ version: 'v0' }), context);
assert.equal(wrongVersion.result, 'FAIL');
assert.match(wrongVersion.reason, /VERSION_MISMATCH/);

const requestAudit = {
  total: observedRequests.length,
  get: observedRequests.filter((item) => item.method === 'GET').length,
  self_subject_access_review: observedRequests.filter((item) => item.is_self_subject_access_review).length,
  resource_write_requests: observedRequests.filter((item) => !item.allowed).length,
  methods: [...new Set(observedRequests.map((item) => item.method))].sort(),
  paths: [...new Set(observedRequests.map((item) => item.path))].sort(),
};
assert.equal(requestAudit.resource_write_requests, 0);
assert.deepEqual(requestAudit.methods, ['GET', 'POST']);
assert.ok(requestAudit.self_subject_access_review > 0);

let nodeVersion = process.env.ASSAY_K8S_NODE_VERSION ?? null;
let nodeReady = nodeVersion !== null;
let nodeJson = null;
if (!nodeVersion) {
  nodeJson = JSON.parse(execKubectl(['get', 'nodes', '-o', 'json']));
  const node = nodeJson.items?.[0];
  nodeVersion = node?.status?.nodeInfo?.kubeletVersion ?? null;
  nodeReady = (node?.status?.conditions ?? []).find((condition) => condition.type === 'Ready')?.status === 'True';
}
assert.equal(nodeReady, true);
const k3sVersion = process.env.ASSAY_K8S_K3S_VERSION ?? execK3sVersion();

const report = {
  schema: 'assay.p6.kubernetes-real.v1',
  generated_at: new Date().toISOString(),
  platform: `${platform}-${process.arch}`,
  cluster: {
    distribution: 'k3s',
    version: k3sVersion,
    node_kubelet_version: nodeVersion,
    node_ready: nodeReady,
    api_server: `https://${upstreamHost}:${upstreamPort}`,
    verification_proxy: proxyOrigin,
    tls_chain_verified_with_cluster_ca: true,
    tls_hostname_verified: !skipHostnameCheck,
    tls_note: skipHostnameCheck
      ? 'the k3s CA chain is verified; hostname verification is skipped because the container reaches the host-mapped IP'
      : null,
  },
  workload: {
    namespace: 'assay-demo',
    deployment: 'assay-demo',
    configmap: 'assay-demo-config',
    migration_job: 'assay-demo-migrate',
    service_accounts: { read_only: 'assay-readonly', negative_control: 'assay-writer' },
  },
  checks: {
    positive: {
      result: positive.result,
      reason: positive.reason,
      rbac: positivePayload.rbac,
      observed: positivePayload.observed,
      expected: positivePayload.expected,
    },
    writer_negative_control: {
      result: writer.result,
      reason: writer.reason,
    },
    wrong_version_negative_control: {
      result: wrongVersion.result,
      reason: wrongVersion.reason,
    },
  },
  request_audit: requestAudit,
  evidence_hashes: {
    cluster_node_sha256: nodeJson ? sha256(JSON.stringify(nodeJson)) : sha256('node-version:' + String(nodeVersion)),
  },
  credentials_persisted: false,
  production_access: false,
};

const serialized = JSON.stringify(report);
for (const forbidden of [roToken, rwToken, readFileSync(caFile, 'utf8').trim()]) {
  assert.equal(serialized.includes(forbidden), false, 'evidence must not contain tokens or CA material');
}
writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
proxy.close();
console.log(`kubernetes-real: PASS -> ${outFile}`);
console.log(
  `node=${nodeVersion} rbac_read=${readProbes.length}/${readProbes.length} write_denied=${writeProbes.length}/${writeProbes.length} resource_writes=${requestAudit.resource_write_requests}`,
);