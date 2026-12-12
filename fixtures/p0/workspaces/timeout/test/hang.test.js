import test from 'node:test';

test('p0 timeout fixture never finishes', async () => {
  await new Promise((resolve) => setTimeout(resolve, 60000));
});
