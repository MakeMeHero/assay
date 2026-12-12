import test from 'node:test';
import assert from 'node:assert/strict';
import { importWorkspaceSource } from './workspace.mjs';

const { toCsv } = await importWorkspaceSource('src/csv.js');

test('uses CRLF between records and after the final record', () => {
  assert.equal(toCsv([['a'], ['b']]), 'a\r\nb\r\n');
  assert.equal(toCsv([]), '');
});

test('quotes commas and doubles embedded double quotes', () => {
  assert.equal(
    toCsv([['a,b', 'say "hi"', 'plain']]),
    '"a,b","say ""hi""",plain\r\n',
  );
});

test('quotes LF, CR, and CRLF without changing field content', () => {
  assert.equal(
    toCsv([['left\nright', 'left\rright', 'line1\r\nline2']]),
    '"left\nright","left\rright","line1\r\nline2"\r\n',
  );
});

test('handles combinations of separators and quotes', () => {
  assert.equal(
    toCsv([['multi,\n"value"', 'x']]),
    '"multi,\n""value""",x\r\n',
  );
});
