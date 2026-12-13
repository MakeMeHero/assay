import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackDigest } from '../../packages/core/dist/index.js';
import { EvidenceStore } from '../../packages/runtime/dist/index.js';
import { Store } from '../../packages/storage/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const reportFile = path.join(here, 'dod-report.json');
const manifest = JSON.parse(await readFile(path.join(here, 'manifest.json'), 'utf8'));

function run(cwd, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runId(output) {
  const match = /run_[0-9a-f]{32}/.exec(output);
  if (!match) throw new Error(`run id missing from output:\n${output}`);
  return match[0];
}

function withStore(project, action) {
  const store = new Store(path.join(project, '.assay', 'assay.db'));
  try {
    return action(store);
  } finally {
    store.close();
  }
}

const results = [];
async function step(id, action) {
  try {
    const detail = await action();
    results.push({ id, ok: true, detail });
    return detail;
  } catch (error) {
    results.push({ id, ok: false, error: error.message });
    throw error;
  }
}

const FINGERPRINT_PATTERN = /^whf-1:[a-f0-9]{64}$/;
let project = '';
let baseFingerprint = '';
let report;

try {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build`);

  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p1-dod-'));
  project = path.join(root, 'project');
  for (const directory of ['packs', 'acceptance', 'workspaces', 'invalid-packs', 'scripts']) {
    await cp(path.join(here, directory), path.join(project, directory), { recursive: true });
  }
  await cp(path.join(project, 'workspaces/base'), path.join(project, 'workspaces/base-copy'), { recursive: true });

  await step('init', async () => {
    const result = run(project, ['init']);
    if (result.status !== 0) throw new Error(result.stderr);
    return { exit: result.status };
  });

  await step('lint-valid-and-invalid-packs', async () => {
    const valid = run(project, ['pack', 'lint', 'packs/clean.yaml', '--workspace', 'workspaces/base']);
    if (valid.status !== 0) throw new Error(valid.stderr);
    for (const item of manifest.invalid_packs) {
      const result = run(project, ['pack', 'lint', item.file, '--workspace', 'workspaces/base']);
      if (result.status !== 3) throw new Error(`${item.file} did not fail with exit 3`);
      if (!result.stderr.includes(item.expected_path)) {
        throw new Error(`${item.file} did not report ${item.expected_path}`);
      }
    }
    return { valid: 'packs/clean.yaml', invalid: manifest.invalid_packs.map((item) => item.file) };
  });

  await step('clean-pass-with-fresh-evidence', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/base']);
    if (result.status !== 0) throw new Error(`expected exit 0\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const detail = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'PASS') throw new Error('verdict is not PASS');
      const scope = verdict.evidence_scope;
      if (scope.freshness !== 'FRESH') throw new Error(`freshness is ${scope.freshness}, expected FRESH`);
      if (!FINGERPRINT_PATTERN.test(scope.workspace_fingerprint ?? '')) {
        throw new Error(`verdict fingerprint is invalid: ${String(scope.workspace_fingerprint)}`);
      }
      if (scope.fingerprint_version !== 'whf-1') throw new Error('fingerprint_version is not whf-1');
      if (!/^sha256:[a-f0-9]{64}$/.test(scope.fingerprint_scope_digest ?? '')) {
        throw new Error('fingerprint_scope_digest is invalid');
      }
      const evidence = store.listEvidenceForRun(id);
      const testEvidence = evidence.find((item) => item.provider === 'test');
      if (!testEvidence) throw new Error('test evidence is missing');
      if (testEvidence.workspace_fingerprint !== scope.workspace_fingerprint) {
        throw new Error('test evidence fingerprint does not match the verdict fingerprint');
      }
      const fingerprints = store.listFingerprints(id);
      if (fingerprints.length < 1) throw new Error('fingerprint record is missing');
      const linked = fingerprints.find((item) => item.evidence_id === testEvidence.evidence_id);
      if (!linked) throw new Error('fingerprint record is not linked to test evidence');
      if (linked.fingerprint !== scope.workspace_fingerprint) {
        throw new Error('fingerprint record does not match the verdict fingerprint');
      }
      baseFingerprint = scope.workspace_fingerprint;
      return {
        run_id: id,
        verdict: verdict.verdict,
        freshness: scope.freshness,
        fingerprint: scope.workspace_fingerprint,
        fingerprint_records: fingerprints.length,
        coverage_gaps: scope.fingerprint_coverage_gaps,
      };
    });
    const evidenceStore = new EvidenceStore(path.join(project, '.assay', 'evidence'), [], 1048576);
    for (const item of withStore(project, (store) => store.listEvidenceForRun(id))) {
      await evidenceStore.readVerified(item);
    }
    return detail;
  });

  await step('fingerprint-stable-across-runs', async () => {
    const result = run(project, ['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/base']);
    if (result.status !== 0) throw new Error(`expected exit 0\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'PASS') throw new Error('verdict is not PASS');
      if (verdict.evidence_scope.workspace_fingerprint !== baseFingerprint) {
        throw new Error('repeated run produced a different fingerprint');
      }
      return { run_id: id, fingerprint: verdict.evidence_scope.workspace_fingerprint, stable: true };
    });
  });

  await step('defect-failed-by-maintainer-test', async () => {
    const result = run(project, ['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/defective']);
    if (result.status !== 1) throw new Error(`expected exit 1\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'FAILED') throw new Error('verdict is not FAILED');
      const check = store.getReport(id)?.checks.find((item) => item.check_id === 'check-maintainer-test');
      if (check?.result !== 'FAIL') throw new Error('real test failure did not produce FAIL');
      if (verdict.evidence_scope.freshness !== 'FRESH') {
        throw new Error(`freshness is ${verdict.evidence_scope.freshness}, expected FRESH`);
      }
      return {
        run_id: id,
        verdict: verdict.verdict,
        check_result: check.result,
        freshness: verdict.evidence_scope.freshness,
      };
    });
  });

  await step('concurrent-change-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/concurrent.yaml', '--workspace', 'workspaces/base']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      const check = store.getReport(id)?.checks.find((item) => item.check_id === 'check-maintainer-test');
      if (!check || !check.reason.includes('WORKSPACE_CHANGED_DURING_TEST')) {
        throw new Error(`reason lacks WORKSPACE_CHANGED_DURING_TEST: ${check?.reason}`);
      }
      if (verdict.evidence_scope.freshness !== 'STALE') {
        throw new Error(`freshness is ${verdict.evidence_scope.freshness}, expected STALE`);
      }
      return {
        run_id: id,
        verdict: verdict.verdict,
        reason: check.reason,
        freshness: verdict.evidence_scope.freshness,
      };
    });
  });

  await step('stale-evidence-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/stale.yaml', '--workspace', 'workspaces/base']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      if (verdict.evidence_scope.freshness !== 'STALE') {
        throw new Error(`freshness is ${verdict.evidence_scope.freshness}, expected STALE`);
      }
      const reportData = store.getReport(id);
      const first = reportData?.checks.find((item) => item.check_id === 'check-first-test');
      const second = reportData?.checks.find((item) => item.check_id === 'check-second-test');
      if (!first?.reason.includes('STALE_EVIDENCE')) {
        throw new Error(`first check reason lacks STALE_EVIDENCE: ${first?.reason}`);
      }
      if (!second?.reason.includes('WORKSPACE_CHANGED_DURING_TEST')) {
        throw new Error(`second check reason lacks WORKSPACE_CHANGED_DURING_TEST: ${second?.reason}`);
      }
      const fingerprints = store.listFingerprints(id);
      if (fingerprints.length !== 2) throw new Error(`expected 2 fingerprint records, got ${fingerprints.length}`);
      return {
        run_id: id,
        verdict: verdict.verdict,
        freshness: verdict.evidence_scope.freshness,
        first_reason: first.reason,
        second_reason: second.reason,
        fingerprint_records: fingerprints.length,
      };
    });
  });

  await step('same-size-content-change-with-restored-mtime', async () => {
    const first = run(project, ['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/base-copy']);
    if (first.status !== 0) throw new Error(`expected exit 0\n${first.stdout}${first.stderr}`);
    const firstId = runId(first.stdout);
    const before = withStore(project, (store) => store.getVerdict(firstId)?.evidence_scope.workspace_fingerprint ?? '');

    const file = path.join(project, 'workspaces', 'base-copy', 'src', 'discount.js');
    const info = await stat(file);
    const original = await readFile(file, 'utf8');
    const changed = original.replace('price must be', 'Price must be');
    if (changed === original || changed.length !== original.length) {
      throw new Error('same-size fixture mutation did not apply');
    }
    await writeFile(file, changed, 'utf8');
    await utimes(file, info.atime, info.mtime);

    const second = run(project, ['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/base-copy']);
    if (second.status !== 0) throw new Error(`expected exit 0\n${second.stdout}${second.stderr}`);
    const secondId = runId(second.stdout);
    const after = withStore(project, (store) => store.getVerdict(secondId)?.evidence_scope.workspace_fingerprint ?? '');
    if (!FINGERPRINT_PATTERN.test(before) || !FINGERPRINT_PATTERN.test(after)) {
      throw new Error('fingerprint missing in content-change scenario');
    }
    if (before === after) throw new Error('same-size content change with restored mtime did not change the fingerprint');
    return { before, after, changed: true };
  });

  await step('frozen-pack-digests', async () => {
    const checked = withStore(project, (store) => manifest.packs.map((item) => {
      const pack = store.getPackSnapshot(item.pack_id, item.revision);
      if (!pack) throw new Error(`pack missing from store: ${item.pack_id}`);
      if (pack.digest !== item.digest) throw new Error(`digest mismatch for ${item.pack_id}`);
      if (computePackDigest(pack) !== item.digest) throw new Error(`recomputed digest mismatch for ${item.pack_id}`);
      return { pack_id: item.pack_id, digest: item.digest };
    }));
    return { packs: checked };
  });

  report = {
    ok: results.every((item) => item.ok),
    fixture_version: manifest.fixture_version,
    generated_at: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    summary: {
      steps: results.length,
      passed: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      platform_scope: `${process.platform} executed in this run; P1-A freshness DoD requires Windows and Linux runs`,
    },
    automated_injections: manifest.automated_injections,
    steps: results,
  };
} catch (error) {
  report = {
    ok: false,
    fixture_version: manifest.fixture_version,
    generated_at: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    error: error.message,
    steps: results,
    automated_injections: manifest.automated_injections,
  };
  process.exitCode = 1;
} finally {
  if (project) await rm(path.dirname(project), { recursive: true, force: true });
  if (report) {
    const baselinePath = path.join(here, 'baseline-sha256.json');
    if (existsSync(baselinePath)) {
      const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
      report.fixture_aggregate_digest = baseline.aggregate_digest;
    }
    await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify(report.summary ?? { ok: report.ok, error: report.error })}\n`);
  }
}