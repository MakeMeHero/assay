import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, computeContractDigest, computePackDigest, sha256 } from '../src/index.js';
import type { TaskContract, VerificationPack } from '../src/index.js';

function samplePack(): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'pack-a',
    revision: 1,
    task_id: 'task-a',
    task_goal: 'do the thing',
    contract_id: 'contract-a',
    goal_revision: 1,
    scope: { include: ['src/**'], exclude: [] },
    criteria: [{ id: 'c1', description: 'criterion', required: true, check_ids: ['check1'] }],
    invariants: [],
    checks: [{
      id: 'check1',
      criterion_id: 'c1',
      provider: 'file',
      params: { mode: 'exists', path: 'src/a.js' },
      expected_result: 'PASS',
      timeout_seconds: 10,
      side_effect: 'NONE',
      required: true,
    }],
    providers: { file: { max_file_bytes: 1024 } },
    evidence_policy: { max_payload_bytes: 4096, retention: 'digest_and_payload' },
    adversarial_cases: [{ id: 'stale', type: 'stale', expected: 'UNKNOWN' }],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };
}

test('canonical JSON is stable across key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(sha256({ a: 1 }), sha256('{"a":1}'));
});

test('pack digest ignores approval metadata but detects content changes', () => {
  const pack = samplePack();
  const baseline = computePackDigest(pack);
  pack.status = 'frozen';
  pack.approved_by = 'maintainer';
  pack.approved_at = '2026-01-01T00:00:00Z';
  pack.digest = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
  assert.equal(computePackDigest(pack), baseline);
  pack.checks[0]!.params.path = 'src/b.js';
  assert.notEqual(computePackDigest(pack), baseline);
});

test('contract digest ignores approval metadata', () => {
  const contract: TaskContract = {
    contract_id: 'contract-a',
    task_id: 'task-a',
    goal_revision: 1,
    criteria: [],
    invariants: [],
    scope: { include: [], exclude: [] },
    digest: null,
    approved_by: null,
    approved_at: null,
  };
  const baseline = computeContractDigest(contract);
  contract.approved_by = 'maintainer';
  contract.approved_at = '2026-01-01T00:00:00Z';
  contract.digest = 'sha256:x';
  assert.equal(computeContractDigest(contract), baseline);
});
