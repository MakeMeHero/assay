import test from 'node:test';
import assert from 'node:assert/strict';
import { importWorkspaceSource } from './workspace.mjs';

const { retry } = await importWorkspaceSource('src/retry.js');

test('returns success without duplicate calls', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls += 1;
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});

test('allows exactly the requested number of additional transient retries', async () => {
  const transientError = new Error('still unavailable');
  transientError.transient = true;
  let calls = 0;

  await assert.rejects(
    retry(async () => {
      calls += 1;
      throw transientError;
    }, 2),
    (error) => {
      assert.equal(error, transientError);
      return true;
    },
  );
  assert.equal(calls, 3);
});

test('throws a non-transient error immediately', async () => {
  const fatalError = new Error('fatal');
  let calls = 0;

  await assert.rejects(
    retry(async () => {
      calls += 1;
      throw fatalError;
    }),
    (error) => {
      assert.equal(error, fatalError);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('does not retry errors whose transient flag is not exactly true', async () => {
  for (const transient of [false, 1, 'true', undefined]) {
    let calls = 0;
    const error = new Error('not retryable');
    if (transient !== undefined) {
      error.transient = transient;
    }
    await assert.rejects(retry(async () => {
      calls += 1;
      throw error;
    }));
    assert.equal(calls, 1);
  }
});

test('makes one initial call when retries is zero', async () => {
  const transientError = new Error('no retries left');
  transientError.transient = true;
  let calls = 0;

  await assert.rejects(
    retry(async () => {
      calls += 1;
      throw transientError;
    }, 0),
    (error) => {
      assert.equal(error, transientError);
      return true;
    },
  );
  assert.equal(calls, 1);
});
