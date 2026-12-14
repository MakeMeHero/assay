#!/usr/bin/env node
/**
 * Reference checker for the published P7 interop Pack cases.
 *
 * External implementations can run the same cases with their own validator.
 * This script uses the Assay reference implementation only to freeze the
 * expected outcomes; it is not evidence that an external implementation passed.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPackDocument, validatePackDocument, SchemaValidationError } from '@assay/schemas';

const here = path.dirname(fileURLToPath(import.meta.url));

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

const manifestText = await readFile(path.join(here, 'cases', 'manifest.json'), 'utf8');
const manifest = JSON.parse(manifestText);
const packText = await readFile(path.join(here, 'cases', 'pack-cases.json'), 'utf8');
const runtimeText = await readFile(path.join(here, 'cases', 'runtime-cases.json'), 'utf8');
const digestIssues = [];
if (sha256Text(packText) !== manifest.pack_cases_sha256) digestIssues.push('pack-cases.json digest mismatch');
if (sha256Text(runtimeText) !== manifest.runtime_cases_sha256) digestIssues.push('runtime-cases.json digest mismatch');

const packCases = JSON.parse(packText);
const results = [];
for (const testCase of packCases.cases) {
  let valid = true;
  let issues = [];
  try {
    if (testCase.expected.valid) {
      loadPackDocument(testCase.document);
    } else {
      validatePackDocument(testCase.document);
    }
  } catch (error) {
    valid = false;
    issues = error instanceof SchemaValidationError ? error.issues : [{ path: '/', keyword: 'error', message: String(error) }];
  }
  let ok = valid === testCase.expected.valid;
  if (ok && !testCase.expected.valid) {
    ok = issues.some(
      (issue) =>
        issue.path === testCase.expected.path &&
        (!testCase.expected.keyword || issue.keyword === testCase.expected.keyword),
    );
  }
  results.push({
    id: testCase.id,
    expected_valid: testCase.expected.valid,
    actual_valid: valid,
    ok,
    issues: issues.slice(0, 3),
  });
}

const report = {
  implementation: 'Assay reference implementation',
  authorship: 'Reference checker; external interoperability is still pending',
  suite_version: packCases.suite_version,
  case_digest_issues: digestIssues,
  total: results.length,
  passed: results.filter((item) => item.ok).length,
  results,
  ok: digestIssues.length === 0 && results.every((item) => item.ok),
};
await writeFile(path.join(here, 'reference-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({ ok: report.ok, passed: report.passed, total: report.total, digest_issues: digestIssues })}\n`);
if (!report.ok) process.exitCode = 1;