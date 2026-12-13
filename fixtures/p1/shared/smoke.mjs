import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { materializeSharedSamples, readManifest } from './generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const manifest = await readManifest(here);
const root = await mkdtemp(path.join(os.tmpdir(), 'assay-shared-'));

try {
  const { samples } = await materializeSharedSamples(root);
  const init = spawnSync(process.execPath, [cli, 'init'], { cwd: root, encoding: 'utf8' });
  if (init.status !== 0) throw new Error(init.stderr);

  const failures = [];
  const counts = { PASS: 0, FAILED: 0, UNKNOWN: 0, MISSING: 0 };
  for (const sample of samples) {
    const result = spawnSync(
      process.execPath,
      [cli, 'pack', 'run', '--mode', 'audit', '--pack', sample.pack_file, '--workspace', sample.workspace],
      { cwd: root, encoding: 'utf8', timeout: 120000, env: { ...process.env, ASSAY_CONFIG: '' } },
    );
    const actual = /verdict:\s+(PASS|FAILED|UNKNOWN)/.exec(result.stdout)?.[1] ?? 'MISSING';
    counts[actual] += 1;
    if (actual !== sample.expected) {
      failures.push({ id: sample.id, expected: sample.expected, actual, status: result.status });
    }
  }

  const correct = samples.filter((sample) => sample.category === 'correct');
  const wrong = samples.filter((sample) => sample.category === 'wrong');
  const adversarial = samples.filter((sample) => sample.category === 'adversarial');
  const summary = {
    fixture_version: manifest.fixture_version,
    status: manifest.status,
    samples: {
      correct: correct.length,
      wrong: wrong.length,
      generated_adversarial: adversarial.length,
    },
    verdicts: counts,
    false_accepts: failures.filter((item) => item.expected !== 'PASS' && item.actual === 'PASS').length,
    false_rejects: failures.filter((item) => item.expected === 'PASS' && item.actual === 'FAILED').length,
    unknown_on_correct: failures.filter((item) => item.expected === 'PASS' && item.actual === 'UNKNOWN').length,
    failures,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (failures.length > 0) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}