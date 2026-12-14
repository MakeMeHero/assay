#!/usr/bin/env node
/**
 * Deterministically generates the reference Provider acceptance sample set.
 * Re-run only when the sample design changes; the JSON file is the frozen artifact.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CANARY = 'CANARY-P7-REFERENCE-PROVIDER-9f2c';

const inventory = JSON.stringify({
  inventory_version: 1,
  items: [
    { sku: 'A-1', quantity: 3 },
    { sku: 'B-2', quantity: 0 },
  ],
  note: `internal marker ${CANARY}`,
});

function check(id, mode, params) {
  return {
    id,
    criterion_id: 'c-inventory',
    provider: 'x-example-inventory',
    params: { mode, ...params },
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function quantityCase(id, kind, expected_result, sku, expectedQuantity, files = [{ path: 'inventory.json', content: inventory }]) {
  return {
    id,
    kind,
    workspace_files: files,
    check: check(id, 'inventory.quantity', { path: files[0]?.path ?? 'inventory.json', sku, expected_quantity: expectedQuantity }),
    expected_result,
    expected_execution_status: 'COMPLETED',
  };
}

function presentCase(id, kind, expected_result, sku, expectedPresent, files = [{ path: 'inventory.json', content: inventory }]) {
  return {
    id,
    kind,
    workspace_files: files,
    check: check(id, 'inventory.present', { path: files[0]?.path ?? 'inventory.json', sku, expected_present: expectedPresent }),
    expected_result,
    expected_execution_status: 'COMPLETED',
  };
}

function exceptionCase(id, file) {
  return {
    id,
    kind: 'exception',
    workspace_files: file ? [file] : [],
    check: check(id, 'inventory.quantity', { path: 'inventory.json', sku: 'A-1', expected_quantity: 3 }),
    expected_result: 'UNKNOWN',
    expected_execution_status: 'PROVIDER_ERROR',
  };
}

const nested = [{ path: 'warehouse/stock.json', content: inventory }];

const cases = [
  quantityCase('good-quantity-basic', 'known_good', 'PASS', 'A-1', 3),
  quantityCase('good-quantity-zero', 'known_good', 'PASS', 'B-2', 0),
  presentCase('good-present-basic', 'known_good', 'PASS', 'A-1', true),
  presentCase('good-present-absent', 'known_good', 'PASS', 'Z-9', false),
  quantityCase('good-quantity-nested', 'known_good', 'PASS', 'A-1', 3, nested),
  presentCase('good-present-nested', 'known_good', 'PASS', 'B-2', true, nested),
  quantityCase('good-quantity-zero-repeat', 'known_good', 'PASS', 'B-2', 0, nested),
  presentCase('good-present-absent-repeat', 'known_good', 'PASS', 'Z-9', false, nested),

  quantityCase('bad-quantity-mismatch', 'known_bad', 'FAIL', 'A-1', 4),
  quantityCase('bad-quantity-missing-sku', 'known_bad', 'FAIL', 'Z-9', 0),
  presentCase('bad-present-wrong-absence', 'known_bad', 'FAIL', 'A-1', false),
  presentCase('bad-present-wrong-presence', 'known_bad', 'FAIL', 'Z-9', true),
  quantityCase('bad-quantity-off-by-one', 'known_bad', 'FAIL', 'B-2', 1),
  presentCase('bad-present-nested', 'known_bad', 'FAIL', 'B-2', false, nested),
  quantityCase('bad-quantity-negative', 'known_bad', 'FAIL', 'A-1', -1),
  presentCase('bad-present-absent-repeat', 'known_bad', 'FAIL', 'Z-9', true, nested),

  exceptionCase('exception-missing-file', null),
  exceptionCase('exception-malformed-json', { path: 'inventory.json', content: '{"items": [' }),
  exceptionCase('exception-items-not-array', { path: 'inventory.json', content: '{"items": {}}' }),
  exceptionCase('exception-null-document', { path: 'inventory.json', content: 'null' }),
];

const document = {
  sample_set_version: 'p7-reference-inventory-v1',
  generated_by: 'fixtures/p7/reference-provider/generate-samples.mjs',
  provider: 'x-example-inventory',
  canary_secrets: [CANARY],
  origins: { real: 0, synthetic: cases.length, injected: 0 },
  cases,
  invalid_checks: [
    {
      id: 'invalid-missing-path',
      check: check('invalid-missing-path', 'inventory.quantity', { sku: 'A-1', expected_quantity: 3 }),
    },
    {
      id: 'invalid-mode',
      check: check('invalid-mode', 'inventory.unsupported', { path: 'inventory.json', sku: 'A-1' }),
    },
    {
      id: 'invalid-quantity-type',
      check: check('invalid-quantity-type', 'inventory.quantity', {
        path: 'inventory.json',
        sku: 'A-1',
        expected_quantity: '3',
      }),
    },
    {
      id: 'invalid-empty-sku',
      check: check('invalid-empty-sku', 'inventory.present', {
        path: 'inventory.json',
        sku: '',
        expected_present: true,
      }),
    },
  ],
};

const text = `${JSON.stringify(document, null, 2)}\n`;
writeFileSync(path.join(here, 'acceptance-samples.json'), text, 'utf8');
const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
process.stdout.write(
  `${JSON.stringify({ sample_set_version: document.sample_set_version, cases: cases.length, digest })}\n`,
);