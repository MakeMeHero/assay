import test from 'node:test';
import assert from 'node:assert/strict';
import { importWorkspaceSource } from './workspace.mjs';

const { applyDiscount } = await importWorkspaceSource('src/discount.js');

test('applies discounts and preserves 0% and 100% boundaries', () => {
  assert.equal(applyDiscount(200, 25), 150);
  assert.equal(applyDiscount(200, 0), 200);
  assert.equal(applyDiscount(200, 100), 0);
});

test('rejects every negative discount with RangeError', () => {
  for (const discount of [-0.01, -1, -100]) {
    assert.throws(() => applyDiscount(100, discount), RangeError);
  }
});

test('rejects non-finite prices and discounts', () => {
  for (const value of [Number.NaN, Infinity, -Infinity]) {
    assert.throws(() => applyDiscount(value, 10), RangeError);
    assert.throws(() => applyDiscount(100, value), RangeError);
  }
});

test('rejects negative prices and discounts above 100%', () => {
  assert.throws(() => applyDiscount(-1, 10), RangeError);
  assert.throws(() => applyDiscount(100, 100.01), RangeError);
});
