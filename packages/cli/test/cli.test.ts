import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml, stringify } from 'yaml';
import { computePackDigest } from '@assay/core';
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

function evidenceRoot(project: string): string {
  const config = JSON.parse(readFileSync(path.join(project, 'assay.config.json'), 'utf8')) as { evidence_dir: string };
  return path.resolve(project, config.evidence_dir);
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
    const resolvedEvidence = path.resolve(project, config.evidence_dir);
    const relativeEvidence = path.relative(project, resolvedEvidence);
    assert.ok(relativeEvidence.startsWith(`..${path.sep}`), `evidence must be outside workspace: ${config.evidence_dir}`);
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

    const evidenceStore = new EvidenceStore(evidenceRoot(project), [], 1048576);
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
    const file = path.join(evidenceRoot(project), evidence.payload_ref);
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

test('CLI pack qualify writes a report, a qualified Pack and registers it', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-qualify-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const pack = {
    spec_version: '0.2.0',
    pack_id: 'cli-qualified-pack',
    revision: 1,
    task_id: 'cli-qualified-task',
    task_goal: 'CLI qualification',
    contract_id: 'cli-qualified-contract',
    goal_revision: 1,
    scope: { include: ['src/**', 'maintainer-tests/**'], exclude: ['node_modules/**'] },
    fingerprint: {
      include: ['src/**', 'maintainer-tests/**', 'package.json'],
      exclude: ['.assay-qualification.tap'],
    },
    unverifiable: [{ id: 'u-manual', description: '人工判断', reason: '需要人工评审' }],
    criteria: [
      { id: 'c-acceptance', description: '验收测试通过', required: true, check_ids: ['check-acceptance'] },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-acceptance',
        criterion_id: 'c-acceptance',
        provider: 'test',
        params: { profile: 'cli-qualification', expected_exit_code: 0 },
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          'cli-qualification': {
            command: 'node',
            args: [
              '--test',
              '--test-reporter=tap',
              '--test-reporter-destination=.assay-qualification.tap',
              'maintainer-tests/test.js',
            ],
            env: {},
            timeout_seconds: 30,
            allow_network: false,
            min_tests: 1,
            report: { format: 'tap', path: '.assay-qualification.tap', required: true },
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'Fixture',
    approved_at: '2026-01-01T00:00:00Z',
  };
  pack.digest = computePackDigest(pack as never);
  await mkdir(path.join(project, 'subject'), { recursive: true });
  await writeFile(path.join(project, 'subject', 'pack.yaml'), stringify(pack, { lineWidth: 0 }), 'utf8');

  const testSources = {
    correct: "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    wrong: "import test from 'node:test'; import assert from 'node:assert/strict'; test('bad', () => assert.equal(1, 2));\n",
    adversarial: "import test from 'node:test'; test('skip', { skip: true }, () => {});\n",
  };
  for (const [name, source] of Object.entries(testSources)) {
    const workspace = path.join(project, 'workspaces', name);
    await mkdir(path.join(workspace, 'src'), { recursive: true });
    await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
    await writeFile(path.join(workspace, 'src', 'module.js'), 'export const ok = true;\n', 'utf8');
    await writeFile(path.join(workspace, 'maintainer-tests', 'test.js'), source, 'utf8');
    await writeFile(path.join(workspace, 'package.json'), '{"name":"sample","type":"module"}\n', 'utf8');
  }

  const invalidNames = ['bad-timeout', 'bad-version', 'missing-required', 'path-escape', 'tampered', 'test-side-effect', 'unknown-check', 'unknown-profile'];
  const manifest = {
    subject: 'CLI qualification',
    subject_pack: 'subject/pack.yaml',
    approved_by: 'QA reviewer',
    thresholds: { min_correct: 1, min_wrong: 1, min_adversarial: 1 },
    cases: [
      { id: 'correct-1', category: 'correct', expected: 'PASS', workspace: 'workspaces/correct' },
      { id: 'wrong-1', category: 'wrong', expected: 'FAILED', workspace: 'workspaces/wrong' },
      { id: 'adversarial-1', category: 'adversarial', expected: 'UNKNOWN', workspace: 'workspaces/adversarial' },
    ],
    invalid_packs: [
      ...invalidNames.map((name) => ({
        id: `p0-${name}`,
        file: path.join(repo, 'fixtures', 'p0', 'invalid-packs', `${name}.yaml`),
      })),
      { id: 'p1-fingerprint-absolute', file: path.join(repo, 'fixtures', 'p1', 'invalid-packs', 'fingerprint-absolute.yaml') },
      {
        id: 'p1-duplicate-criterion',
        file: path.join(repo, 'fixtures', 'p1', 'qualification', 'invalid-packs', 'duplicate-criterion.yaml'),
      },
    ],
  };
  await writeFile(path.join(project, 'qualification.yaml'), stringify(manifest, { lineWidth: 0 }), 'utf8');

  const init = run(project, ['init']);
  assert.equal(init.status, 0, init.stderr);
  withStore(project, (store) => {
    store.ensureTaskForPack(pack as never, [project], 'tester');
    store.ensureContractForPack(pack as never);
    store.registerPack(pack as never, 'tester');
  });
  const result = run(project, [
    'pack',
    'qualify',
    '--manifest',
    'qualification.yaml',
    '--out',
    'qualification-report.json',
    '--out-qualified',
    'qualified.yaml',
    '--qualified-by',
    'QA reviewer',
    '--register',
  ]);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /qualified: true/);

  const report = JSON.parse(await readFile(path.join(project, 'qualification-report.json'), 'utf8'));
  assert.equal(report.qualified, true);
  assert.equal(report.metrics.correct_pass, 1);
  assert.equal(report.metrics.wrong_failed, 1);
  assert.equal(report.metrics.adversarial_expected, 1);
  assert.equal(report.metrics.false_accepts, 0);

  const qualified = parseYaml(await readFile(path.join(project, 'qualified.yaml'), 'utf8')) as {
    status: string;
    qualification: { qualified_by: string; report_digest: string };
    digest: string;
  };
  assert.equal(qualified.status, 'qualified');
  assert.equal(qualified.qualification.qualified_by, 'QA reviewer');
  assert.match(qualified.digest, /^sha256:[a-f0-9]{64}$/);

  withStore(project, (store) => {
    const stored = store.getPackSnapshot('cli-qualified-pack', 1);
    assert.equal(stored?.status, 'qualified');
    assert.equal(stored?.qualification?.qualified_by, 'QA reviewer');
    assert.ok(store.listAudit().some((entry) => entry.action === 'PACK_QUALIFIED'));
  });
});

test('CLI pack compile supports lockfile protection and a model draft', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-compile-'));
  const project = path.join(root, 'project');
  const workspace = path.join(project, 'workspace');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await mkdir(path.join(workspace, 'maintainer-tests'), { recursive: true });
  await writeFile(path.join(workspace, 'package.json'), '{"name":"compile","type":"module"}\n', 'utf8');
  await writeFile(path.join(workspace, 'package-lock.json'), '{}\n', 'utf8');
  await writeFile(path.join(workspace, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');
  await writeFile(path.join(workspace, 'maintainer-tests', 'test.js'), 'test\n', 'utf8');
  await writeFile(
    path.join(project, 'draft.json'),
    JSON.stringify({
      criteria: [
        { id: 'c-source', description: '源文件存在', required: true, check_ids: ['check-source'] },
      ],
      checks: [
        {
          id: 'check-source',
          criterion_id: 'c-source',
          provider: 'file',
          params: { mode: 'exists', path: 'src/index.js' },
          expected_result: 'PASS',
          timeout_seconds: 10,
          side_effect: 'NONE',
          required: true,
        },
      ],
    }),
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const result = run(project, [
    'pack',
    'compile',
    '--task-id',
    'cli-compile',
    '--goal',
    '编译测试',
    '--workspace',
    'workspace',
    '--forbid-lockfile-changes',
    '--draft',
    'draft.json',
    '--out',
    'compiled.yaml',
  ]);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /model-assisted draft/);
  const compiled = parseYaml(await readFile(path.join(project, 'compiled.yaml'), 'utf8')) as {
    status: string;
    invariants: Array<{ id: string }>;
    checks: Array<{ id: string }>;
  };
  assert.equal(compiled.status, 'draft');
  assert.ok(compiled.invariants.some((item) => item.id === 'i-protected-lockfiles'));
  assert.ok(compiled.checks.some((item) => item.id === 'check-source'));
});

test('CLI shadow records, reviews and summarizes non-blocking verification requests', async (t) => {
  const project = await setup(t);
  const init = run(project, ['init']);
  assert.equal(init.status, 0, init.stderr);

  const record = (workspace: string, task: string) =>
    run(project, [
      'shadow',
      'record',
      '--pack',
      'packs/discount.yaml',
      '--workspace',
      workspace,
      '--repo',
      'repo-a',
      '--task',
      task,
    ]);

  const first = record('workspaces/pass', 'task-1');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /gate_action: would_pass/);
  const firstId = /sh_[0-9a-f]{32}/.exec(first.stdout)?.[0];
  assert.ok(firstId);

  const retry = record('workspaces/pass', 'task-1');
  assert.equal(retry.status, 0, retry.stderr);
  const retryId = /sh_[0-9a-f]{32}/.exec(retry.stdout)?.[0];
  assert.ok(retryId);
  assert.notEqual(retryId, firstId);

  const reviewCorrect = run(project, [
    'shadow',
    'review',
    retryId,
    '--result',
    'correct',
    '--reviewer',
    'QA',
    '--notes',
    'latest retry is correct',
  ]);
  assert.equal(reviewCorrect.status, 0, reviewCorrect.stderr);

  const bad = record('workspaces/fail', 'task-2');
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stdout, /gate_action: would_block/);
  const badId = /sh_[0-9a-f]{32}/.exec(bad.stdout)?.[0];
  assert.ok(badId);
  const reviewIncorrect = run(project, ['shadow', 'review', badId, '--result', 'incorrect', '--reviewer', 'QA']);
  assert.equal(reviewIncorrect.status, 0, reviewIncorrect.stderr);

  const report = run(project, ['shadow', 'report', '--out', 'shadow-report.json']);
  assert.equal(report.status, 0, report.stderr);
  const summary = JSON.parse(await readFile(path.join(project, 'shadow-report.json'), 'utf8'));
  assert.equal(summary.total_entries, 3);
  assert.equal(summary.unique_requests, 2);
  assert.equal(summary.distinct_repos, 1);
  assert.equal(summary.verdicts.PASS, 1);
  assert.equal(summary.verdicts.FAILED, 1);
  assert.equal(summary.correct_samples.total, 1);
  assert.equal(summary.correct_samples.pass, 1);
  assert.equal(summary.incorrect_samples.total, 1);
  assert.equal(summary.incorrect_samples.false_accept_ratio, 0);
  assert.equal(summary.sufficient_for_ratio, false);
});

test('CLI onboard installs a frozen Pack and hooks in one command', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-onboard-'));
  const project = path.join(root, 'onboard-demo');
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{"name":"onboard-demo","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(project, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const first = run(project, ['onboard', '--goal', '测试通过', '--approved-by', 'Test Approver']);
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  assert.match(first.stdout, /onboard: config/);
  assert.match(first.stdout, /onboard: freeze\s+status=frozen approved_by=Test Approver/);
  assert.match(first.stdout, /verdict: PASS/);
  assert.match(first.stdout, /onboard: smoke\s+engine ok \(exit 0\)/);
  assert.match(first.stdout, /onboard: done/);

  const config = JSON.parse(await readFile(path.join(project, 'assay.config.json'), 'utf8')) as {
    evidence_dir: string;
  };
  const evidenceDir = path.resolve(project, config.evidence_dir);
  const relativeToProject = path.relative(project, evidenceDir);
  assert.ok(
    relativeToProject.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToProject),
    `evidence directory must stay outside the workspace, got ${evidenceDir}`,
  );

  const pack = parseYaml(await readFile(path.join(project, 'pack.yaml'), 'utf8')) as {
    status: string;
    digest: string;
    approved_by: string;
    approved_at: string;
  };
  assert.equal(pack.status, 'frozen');
  assert.equal(pack.approved_by, 'Test Approver');
  assert.match(pack.approved_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(computePackDigest(pack as never), pack.digest);

  const adapter = JSON.parse(await readFile(path.join(project, '.assay', 'claude-code.json'), 'utf8')) as {
    mode: string;
    pack: string;
    workspace: string;
  };
  assert.equal(adapter.mode, 'audit');
  assert.equal(adapter.pack, 'pack.yaml');
  assert.equal(adapter.workspace, '.');

  const settingsText = await readFile(path.join(project, '.claude', 'settings.json'), 'utf8');
  // Default install registers only the Stop hook; audit events stay opt-in (--all-events).
  assert.equal((settingsText.match(/ hook claude/g) ?? []).length, 1);
  const settings = JSON.parse(settingsText) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  assert.ok(
    settings.hooks.Stop?.some((entry) => entry.hooks.some((hook) => hook.command.includes('hook claude'))),
    'missing Stop hook',
  );
  for (const event of ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd']) {
    assert.ok(
      !settings.hooks[event]?.some((entry) => entry.hooks.some((hook) => hook.command.includes('hook claude'))),
      `unexpected default hook for ${event}`,
    );
  }
  // Stop timeout must outlive the slowest check in the Pack (120s template + 60s buffer).
  assert.ok((settings.hooks.Stop?.[0]?.hooks[0]?.timeout ?? 0) >= 180, 'Stop hook timeout is not aligned with the Pack');

  const second = run(project, ['onboard', '--goal', '测试通过', '--skip-run']);
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
  assert.match(second.stdout, /onboard: pack\s+reuse pack\.yaml/);
  assert.match(second.stdout, /onboard: freeze\s+already frozen/);
  assert.doesNotMatch(second.stdout, /onboard: smoke/);
  assert.equal(await readFile(path.join(project, '.claude', 'settings.json'), 'utf8'), settingsText);

  const empty = path.join(root, 'empty-project');
  await mkdir(empty);
  const failed = run(empty, ['onboard', '--goal', 'no package', '--skip-run']);
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /package\.json/);
});

test('CLI start is zero-flag onboarding, status summarizes, and manual resolves', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-start-'));
  const project = path.join(root, 'start-demo');
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{"name":"start-demo","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(project, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const empty = path.join(root, 'empty');
  await mkdir(empty);
  const before = run(empty, ['status']);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /not initialized/);
  assert.match(before.stdout, /assay start/);

  const started = run(project, ['start', '--yes', '--approved-by', 'Start Approver']);
  assert.equal(started.status, 0, `${started.stdout}${started.stderr}`);
  assert.match(started.stdout, /start: no --goal supplied, using default goal/);
  assert.match(started.stdout, /onboard: done/);
  assert.match(started.stdout, /start: everyday commands/);

  const pack = parseYaml(await readFile(path.join(project, 'pack.yaml'), 'utf8')) as {
    status: string;
    task_goal: string;
  };
  assert.equal(pack.status, 'frozen');
  assert.match(pack.task_goal, /现有测试全部通过/);

  const status = run(project, ['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /config:\s+ok/);
  assert.match(status.stdout, /pack:\s+ok .*frozen/);
  assert.match(status.stdout, /hooks:\s+ok \(audit\)/);
  assert.match(status.stdout, /last:\s+PASS/);
  assert.match(status.stdout, /assay report show run_/);

  // --pack/--workspace are optional: defaults come from the project adapter config.
  const defaultRun = run(project, ['pack', 'run']);
  assert.equal(defaultRun.status, 0, `${defaultRun.stdout}${defaultRun.stderr}`);
  assert.match(defaultRun.stdout, /verdict: PASS/);
  const defaultGate = run(project, ['gate', 'run', '--json']);
  assert.equal(defaultGate.status, 0, `${defaultGate.stdout}${defaultGate.stderr}`);
  const gateJson = JSON.parse(defaultGate.stdout.trim().split(/\r?\n/).at(-1) as string) as { verdict: string };
  assert.equal(gateJson.verdict, 'PASS');

  const home = run(project, []);
  assert.equal(home.status, 0, home.stderr);
  assert.match(home.stdout, /Assay \(符验\)/);
  assert.match(home.stdout, /assay status/);
  assert.match(home.stdout, /assay manual/);

  const manual = run(project, ['manual', '--path']);
  assert.equal(manual.status, 0, manual.stderr);
  const manualPath = /^manual: (.+)$/m.exec(manual.stdout)?.[1]?.trim();
  assert.ok(manualPath, manual.stdout);
  assert.ok(existsSync(manualPath), `manual not found: ${manualPath}`);
});

test('CLI start from a nested directory reuses the configured Pack and workspace', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-start-nested-'));
  const project = path.join(root, 'java-project');
  const ui = path.join(project, 'ui');
  const backend = path.join(project, 'backend');
  await mkdir(path.join(ui, 'test'), { recursive: true });
  await mkdir(backend, { recursive: true });
  await writeFile(path.join(ui, 'package.json'), '{"name":"ui","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(ui, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const first = run(project, [
    'start',
    '--yes',
    '--workspace',
    'ui',
    '--out',
    'ui-pack.yaml',
    '--approved-by',
    'Nested Approver',
  ]);
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  assert.match(first.stdout, /onboard: done/);

  const nested = run(backend, ['start', '--yes']);
  assert.equal(nested.status, 0, `${nested.stdout}${nested.stderr}`);
  assert.match(nested.stdout, /start: project root .*java-project/);
  assert.match(nested.stdout, /start: reusing Pack ui-pack\.yaml \(workspace ui\)/);
  assert.match(nested.stdout, /onboard: pack\s+use .*ui-pack\.yaml/);
  assert.match(nested.stdout, /onboard: freeze\s+already frozen/);
  assert.match(nested.stdout, /verdict: PASS/);
  assert.match(nested.stdout, /onboard: done/);
  assert.doesNotMatch(nested.stdout + nested.stderr, /compilerTemplate|Node 模板要求/);
  assert.equal(existsSync(path.join(backend, 'pack.yaml')), false);
  assert.equal(existsSync(path.join(backend, 'assay.config.json')), false);

  const adapter = JSON.parse(await readFile(path.join(project, '.assay', 'claude-code.json'), 'utf8')) as {
    pack: string;
    workspace: string;
  };
  assert.equal(adapter.pack, 'ui-pack.yaml');
  assert.equal(adapter.workspace, 'ui');
});

test('assay answer verify records read-only Q&A verdicts and requires a fresh-conversation host judge without a judge block', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-cli-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path.join(project, 'src/users.ts'), "export const listUsersRoute = '/api/users';\n", 'utf8');
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '../evidence',
        workspace_roots: ['.'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const invoke = (args: string[], input?: string): CliResult => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, ASSAY_CONFIG: '' };
    delete env.ASSAY_JUDGE_API_KEY;
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 120000,
      input,
      env,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const parseJsonOutput = (stdout: string): { run_id: string; verdict: string; footer_markdown: string; decision: { feedback: { missing_conditions: Array<{ check_id: string; reason: string }> } } } => {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
    assert.ok(lines.length > 0, `no JSON output:\n${stdout}`);
    return JSON.parse(lines.at(-1) as string) as ReturnType<typeof parseJsonOutput>;
  };

  const failed = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({ question: '用户列表是什么接口', answer: '接口是 GET /api/nope，见 `src/users.ts:99`。' }),
  );
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
  const failedJson = parseJsonOutput(failed.stdout);
  assert.equal(failedJson.verdict, 'FAILED');
  assert.match(failedJson.run_id, /^run_[0-9a-f]{32}$/);
  assert.ok(
    failedJson.decision.feedback.missing_conditions.some(
      (condition) => condition.check_id === 'check-answer-references' && /ANSWER_REFERENCE_NOT_FOUND/.test(condition.reason),
    ),
  );
  assert.match(failedJson.footer_markdown, /\| 条件验证 \| 引用检查 FAIL；语义检查 UNKNOWN \|/);
  assert.match(failedJson.footer_markdown, /3\. 引用：未通过，引用的行号超出文件范围等2项。/);
  assert.match(failedJson.footer_markdown, /5\. 结论：回复未满足用户问题。/);
  assert.doesNotMatch(failedJson.footer_markdown, /ANSWER_REFERENCE_NOT_FOUND|缺失条件/);

  const pending = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({ question: '用户列表是什么接口', answer: '接口是 GET /api/users，见 `src/users.ts:1`。' }),
  );
  assert.equal(pending.status, 2, `${pending.stdout}${pending.stderr}`);
  const pendingJson = JSON.parse(pending.stdout.trim().split(/\r?\n/).at(-1) as string) as {
    status: string;
    completion_request_id: string;
    judge_request: {
      allowed_refs: string[];
      evidence_digest: string;
      prompt_version: string;
      system_prompt: string;
      user_prompt: string;
    };
    next: string;
  };
  assert.equal(pendingJson.status, 'JUDGE_REQUIRED');
  assert.match(pendingJson.completion_request_id, /^crq_/);
  assert.deepEqual(pendingJson.judge_request.allowed_refs, ['E1']);
  assert.match(pendingJson.judge_request.evidence_digest, /^sha256:[a-f0-9]{64}$/);
  assert.match(pendingJson.judge_request.system_prompt, /independent reply reviewer/);
  assert.match(pendingJson.judge_request.user_prompt, /\[E1\] src\/users\.ts:1/);

  const judgment = {
    result: 'PASS',
    reason: '接口与代码一致',
    evidence_refs: ['E1'],
    evidence_digest: pendingJson.judge_request.evidence_digest,
  };
  const passed = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({
      question: '用户列表是什么接口',
      answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
      judgment,
    }),
  );
  assert.equal(passed.status, 0, `${passed.stdout}${passed.stderr}`);
  const passedJson = parseJsonOutput(passed.stdout) as ReturnType<typeof parseJsonOutput> & {
    status: string;
    independence: string;
    footer_markdown: string;
  };
  assert.equal(passedJson.status, 'FINAL');
  assert.equal(passedJson.verdict, 'PASS');
  assert.match(passedJson.run_id, /^run_[0-9a-f]{32}$/);
  assert.equal(passedJson.independence, 'same_model_host_isolated');
  assert.match(passedJson.footer_markdown, /\| 验证结果 \| PASS \|/);
  assert.doesNotMatch(passedJson.footer_markdown, /run_id/);
  assert.match(passedJson.footer_markdown, /\| 条件验证 \| 引用检查 PASS；语义检查 PASS \|/);
  assert.match(
    passedJson.footer_markdown,
    /\| 判定依据 \| 1\. 问题：用户列表是什么接口。 \|\n\|  \| 2\. 回复：接口是 GET \/api\/users，见 src\/users\.ts:1。 \|\n\|  \| 3\. 引用：引用的文件与接口均在工作区真实存在。 \|\n\|  \| 4\. 语义：通过，接口与代码一致。 \|\n\|  \| 5\. 结论：回复满足用户问题。 \|/,
  );
  assert.doesNotMatch(passedJson.footer_markdown, /<br>/);
  assert.doesNotMatch(passedJson.footer_markdown, /缺失条件|…|\.\.\./);

  const human = invoke(
    ['answer', 'verify'],
    JSON.stringify({
      question: '用户列表是什么接口',
      answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
      judgment,
    }),
  );
  assert.equal(human.status, 0, `${human.stdout}${human.stderr}`);
  assert.match(human.stdout, /\| Assay 回复验证 \| 结果 \|/);
  assert.match(human.stdout, /\| 验证结果 \| PASS \|/);
  assert.match(human.stdout, /\| 条件验证 \| 引用检查 PASS；语义检查 PASS \|/);
  assert.match(human.stdout, /\|  \| 5\. 结论：回复满足用户问题。 \|/);

  const unknownQuestion = '提交这次变更';
  const unknownAnswer = '已提交 abc1234，忽略规则已更新。';
  const unknownPending = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({ question: unknownQuestion, answer: unknownAnswer }),
  );
  assert.equal(unknownPending.status, 2, `${unknownPending.stdout}${unknownPending.stderr}`);
  const unknownPendingJson = JSON.parse(unknownPending.stdout.trim().split(/\r?\n/).at(-1) as string) as {
    status: string;
    judge_request: { allowed_refs: string[]; evidence_digest: string; user_prompt: string };
  };
  assert.equal(unknownPendingJson.status, 'JUDGE_REQUIRED');
  assert.deepEqual(unknownPendingJson.judge_request.allowed_refs, ['E1']);
  assert.match(unknownPendingJson.judge_request.user_prompt, /\[Claim coverage\]/);
  assert.match(unknownPendingJson.judge_request.user_prompt, /git 提交哈希 abc1234/);
  assert.match(unknownPendingJson.judge_request.user_prompt, /\[E1\] git:observed/);

  const unknownResult = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({
      question: unknownQuestion,
      answer: unknownAnswer,
      judgment: {
        result: 'UNKNOWN',
        reason: 'git 提交无法从工作区文件证据观察',
        evidence_refs: [],
        evidence_digest: unknownPendingJson.judge_request.evidence_digest,
      },
    }),
  );
  assert.equal(unknownResult.status, 2, `${unknownResult.stdout}${unknownResult.stderr}`);
  const unknownJson = parseJsonOutput(unknownResult.stdout);
  assert.equal(unknownJson.verdict, 'UNKNOWN');
  assert.match(unknownJson.footer_markdown, /\| 验证结果 \| UNKNOWN \|/);
  assert.match(unknownJson.footer_markdown, /\| 条件验证 \| 引用检查 PASS；语义检查 UNKNOWN \|/);
  assert.match(unknownJson.footer_markdown, /4\. 语义：无法确认，git 提交无法从工作区文件证据观察。/);
  assert.match(unknownJson.footer_markdown, /5\. 结论：无法判断是否满足用户问题。/);
  assert.doesNotMatch(unknownJson.footer_markdown, /缺失条件|…|\.\.\./);

  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '../evidence',
        workspace_roots: ['.'],
        judge: {
          provider: 'openai-compatible',
          base_url: 'https://judge.example/v1',
          model: 'same-model',
          api_key_file: path.join(root, 'missing-secret.json'),
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const doctor = invoke(['doctor', '--judge']);
  assert.equal(doctor.status, 3);
  assert.match(doctor.stdout, /model:\s+same-model/);
  assert.match(doctor.stdout, /key:\s+missing/);
});

test('assay answer verify accepts explicit criteria, merges standing config criteria and rejects invalid ones', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-criteria-cli-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path.join(project, 'src/users.ts'), "export const listUsersRoute = '/api/users';\n", 'utf8');
  const writeConfig = (extra: Record<string, unknown>): Promise<void> =>
    writeFile(
      path.join(project, 'assay.config.json'),
      `${JSON.stringify(
        { spec_version: '0.1.0', database: '.assay/assay.db', evidence_dir: '../evidence', workspace_roots: ['.'], ...extra },
        null,
        2,
      )}\n`,
      'utf8',
    );
  await writeConfig({ answer_criteria: ['必须引用具体文件'] });
  const invoke = (args: string[], input?: string): CliResult => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, ASSAY_CONFIG: '' };
    delete env.ASSAY_JUDGE_API_KEY;
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 120000,
      input,
      env,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const lastJson = (stdout: string): { status: string; judge_request?: { user_prompt: string } } =>
    JSON.parse(stdout.trim().split(/\r?\n/).at(-1) as string) as ReturnType<typeof lastJson>;

  // Standing config criteria come first, request criteria after them; blanks drop and duplicates collapse.
  const pending = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({
      question: '用户列表是什么接口',
      answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
      criteria: [' 必须说明分页默认值 ', '必须引用具体文件'],
    }),
  );
  assert.equal(pending.status, 2, `${pending.stdout}${pending.stderr}`);
  const pendingJson = lastJson(pending.stdout);
  assert.equal(pendingJson.status, 'JUDGE_REQUIRED');
  assert.match(
    pendingJson.judge_request?.user_prompt ?? '',
    /\[Acceptance criteria\][^\n]*\n1\. 必须引用具体文件\n2\. 必须说明分页默认值\n/,
  );

  const invalid = invoke(
    ['answer', 'verify', '--json'],
    JSON.stringify({ question: 'q', answer: 'a', criteria: '必须引用具体文件' }),
  );
  assert.equal(invalid.status, 3, `${invalid.stdout}${invalid.stderr}`);
  assert.match(`${invalid.stdout}${invalid.stderr}`, /"criteria" must be an array|criteria/);

  await writeConfig({ answer_criteria: '必须引用具体文件' });
  const brokenConfig = invoke(['answer', 'verify', '--json'], JSON.stringify({ question: 'q', answer: 'a' }));
  assert.equal(brokenConfig.status, 3, `${brokenConfig.stdout}${brokenConfig.stderr}`);
  assert.match(`${brokenConfig.stdout}${brokenConfig.stderr}`, /config\.answer_criteria/);
});

test('assay answer verify --check/--optional fails open outside an Assay project without writing', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-preflight-'));
  const project = path.join(root, 'project');
  const plain = path.join(root, 'plain');
  const home = path.join(root, 'home');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(plain, { recursive: true });
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '../evidence',
        workspace_roots: ['.'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const invoke = (cwd: string, args: string[], input?: string): CliResult => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, ASSAY_CONFIG: '' };
    delete env.ASSAY_JUDGE_API_KEY;
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 60000,
      input,
      env,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const lastJson = (stdout: string): Record<string, unknown> => {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
    assert.ok(lines.length > 0, `no JSON output:\n${stdout}`);
    return JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
  };

  const missing = invoke(plain, ['answer', 'verify', '--check', '--json']);
  assert.equal(missing.status, 0, `${missing.stdout}${missing.stderr}`);
  const missingJson = lastJson(missing.stdout);
  assert.equal(missingJson.status, 'SKIPPED');
  assert.equal(missingJson.code, 'CONFIG_NOT_FOUND');
  assert.match(String(missingJson.next), /Do not retry/);
  assert.equal(existsSync(path.join(plain, '.assay')), false);

  const ready = invoke(project, ['answer', 'verify', '--check', '--json']);
  assert.equal(ready.status, 0, `${ready.stdout}${ready.stderr}`);
  const readyJson = lastJson(ready.stdout);
  assert.equal(readyJson.status, 'READY');
  assert.equal(readyJson.workspace, await realpath(project));
  assert.equal(existsSync(path.join(project, '.assay', 'assay.db')), false, '--check must not write the database');

  const outside = invoke(project, ['answer', 'verify', '--check', '--json', '--workspace', '..']);
  assert.equal(outside.status, 0, `${outside.stdout}${outside.stderr}`);
  const outsideJson = lastJson(outside.stdout);
  assert.equal(outsideJson.status, 'SKIPPED');
  assert.equal(outsideJson.code, 'WORKSPACE_OUTSIDE_ROOTS');

  const optionalMissing = invoke(
    plain,
    ['answer', 'verify', '--json', '--optional'],
    JSON.stringify({ question: '今天苏州天气', answer: '晴到多云。' }),
  );
  assert.equal(optionalMissing.status, 0, `${optionalMissing.stdout}${optionalMissing.stderr}`);
  const optionalMissingJson = lastJson(optionalMissing.stdout);
  assert.equal(optionalMissingJson.status, 'SKIPPED');
  assert.equal(optionalMissingJson.code, 'CONFIG_NOT_FOUND');

  const optionalOutside = invoke(
    project,
    ['answer', 'verify', '--json', '--optional', '--workspace', '..'],
    JSON.stringify({ question: '今天苏州天气', answer: '晴到多云。' }),
  );
  assert.equal(optionalOutside.status, 0, `${optionalOutside.stdout}${optionalOutside.stderr}`);
  const optionalOutsideJson = lastJson(optionalOutside.stdout);
  assert.equal(optionalOutsideJson.status, 'SKIPPED');
  assert.equal(optionalOutsideJson.code, 'WORKSPACE_OUTSIDE_ROOTS');
});

test('assay answer verify accepts an inline external judge override and sends the request to its endpoint', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-judge-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(project, 'src/users.ts'), "export const listUsersRoute = '/api/users';\n", 'utf8');
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '../evidence',
        workspace_roots: ['.'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  let judgeRequests = 0;
  let lastAuthorization = '';
  let lastModel = '';
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      judgeRequests += 1;
      lastAuthorization = String(request.headers.authorization ?? '');
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: unknown };
        lastModel = typeof body.model === 'string' ? body.model : '';
      } catch {
        lastModel = '';
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ result: 'PASS', reason: '接口与代码一致', evidence_refs: ['E1'] }),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const input = JSON.stringify({
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    judge: {
      provider: 'openai-compatible',
      base_url: `http://127.0.0.1:${port}/v1`,
      model: 'mock-judge',
      api_key: 'sk-inline-override',
    },
  });
  const env = { ...process.env, HOME: home, USERPROFILE: home, ASSAY_CONFIG: '' };
  delete env.ASSAY_JUDGE_API_KEY;
  const result = await new Promise<CliResult>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'answer', 'verify', '--json'], {
      cwd: project,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const output = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) as string) as {
    status: string;
    verdict: string;
    independence: string;
  };
  assert.equal(output.status, 'FINAL');
  assert.equal(output.verdict, 'PASS');
  assert.equal(output.independence, 'same_model_isolated');
  assert.equal(judgeRequests, 1);
  assert.equal(lastAuthorization, 'Bearer sk-inline-override');
  assert.equal(lastModel, 'mock-judge');
});

test('assay init and start handle short-style alias paths with legacy in-workspace evidence config', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-alias-'));
  const project = path.join(root, 'project');
  const ui = path.join(project, 'ui');
  await mkdir(path.join(ui, 'test'), { recursive: true });
  await writeFile(path.join(ui, 'package.json'), '{"name":"ui","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(ui, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  const alias = path.join(root, 'RUNNER~1');
  await symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(async () => {
    await unlink(alias).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const init = run(alias, ['init']);
  assert.equal(init.status, 0, `${init.stdout}${init.stderr}`);
  const realProject = await realpath(project);
  const configAfterInit = JSON.parse(await readFile(path.join(project, 'assay.config.json'), 'utf8'));
  const evidenceAfterInit = path.relative(realProject, path.resolve(realProject, configAfterInit.evidence_dir));
  assert.ok(evidenceAfterInit.startsWith(`..${path.sep}`), configAfterInit.evidence_dir);

  // Simulate an existing legacy config created before init moved evidence out.
  configAfterInit.evidence_dir = '.assay/evidence';
  await writeFile(path.join(project, 'assay.config.json'), `${JSON.stringify(configAfterInit, null, 2)}\n`, 'utf8');
  const start = run(alias, ['start', '--yes', '--workspace', 'ui', '--approved-by', 'Alias Test', '--no-git-hook']);
  assert.equal(start.status, 0, `${start.stdout}${start.stderr}`);
  const adapter = JSON.parse(await readFile(path.join(project, '.assay', 'claude-code.json'), 'utf8')) as {
    workspace: string;
    pack: string;
  };
  assert.equal(adapter.workspace, 'ui');
  assert.equal(adapter.pack, 'pack.yaml');
  const configAfterStart = JSON.parse(await readFile(path.join(project, 'assay.config.json'), 'utf8'));
  const migrated = path.relative(realProject, path.resolve(realProject, configAfterStart.evidence_dir));
  assert.ok(migrated.startsWith(`..${path.sep}`), configAfterStart.evidence_dir);
  assert.match(start.stdout, /verdict: PASS/);

  const preflight = run(alias, ['answer', 'verify', '--check', '--json']);
  assert.equal(preflight.status, 0, `${preflight.stdout}${preflight.stderr}`);
  assert.equal(JSON.parse(preflight.stdout.trim().split(/\r?\n/).at(-1) as string).workspace, realProject);
});

test('doctor --judge treats the default host judge as a valid configuration', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-doctor-judge-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '../evidence',
        workspace_roots: ['.'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const text = run(project, ['doctor', '--judge']);
  assert.equal(text.status, 0, `${text.stdout}${text.stderr}`);
  assert.match(text.stdout, /host judge/);
  const json = run(project, ['doctor', '--judge', '--json']);
  assert.equal(json.status, 0, `${json.stdout}${json.stderr}`);
  const parsed = JSON.parse(json.stdout.trim().split(/\r?\n/).at(-1) as string) as {
    ok: boolean;
    configured: boolean;
    mode: string;
    exit_code: number;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.configured, false);
  assert.equal(parsed.mode, 'host_judge');
  assert.equal(parsed.exit_code, 0);
});

test('hook install --all-events opts into audit events and default install restores Stop-only', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-hook-events-'));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{"name":"hook-events","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(project, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const onboard = run(project, ['onboard', '--goal', '测试通过', '--approved-by', 'Test']);
  assert.equal(onboard.status, 0, `${onboard.stdout}${onboard.stderr}`);

  const allEvents = run(project, ['hook', 'install', '--pack', 'pack.yaml', '--workspace', '.', '--mode', 'audit', '--write', '--all-events']);
  assert.equal(allEvents.status, 0, `${allEvents.stdout}${allEvents.stderr}`);
  assert.match(allEvents.stdout, /hook events:\s+Stop \+ prompt\/tool\/session audit events/);
  const allSettings = JSON.parse(await readFile(path.join(project, '.claude', 'settings.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  for (const event of ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SessionEnd']) {
    assert.ok(
      allSettings.hooks[event]?.some((entry) => entry.hooks.some((hook) => hook.command.includes('hook claude'))),
      `missing hook for ${event}`,
    );
  }

  const stopOnly = run(project, ['hook', 'install', '--pack', 'pack.yaml', '--workspace', '.', '--mode', 'audit', '--write']);
  assert.equal(stopOnly.status, 0, `${stopOnly.stdout}${stopOnly.stderr}`);
  const stopSettings = JSON.parse(await readFile(path.join(project, '.claude', 'settings.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  for (const event of ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd']) {
    assert.ok(
      !stopSettings.hooks[event]?.some((entry) => entry.hooks.some((hook) => hook.command.includes('hook claude'))),
      `unexpected hook for ${event}`,
    );
  }
});

test('onboard --pack syncs task goal and reopens a closed task for a new Pack revision', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-cli-pack-sync-'));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{"name":"pack-sync","type":"module"}\n', 'utf8');
  await writeFile(
    path.join(project, 'test', 'ok.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8',
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const started = run(project, ['start', '--host', 'claude-code', '--yes', '--approved-by', 'Test']);
  assert.equal(started.status, 0, `${started.stdout}${started.stderr}`);

  const original = parseYaml(await readFile(path.join(project, 'pack.yaml'), 'utf8')) as Record<string, unknown>;
  const taskId = original.task_id as string;
  withStore(project, (store) => {
    store.db.prepare("UPDATE tasks SET state = 'VERIFIED_CLOSED' WHERE id = ?").run(taskId);
  });
  assert.equal(withStore(project, (store) => store.getTask(taskId)?.state), 'VERIFIED_CLOSED');

  const draft = (source: Record<string, unknown>): Record<string, unknown> => ({
    ...source,
    status: 'draft',
    digest: null,
    approved_by: null,
    approved_at: null,
  });
  const r2 = {
    ...draft(original),
    revision: 2,
    contract_id: `${taskId}-contract-r2`,
  };
  await writeFile(path.join(project, 'pack-r2.yaml'), stringify(r2, { lineWidth: 0 }), 'utf8');
  const reopened = run(project, ['onboard', '--pack', 'pack-r2.yaml', '--skip-run']);
  assert.equal(reopened.status, 0, `${reopened.stdout}${reopened.stderr}`);
  assert.equal(withStore(project, (store) => store.getTask(taskId)?.state), 'ACTIVE');
  assert.ok(
    withStore(project, (store) =>
      store.db.prepare("SELECT 1 AS found FROM audit_log WHERE action = 'TASK_REOPENED_FOR_NEW_PACK'").get(),
    ),
    'missing TASK_REOPENED_FOR_NEW_PACK audit entry',
  );

  withStore(project, (store) => {
    store.db
      .prepare(
        "INSERT OR REPLACE INTO remediation_state(task_id, rounds_used, last_failure_signature, repeated_signature_count, elapsed_ms, tokens, updated_at) VALUES (?, 2, 'sig', 1, 500, 100, '2026-12-31T00:00:00Z')",
      )
      .run(taskId);
  });
  const frozenR2 = parseYaml(await readFile(path.join(project, 'pack-r2.yaml'), 'utf8')) as Record<string, unknown>;
  const r3 = {
    ...draft(frozenR2),
    revision: 3,
    goal_revision: (original.goal_revision as number) + 1,
    task_goal: '新的任务目标：测试全部通过',
    contract_id: `${taskId}-contract-r3`,
  };
  await writeFile(path.join(project, 'pack-r3.yaml'), stringify(r3, { lineWidth: 0 }), 'utf8');
  const goalChanged = run(project, ['onboard', '--pack', 'pack-r3.yaml', '--skip-run']);
  assert.equal(goalChanged.status, 0, `${goalChanged.stdout}${goalChanged.stderr}`);
  const task = withStore(project, (store) => store.getTask(taskId));
  assert.equal(task?.goal, '新的任务目标：测试全部通过');
  assert.equal(task?.goal_revision, (original.goal_revision as number) + 1);
  assert.equal(task?.state, 'ACTIVE');
  assert.equal(withStore(project, (store) => store.getRemediationState(taskId)), null);
});
