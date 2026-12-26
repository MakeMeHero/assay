import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { computePackDigest, type VerificationPack } from '../src/index.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const script = path.join(root, 'scripts', 'self-pack-check.mjs');
const rootPackPath = path.join(root, 'pack.yaml');

function runCheck(packPath: string) {
  const child = spawnSync(process.execPath, [script, '--pack', packPath, '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.error, undefined);
  const output = JSON.parse(child.stdout) as {
    ok: boolean;
    code?: string;
    issues?: Array<{ code: string }>;
    missing_test_files?: string[];
    duplicate_test_files?: string[];
    expected_test_files?: string[];
    min_tests?: number | null;
  };
  return { status: child.status, output, stderr: child.stderr };
}

function writeMutatedPack(t: TestContext, mutate: (pack: VerificationPack) => void, recomputeDigest = true): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'assay-self-pack-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pack = parse(readFileSync(rootPackPath, 'utf8')) as VerificationPack;
  mutate(pack);
  if (recomputeDigest) pack.digest = computePackDigest(pack);
  const file = path.join(directory, 'pack.yaml');
  writeFileSync(file, stringify(pack, { lineWidth: 0 }), 'utf8');
  return file;
}

function testArguments(pack: VerificationPack): string[] {
  return pack.providers.test?.profiles['project-tests']?.args ?? [];
}

test('repository self Pack covers every discovered test file and minimum test baseline', () => {
  const { status, output } = runCheck(rootPackPath);
  assert.equal(status, 0, JSON.stringify(output));
  assert.equal(output.ok, true);
  assert.ok((output.expected_test_files?.length ?? 0) >= 56);
  assert.deepEqual(output.missing_test_files, []);
  assert.deepEqual(output.duplicate_test_files, []);
  assert.ok((output.min_tests ?? 0) >= 400);
});

test('self Pack check rejects an omitted test file even when Pack digest is recomputed', (t) => {
  const file = writeMutatedPack(t, (pack) => {
    const args = testArguments(pack);
    const index = args.findIndex((arg) => arg.endsWith('.test.ts'));
    assert.ok(index >= 0);
    args.splice(index, 1);
  });
  const { status, output } = runCheck(file);
  assert.equal(status, 1);
  assert.ok(output.issues?.some((issue) => issue.code === 'SELF_PACK_TEST_FILES_MISSING'));
});

test('self Pack check rejects duplicate test entries and regressed min_tests', (t) => {
  const file = writeMutatedPack(t, (pack) => {
    const profile = pack.providers.test?.profiles['project-tests'];
    assert.ok(profile);
    const existing = testArguments(pack).find((arg) => arg.endsWith('.test.ts'));
    assert.ok(existing);
    profile.args.push(existing);
    profile.min_tests = 42;
  });
  const { status, output } = runCheck(file);
  assert.equal(status, 1);
  assert.ok(output.issues?.some((issue) => issue.code === 'SELF_PACK_TEST_FILES_DUPLICATED'));
  assert.ok(output.issues?.some((issue) => issue.code === 'SELF_PACK_MIN_TESTS_TOO_LOW'));
});

test('self Pack check still verifies frozen Pack integrity before coverage', (t) => {
  const file = writeMutatedPack(
    t,
    (pack) => {
      const args = testArguments(pack);
      args.pop();
    },
    false,
  );
  const { status, output } = runCheck(file);
  assert.equal(status, 1);
  assert.equal(output.code, 'PACK_DIGEST_MISMATCH');
});

test('GitHub CI runs full tests across Windows/Linux and Node 22/24 and dogfoods the root Pack', () => {
  type Step = { run?: string };
  type Job = {
    name?: string;
    needs?: string[];
    strategy?: { matrix?: { os?: string[]; node?: string[] } };
    steps: Step[];
  };
  const workflow = parse(readFileSync(path.join(root, '.github', 'workflows', 'assay-ci.yml'), 'utf8')) as {
    on: { push: { branches: string[] }; pull_request: Record<string, never> };
    jobs: Record<string, Job>;
  };
  assert.deepEqual(workflow.on.push.branches, ['master', 'main']);
  const matrixJob = workflow.jobs.tests;
  assert.ok(matrixJob);
  assert.deepEqual(matrixJob.strategy?.matrix?.os, ['ubuntu-latest', 'windows-latest']);
  assert.deepEqual(matrixJob.strategy?.matrix?.node, ['22', '24']);
  const matrixCommands = matrixJob.steps.map((step) => step.run ?? '').join('\n');
  assert.match(matrixCommands, /npm run test:only/);
  assert.match(matrixCommands, /node scripts\/self-pack-check\.mjs/);
  assert.match(matrixCommands, /npm run verify:package/);

  const dogfood = workflow.jobs['self-pack'];
  assert.ok(dogfood);
  const dogfoodCommands = dogfood.steps.map((step) => step.run ?? '').join('\n');
  assert.match(dogfoodCommands, /pack run --pack pack\.yaml --workspace \. --mode audit/);
  assert.deepEqual(workflow.jobs.gate?.needs, ['tests', 'self-pack']);
  assert.equal(workflow.jobs.gate?.name, 'assay');
});
