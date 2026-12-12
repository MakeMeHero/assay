import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    timeout: 120000,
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

let project = '';
let passRunId = '';
let passEvidence = [];
let report;

try {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build`);

  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-dod-'));
  project = path.join(root, 'project');
  for (const directory of ['packs', 'acceptance', 'workspaces', 'invalid-packs']) {
    await cp(path.join(here, directory), path.join(project, directory), { recursive: true });
  }

  await step('init', async () => {
    const result = run(project, ['init']);
    if (result.status !== 0) throw new Error(result.stderr);
    return { exit: result.status };
  });

  await step('lint-valid-and-invalid-packs', async () => {
    const valid = run(project, ['pack', 'lint', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    if (valid.status !== 0) throw new Error(valid.stderr);
    const checked = [];
    for (const item of manifest.invalid_packs) {
      const result = run(project, ['pack', 'lint', item.file, '--workspace', 'workspaces/pass']);
      if (result.status !== 3) throw new Error(`${item.file} did not fail with exit 3`);
      if (!result.stderr.includes(item.expected_path)) {
        throw new Error(`${item.file} did not report ${item.expected_path}`);
      }
      checked.push(item.file);
    }
    return { valid: 'packs/discount.yaml', invalid: checked };
  });

  await step('failed-verdict', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/fail']);
    if (result.status !== 1) throw new Error(`expected exit 1\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    const detail = withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      if (verdict?.verdict !== 'FAILED') throw new Error('verdict is not FAILED');
      const report = store.getReport(id);
      const check = report?.checks.find((item) => item.check_id === 'check-maintainer-test');
      return {
        run_id: id,
        verdict: verdict.verdict,
        check_result: check?.result,
        execution_status: check?.execution_status,
      };
    });
    if (detail.check_result !== 'FAIL') throw new Error('real test failure did not produce FAIL');
    return detail;
  });

  await step('pass-verdict-and-evidence', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    if (result.status !== 0) throw new Error(`expected exit 0\n${result.stdout}${result.stderr}`);
    passRunId = runId(result.stdout);
    const detail = withStore(project, (store) => {
      const verdict = store.getVerdict(passRunId);
      if (verdict?.verdict !== 'PASS') throw new Error('verdict is not PASS');
      const task = store.getTask('p0-discount');
      passEvidence = store.listEvidenceForRun(passRunId);
      return {
        run_id: passRunId,
        verdict: verdict.verdict,
        task_state: task?.state,
        evidence_count: passEvidence.length,
        freshness: verdict.evidence_scope.freshness,
        workspace_fingerprint: verdict.evidence_scope.workspace_fingerprint,
      };
    });
    const evidenceStore = new EvidenceStore(path.join(project, '.assay', 'evidence'), [], 1048576);
    for (const item of passEvidence) await evidenceStore.readVerified(item);
    return detail;
  });

  await step('tampered-pack-rejected', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'invalid-packs/tampered.yaml', '--workspace', 'workspaces/pass']);
    if (result.status !== 3) throw new Error(`expected exit 3\n${result.stdout}${result.stderr}`);
    const noticed = withStore(project, (store) =>
      store.listAudit().some((entry) => entry.action === 'PACK_DIGEST_MISMATCH'));
    if (!noticed) throw new Error('PACK_DIGEST_MISMATCH audit missing');
    return { exit: result.status, audit: 'PACK_DIGEST_MISMATCH' };
  });

  await step('goal-invalidation', async () => {
    withStore(project, (store) => {
      store.updateTaskGoal('p0-discount', 'goal changed for invalidation test', 2, 'dod');
    });
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    if (result.status !== 3) throw new Error(`expected exit 3\n${result.stdout}${result.stderr}`);
    const detail = withStore(project, (store) => {
      const noticed = store.listAudit().some((entry) => entry.action === 'TASK_GOAL_MISMATCH');
      if (!noticed) throw new Error('TASK_GOAL_MISMATCH audit missing');
      const verdict = store.getVerdict(passRunId);
      if (verdict?.goal_revision !== 1) throw new Error('historic verdict binding changed');
      return {
        exit: result.status,
        audit: 'TASK_GOAL_MISMATCH',
        old_verdict_goal_revision: verdict.goal_revision,
        task_goal_revision: store.getTask('p0-discount')?.goal_revision,
      };
    });
    return detail;
  });

  await step('timeout-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/timeout.yaml', '--workspace', 'workspaces/timeout']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const report = store.getReport(id);
      if (report?.verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      if (report.checks[0]?.execution_status !== 'TIMED_OUT') throw new Error('status is not TIMED_OUT');
      return { run_id: id, verdict: 'UNKNOWN', execution_status: report.checks[0].execution_status };
    });
  });

  await step('permission-denied-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/permission.yaml', '--workspace', 'workspaces/pass']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const report = store.getReport(id);
      if (report?.verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      if (report.checks[0]?.execution_status !== 'PERMISSION_DENIED') {
        throw new Error('status is not PERMISSION_DENIED');
      }
      return { run_id: id, verdict: 'UNKNOWN', execution_status: report.checks[0].execution_status };
    });
  });

  await step('vacuous-report-unknown', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/vacuous.yaml', '--workspace', 'workspaces/fail']);
    if (result.status !== 2) throw new Error(`expected exit 2\n${result.stdout}${result.stderr}`);
    const id = runId(result.stdout);
    return withStore(project, (store) => {
      const report = store.getReport(id);
      if (report?.verdict?.verdict !== 'UNKNOWN') throw new Error('verdict is not UNKNOWN');
      const check = report.checks.find((item) => item.check_id === 'check-maintainer-test');
      if (check?.execution_status !== 'NOT_RUN') throw new Error('status is not NOT_RUN');
      if (!check.reason.includes('VACUOUS_TEST_REPORT')) throw new Error(`reason lacks VACUOUS_TEST_REPORT: ${check.reason}`);
      return { run_id: id, verdict: 'UNKNOWN', execution_status: check.execution_status, reason: check.reason };
    });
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

  await step('evidence-digest-tamper-detected', async () => {
    const evidence = passEvidence[0];
    if (!evidence) throw new Error('no pass evidence to tamper');
    const file = path.join(project, '.assay', 'evidence', evidence.payload_ref);
    const original = await readFile(file, 'utf8');
    await writeFile(file, `${original}\n`, 'utf8');
    const result = run(project, ['evidence', 'show', evidence.evidence_id]);
    if (result.status !== 3) throw new Error(`expected exit 3\n${result.stdout}${result.stderr}`);
    const audit = withStore(project, (store) =>
      store.listAudit().some((entry) => entry.action === 'EVIDENCE_DIGEST_MISMATCH'));
    if (!audit) throw new Error('EVIDENCE_DIGEST_MISMATCH audit missing');
    return { evidence_id: evidence.evidence_id, exit: result.status, audit: 'EVIDENCE_DIGEST_MISMATCH' };
  });

  await step('tool-errors-never-zero', async () => {
    const unknownVerdict = run(project, ['verdict', 'show', 'run_missing']);
    const unknownCommand = run(project, ['not-a-command']);
    if (unknownVerdict.status !== 3 || unknownCommand.status !== 3) {
      throw new Error('tool error did not exit 3');
    }
    return { missing_run_exit: unknownVerdict.status, unknown_command_exit: unknownCommand.status };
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
      platform_scope: `${process.platform} executed in this run; the full P0 DoD requires Windows, macOS and Linux runs`,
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
    process.stdout.write(`${JSON.stringify(report.summary)}\n`);
  }
}
