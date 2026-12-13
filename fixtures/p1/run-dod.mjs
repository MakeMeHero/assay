import { spawnSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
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

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? result.stdout ?? 'unknown error'}`);
  }
  return (result.stdout ?? '').trim();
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

async function payloadOf(project, evidence) {
  const evidenceStore = new EvidenceStore(path.join(project, '.assay', 'evidence'), [], 1048576);
  return (await evidenceStore.readVerified(evidence)).payload;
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
let cleanRunId = '';
let defectRunId = '';
let report;

try {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build`);

  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p1-dod-'));
  project = path.join(root, 'project');
  for (const directory of ['packs', 'acceptance', 'workspaces', 'invalid-packs', 'scripts']) {
    await cp(path.join(here, directory), path.join(project, directory), { recursive: true });
  }
  await cp(path.join(project, 'workspaces/base'), path.join(project, 'workspaces/base-copy'), { recursive: true });
  await cp(path.join(project, 'workspaces/protected'), path.join(project, 'workspaces/no-baseline'), { recursive: true });
  await cp(path.join(project, 'workspaces/dependent'), path.join(project, 'workspaces/dependent-git'), { recursive: true });

  await step('init', async () => {
    const result = run(project, ['init']);
    if (result.status !== 0) throw new Error(result.stderr);
    return { exit: result.status };
  });

  await step('init-protected-git-baseline', async () => {
    const workspace = path.join(project, 'workspaces', 'protected');
    git(workspace, ['init', '-b', 'main']);
    git(workspace, ['config', 'user.email', 'assay@example.invalid']);
    git(workspace, ['config', 'user.name', 'Assay Fixture']);
    git(workspace, ['add', '.']);
    git(workspace, ['commit', '-m', 'protected baseline']);
    return { head: git(workspace, ['rev-parse', 'HEAD']) };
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
    cleanRunId = id;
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
    defectRunId = id;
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

  await step('report-v1-four-sections', async () => {
    const clean = run(project, ['report', 'show', cleanRunId]);
    if (clean.status !== 0) throw new Error(`expected exit 0\n${clean.stdout}${clean.stderr}`);
    for (const header of ['① 已独立验证', '② 仅 Agent 自述', '③ 无法自动验证', '④ 失败或未知']) {
      if (!clean.stdout.includes(header)) throw new Error(`report v1 is missing section: ${header}`);
    }
    if (!clean.stdout.includes('u-manual-business-semantics')) {
      throw new Error('report v1 section ③ does not include the Pack unverifiable requirement');
    }
    if (!/④ 失败或未知 \(0\)\n  无/.test(clean.stdout)) {
      throw new Error('report v1 section ④ should be empty for a PASS run');
    }

    const failed = run(project, ['report', 'show', defectRunId]);
    if (failed.status !== 1) throw new Error(`expected exit 1\n${failed.stdout}${failed.stderr}`);
    if (!failed.stdout.includes('check-maintainer-test')) {
      throw new Error('report v1 section ④ does not name the failing check');
    }
    if (!failed.stdout.includes('suggestion:')) {
      throw new Error('report v1 section ④ does not provide a suggestion');
    }
    return { clean_sections: true, failure_suggestion: true };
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

  await step('lockfile-change-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/lockfile-change.yaml', '--workspace', 'workspaces/dependent']);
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
      // Each record holds the fingerprint taken before that test ran; the lockfile changes after the tests.
      if (fingerprints[0].fingerprint !== first.evidence.find((item) => item.provider === 'test')?.workspace_fingerprint) {
        throw new Error('fingerprint record is not linked to the first test evidence');
      }
      if (verdict.evidence_scope.workspace_fingerprint === fingerprints[0].fingerprint) {
        throw new Error('an uncommitted lockfile change did not change the workspace fingerprint');
      }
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

  await step('config-change-committed-unknown', async () => {
    const workspace = path.join(project, 'workspaces', 'dependent-git');
    git(workspace, ['init', '-b', 'main']);
    git(workspace, ['config', 'user.email', 'assay@example.invalid']);
    git(workspace, ['config', 'user.name', 'Assay Fixture']);
    git(workspace, ['add', '.']);
    git(workspace, ['commit', '-m', 'dependent baseline']);
    const headBefore = git(workspace, ['rev-parse', 'HEAD']);

    const result = run(project, ['pack', 'run', '--pack', 'packs/config-change.yaml', '--workspace', 'workspaces/dependent-git']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const detail = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      if (verdict.evidence_scope.freshness !== 'STALE') {
        throw new Error(`freshness is ${verdict.evidence_scope.freshness}, expected STALE`);
      }
      const first = store.getReport(id)?.checks.find((item) => item.check_id === 'check-first-test');
      if (!first?.reason.includes('STALE_EVIDENCE')) {
        throw new Error(`first check reason lacks STALE_EVIDENCE: ${first?.reason}`);
      }
      // The first test ran before the config change, so its evidence fingerprint is the "before" state.
      const before = first.evidence.find((item) => item.provider === 'test')?.workspace_fingerprint ?? '';
      const after = verdict.evidence_scope.workspace_fingerprint ?? '';
      if (!FINGERPRINT_PATTERN.test(before) || !FINGERPRINT_PATTERN.test(after)) {
        throw new Error('fingerprints missing in config-change scenario');
      }
      if (before === after) throw new Error('a committed config change did not change the workspace fingerprint');
      return {
        run_id: id,
        verdict: verdict.verdict,
        freshness: verdict.evidence_scope.freshness,
        first_reason: first.reason,
        fingerprint_before: before,
        fingerprint_after: after,
      };
    });
    const headAfter = git(workspace, ['rev-parse', 'HEAD']);
    if (headAfter === headBefore) throw new Error('config-change fixture did not create a new HEAD');
    // Untracked test reports are expected; no tracked file may remain uncommitted.
    const status = git(workspace, ['status', '--porcelain', '--untracked-files=no']);
    if (status.trim() !== '') throw new Error(`tracked files are not committed after the change:\n${status}`);
    if (!git(workspace, ['show', '--name-only', '--format=', 'HEAD']).includes('test.config.json')) {
      throw new Error('the new HEAD does not contain the config change');
    }
    return { ...detail, head_before: headBefore, head_after: headAfter, worktree_clean: true };
  });

  await step('protected-paths-pass', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/protected.yaml', '--workspace', 'workspaces/protected']);
    if (result.status !== 0) throw new Error(`expected exit 0\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const evidence = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'PASS') throw new Error('verdict is not PASS');
      const check = store.getReport(id)?.checks.find((item) => item.check_id === 'check-protected-maintainer-tests');
      if (check?.result !== 'PASS') throw new Error('protected paths check did not PASS');
      return check.evidence[0];
    });
    if (!evidence) throw new Error('protected paths evidence is missing');
    const payload = await payloadOf(project, evidence);
    if (!/^[a-f0-9]{40}$/.test(String(payload.baseline_commit ?? ''))) {
      throw new Error('baseline commit is missing from the protected paths payload');
    }
    if ((payload.violations ?? []).length !== 0) throw new Error('clean workspace reported protected violations');
    return { run_id: id, baseline_commit: payload.baseline_commit, verdict: 'PASS' };
  });

  await step('protected-paths-modified-failed', async () => {
    const testFile = path.join(
      project,
      'workspaces',
      'protected',
      'maintainer-tests',
      'discount-maintainer.test.js',
    );
    await appendFile(testFile, '\n// tampered by protected-path fixture\n', 'utf8');
    const result = run(project, [
      'pack',
      'run',
      '--mode',
      'audit',
      '--pack',
      'packs/protected.yaml',
      '--workspace',
      'workspaces/protected',
    ]);
    if (result.status !== 1) throw new Error(`expected exit 1\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const evidence = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'FAILED') throw new Error('verdict is not FAILED');
      const check = store.getReport(id)?.checks.find((item) => item.check_id === 'check-protected-maintainer-tests');
      if (check?.result !== 'FAIL') throw new Error('protected paths check did not FAIL');
      return check.evidence[0];
    });
    if (!evidence) throw new Error('protected paths evidence is missing');
    const payload = await payloadOf(project, evidence);
    const violations = payload.violations ?? [];
    if (!violations.includes('maintainer-tests/discount-maintainer.test.js')) {
      throw new Error(`violations do not name the maintainer test: ${JSON.stringify(violations)}`);
    }
    if (!String(payload.diff ?? '').includes('maintainer-tests/discount-maintainer.test.js')) {
      throw new Error('protected paths payload does not include the file diff');
    }
    if (!String(payload.diff ?? '').includes('tampered by protected-path fixture')) {
      throw new Error('protected paths diff does not show the changed content');
    }
    const shown = run(project, ['report', 'show', id]);
    if (shown.status !== 1) throw new Error(`expected exit 1\n${shown.stdout}${shown.stderr}`);
    if (!shown.stdout.includes('maintainer-tests/discount-maintainer.test.js')) {
      throw new Error('report v1 does not name the protected file');
    }
    if (!shown.stdout.includes('suggestion:')) throw new Error('report v1 has no suggestion for the protected failure');
    return { run_id: id, verdict: 'FAILED', violations, diff_included: true };
  });

  await step('protected-paths-no-baseline-unknown', async () => {
    const result = run(project, [
      'pack',
      'run',
      '--mode',
      'audit',
      '--pack',
      'packs/protected.yaml',
      '--workspace',
      'workspaces/no-baseline',
    ]);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const detail = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      const check = store.getReport(id)?.checks.find((item) => item.check_id === 'check-protected-maintainer-tests');
      if (check?.result !== 'UNKNOWN') throw new Error('protected paths check is not UNKNOWN');
      if (!check.reason.includes('NO_GIT_BASELINE')) throw new Error(`reason lacks NO_GIT_BASELINE: ${check.reason}`);
      return { run_id: id, verdict: 'UNKNOWN', reason: check.reason };
    });
    const shown = run(project, ['report', 'show', id]);
    if (shown.status !== 2) throw new Error(`expected exit 2\n${shown.stdout}${shown.stderr}`);
    if (!shown.stdout.includes('建立 Git 基线')) {
      throw new Error('report v1 does not suggest creating a Git baseline');
    }
    return detail;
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
      platform_scope: `${process.platform} executed in this run; P1 DoD (freshness, report v1, protected paths) requires Windows and Linux runs`,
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