import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../src/config.js';

test('applies documented defaults', () => {
  assert.deepEqual(parseConfig('{}'), {
    host: '127.0.0.1',
    port: 3000,
  });
});

test('parses explicit valid values', () => {
  assert.deepEqual(parseConfig('{"host":"example.test","port":8080}'), {
    host: 'example.test',
    port: 8080,
  });
});
