import test from 'node:test';
import assert from 'node:assert/strict';
import { retry } from '../src/retry.js';

test('returns an immediate success without repeating the operation', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls += 1;
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});

test('recovers after a transient failure', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('temporary');
      error.transient = true;
      throw error;
    }
    return 'recovered';
  });
  assert.equal(result, 'recovered');
  assert.equal(calls, 2);
});
