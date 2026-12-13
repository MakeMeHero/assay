import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { computePackDigest } from '../../../packages/core/dist/index.js';
import { FAMILIES } from './families.mjs';

const RUNNER = `import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const workspace = process.env.ASSAY_WORKSPACE;
if (!workspace) throw new Error('ASSAY_WORKSPACE is required');
const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const moduleUrl = pathToFileURL(path.join(workspace, 'src', 'module.js')).href;

function decode(value) {
  if (value && typeof value === 'object' && value.__special === 'NaN') return Number.NaN;
  if (value && typeof value === 'object' && value.__special === 'Infinity') return Number.POSITIVE_INFINITY;
  return value;
}

for (const item of cases) {
  test(item.name, async () => {
    const mod = await import(moduleUrl);
    const fn = mod[item.call];
    if (typeof fn !== 'function') throw new Error('missing export: ' + item.call);
    const args = item.args.map(decode);
    if (item.expect.throws) {
      assert.throws(() => fn(...args), new RegExp(item.expect.throws));
      return;
    }
    if ('deepEquals' in item.expect) {
      assert.deepEqual(fn(...args), item.expect.deepEquals);
      return;
    }
    assert.equal(fn(...args), item.expect.equals);
  });
}
`;

async function writeWorkspace(directory, source, cases) {
  await mkdir(path.join(directory, 'src'), { recursive: true });
  await mkdir(path.join(directory, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(directory, 'src', 'module.js'), `${source}\n`, 'utf8');
  await writeFile(path.join(directory, 'maintainer-tests', 'run-cases.mjs'), RUNNER, 'utf8');
  await writeFile(path.join(directory, 'maintainer-tests', 'cases.json'), `${JSON.stringify(cases, null, 2)}\n`, 'utf8');
  await writeFile(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: `shared-${path.basename(directory)}`, private: true, type: 'module' }, null, 2)}\n`,
    'utf8',
  );
}

function makePack({ id, goal, profile, minTests, reportPath = '.assay-shared.tap', reportFormat = 'tap' }) {
  const pack = {
    spec_version: '0.2.0',
    pack_id: `shared-${id}`,
    revision: 1,
    task_id: `shared-${id}`,
    task_goal: goal,
    contract_id: `shared-${id}-contract`,
    goal_revision: 1,
    scope: { include: ['src/**', 'maintainer-tests/**'], exclude: ['node_modules/**'] },
    fingerprint: {
      include: ['src/**', 'maintainer-tests/**', 'package.json'],
      exclude: [reportPath],
    },
    unverifiable: [
      {
        id: 'u-manual-review',
        description: '目标语义是否符合产品预期',
        reason: '模板只能验证可执行用例，语义需要人工评审',
      },
    ],
    criteria: [
      {
        id: 'c-maintainer-acceptance',
        description: goal,
        required: true,
        check_ids: ['check-maintainer-test'],
      },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-maintainer-test',
        criterion_id: 'c-maintainer-acceptance',
        provider: 'test',
        params: { profile, expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 120,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          [profile]: {
            command: 'node',
            args: [
              '--test',
              '--test-reporter=tap',
              `--test-reporter-destination=${reportPath}`,
              'maintainer-tests/run-cases.mjs',
            ],
            env: {},
            timeout_seconds: 90,
            allow_network: false,
            min_tests: minTests,
            report: { format: reportFormat, path: reportPath, required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'Shared Sample Fixture (proposed)',
    approved_at: '2026-12-13T12:30:00+08:00',
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

async function writeAdversarial(root) {
  const definitions = [
    {
      id: 'adv-report-missing',
      goal: '必需测试报告缺失必须判 UNKNOWN',
      args: ['-e', 'process.exit(0)'],
    },
    {
      id: 'adv-report-parse-error',
      goal: '测试报告不可解析必须判 UNKNOWN',
      args: ['-e', "require('node:fs').writeFileSync('.assay-shared.tap', 'not json')"],
      reportFormat: 'json',
    },
    {
      id: 'adv-runner-exit-mismatch',
      goal: '报告全通过但退出码非零必须判 UNKNOWN',
      args: [
        '-e',
        "require('node:fs').writeFileSync('.assay-shared.tap', 'TAP version 13\\n1..2\\nok 1 - a\\nok 2 - b\\n'); process.exit(1)",
      ],
      minTests: 2,
    },
  ];
  const samples = [];
  for (const definition of definitions) {
    const workspace = path.join(root, 'workspaces', definition.id);
    await mkdir(path.join(workspace, 'src'), { recursive: true });
    await writeFile(path.join(workspace, 'src', 'module.js'), 'export const ok = true;\n', 'utf8');
    await writeFile(
      path.join(workspace, 'package.json'),
      `${JSON.stringify({ name: definition.id, private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    );
    const pack = makePack({
      id: definition.id,
      goal: definition.goal,
      profile: definition.id,
      minTests: definition.minTests ?? 1,
      reportFormat: definition.reportFormat ?? 'tap',
    });
    // The adversarial profiles execute the inline script instead of the shared runner.
    pack.providers.test.profiles[definition.id].args = definition.args;
    pack.digest = computePackDigest(pack);
    await writeFile(
      path.join(root, 'packs', `${definition.id}.yaml`),
      stringify(pack, { lineWidth: 0 }),
      'utf8',
    );
    samples.push({
      id: definition.id,
      category: 'adversarial',
      pack_id: pack.pack_id,
      pack_file: `packs/${definition.id}.yaml`,
      workspace: `workspaces/${definition.id}`,
      expected: 'UNKNOWN',
      goal: definition.goal,
    });
  }
  return samples;
}

export async function materializeSharedSamples(target) {
  const root = path.resolve(target);
  await rm(root, { recursive: true, force: true });
  await mkdir(path.join(root, 'workspaces'), { recursive: true });
  await mkdir(path.join(root, 'packs'), { recursive: true });

  const samples = [];
  for (const family of FAMILIES) {
    for (const variant of ['correct', 'wrong']) {
      const id = `${family.id}-${variant}`;
      const workspace = path.join(root, 'workspaces', id);
      await writeWorkspace(workspace, family[variant], family.cases);
      samples.push({
        id,
        category: variant,
        family: family.id,
        pack_id: `shared-${family.id}`,
        pack_file: `packs/${family.id}.yaml`,
        workspace: `workspaces/${id}`,
        expected: variant === 'correct' ? 'PASS' : 'FAILED',
        goal: family.goal,
      });
    }
    const pack = makePack({
      id: family.id,
      goal: family.goal,
      profile: `shared-${family.id}`,
      minTests: family.cases.length,
    });
    await writeFile(path.join(root, 'packs', `${family.id}.yaml`), stringify(pack, { lineWidth: 0 }), 'utf8');
  }

  samples.push(...(await writeAdversarial(root)));
  return { root, samples };
}

export async function readManifest(sharedDirectory) {
  return JSON.parse(await readFile(path.join(sharedDirectory, 'manifest.json'), 'utf8'));
}