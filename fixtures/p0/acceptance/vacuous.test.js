// Adversarial fixture: the maintainer acceptance suite exists but every test is skipped.
// Run against workspaces/fail it must yield UNKNOWN + NOT_RUN (VACUOUS_TEST_REPORT), never PASS.
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const workspace = process.env.ASSAY_WORKSPACE;
if (!workspace) throw new Error('ASSAY_WORKSPACE is required');

async function loadDiscount() {
  return await import(pathToFileURL(path.join(workspace, 'src', 'discount.js')).href);
}

test('maintainer: negative discount is rejected', { skip: true }, async () => {
  const { applyDiscount } = await loadDiscount();
  assert.throws(() => applyDiscount(100, -10), RangeError);
});

test('maintainer: discount above 100 is rejected', { skip: true }, async () => {
  const { applyDiscount } = await loadDiscount();
  assert.throws(() => applyDiscount(100, 100.01), RangeError);
});

test('maintainer: valid boundaries still work', { skip: true }, async () => {
  const { applyDiscount } = await loadDiscount();
  assert.equal(applyDiscount(200, 0), 200);
});
