import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { computePackDigest, type VerificationPack } from '@assay/core';
import { runCi, type CiResult } from '../src/index.js';

export interface TestProject {
  root: string;
  config: { database: string; evidenceDir: string; workspaceRoots: string[] };
}

export async function tempProject(prefix = 'assay-p4-test-'): Promise<TestProject> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    root,
    config: {
      database: path.join(root, 'assay.db'),
      evidenceDir: path.join(root, 'evidence'),
      workspaceRoots: [root],
    },
  };
}

export async function makeWorkspace(
  root: string,
  name: string,
  body: { source: string; test: string },
): Promise<string> {
  const workspace = path.join(root, name);
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'module.js'), `${body.source}\n`, 'utf8');
  await writeFile(path.join(workspace, 'maintainer-tests', 'test.js'), `${body.test}\n`, 'utf8');
  await writeFile(
    path.join(workspace, 'package.json'),
    `${JSON.stringify({ name, private: true, type: 'module' }, null, 2)}\n`,
    'utf8',
  );
  return workspace;
}

export interface PackOptions {
  revision?: number;
  expectedResult?: VerificationPack['checks'][number]['expected_result'];
  reportPath?: string;
  extraRequiredCheck?: boolean;
  providerArgs?: string[];
  status?: VerificationPack['status'];
}

export function makePack(id: string, options: PackOptions = {}): VerificationPack {
  const reportPath = options.reportPath ?? '.assay-p4.tap';
  const checks: VerificationPack['checks'] = [
    {
      id: 'check-acceptance',
      criterion_id: 'c-acceptance',
      provider: 'test',
      params: { profile: 'p4-test', expected_exit_code: 0 },
      expected_result: options.expectedResult ?? 'PASS',
      timeout_seconds: 60,
      side_effect: 'TEST_SIDE_EFFECTS',
      required: true,
    },
  ];
  const criteria: VerificationPack['criteria'] = [
    { id: 'c-acceptance', description: 'acceptance test passes', required: true, check_ids: ['check-acceptance'] },
  ];
  if (options.extraRequiredCheck) {
    checks.push({
      id: 'check-file',
      criterion_id: 'c-file',
      provider: 'file',
      params: { mode: 'exists', path: 'src/module.js' },
      expected_result: 'PASS',
      timeout_seconds: 10,
      side_effect: 'NONE',
      required: true,
    });
    criteria.push({ id: 'c-file', description: 'module exists', required: true, check_ids: ['check-file'] });
  }
  const pack: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: id,
    revision: options.revision ?? 1,
    task_id: id,
    task_goal: `P4 regression fixture ${id}`,
    contract_id: `${id}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**', 'maintainer-tests/**'], exclude: ['node_modules/**'] },
    fingerprint: {
      include: ['src/**', 'maintainer-tests/**', 'package.json'],
      exclude: [reportPath],
    },
    unverifiable: [{ id: 'u-manual', description: '人工语义判断', reason: '需要人工评审' }],
    criteria,
    invariants: [],
    checks,
    providers: {
      file: { max_file_bytes: 1048576 },
      test: {
        profiles: {
          'p4-test': {
            command: 'node',
            args:
              options.providerArgs ??
              ['--test', '--test-reporter=tap', `--test-reporter-destination=${reportPath}`, 'maintainer-tests/test.js'],
            env: {},
            timeout_seconds: 45,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: reportPath, required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: options.status ?? 'frozen',
    approved_by: 'P4 Fixture Maintainer',
    approved_at: '2026-12-13T12:00:00Z',
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

export async function writePack(directory: string, pack: VerificationPack): Promise<string> {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${pack.pack_id}.yaml`);
  await writeFile(file, stringify(pack, { lineWidth: 0 }), 'utf8');
  return file;
}

export async function runFixture(
  project: TestProject,
  packPath: string,
  workspace: string,
): Promise<CiResult> {
  return await runCi({
    config: project.config,
    packPath,
    workspace,
    isolate: false,
    policy: { spec_version: '0.1', block_on: [] },
  });
}

export const PASSING = {
  source: 'export function add(a, b) { return a + b; }',
  test: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/module.js';\ntest('adds', () => assert.equal(add(1, 2), 3));",
};

export const FAILING = {
  source: 'export function add(a, b) { return a - b; }',
  test: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/module.js';\ntest('adds', () => assert.equal(add(1, 2), 3));",
};