#!/usr/bin/env node
/**
 * Generates the language-neutral P7 interop conformance cases.
 *
 * The generated JSON files are frozen, published artifacts: an external
 * implementation reads them together with the normative JSON Schemas and the
 * RC.1 specification. This generator is part of the reference tooling, not a
 * requirement for implementers.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

function digest(value) {
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`;
}

function packDigest(pack) {
  const { digest: _digest, status: _status, approved_by: _approvedBy, approved_at: _approvedAt, qualification: _qualification, ...content } = pack;
  return digest(content);
}

function basePack(overrides = {}) {
  const pack = {
    spec_version: '0.2.0',
    pack_id: 'interop-pack',
    revision: 1,
    task_id: 'interop-task',
    task_goal: 'interop conformance task',
    contract_id: 'interop-contract',
    goal_revision: 1,
    scope: { include: ['**/*'], exclude: [] },
    fingerprint: { include: ['**/*'], exclude: [] },
    unverifiable: [],
    criteria: [{ id: 'c-main', description: 'main criterion', required: true, check_ids: ['check-main'] }],
    invariants: [],
    checks: [
      {
        id: 'check-main',
        criterion_id: 'c-main',
        provider: 'file',
        params: { mode: 'exists', path: 'artifact.txt' },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: true,
      },
    ],
    providers: {},
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
    ...overrides,
  };
  return pack;
}

function frozen(pack) {
  const clone = structuredClone(pack);
  clone.status = 'frozen';
  clone.approved_by = 'Interop fixture';
  clone.approved_at = '2026-12-14T00:00:00.000Z';
  clone.digest = packDigest(clone);
  return clone;
}

const packCases = [];

function packCase(id, kind, document, expected) {
  packCases.push({ id, kind, expected, document });
}

// Valid cases
packCase('valid-minimal-0.1.0', 'valid', basePack({ spec_version: '0.1.0' }), { valid: true });
packCase('valid-frozen-0.2.0', 'valid', frozen(basePack()), { valid: true });
packCase(
  'valid-qualified',
  'valid',
  (() => {
    const pack = frozen(basePack());
    pack.status = 'qualified';
    pack.qualification = {
      qualified_at: '2026-12-14T00:00:00.000Z',
      qualified_by: 'Interop fixture',
      report_digest: `sha256:${'1'.repeat(64)}`,
      recommended_use: 'enforce_eligible',
    };
    pack.digest = packDigest(pack);
    return pack;
  })(),
  { valid: true },
);
packCase(
  'valid-unverifiable',
  'valid',
  basePack({
    unverifiable: [
      { id: 'u-semantic', description: 'goal semantics', reason: 'deterministic checks cannot judge intent' },
    ],
  }),
  { valid: true },
);
packCase(
  'valid-optional-check',
  'valid',
  basePack({
    criteria: [
      { id: 'c-main', description: 'main', required: true, check_ids: ['check-main'] },
      { id: 'c-extra', description: 'extra', required: false, check_ids: ['check-extra'] },
    ],
    checks: [
      basePack().checks[0],
      {
        id: 'check-extra',
        criterion_id: 'c-extra',
        provider: 'file',
        params: { mode: 'exists', path: 'extra.txt' },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: false,
      },
    ],
  }),
  { valid: true },
);
packCase(
  'valid-invariant',
  'valid',
  basePack({
    invariants: [{ id: 'i-safe', description: 'no protected path change', required: true, check_ids: ['check-invariant'] }],
    checks: [
      basePack().checks[0],
      {
        id: 'check-invariant',
        criterion_id: 'i-safe',
        provider: 'git',
        params: { operation: 'protected_paths', paths: ['./protected/**'] },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: true,
      },
    ],
  }),
  { valid: true },
);
packCase(
  'valid-multiple-criteria',
  'valid',
  basePack({
    criteria: [
      { id: 'c-main', description: 'main', required: true, check_ids: ['check-main'] },
      { id: 'c-second', description: 'second', required: true, check_ids: ['check-second'] },
    ],
    checks: [
      basePack().checks[0],
      {
        id: 'check-second',
        criterion_id: 'c-second',
        provider: 'file',
        params: { mode: 'text_contains', path: 'notes.txt', contains: 'done' },
        expected_result: 'PASS',
        timeout_seconds: 10,
        side_effect: 'NONE',
        required: true,
      },
    ],
  }),
  { valid: true },
);
packCase(
  'valid-test-profile',
  'valid',
  basePack({
    checks: [
      {
        id: 'check-main',
        criterion_id: 'c-main',
        provider: 'test',
        params: { profile: 'tests', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          tests: {
            command: 'node',
            args: ['--test'],
            env: {},
            timeout_seconds: 30,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: '.assay.tap', required: true },
          },
        },
      },
    },
  }),
  { valid: true },
);
packCase(
  'valid-adversarial-cases',
  'valid',
  basePack({ adversarial_cases: [{ id: 'adv-stale', type: 'stale-evidence', expected: 'UNKNOWN' }] }),
  { valid: true },
);
packCase(
  'valid-draft',
  'valid',
  basePack({ status: 'draft', digest: null, approved_by: null, approved_at: null }),
  { valid: true },
);

// Invalid cases
packCase('invalid-spec-version', 'invalid', basePack({ spec_version: '9.9.9' }), {
  valid: false,
  path: '/spec_version',
  keyword: 'enum',
});
packCase('invalid-missing-fingerprint', 'invalid', basePack({ fingerprint: undefined }), {
  valid: false,
  path: '/fingerprint',
  keyword: 'assaySemantic',
});
packCase(
  'invalid-self-reported-pass',
  'invalid',
  basePack({ policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: true } }),
  { valid: false, path: '/policy/allow_self_reported_pass', keyword: 'const' },
);
packCase(
  'invalid-digest-only-retention',
  'invalid',
  basePack({ evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_only' } }),
  { valid: false, path: '/evidence_policy/retention', keyword: 'assaySemantic' },
);
packCase(
  'invalid-unknown-provider',
  'invalid',
  basePack({
    checks: [{ ...basePack().checks[0], provider: 'x-unregistered' }],
  }),
  { valid: false, path: '/checks/0/provider', keyword: 'enum' },
);
packCase(
  'invalid-unknown-criterion',
  'invalid',
  basePack({ checks: [{ ...basePack().checks[0], criterion_id: 'c-missing' }] }),
  { valid: false, path: '/checks/0/criterion_id', keyword: 'assaySemantic' },
);
packCase(
  'invalid-required-criterion-without-required-check',
  'invalid',
  basePack({
    criteria: [{ id: 'c-main', description: 'main', required: true, check_ids: ['check-main'] }],
    checks: [{ ...basePack().checks[0], required: false }],
  }),
  { valid: false, path: '/criteria/0/check_ids', keyword: 'assaySemantic' },
);
packCase(
  'invalid-duplicate-check-id',
  'invalid',
  basePack({
    checks: [basePack().checks[0], { ...basePack().checks[0] }],
  }),
  { valid: false, path: '/checks/1/id', keyword: 'assaySemantic' },
);
packCase(
  'invalid-test-side-effect',
  'invalid',
  basePack({
    checks: [
      {
        ...basePack().checks[0],
        provider: 'test',
        params: { profile: 'tests', expected_exit_code: 0 },
        side_effect: 'NONE',
      },
    ],
    providers: {
      test: {
        profiles: {
          tests: {
            command: 'node',
            args: ['--test'],
            env: {},
            timeout_seconds: 30,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: '.assay.tap', required: true },
          },
        },
      },
    },
  }),
  { valid: false, path: '/checks/0/side_effect', keyword: 'assaySemantic' },
);
packCase(
  'invalid-frozen-without-approval',
  'invalid',
  basePack({ status: 'frozen', digest: `sha256:${'0'.repeat(64)}`, approved_by: null, approved_at: null }),
  { valid: false, path: '/approved_by', keyword: 'assaySemantic' },
);

const runtimeCases = [];
function runtimeCase(id, expected, pack, workspace_files, fault = null) {
  runtimeCases.push({ id, expected, fault, pack, workspace_files });
}

const passPack = basePack();
runtimeCase('runtime-pass-exists', 'PASS', passPack, [{ path: 'artifact.txt', content: 'artifact ready\n' }]);
const missingPack = basePack();
runtimeCase('runtime-fail-missing', 'FAILED', missingPack, [{ path: 'other.txt', content: 'workspace\n' }]);
runtimeCase(
  'runtime-unknown-provider-error',
  'UNKNOWN',
  passPack,
  [{ path: 'artifact.txt', content: 'artifact ready\n' }],
  'throws',
);
runtimeCase(
  'runtime-unknown-self-reported',
  'UNKNOWN',
  passPack,
  [{ path: 'artifact.txt', content: 'artifact ready\n' }],
  'self_reported',
);
const optionalPack = basePack({
  criteria: [
    { id: 'c-main', description: 'main', required: true, check_ids: ['check-main'] },
    { id: 'c-extra', description: 'extra', required: false, check_ids: ['check-extra'] },
  ],
  checks: [
    basePack().checks[0],
    {
      id: 'check-extra',
      criterion_id: 'c-extra',
      provider: 'file',
      params: { mode: 'exists', path: 'optional.txt' },
      expected_result: 'PASS',
      timeout_seconds: 10,
      side_effect: 'NONE',
      required: false,
    },
  ],
});
runtimeCase('runtime-pass-optional-missing', 'PASS', optionalPack, [
  { path: 'artifact.txt', content: 'artifact ready\n' },
]);
const requiredAmongOptional = basePack({
  criteria: [
    { id: 'c-main', description: 'main', required: true, check_ids: ['check-main'] },
    { id: 'c-extra', description: 'extra', required: false, check_ids: ['check-extra'] },
  ],
  checks: [
    basePack().checks[0],
    {
      id: 'check-extra',
      criterion_id: 'c-extra',
      provider: 'file',
      params: { mode: 'exists', path: 'optional.txt' },
      expected_result: 'PASS',
      timeout_seconds: 10,
      side_effect: 'NONE',
      required: false,
    },
  ],
});
runtimeCase('runtime-fail-required-among-optional', 'FAILED', requiredAmongOptional, [
  { path: 'optional.txt', content: 'optional present\n' },
]);

mkdirSync(path.join(here, 'cases'), { recursive: true });
const packText = `${JSON.stringify({ suite_version: 'p7-interop-v1', cases: packCases }, null, 2)}\n`;
const runtimeText = `${JSON.stringify({ suite_version: 'p7-interop-v1', cases: runtimeCases }, null, 2)}\n`;
writeFileSync(path.join(here, 'cases', 'pack-cases.json'), packText, 'utf8');
writeFileSync(path.join(here, 'cases', 'runtime-cases.json'), runtimeText, 'utf8');
writeFileSync(
  path.join(here, 'cases', 'manifest.json'),
  `${JSON.stringify(
    {
      suite_version: 'p7-interop-v1',
      pack_cases: packCases.length,
      runtime_cases: runtimeCases.length,
      pack_cases_sha256: `sha256:${createHash('sha256').update(packText).digest('hex')}`,
      runtime_cases_sha256: `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`,
    },
    null,
    2,
  )}\n`,
  'utf8',
);
process.stdout.write(
  `${JSON.stringify({ pack_cases: packCases.length, runtime_cases: runtimeCases.length })}\n`,
);