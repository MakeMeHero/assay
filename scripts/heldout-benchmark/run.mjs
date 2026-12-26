#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { newId } from '@assay/core';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier, ensurePytestEnvironment } from '@assay/runtime';
import { loadPackDocument } from '@assay/schemas';
import { materializeSample } from './git-source.mjs';
import {
  BENCHMARK_VERSION,
  REPO_ROOT,
  REQUIRED_PROVIDERS,
  buildExecutionPack,
  checkMinimumSamples,
  manifestDigest,
  reportMetricsPass,
  runnerSourceDigest,
  sha256Text,
  summarizeBenchmark,
  verifyPreregistration,
} from './lib.mjs';
import { canonicalJson } from '@assay/core';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const manifestFile = path.resolve(option('--manifest', option('--samples', path.join(REPO_ROOT, 'fixtures', 'heldout', 'manifest.json'))));
const preregFile = path.resolve(option('--prereg', path.join(REPO_ROOT, 'fixtures', 'heldout', 'preregistration.json')));
const outFile = path.resolve(option('--out', path.join(REPO_ROOT, 'fixtures', 'heldout', 'real-report.json')));
const journalFile = path.resolve(option('--journal', path.join(outFile + '.journal.jsonl')));
const reposDir = path.resolve(option('--repos', path.join(path.dirname(manifestFile), 'repos')));
const concurrency = Math.max(1, Math.min(16, Number(option('--concurrency', '4'))));
const smoke = process.argv.includes('--smoke');

if (!smoke && !option('--prereg-commit', '')) throw new Error('--prereg-commit is required for formal held-out execution');
if (existsSync(outFile)) throw new Error(`refusing to overwrite an existing held-out report (single-run rule): ${outFile}`);
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const preRegistration = JSON.parse(readFileSync(preregFile, 'utf8'));
const preregOk = verifyPreregistration({ manifest, preRegistration });
if (!preregOk.ok) throw new Error(`pre-registration verification failed: ${preregOk.issues.join(', ')}`);

const preregCommit = option('--prereg-commit', '');
let preregCommitVerified = false;
if (preregCommit) {
  const shown = spawnSync('git', ['show', `${preregCommit}:fixtures/heldout/preregistration.json`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (shown.status !== 0) throw new Error(`cannot read preregistration commit ${preregCommit}: ${shown.stderr}`);
  preregCommitVerified = canonicalJson(JSON.parse(shown.stdout)) === canonicalJson(preRegistration);
  if (!preregCommitVerified) throw new Error('pre-registration file differs from its claimed Git commit');
}

const tree = spawnSync('git', ['rev-parse', 'HEAD:packages'], { cwd: REPO_ROOT, encoding: 'utf8', shell: false });
if (tree.status !== 0 || tree.stdout.trim() !== preRegistration.packages_tree_oid) {
  throw new Error('packages tree changed after pre-registration; refusing to unseal under a different runtime tree');
}
const headCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', shell: false }).stdout.trim();
const pythonEnv = ensurePytestEnvironment({
  basePython: option('--python', process.env.ASSAY_PYTHON),
});
if (pythonEnv.python_version !== preRegistration.python.version || pythonEnv.pytest_version !== preRegistration.python.pytest) {
  throw new Error(`Python/pytest version differs from pre-registration: ${pythonEnv.python_version}/${pythonEnv.pytest_version}`);
}

mkdirSync(path.dirname(outFile), { recursive: true });
const startedAt = new Date().toISOString();
const attemptId = newId('heldout');
appendFileSync(journalFile, `${JSON.stringify({ event: 'STARTED', attempt_id: attemptId, at: startedAt, manifest_digest: manifestDigest(manifest), preregistration_digest: preRegistration.preregistration_digest, prereg_commit: preregCommit || null, head_commit: headCommit })}\n`, 'utf8');

const requestedWorkRoot = path.resolve(option('--work-root', path.join(os.tmpdir(), 'assay-heldout-runs')));
const workRoot = path.join(requestedWorkRoot, attemptId);
const relativeWork = path.relative(REPO_ROOT, workRoot);
if (relativeWork === '' || (!relativeWork.startsWith('..') && !path.isAbsolute(relativeWork))) {
  throw new Error(`work root must be outside repository to avoid outer git apply context: ${workRoot}`);
}
mkdirSync(workRoot, { recursive: true });
const results = new Array(manifest.samples.length);
let cursor = 0;
let completed = 0;
const sourceDigest = runnerSourceDigest();

async function runSample(index, sample) {
  const started = Date.now();
  const sampleRoot = path.join(workRoot, `s-${index}`);
  const workspace = path.join(sampleRoot, 'workspace');
  const pack = loadPackDocument(buildExecutionPack(sample, pythonEnv.command, pythonEnv.env));
  const recipeDigest = sha256Text(canonicalJson(sample));
  try {
    materializeSample(sample, reposDir, workspace, { withGitBaseline: true, applyPostBaseline: true });
    const store = new EvidenceStore(path.join(sampleRoot, 'evidence'), [workspace], pack.evidence_policy.max_payload_bytes);
    await store.init();
    const outcome = await new Verifier({
      pack,
      workspace,
      allowedRoots: [workspace],
      packDir: sampleRoot,
      runId: newId('run'),
      evidenceStore: store,
      providers: createDefaultProviders(),
    }).run();
    const providers = [...new Set(outcome.outcomes.flatMap((item) => item.evidence.map((evidence) => evidence.provider)))].sort();
    results[index] = {
      id: sample.id,
      category: sample.category,
      expected_outcome: sample.expected_outcome,
      verdict: outcome.verdict.verdict,
      status: 'EXECUTED',
      duration_ms: Date.now() - started,
      pack_digest: pack.digest,
      source_pack_recipe_digest: recipeDigest,
      workspace_fingerprint: outcome.verdict.evidence_scope.workspace_fingerprint,
      freshness: outcome.verdict.evidence_scope.freshness,
      providers,
      checks: outcome.outcomes.map((item) => ({
        id: item.check.id,
        provider: item.check.provider,
        result: item.record.result,
        execution_status: item.record.execution_status,
        reason: item.record.reason.slice(0, 1000),
      })),
    };
  } catch (error) {
    results[index] = {
      id: sample.id,
      category: sample.category,
      expected_outcome: sample.expected_outcome,
      verdict: 'UNKNOWN',
      status: 'ERROR',
      duration_ms: Date.now() - started,
      pack_digest: pack.digest,
      source_pack_recipe_digest: recipeDigest,
      providers: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    // Per-sample workspaces stay outside the repository for audit and explicit later cleanup.
    completed += 1;
    if (completed % 25 === 0 || completed === manifest.samples.length) {
      process.stderr.write(`held-out progress: ${completed}/${manifest.samples.length} (outcomes withheld until completion)\n`);
    }
  }
}

async function worker() {
  while (true) {
    const index = cursor;
    cursor += 1;
    if (index >= manifest.samples.length) return;
    await runSample(index, manifest.samples[index]);
  }
}

let fatalError = null;
try {
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
} catch (error) {
  fatalError = error instanceof Error ? error.message : String(error);
}

const summary = summarizeBenchmark(manifest, results, preRegistration.thresholds);
const minimumIssues = checkMinimumSamples(summary, preRegistration.minimum_samples);
const providersOk = results.every((result) => result && REQUIRED_PROVIDERS.every((provider) => result.providers?.includes(provider)));
const finishedAt = new Date().toISOString();
const report = {
  schema: 'assay-heldout-report-v1',
  mode: smoke ? 'SMOKE_NOT_EVIDENCE' : 'HELD_OUT',
  benchmark_version: BENCHMARK_VERSION,
  attempt_id: attemptId,
  started_at: startedAt,
  finished_at: finishedAt,
  manifest_digest: manifestDigest(manifest),
  preregistration_digest: preRegistration.preregistration_digest,
  preregistration: { file: 'fixtures/heldout/preregistration.json', commit: preregCommit || null, git_content_verified: preregCommitVerified, github_url: preregCommit ? `https://github.com/MakeMeHero/assay/commit/${preregCommit}` : null },
  runner_source_digest: sourceDigest,
  head_commit_at_run: headCommit,
  packages_tree_oid: tree.stdout.trim(),
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    python_version: pythonEnv.python_version,
    pytest_version: pythonEnv.pytest_version,
    python_command: pythonEnv.command,
    python_env: pythonEnv.env,
    concurrency,
    work_root: workRoot,
    work_root_outside_repository: true,
    runner: 'Assay Verifier + first-party File/Git/Test providers',
  },
  minimum_samples: preRegistration.minimum_samples,
  thresholds: preRegistration.thresholds,
  counts: summary.distribution.category,
  distribution: summary.distribution,
  metrics: summary.metrics,
  custody_and_blinding: {
    pre_registered_before_unseal: Boolean(preregCommitVerified),
    external_organization_custody: false,
    labels_from_assay: false,
    samples_from_external_public_repositories: true,
    outcomes_withheld_until_completion: true,
  },
  results,
  minimum_sample_issues: minimumIssues,
  providers_complete: providersOk,
  ok: !fatalError && reportMetricsPass(summary) && minimumIssues.length === 0 && providersOk && (smoke || preregCommitVerified),
};
if (fatalError) report.fatal_error = fatalError;

writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
appendFileSync(journalFile, `${JSON.stringify({ event: 'FINISHED', attempt_id: attemptId, at: finishedAt, ok: report.ok, report_sha256: sha256Text(JSON.stringify(report)), manifest_digest: report.manifest_digest })}\n`, 'utf8');

console.log(JSON.stringify({ ok: report.ok, report: outFile, counts: report.counts, metrics: report.metrics, distribution: report.distribution }, null, 2));
process.exit(report.ok ? 0 : 1);
