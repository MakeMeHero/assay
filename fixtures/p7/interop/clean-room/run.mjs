#!/usr/bin/env node
/**
 * Runs the clean-room interop implementation against the published cases.
 * No Assay package is imported; only the normative schemas and the cases.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePack } from './pack-validator.mjs';
import { provider } from './provider.mjs';
import { runPack } from './runtime.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const interopRoot = path.resolve(here, '..');

const packCases = JSON.parse(await readFile(path.join(interopRoot, 'cases', 'pack-cases.json'), 'utf8'));
const runtimeCases = JSON.parse(await readFile(path.join(interopRoot, 'cases', 'runtime-cases.json'), 'utf8'));

const packResults = [];
for (const testCase of packCases.cases) {
  const result = validatePack(testCase.document);
  let ok = result.valid === testCase.expected.valid;
  if (ok && !testCase.expected.valid) {
    const matching = result.issues.filter(
      (issue) =>
        issue.path === testCase.expected.path &&
        (!testCase.expected.keyword || issue.keyword === testCase.expected.keyword),
    );
    ok = matching.length > 0;
  }
  packResults.push({
    id: testCase.id,
    expected_valid: testCase.expected.valid,
    actual_valid: result.valid,
    ok,
    issues: result.issues.slice(0, 3),
  });
}

const runtimeResults = [];
for (const testCase of runtimeCases.cases) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cleanroom-'));
  try {
    for (const file of testCase.workspace_files) {
      const target = path.resolve(root, file.path);
      if (!target.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('workspace path escape');
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, 'utf8');
    }
    const result = await runPack(testCase.pack, root, provider, { fault: testCase.fault });
    runtimeResults.push({
      id: testCase.id,
      expected: testCase.expected,
      actual: result.verdict,
      ok: result.verdict === testCase.expected,
      records: result.records,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const report = {
  implementation: 'clean-room interop reference',
  authorship: 'Assay-authored clean-room implementation; not an external team and not external evidence',
  suite_version: packCases.suite_version,
  implemented: [
    'Pack JSON Schema validation (published schema)',
    'RC.1 Pack invariants for the published cases',
    'Pack digest recomputation',
    'Provider contract (capabilities/validate/collect/health/metadata)',
    'three-state aggregation for required criteria',
  ],
  not_implemented: [
    'workspace fingerprint and freshness evaluation',
    'evidence persistence and digest verification',
    'credentials, revocation snapshots and consumption contracts',
    'provider sandboxing and OS-level isolation',
  ],
  pack_cases: {
    total: packResults.length,
    passed: packResults.filter((item) => item.ok).length,
    results: packResults,
  },
  runtime_cases: {
    total: runtimeResults.length,
    passed: runtimeResults.filter((item) => item.ok).length,
    results: runtimeResults,
  },
  ok: packResults.every((item) => item.ok) && runtimeResults.every((item) => item.ok),
};
await writeFile(path.join(interopRoot, 'clean-room-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({
    ok: report.ok,
    pack_cases: `${report.pack_cases.passed}/${report.pack_cases.total}`,
    runtime_cases: `${report.runtime_cases.passed}/${report.runtime_cases.total}`,
  })}\n`,
);
if (!report.ok) process.exitCode = 1;