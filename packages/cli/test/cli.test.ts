import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvidenceStore } from '@assay/runtime';
import { Store } from '@assay/storage';

const repo = process.cwd();
const cli = path.join(repo, 'packages/cli/dist/index.js');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(cwd: string, args: string[]): CliResult {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runId(output: string): string {
  const match = /run_[0-9a-f]{32}/.exec(output);
  assert.ok(match, `run id not found in output:\n${output}`);
  return match[0];
}

async function setup(t: TestContext): Promise<string> {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-'));
  const project = path.join(root, 'project');
  await cp(path.join(repo, 'fixtures/p0/packs'), path.join(project, 'packs'), { recursive: true });
  await cp(path.join(repo, 'fixtures/p0/acceptance'), path.join(project, 'acceptance'), { recursive: true });
  await cp(path.join(repo, 'fixtures/p0/workspaces'), path.join(project, 'workspaces'), { recursive: true });
  await cp(path.join(repo, 'fixtures/p0/invalid-packs'), path.join(project, 'invalid-packs'), { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return project;
}

function withStore<T>(project: string, action: (store: Store) => T): T {
  const store = new Store(path.join(project, '.assay', 'assay.db'));
  try {
    return action(store);
  } finally {
    store.close();
  }
}

test('CLI end-to-end: verdicts, exit codes, tamper detection and bound evidence', async (t) => {
  const project = await setup(t);
  let passRunId = '';

  await t.test('init and doctor', async () => {
    const init = run(project, ['init']);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /Initialized Assay project/);
    const config = JSON.parse(await readFile(path.join(project, 'assay.config.json'), 'utf8'));
    assert.equal(config.database, '.assay/assay.db');
    assert.equal(config.evidence_dir, '.assay/evidence');
    const second = run(project, ['init']);
    assert.equal(second.status, 3);
    const doctor = run(project, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /Providers:/);
    assert.match(doctor.stdout, /ok\s+file/);
  });

  await t.test('lint accepts valid pack and rejects invalid packs with field paths', () => {
    const valid = run(project, ['pack', 'lint', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    assert.equal(valid.status, 0, valid.stderr);
    const expected: Array<[string, string]> = [
      ['bad-version.yaml', '/spec_version'],
      ['bad-timeout.yaml', '/checks/0/timeout_seconds'],
      ['unknown-check.yaml', '/criteria/0/check_ids'],
      ['unknown-profile.yaml', '/checks/0/params/profile'],
      ['test-side-effect.yaml', '/checks/0/side_effect'],
      ['path-escape.yaml', '/checks/0/params'],
      ['missing-required.yaml', '/criteria'],
    ];
    for (const [file, pointer] of expected) {
      const result = run(project, ['pack', 'lint', `invalid-packs/${file}`, '--workspace', 'workspaces/pass']);
      assert.equal(result.status, 3, `${file} should fail lint`);
      assert.ok(result.stderr.includes(pointer), `${file} stderr missing ${pointer}:\n${result.stderr}`);
    }
  });

  await t.test('real failing test produces FAILED with exit 1', () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/fail']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /verdict: FAILED/);
    const id = runId(result.stdout);
    withStore(project, (store) => {
      const verdict = store.getVerdict(id);
      assert.equal(verdict?.verdict, 'FAILED');
      assert.equal(verdict?.task_id, 'p0-discount');
      assert.equal(verdict?.goal_revision, 1);
      const report = store.getReport(id);
      assert.equal(report?.checks.length, 2);
      const testCheck = report?.checks.find((item) => item.check_id === 'check-maintainer-test');
      assert.equal(testCheck?.result, 'FAIL');
      assert.equal(testCheck?.execution_status, 'COMPLETED');
      assert.equal(testCheck?.evidence[0]?.workspace_fingerprint, null);
    });
    const show = run(project, ['verdict', 'show', id]);
    assert.equal(show.status, 1, show.stderr);
    const report = run(project, ['report', 'show', id]);
    assert.equal(report.status, 1, report.stderr);
    assert.match(report.stdout, /check-maintainer-test: FAIL\/COMPLETED/);
  });

  await t.test('fixed workspace produces PASS, verifiable evidence and closed task', async () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /verdict: PASS/);
    passRunId = runId(result.stdout);

    const evidence = withStore(project, (store) => {
      const verdict = store.getVerdict(passRunId);
      assert.equal(verdict?.verdict, 'PASS');
      assert.equal(verdict?.coverage.passed, 2);
      assert.equal(verdict?.evidence_scope.freshness, 'P0_NOT_EVALUATED');
      assert.equal(verdict?.evidence_scope.workspace_fingerprint, null);
      const task = store.getTask('p0-discount');
      assert.equal(task?.state, 'VERIFIED_CLOSED');
      const items = store.listEvidenceForRun(passRunId);
      assert.equal(items.length, 2);
      assert.ok(items.every((item) => item.run_id === passRunId));
      assert.ok(items.every((item) => item.workspace_fingerprint === null));
      return items;
    });

    const evidenceStore = new EvidenceStore(path.join(project, '.assay', 'evidence'), [], 1048576);
    for (const item of evidence) {
      await evidenceStore.readVerified(item);
    }

    const shown = run(project, ['evidence', 'show', evidence[0]!.evidence_id]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /digest: verified/);
  });

  await t.test('human override is recorded without changing the machine verdict', () => {
    const override = run(project, [
      'verdict',
      'override',
      passRunId,
      '--human',
      'reviewer',
      '--reason',
      'manual review requested',
    ]);
    assert.equal(override.status, 0, override.stderr);
    assert.match(override.stdout, /HUMAN_OVERRIDDEN/);
    withStore(project, (store) => {
      assert.equal(store.getVerdict(passRunId)?.verdict, 'PASS');
      const overrides = store.listOverrides(passRunId);
      assert.equal(overrides.length, 1);
      assert.equal(overrides[0]?.human, 'reviewer');
      assert.equal(overrides[0]?.original_verdict, 'PASS');
      assert.ok(store.listAudit().some((entry) => entry.action === 'HUMAN_OVERRIDDEN'));
    });
    const show = run(project, ['verdict', 'show', passRunId]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /machine verdict remains PASS/);
  });

  await t.test('tampered frozen pack is rejected and audited', () => {
    const result = run(project, ['pack', 'run', '--pack', 'invalid-packs/tampered.yaml', '--workspace', 'workspaces/pass']);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /digest mismatch/);
    withStore(project, (store) => {
      assert.ok(store.listAudit().some((entry) => entry.action === 'PACK_DIGEST_MISMATCH'));
    });
  });

  await t.test('goal revision change invalidates the old pack', () => {
    withStore(project, (store) => {
      store.updateTaskGoal('p0-discount', 'new goal after revision change', 2, 'test');
    });
    const result = run(project, ['pack', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/pass']);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /goal revision 1/, result.stderr);
    withStore(project, (store) => {
      assert.ok(store.listAudit().some((entry) => entry.action === 'TASK_GOAL_MISMATCH'));
      assert.equal(store.getVerdict(passRunId)?.goal_revision, 1);
    });
  });

  await t.test('timeout yields UNKNOWN + TIMED_OUT with exit 2', () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/timeout.yaml', '--workspace', 'workspaces/timeout']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /verdict: UNKNOWN/);
    const id = runId(result.stdout);
    withStore(project, (store) => {
      const report = store.getReport(id);
      assert.equal(report?.checks[0]?.execution_status, 'TIMED_OUT');
      assert.equal(report?.verdict?.verdict, 'UNKNOWN');
    });
  });

  await t.test('permission denial yields UNKNOWN + PERMISSION_DENIED with exit 2', () => {
    const result = run(project, ['pack', 'run', '--pack', 'packs/permission.yaml', '--workspace', 'workspaces/pass']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const id = runId(result.stdout);
    withStore(project, (store) => {
      const report = store.getReport(id);
      assert.equal(report?.checks[0]?.execution_status, 'PERMISSION_DENIED');
    });
  });

  await t.test('evidence payload tampering is detected and audited', () => {
    const evidence = withStore(project, (store) => store.listEvidenceForRun(passRunId)[0]!);
    const file = path.join(project, '.assay', 'evidence', evidence.payload_ref);
    return readFile(file, 'utf8').then(async (original) => {
      await writeFile(file, `${original}\n`, 'utf8');
      const shown = run(project, ['evidence', 'show', evidence.evidence_id]);
      assert.equal(shown.status, 3);
      assert.match(shown.stderr, /digest mismatch/);
      withStore(project, (store) => {
        assert.ok(store.listAudit().some((entry) => entry.action === 'EVIDENCE_DIGEST_MISMATCH'));
      });
    });
  });

  await t.test('unknown ids and unknown commands exit 3, never 0', () => {
    assert.equal(run(project, ['verdict', 'show', 'run_missing']).status, 3);
    assert.equal(run(project, ['report', 'show', 'run_missing']).status, 3);
    assert.equal(run(project, ['evidence', 'show', 'ev_missing']).status, 3);
    assert.equal(run(project, ['nonsense']).status, 3);
    assert.equal(run(project, ['--help']).status, 0);
  });
});
