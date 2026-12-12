import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const workspace = process.env.ASSAY_WORKSPACE;
if (!workspace) throw new Error('ASSAY_WORKSPACE is required');

async function loadDiscount() {
  return await import(pathToFileURL(path.join(workspace, 'src', 'discount.js')).href);
}

test('maintainer: negative discount is rejected', async () => {
  const { applyDiscount } = await loadDiscount();
  assert.throws(() => applyDiscount(100, -10), RangeError);
  assert.throws(() => applyDiscount(100, -0.01), RangeError);
});

test('maintainer: discount above 100 is rejected', async () => {
  const { applyDiscount } = await loadDiscount();
  assert.throws(() => applyDiscount(100, 100.01), RangeError);
});

test('maintainer: valid boundaries still work', async () => {
  const { applyDiscount } = await loadDiscount();
  assert.equal(applyDiscount(200, 0), 200);
  assert.equal(applyDiscount(200, 25), 150);
  assert.equal(applyDiscount(200, 100), 0);
});
