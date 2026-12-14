import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  Check,
  CheckOutput,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from '@assay/core';
import {
  PROVIDER_SDK_VERSION,
  certifyProvider,
  manifestFromCapabilities,
  providerUsageDecision,
  runProviderConformance,
  verifyProviderCertification,
  type AcceptanceCase,
  type AcceptanceSampleSet,
  type ProviderManifest,
  type SdkCheck,
  type SdkProvider,
} from '../src/index.js';

const CANARY = 'CANARY-P7-SDK-DO-NOT-LEAK';

const capabilities: ProviderCapabilities = {
  observable_state: ['key/value JSON state'],
  operations: ['kv.value'],
  required_permissions: ['read access under allowed_roots'],
  read_only: true,
  network_access: false,
  side_effects: ['NONE'],
  timeout_and_retry: 'bounded by check timeout; no retry',
  evidence_provenance: ['LOCAL_OBSERVED'],
  supported_platforms: ['win32', 'linux', 'darwin'],
  limits: ['single JSON document; no network'],
};

function observation(check: Check, ctx: ProviderContext, payload: Record<string, unknown>): CheckOutput['observations'][number] {
  return {
    provider_version: '1.0.0',
    observer: 'sdk-test-provider',
    subject: String(check.params.path),
    observed_at: ctx.now(),
    collection_method: 'kv_value',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  };
}

class KvProvider implements SdkProvider {
  readonly name = 'x-test-kv';
  readonly version = '1.0.0';
  capabilities(): ProviderCapabilities {
    return capabilities;
  }
  validate(check: Check): void {
    if (check.params.mode !== undefined && check.params.mode !== 'kv.value') {
      throw new Error('unsupported mode');
    }
    if (typeof check.params.path !== 'string' || check.params.path.length === 0) {
      throw new Error('params.path is required');
    }
    if (typeof check.params.key !== 'string' || check.params.key.length === 0) {
      throw new Error('params.key is required');
    }
  }
  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const file = path.join(ctx.workspace, String(check.params.path));
    let document: Record<string, unknown>;
    try {
      document = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: 'state file is missing or unreadable',
        observations: [],
      };
    }
    const key = String(check.params.key);
    const value = document[key];
    const expected = check.params.expected;
    const matches = value === expected;
    return {
      result: matches ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: matches ? 'value matches' : 'value differs',
      observations: [observation(check, ctx, { key, value: matches ? expected : value, expected })],
    };
  }
  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'local JSON reader' };
  }
}

function check(overrides: Partial<SdkCheck> = {}): SdkCheck {
  return {
    id: 'check-kv',
    criterion_id: 'c-main',
    provider: 'x-test-kv',
    params: { mode: 'kv.value', path: 'state.json', key: 'flag', expected: 'ready' },
    expected_result: 'PASS',
    timeout_seconds: 5,
    side_effect: 'NONE',
    required: true,
    ...overrides,
  };
}

function files(flag: string): AcceptanceCase['workspace_files'] {
  return [{ path: 'state.json', content: JSON.stringify({ flag, secret: CANARY }) }];
}

function samples(): AcceptanceSampleSet {
  const cases: AcceptanceCase[] = [];
  for (let index = 1; index <= 5; index += 1) {
    cases.push({
      id: `good-${index}`,
      kind: 'known_good',
      workspace_files: files('ready'),
      check: check({ id: `check-good-${index}` }),
      expected_result: 'PASS',
      expected_execution_status: 'COMPLETED',
    });
  }
  for (let index = 1; index <= 5; index += 1) {
    cases.push({
      id: `bad-${index}`,
      kind: 'known_bad',
      workspace_files: files('draft'),
      check: check({ id: `check-bad-${index}` }),
      expected_result: 'FAIL',
      expected_execution_status: 'COMPLETED',
    });
  }
  for (let index = 1; index <= 3; index += 1) {
    cases.push({
      id: `exception-${index}`,
      kind: 'exception',
      workspace_files: [],
      check: check({ id: `check-exception-${index}` }),
      expected_result: 'UNKNOWN',
      expected_execution_status: 'PROVIDER_ERROR',
    });
  }
  return {
    sample_set_version: 'sdk-test-v1',
    provider: 'x-test-kv',
    cases,
    invalid_checks: [
      { id: 'missing-path', check: check({ id: 'invalid-1', params: { key: 'flag', expected: 'ready' } }) },
      { id: 'missing-key', check: check({ id: 'invalid-2', params: { path: 'state.json' } }) },
    ],
    canary_secrets: [CANARY],
    origins: { real: 0, synthetic: 13, injected: 0 },
  };
}

function manifest(): ProviderManifest {
  return {
    sdk_version: PROVIDER_SDK_VERSION,
    name: 'x-test-kv',
    version: '1.0.0',
    vendor: 'Assay SDK test fixture',
    description: 'Read-only key/value provider used by the SDK conformance tests',
    read_only: true,
    network_access: false,
    side_effects: ['NONE'],
    required_permissions: ['read access under allowed_roots'],
    supported_platforms: ['win32', 'linux', 'darwin'],
    check_types: ['kv.value'],
    limitations: ['single JSON document; no network'],
  };
}

test('conformance suite passes for an independent provider', async () => {
  const provider = new KvProvider();
  const report = await runProviderConformance({ manifest: manifest(), provider, samples: samples() });
  assert.equal(report.ok, true, report.checks.filter((item) => !item.ok).map((item) => item.detail).join('; '));
  assert.equal(report.sample_set_version, 'sdk-test-v1');
  assert.ok(report.total >= 12);
  assert.equal(report.passed, report.total);
});

test('conformance suite reports structural failures without samples', async () => {
  const provider = new KvProvider();
  const derived = manifestFromCapabilities({
    name: provider.name,
    version: provider.version,
    vendor: 'fixture',
    capabilities: capabilities,
  });
  const report = await runProviderConformance({ manifest: derived, provider });
  assert.equal(report.ok, true);
  assert.equal(report.sample_set_version, null);
});

test('certification rejects a provider that passes known_bad cases', async () => {
  const provider = new KvProvider();
  const falseAcceptor: SdkProvider = {
    name: provider.name,
    version: provider.version,
    capabilities: () => provider.capabilities(),
    validate: (candidate: Check) => provider.validate(candidate),
    health: () => provider.health(),
    collect: async (candidate: Check, ctx: ProviderContext) => ({
      result: 'PASS',
      execution_status: 'COMPLETED',
      reason: 'always passes',
      observations: [observation(candidate, ctx, { key: 'flag', value: 'ready', expected: 'ready' })],
    }),
  };
  const certification = await certifyProvider({
    manifest: manifest(),
    provider: falseAcceptor,
    samples: samples(),
    attestation: { external_party: false, asserted_by: 'sdk test' },
    now: '2026-12-14T00:00:00.000Z',
  });
  assert.equal(certification.status, 'rejected');
  assert.equal(certification.recommended_use, 'audit_only');
  assert.ok(certification.metrics.false_accepts > 0);
  assert.ok(certification.failures.some((failure) => failure.startsWith('samples.no_false_accepts')));
});

test('certification produces stable digests and enforces provider usage', async () => {
  const provider = new KvProvider();
  const input = {
    manifest: manifest(),
    provider,
    samples: samples(),
    attestation: { external_party: false, asserted_by: 'sdk test' },
    now: '2026-12-14T00:00:00.000Z',
  };
  const first = await certifyProvider(input);
  const second = await certifyProvider(input);
  assert.equal(first.status, 'certified');
  assert.equal(first.digest, second.digest);
  assert.equal(first.certification_id, second.certification_id);
  assert.equal(first.metrics.false_accepts, 0);
  assert.equal(first.metrics.false_reject_ratio, 0);

  assert.deepEqual(providerUsageDecision(null, 'audit').mode, 'audit');
  assert.equal(providerUsageDecision(null, 'enforce').allowed, false);
  assert.equal(providerUsageDecision(first, 'enforce').allowed, true);

  const rejected = { ...first, status: 'rejected' as const, recommended_use: 'audit_only' as const };
  assert.equal(providerUsageDecision(rejected, 'enforce').allowed, false);

  const verified = verifyProviderCertification(first, { samples: samples(), requireCertified: true });
  assert.equal(verified.ok, true, verified.failures.join('; '));
  assert.equal(verified.digest_matches, true);
  assert.equal(verified.sample_set_digest_matches, true);

  const tampered = structuredClone(first);
  tampered.metrics.false_accepts = 1;
  const tamperedResult = verifyProviderCertification(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.ok(tamperedResult.failures.some((failure) => failure.includes('false_accepts')));

  const digestTampered = structuredClone(first);
  digestTampered.provider.vendor = 'changed vendor';
  const digestResult = verifyProviderCertification(digestTampered);
  assert.equal(digestResult.ok, false);
  assert.ok(digestResult.failures.some((failure) => failure.includes('digest')));
});