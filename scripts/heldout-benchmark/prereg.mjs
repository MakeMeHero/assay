#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensurePytestEnvironment } from '@assay/runtime';
import { makePreregistration, REPO_ROOT } from './lib.mjs';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const manifestArgument = option('--manifest', '');
if (!manifestArgument) throw new Error('--manifest is required');
const manifestFile = path.resolve(manifestArgument);
const outFile = path.resolve(option('--out', path.join(REPO_ROOT, 'fixtures', 'heldout', 'preregistration.json')));
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const python = ensurePytestEnvironment({ basePython: option('--python', process.env.ASSAY_PYTHON) });
const tree = spawnSync('git', ['rev-parse', 'HEAD:packages'], { cwd: REPO_ROOT, encoding: 'utf8', shell: false });
if (tree.status !== 0) throw new Error('cannot compute HEAD:packages tree OID');

const preregistration = makePreregistration({
  manifest,
  minimums: {
    known_good: Number(option('--min-good', '80')),
    negative_total: Number(option('--min-negative', '385')),
    repositories: Number(option('--min-repos', '6')),
    per_repo_known_good: Number(option('--per-repo-good', '3')),
    per_repo_known_bad: Number(option('--per-repo-bad', '5')),
    historical_known_bad: Number(option('--min-historical-bad', '30')),
  },
  thresholds: {
    false_allow_upper_95: 0.01,
    false_reject_upper_95: 0.05,
    unknown_known_good_upper_95: 0.10,
    known_bad_failed_lower_95: 0.80,
  },
  packagesTreeOid: tree.stdout.trim(),
  pythonVersion: python.python_version,
  pytestVersion: python.pytest_version,
  createdAt: new Date().toISOString(),
});
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(preregistration, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ out: outFile, preregistration_digest: preregistration.preregistration_digest, manifest_digest: preregistration.manifest_digest }, null, 2));
