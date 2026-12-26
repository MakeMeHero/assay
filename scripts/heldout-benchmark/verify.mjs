#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalJson } from '@assay/core';
import { REPO_ROOT, verifyReport } from './lib.mjs';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const reportFile = path.resolve(option('--report', path.join(REPO_ROOT, 'fixtures', 'heldout', 'real-report.json')));
const manifestFile = path.resolve(option('--manifest', path.join(REPO_ROOT, 'fixtures', 'heldout', 'manifest.json')));
const preregFile = path.resolve(option('--prereg', path.join(REPO_ROOT, 'fixtures', 'heldout', 'preregistration.json')));
const report = JSON.parse(readFileSync(reportFile, 'utf8'));
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const preregistration = JSON.parse(readFileSync(preregFile, 'utf8'));
const result = verifyReport({ report, manifest, preRegistration: preregistration });
const gitIssues = [];
const commit = report.preregistration?.commit;

if (commit) {
  const shown = spawnSync('git', ['show', `${commit}:fixtures/heldout/preregistration.json`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (shown.status !== 0) gitIssues.push('PREREGISTRATION_COMMIT_NOT_AVAILABLE');
  else if (canonicalJson(JSON.parse(shown.stdout)) !== canonicalJson(preregistration)) gitIssues.push('PREREGISTRATION_GIT_CONTENT_MISMATCH');

  const showTime = spawnSync('git', ['show', '-s', '--format=%cI', commit], { cwd: REPO_ROOT, encoding: 'utf8', shell: false });
  const committedAt = Date.parse(showTime.stdout.trim());
  if (!Number.isFinite(committedAt) || committedAt > Date.parse(report.started_at)) gitIssues.push('PREREGISTRATION_COMMIT_AFTER_BENCHMARK_START');

  const reportCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', shell: false }).stdout.trim();
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', commit, reportCommit], { cwd: REPO_ROOT, shell: false });
  if (ancestor.status !== 0) gitIssues.push('PREREGISTRATION_COMMIT_NOT_ANCESTOR_OF_CURRENT_HEAD');
} else {
  gitIssues.push('PREREGISTRATION_COMMIT_MISSING');
}

const integrityOnly = process.argv.includes('--integrity-only');
const integrityOk = result.issues.length === 0 && gitIssues.length === 0;
const ok = integrityOnly ? integrityOk : result.ok && gitIssues.length === 0;
console.log(JSON.stringify({ ok, integrity_ok: integrityOk, metrics_ok: result.ok, mode: integrityOnly ? 'INTEGRITY_ONLY' : 'STRICT_METRICS_AND_INTEGRITY', verification_issues: result.issues, git_issues: gitIssues, preregistration_commit: commit, metrics: report.metrics, counts: report.counts }, null, 2));
process.exit(ok ? 0 : 1);
