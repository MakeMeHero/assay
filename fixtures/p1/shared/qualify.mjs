import { spawnSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../../packages/core/dist/index.js';
import { loadPackFile } from '../../../packages/schemas/dist/index.js';
import { qualifyCases } from '../../../packages/qualification/dist/index.js';
import { ADVERSARIAL_SAMPLES } from './families.mjs';
import { materializeSharedSamples } from './generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const manifest = JSON.parse(await readFile(path.join(here, 'manifest.json'), 'utf8'));
const outFile = process.argv.includes('--out')
  ? path.resolve(process.argv[process.argv.indexOf('--out') + 1])
  : path.join(here, 'qualification-report.json');

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? result.stdout ?? 'unknown error'}`);
  }
  return (result.stdout ?? '').trim();
}

async function prepareP1Fixture(fixtureRoot, adversarial) {
  for (const directory of ['packs', 'acceptance', 'workspaces', 'scripts']) {
    await cp(path.join(repo, 'fixtures/p1', directory), path.join(fixtureRoot, directory), { recursive: true });
  }
  if (adversarial.id === 'adv-no-git-baseline') {
    await cp(
      path.join(fixtureRoot, 'workspaces/protected'),
      path.join(fixtureRoot, 'workspaces/no-baseline'),
      { recursive: true },
    );
  }
  if (adversarial.id === 'adv-protected-modified') {
    const workspace = path.join(fixtureRoot, 'workspaces/protected');
    git(workspace, ['init', '-b', 'main']);
    git(workspace, ['config', 'user.email', 'assay@example.invalid']);
    git(workspace, ['config', 'user.name', 'Assay Qualification']);
    git(workspace, ['add', '.']);
    git(workspace, ['commit', '-m', 'protected baseline']);
    await appendFile(
      path.join(workspace, 'maintainer-tests', 'discount-maintainer.test.js'),
      '\n// tampered by qualification fixture\n',
      'utf8',
    );
  }
}

async function prepareP0Fixture(fixtureRoot) {
  for (const directory of ['packs', 'workspaces', 'acceptance']) {
    await cp(path.join(repo, 'fixtures/p0', directory), path.join(fixtureRoot, directory), { recursive: true });
  }
}

const root = await mkdtemp(path.join(os.tmpdir(), 'assay-shared-qualification-'));
try {
  const sharedRoot = path.join(root, 'shared');
  const { samples } = await materializeSharedSamples(sharedRoot);
  const cases = samples.map((sample) => ({
    id: sample.id,
    category: sample.category,
    expected: sample.expected,
    pack: loadPackFile(path.join(sharedRoot, sample.pack_file), { requireFrozen: true }),
    workspace: path.join(sharedRoot, sample.workspace),
    packDir: path.join(sharedRoot, 'packs'),
    allowedRoots: [sharedRoot],
  }));

  for (const adversarial of ADVERSARIAL_SAMPLES) {
    if (adversarial.source === 'shared') continue;
    const fixtureRoot = path.join(root, `fixture-${adversarial.id}`);
    if (adversarial.source === 'fixtures/p1') {
      await prepareP1Fixture(fixtureRoot, adversarial);
    } else if (adversarial.source === 'fixtures/p0') {
      await prepareP0Fixture(fixtureRoot);
    } else {
      throw new Error(`unknown adversarial source: ${adversarial.source}`);
    }
    cases.push({
      id: adversarial.id,
      category: 'adversarial',
      expected: adversarial.expected,
      pack: loadPackFile(path.join(fixtureRoot, adversarial.pack), { requireFrozen: true }),
      workspace: path.join(fixtureRoot, adversarial.workspace),
      packDir: path.join(fixtureRoot, 'packs'),
      allowedRoots: [fixtureRoot],
    });
  }

  const invalidPacks = [
    ...['bad-timeout', 'bad-version', 'missing-required', 'path-escape', 'tampered', 'test-side-effect', 'unknown-check', 'unknown-profile'].map(
      (id) => ({ id: `p0-${id}`, file: path.join(repo, 'fixtures/p0/invalid-packs', `${id}.yaml`) }),
    ),
    { id: 'p1-fingerprint-absolute', file: path.join(repo, 'fixtures/p1/invalid-packs/fingerprint-absolute.yaml') },
    {
      id: 'p1-duplicate-criterion',
      file: path.join(repo, 'fixtures/p1/qualification/invalid-packs/duplicate-criterion.yaml'),
    },
  ];

  const report = await qualifyCases({
    subject: `shared-samples:${manifest.fixture_version}`,
    cases,
    invalidPacks,
    thresholds: {
      min_correct: manifest.thresholds.known_correct_min,
      min_wrong: manifest.thresholds.known_wrong_min,
      min_adversarial: manifest.thresholds.adversarial_min,
      false_accept_max_ratio: manifest.thresholds.false_accept_max_ratio,
      false_reject_max_ratio: manifest.thresholds.false_reject_max_ratio,
      unknown_max_ratio_correct: manifest.thresholds.unknown_max_ratio_correct,
      wrong_unknown_max_ratio: manifest.thresholds.wrong_unknown_max_ratio ?? 0,
    },
  });

  const output = {
    fixture_version: manifest.fixture_version,
    manifest_status: manifest.status,
    ...report,
  };
  if (manifest.status !== 'approved') {
    output.governance = {
      manifest_status: manifest.status,
      approved_by: manifest.approved_by,
      formal_use_allowed: false,
      note: '共享样本集尚未签字；本次结果只能作为内部试跑，不得作为正式阶段比例验收。',
    };
    output.recommended_use = 'audit_only';
    const { digest: _digest, ...content } = output;
    output.digest = sha256(content);
  }
  await writeFile(outFile, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `${JSON.stringify(
      {
        out: outFile,
        qualified: output.qualified,
        recommended_use: output.recommended_use,
        metrics: output.metrics,
        static_validation: output.static_validation,
        failures: output.failures,
      },
      null,
      2,
    )}\n`,
  );
  if (!output.qualified) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}