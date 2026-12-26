import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts)$/i;
export const SELF_PACK_PROFILE = 'project-tests';
// Conservative baseline; lowering this floor requires an explicit test-suite review.
// Exact test-file coverage is checked separately, so adding tests never relaxes it.
export const MIN_SELF_PACK_TESTS = 400;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function collectProjectTestFiles(root = repoRoot) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        files.push(path.relative(root, absolute).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(root, 'packages'));
  return files.sort();
}

function counts(values) {
  const result = new Map();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

export function evaluateSelfPackCoverage(pack, expectedFiles = collectProjectTestFiles()) {
  const profile = pack.providers?.test?.profiles?.[SELF_PACK_PROFILE];
  const base = {
    expected_test_files: expectedFiles,
    configured_test_files: [],
    missing_test_files: [],
    unexpected_test_files: [],
    duplicate_test_files: [],
    min_tests: profile?.min_tests ?? null,
    minimum_min_tests: MIN_SELF_PACK_TESTS,
    issues: [],
  };
  if (!profile || !Array.isArray(profile.args)) {
    return {
      ...base,
      ok: false,
      issues: [{ code: 'SELF_PACK_PROFILE_MISSING', message: `missing providers.test.profiles.${SELF_PACK_PROFILE}` }],
    };
  }

  const configured = profile.args
    .filter((arg) => typeof arg === 'string' && TEST_FILE_PATTERN.test(arg))
    .map((arg) => arg.replaceAll('\\', '/'));
  const configuredCounts = counts(configured);
  const expectedSet = new Set(expectedFiles);
  const configuredSet = new Set(configured);
  const missing = expectedFiles.filter((file) => !configuredSet.has(file));
  const unexpected = [...configuredSet].filter((file) => !expectedSet.has(file)).sort();
  const duplicates = [...configuredCounts.entries()].filter(([, count]) => count > 1).map(([file]) => file).sort();
  const issues = [];

  if (expectedFiles.length === 0) {
    issues.push({ code: 'SELF_PACK_DISCOVERY_EMPTY', message: 'no project test files were discovered' });
  }
  if (missing.length > 0) {
    issues.push({ code: 'SELF_PACK_TEST_FILES_MISSING', message: `tests omitted from Pack profile: ${missing.join(', ')}` });
  }
  if (unexpected.length > 0) {
    issues.push({
      code: 'SELF_PACK_TEST_FILES_UNEXPECTED',
      message: `Pack profile references missing or non-project tests: ${unexpected.join(', ')}`,
    });
  }
  if (duplicates.length > 0) {
    issues.push({ code: 'SELF_PACK_TEST_FILES_DUPLICATED', message: `tests duplicated in Pack profile: ${duplicates.join(', ')}` });
  }
  if (!Number.isInteger(profile.min_tests) || profile.min_tests < MIN_SELF_PACK_TESTS) {
    issues.push({
      code: 'SELF_PACK_MIN_TESTS_TOO_LOW',
      message: `min_tests must be an integer >= ${MIN_SELF_PACK_TESTS}; got ${String(profile.min_tests)}`,
    });
  }
  if (profile.report?.required !== true || profile.report?.format !== 'tap') {
    issues.push({
      code: 'SELF_PACK_TAP_REPORT_NOT_REQUIRED',
      message: 'self Pack test profile must require a TAP report so vacuous runs cannot pass',
    });
  }
  const boundRequiredCheck = pack.checks.some(
    (check) => check.provider === 'test' && check.required === true && check.params?.profile === SELF_PACK_PROFILE,
  );
  if (!boundRequiredCheck) {
    issues.push({
      code: 'SELF_PACK_PROFILE_NOT_REQUIRED',
      message: `no required test check references profile ${SELF_PACK_PROFILE}`,
    });
  }

  return {
    ...base,
    ok: issues.length === 0,
    configured_test_files: [...configuredSet].sort(),
    missing_test_files: missing,
    unexpected_test_files: unexpected,
    duplicate_test_files: duplicates,
    min_tests: profile.min_tests,
    issues,
  };
}

async function runCli(argv) {
  const packIndex = argv.indexOf('--pack');
  const packPath = packIndex >= 0 ? path.resolve(argv[packIndex + 1]) : path.join(repoRoot, 'pack.yaml');
  const json = argv.includes('--json');
  try {
    const { loadPackFile } = await import('@assay/schemas');
    const pack = loadPackFile(packPath, { requireFrozen: true });
    const report = evaluateSelfPackCoverage(pack);
    const output = {
      ...report,
      pack: { pack_id: pack.pack_id, revision: pack.revision, digest: pack.digest, status: pack.status },
    };
    if (json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else if (report.ok) {
      process.stdout.write(
        `self Pack OK: ${pack.pack_id}@${pack.revision}, ${report.expected_test_files.length} test files, min_tests=${report.min_tests}\n`,
      );
    } else {
      for (const issue of report.issues) process.stderr.write(`${issue.code}: ${issue.message}\n`);
    }
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (typeof error === 'object' && error !== null && 'code' in error && String(error.code)) || 'SELF_PACK_LOAD_ERROR';
    const output = { ok: false, code, message };
    if (json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (entry === import.meta.url) await runCli(process.argv.slice(2));
