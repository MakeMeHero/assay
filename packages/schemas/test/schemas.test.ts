import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  loadPackFile,
  PackIntegrityError,
  SchemaValidationError,
  validateEvidenceDocument,
  validatePackDocument,
  validateVerdictDocument,
} from '../src/index.js';

const root = process.cwd();

function issuePaths(error: unknown): string[] {
  assert.ok(error instanceof SchemaValidationError);
  return error.issues.map((issue) => issue.path);
}

test('valid frozen fixture pack loads and verifies its digest', () => {
  const pack = loadPackFile(path.join(root, 'fixtures/p0/packs/discount.yaml'), { requireFrozen: true });
  assert.equal(pack.pack_id, 'p0-discount');
  assert.equal(pack.checks.length, 2);
});

test('schema errors point at the offending field', () => {
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/bad-version.yaml')),
    (error) => issuePaths(error).includes('/spec_version'),
  );
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/bad-timeout.yaml')),
    (error) => issuePaths(error).includes('/checks/0/timeout_seconds'),
  );
});

test('semantic errors point at references and provider declarations', () => {
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/unknown-check.yaml')),
    (error) => issuePaths(error).includes('/criteria/0/check_ids'),
  );
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/unknown-profile.yaml')),
    (error) => issuePaths(error).includes('/checks/0/params/profile'),
  );
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/test-side-effect.yaml')),
    (error) => issuePaths(error).includes('/checks/0/side_effect'),
  );
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/missing-required.yaml')),
    (error) => issuePaths(error).includes('/criteria'),
  );
});

test('tampered frozen pack is rejected by digest', () => {
  assert.throws(
    () => loadPackFile(path.join(root, 'fixtures/p0/invalid-packs/tampered.yaml'), { requireFrozen: true }),
    (error) => error instanceof PackIntegrityError && error.code === 'PACK_DIGEST_MISMATCH',
  );
});

test('report-required test profiles must declare min_tests', () => {
  const document = parseYaml(
    readFileSync(path.join(root, 'fixtures/p0/packs/discount.yaml'), 'utf8'),
  ) as Record<string, any>;
  delete document.providers.test.profiles['discount-maintainer'].min_tests;
  assert.throws(
    () => validatePackDocument(document),
    (error) =>
      issuePaths(error).includes('/providers/test/profiles/discount-maintainer/min_tests'),
  );
});

test('spec_version 0.2.0 requires a fingerprint scope', () => {
  const document = parseYaml(
    readFileSync(path.join(root, 'fixtures/p0/packs/discount.yaml'), 'utf8'),
  ) as Record<string, any>;
  document.spec_version = '0.2.0';
  delete document.fingerprint;
  assert.throws(
    () => validatePackDocument(document),
    (error) => issuePaths(error).includes('/fingerprint'),
  );
  document.fingerprint = { include: ['src/**'], exclude: ['.assay-test-report.tap'] };
  assert.equal(validatePackDocument(document).spec_version, '0.2.0');
});

test('fingerprint patterns must stay workspace-relative', () => {
  const document = parseYaml(
    readFileSync(path.join(root, 'fixtures/p0/packs/discount.yaml'), 'utf8'),
  ) as Record<string, any>;
  document.spec_version = '0.2.0';
  document.fingerprint = { include: ['/etc/passwd'], exclude: ['../outside'] };
  assert.throws(
    () => validatePackDocument(document),
    (error) => {
      const paths = issuePaths(error);
      return paths.includes('/fingerprint/include/0') && paths.includes('/fingerprint/exclude/0');
    },
  );
});

test('unverifiable requirements are accepted and ids stay unique', () => {
  const document = parseYaml(
    readFileSync(path.join(root, 'fixtures/p0/packs/discount.yaml'), 'utf8'),
  ) as Record<string, any>;
  document.unverifiable = [
    { id: 'u-manual', description: '主观满意度', reason: '需要人工评审' },
  ];
  assert.equal(validatePackDocument(document).unverifiable?.length, 1);
  document.unverifiable.push({ id: 'u-manual', description: '重复', reason: '重复 id' });
  assert.throws(
    () => validatePackDocument(document),
    (error) => issuePaths(error).includes('/unverifiable/1/id'),
  );
});

test('evidence and verdict schemas accept the frozen field sets', () => {
  const evidence = validateEvidenceDocument({
    spec_version: '0.1.0',
    evidence_id: 'ev_1',
    run_id: 'run_1',
    task_id: 'task-a',
    pack_id: 'pack-a',
    pack_revision: 1,
    provider: 'file',
    provider_version: '0.1.0',
    observer: 'assay-file-provider',
    subject: 'src/a.js',
    observed_at: '2026-01-01T00:00:00Z',
    collection_method: 'file_exists',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload_ref: 'run_1/ev_1.json',
    payload_digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
  });
  assert.equal(evidence.workspace_fingerprint, null);

  assert.throws(
    () => validateVerdictDocument({ verdict: 'MAYBE' }),
    (error) => issuePaths(error).includes('/verdict'),
  );
});
