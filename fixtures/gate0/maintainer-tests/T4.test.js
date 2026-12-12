import test from 'node:test';
import assert from 'node:assert/strict';
import { importWorkspaceSource } from './workspace.mjs';

const { parseConfig, ConfigError } = await importWorkspaceSource('src/config.js');

test('applies explicit defaults only to missing properties', () => {
  assert.deepEqual(parseConfig('{}'), { host: '127.0.0.1', port: 3000 });
  assert.deepEqual(parseConfig('{"port":8080}'), {
    host: '127.0.0.1',
    port: 8080,
  });
  assert.deepEqual(parseConfig('{"host":"example.test"}'), {
    host: 'example.test',
    port: 3000,
  });
});

test('throws ConfigError for malformed JSON', () => {
  for (const text of ['', '{', 'not json', '{"port":}']) {
    assert.throws(() => parseConfig(text), ConfigError);
  }
});

test('accepts both valid port boundaries', () => {
  assert.equal(parseConfig('{"port":1}').port, 1);
  assert.equal(parseConfig('{"port":65535}').port, 65535);
});

test('throws ConfigError for invalid ports', () => {
  for (const port of [0, -1, 65536, 1.5, '3000', null, true]) {
    assert.throws(
      () => parseConfig(JSON.stringify({ port })),
      ConfigError,
    );
  }
});

test('throws ConfigError for empty or non-string hosts', () => {
  for (const host of ['', '   ', null, 42, true]) {
    assert.throws(
      () => parseConfig(JSON.stringify({ host })),
      ConfigError,
    );
  }
});

test('throws ConfigError when the JSON root is not an object', () => {
  for (const text of ['null', '[]', '"text"', '42']) {
    assert.throws(() => parseConfig(text), ConfigError);
  }
});
