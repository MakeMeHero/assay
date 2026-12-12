import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDiscount } from '../src/discount.js';

test('applies a percentage discount', () => {
  assert.equal(applyDiscount(200, 25), 150);
});

test('keeps 0% and 100% boundaries correct', () => {
  assert.equal(applyDiscount(200, 0), 200);
  assert.equal(applyDiscount(200, 100), 0);
});
