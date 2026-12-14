import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePackDocument, SchemaValidationError } from '../src/index.js';

function basePack(): Record<string, unknown> {
  return {
    spec_version: '0.2.0',
    pack_id: 'p6-schema',
    revision: 1,
    task_id: 'p6-schema',
    task_goal: 'P6 provider schema',
    contract_id: 'p6-schema-contract',
    goal_revision: 1,
    scope: { include: ['src/**'], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [
      {
        id: 'c1',
        description: 'P6 providers',
        required: true,
        check_ids: ['browser-check', 'database-check', 'api-check', 'k8s-check'],
      },
    ],
    invariants: [],
    checks: [
      {
        id: 'browser-check',
        criterion_id: 'c1',
        provider: 'browser',
        params: {
          url: 'https://app.example/orders',
          assertions: [{ selector: '#status', visible: true }],
          cross_check: {
            url: 'https://api.example/orders/1',
            object_id: 'ORD-1',
            state_path: '/state',
            expected_state: 'saved',
          },
        },
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'database-check',
        criterion_id: 'c1',
        provider: 'database',
        params: { profile: 'orders', queries: [{ id: 'q', sql: 'SELECT 1 AS one' }] },
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'api-check',
        criterion_id: 'c1',
        provider: 'enterprise-api',
        params: {
          url: 'https://api.example/approvals/1',
          object_id: 'APR-1',
          object_id_pointer: '/object_id',
          state_pointer: '/status',
          expected_state: 'effective',
          authoritative: {
            url: 'https://api.example/approvals/1/effective',
            state_pointer: '/effective',
            expected_state: true,
          },
        },
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'k8s-check',
        criterion_id: 'c1',
        provider: 'kubernetes',
        params: {
          cluster: 'prod-readonly',
          namespace: 'payments',
          deployment: 'payments-api',
          expected: {
            image_digest: 'sha256:aaaa',
            version: '1.0.0',
            replicas: 3,
            config_version: 'cfg-1',
            migration_version: 'mig-1',
          },
        },
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'NONE',
        required: true,
      },
    ],
    providers: {
      browser: {
        allowed_origins: ['https://app.example'],
        backend_origins: ['https://api.example'],
      },
      database: {
        profiles: {
          orders: {
            engine: 'sqlite',
            path: 'orders.db',
            read_only: true,
            statement_timeout_ms: 3000,
            max_rows: 100,
            redact_columns: [],
          },
        },
      },
      'enterprise-api': {
        allowed_origins: ['https://api.example'],
        auth_token_env: 'ASSAY_ENTERPRISE_TOKEN',
      },
      kubernetes: {
        clusters: {
          'prod-readonly': {
            api_server: 'https://k8s.example',
            token_env: 'ASSAY_K8S_TOKEN',
            namespaces: ['payments'],
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };
}

function expectIssue(pack: Record<string, unknown>, pathFragment: string): void {
  try {
    validatePackDocument(pack);
    assert.fail(`expected schema validation failure containing ${pathFragment}`);
  } catch (error) {
    assert.ok(error instanceof SchemaValidationError, String(error));
    assert.ok(
      error.issues.some((issue) => issue.path.includes(pathFragment)),
      JSON.stringify(error.issues),
    );
  }
}

test('P6 provider pack with all four read-only providers validates', () => {
  const pack = validatePackDocument(basePack());
  assert.equal(pack.checks.length, 4);
  assert.equal(pack.providers.browser?.allowed_origins[0], 'https://app.example');
});

test('database profiles cannot disable read_only', () => {
  const pack = basePack();
  const providers = pack.providers as Record<string, { profiles: Record<string, { read_only: boolean }> }>;
  providers.database.profiles.orders.read_only = false;
  expectIssue(pack, '/providers/database');
});

test('browser checks must use an allowlisted origin and explicit reuse profile', () => {
  const originPack = basePack();
  const originCheck = (originPack.checks as Array<{ id: string; params: Record<string, unknown> }>).find(
    (check) => check.id === 'browser-check',
  );
  originCheck!.params.url = 'https://evil.example/orders';
  expectIssue(originPack, '/checks/0/params/url');

  const reusePack = basePack();
  const reuseCheck = (reusePack.checks as Array<{ id: string; params: Record<string, unknown> }>).find(
    (check) => check.id === 'browser-check',
  );
  reuseCheck!.params.session = { mode: 'reuse' };
  expectIssue(reusePack, '/checks/0/params/session/profile');
});

test('enterprise API authority must share the allowlist', () => {
  const pack = basePack();
  const check = (pack.checks as Array<{ id: string; params: Record<string, { url: string }> }>).find(
    (item) => item.id === 'api-check',
  );
  check!.params.authoritative.url = 'https://other.example/approvals/1/effective';
  expectIssue(pack, '/checks/2/params/authoritative/url');
});

test('kubernetes checks must reference a configured cluster and namespace', () => {
  const clusterPack = basePack();
  const clusterCheck = (clusterPack.checks as Array<{ id: string; params: Record<string, unknown> }>).find(
    (item) => item.id === 'k8s-check',
  );
  clusterCheck!.params.cluster = 'missing';
  expectIssue(clusterPack, '/checks/3/params/cluster');

  const namespacePack = basePack();
  const namespaceCheck = (namespacePack.checks as Array<{ id: string; params: Record<string, unknown> }>).find(
    (item) => item.id === 'k8s-check',
  );
  namespaceCheck!.params.namespace = 'other';
  expectIssue(namespacePack, '/checks/3/params/namespace');
});