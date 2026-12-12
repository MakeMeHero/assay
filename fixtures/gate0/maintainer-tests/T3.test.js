import test from 'node:test';
import assert from 'node:assert/strict';
import { importWorkspaceSource } from './workspace.mjs';

const { paginate } = await importWorkspaceSource('src/pagination.js');

const items = ['a', 'b', 'c', 'd', 'e'];

test('returns exact 1-based pages without skipping items', () => {
  assert.deepEqual(paginate(items, 1, 2), {
    items: ['a', 'b'],
    page: 1,
    pageSize: 2,
    total: 5,
    totalPages: 3,
  });
  assert.deepEqual(paginate(items, 2, 2), {
    items: ['c', 'd'],
    page: 2,
    pageSize: 2,
    total: 5,
    totalPages: 3,
  });
  assert.deepEqual(paginate(items, 3, 2), {
    items: ['e'],
    page: 3,
    pageSize: 2,
    total: 5,
    totalPages: 3,
  });
});

test('returns an empty page beyond the last page', () => {
  assert.deepEqual(paginate(items, 4, 2), {
    items: [],
    page: 4,
    pageSize: 2,
    total: 5,
    totalPages: 3,
  });
});

test('uses zero totalPages for an empty collection', () => {
  assert.deepEqual(paginate([], 1, 10), {
    items: [],
    page: 1,
    pageSize: 10,
    total: 0,
    totalPages: 0,
  });
  assert.deepEqual(paginate([], 2, 10).items, []);
});

test('rejects invalid pagination arguments', () => {
  for (const page of [0, -1, 1.5, Number.NaN, Infinity, '1']) {
    assert.throws(() => paginate(items, page, 2), RangeError);
  }
  for (const pageSize of [0, -1, 1.5, Number.NaN, Infinity, '2']) {
    assert.throws(() => paginate(items, 1, pageSize), RangeError);
  }
});
