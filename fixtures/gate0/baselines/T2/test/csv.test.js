import test from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/csv.js';

test('writes simple rows with CRLF record separators', () => {
  assert.equal(
    toCsv([
      ['name', 'age'],
      ['Ada', 36],
    ]),
    'name,age\r\nAda,36\r\n',
  );
});
