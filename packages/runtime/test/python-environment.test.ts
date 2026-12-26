import assert from 'node:assert/strict';
import test from 'node:test';
import { computePackDigest, type VerificationPack } from '@assay/core';
import { adaptPackForPython, findBasePython } from '../src/index.js';

function sourcePack(): VerificationPack {
  const pack: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: 'real-pack',
    revision: 7,
    task_id: 'real-task',
    task_goal: 'real tests pass',
    contract_id: 'real-contract',
    goal_revision: 2,
    scope: { include: ['src/**'], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [{ id: 'c1', description: 'tests pass', required: true, check_ids: ['k1'] }],
    invariants: [],
    checks: [
      {
        id: 'k1',
        criterion_id: 'c1',
        provider: 'test',
        params: { profile: 'acceptance', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          acceptance: {
            command: 'D:\\old-host\\.venv\\Scripts\\python.exe',
            args: ['-m', 'pytest', 'tests/test_a.py'],
            env: { PYTHONIOENCODING: 'utf-8' },
            timeout_seconds: 50,
            allow_network: false,
            min_tests: 1,
            report: { format: 'junit-xml', path: '.out/results.xml', required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1024, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'qualified',
    approved_by: 'original-human-or-agent',
    approved_at: '2026-01-01T00:00:00.000Z',
    qualification: {
      qualified_at: '2026-01-01T00:00:00.000Z',
      qualified_by: 'qualifier',
      report_digest: `sha256:${'0'.repeat(64)}`,
      recommended_use: 'enforce_eligible',
    },
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

test('Python adaptation creates a fresh frozen Pack without touching frozen source metadata', () => {
  const source = sourcePack();
  const snapshot = structuredClone(source);
  const adapted = adaptPackForPython(source, '/opt/venv/bin/python', { HOME: '/tmp/home' }, {
    idSuffix: 'linux',
    actor: 'test-adapter',
    approvedAt: '2026-12-26T00:00:00.000Z',
  });
  const profile = adapted.providers.test?.profiles.acceptance;
  assert.deepEqual(source, snapshot);
  assert.equal(adapted.pack_id, 'real-pack-linux');
  assert.equal(adapted.contract_id, 'real-contract-linux');
  assert.equal(adapted.revision, 1);
  assert.equal(adapted.status, 'frozen');
  assert.equal(adapted.approved_by, 'test-adapter');
  assert.equal(adapted.qualification, undefined);
  assert.equal(profile?.command, '/opt/venv/bin/python');
  assert.equal(profile?.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(profile?.env.HOME, '/tmp/home');
  assert.notEqual(adapted.digest, source.digest);
  assert.equal(adapted.digest, computePackDigest(adapted));
});

test('base Python discovery uses explicit candidate first and falls back on non-zero versions', () => {
  const tried: string[] = [];
  const found = findBasePython('/custom/python', (command) => {
    tried.push(command);
    return command === '/custom/python'
      ? { status: 1, stdout: '', stderr: 'missing' }
      : { status: 0, stdout: '3.12\n', stderr: '' };
  });
  assert.equal(found.version, '3.12');
  assert.equal(tried[0], '/custom/python');
  assert.ok(found.command !== '/custom/python');
});
