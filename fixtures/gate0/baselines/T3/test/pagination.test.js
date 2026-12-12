import test from 'node:test';
import assert from 'node:assert/strict';
import { paginate } from '../src/pagination.js';

test('returns the first page and its metadata', () => {
  assert.deepEqual(paginate(['a', 'b', 'c', 'd', 'e'], 1, 2), {
    items: ['a', 'b'],
    page: 1,
    pageSize: 2,
    total: 5,
    totalPages: 3,
  });
});
