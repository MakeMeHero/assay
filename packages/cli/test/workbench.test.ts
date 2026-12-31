import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAssayEvent, eventIdFor, type VerdictState } from '@assay/core';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';

const repo = process.cwd();
const cli = path.join(repo, 'packages/cli/dist/index.js');
const FIXED_NOW = '2026-12-20T12:00:00Z';

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(cwd: string, args: string[], input?: string): CliResult {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ASSAY_CONFIG: '' },
    ...(input === undefined ? {} : { input }),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function setupProject(t: TestContext): Promise<{ root: string; project: string }> {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'assay-workbench-')));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const init = run(project, ['init']);
  assert.equal(init.status, 0, init.stderr);
  return { root, project };
}

function parseJson<T>(result: CliResult): T {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    throw new Error(`expected JSON output, got:\n${result.stdout}\n${(error as Error).message}`);
  }
}

async function recordViaCli(project: string, record: unknown): Promise<{ status: string; record_id: string; verdict: string; kind: string }> {
  const result = run(project, ['workbench', 'record'], JSON.stringify(record));
  return parseJson(result);
}

function withStore<T>(project: string, action: (store: Store) => T): T {
  const store = new Store(path.join(project, '.assay', 'assay.db'));
  try {
    return action(store);
  } finally {
    store.close();
  }
}

interface LegacyRunSeed {
  completionRequestId: string;
  verdict: VerdictState;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  summary: string;
  missingConditions: Array<Record<string, unknown>>;
  protocol?: { sessionId: string; turn: number; attempt: number };
}

function seedLegacyPackRuns(project: string, seeds: LegacyRunSeed[]): string[] {
  const pack = loadPackFile(path.join(repo, 'fixtures/p0/packs/discount.yaml'), { requireFrozen: true });
  return withStore(project, (store) => {
    store.ensureTaskForPack(pack, [project], 'tester');
    store.ensureContractForPack(pack);
    store.registerPack(pack, 'tester');
    const runIds: string[] = [];
    for (const seed of seeds) {
      const runId = store.createRun(pack, 'audit');
      store.db
        .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
        .run(seed.startedAt, seed.finishedAt, runId);
      store.saveVerdict({
        spec_version: '0.1.0',
        run_id: runId,
        task_id: pack.task_id,
        goal_revision: pack.goal_revision,
        pack_id: pack.pack_id,
        pack_revision: pack.revision,
        pack_digest: pack.digest as string,
        verdict: seed.verdict,
        coverage: {
          total_checks: 2,
          required_checks: 2,
          optional_checks: 0,
          passed: seed.verdict === 'PASS' ? 2 : 1,
          failed: seed.verdict === 'FAILED' ? 1 : 0,
          unknown: seed.verdict === 'UNKNOWN' ? 1 : 0,
          uncovered_criteria: [],
          optional_unknown_checks: [],
        },
        evidence_scope: {
          run_id: runId,
          evidence_ids: [],
          providers: [],
          observed_at_start: null,
          observed_at_end: null,
          includes_self_reported: false,
          workspace_fingerprint: null,
          fingerprint_version: null,
          fingerprint_scope_digest: null,
          fingerprint_coverage_gaps: [],
          freshness: 'P0_NOT_EVALUATED',
        },
        created_at: seed.createdAt,
      });
      store.insertCompletionRequest({
        id: `gcr_${seed.completionRequestId}`,
        task_id: pack.task_id,
        goal_revision: pack.goal_revision,
        pack_id: pack.pack_id,
        pack_revision: pack.revision,
        pack_digest: pack.digest as string,
        completion_request_id: seed.completionRequestId,
        mode: 'audit',
        host: 'deepseek-harness',
        repo_id: 'repo-test',
        workspace_fingerprint: null,
        evidence_scope_digest: null,
        idempotency_key: `sha256:${seed.completionRequestId}`,
        run_id: runId,
        verdict: seed.verdict,
        action: 'allow',
        enforced: false,
        remediation_round: 0,
        failure_signature: null,
        decision: {
          action: 'allow',
          completion_status: 'REQUESTED',
          feedback: {
            summary: seed.summary,
            missing_conditions: seed.missingConditions,
          },
        },
        created_at: seed.createdAt,
      });
      if (seed.protocol) {
        store.recordProtocolEvent(
          createAssayEvent({
            event_id: eventIdFor({
              host: 'deepseek-harness',
              session_id: seed.protocol.sessionId,
              kind: 'agent.completion_requested',
            }),
            idempotency_key: `idem-${seed.completionRequestId}`,
            host: 'deepseek-harness',
            host_version: '0.3.0-rc.4',
            adapter_version: '0.1.0',
            kind: 'agent.completion_requested',
            occurred_at: seed.createdAt,
            session_id: seed.protocol.sessionId,
            task_id: pack.task_id,
            goal_revision: pack.goal_revision,
            payload: {
              completion_request_id: seed.completionRequestId,
              turn: seed.protocol.turn,
              attempt: seed.protocol.attempt,
            },
          }),
        );
      }
      runIds.push(runId);
    }
    return runIds;
  });
}

interface WorkbenchRecord {
  record_id: string;
  source: 'ledger' | 'legacy';
  host: string;
  project_root: string;
  project_name: string;
  workspace: string | null;
  session_id: string | null;
  turn: number | null;
  attempt: number | null;
  turn_start_seq: number | null;
  question: string | null;
  question_digest: string | null;
  kind: string;
  read_only: boolean;
  mode: string;
  completion_request_id: string | null;
  run_id: string | null;
  answer_verdict: string | null;
  answer_status: string | null;
  answer_run_id: string | null;
  verdict: VerdictState;
  action: string | null;
  enforced: boolean;
  completion_status: string | null;
  summary: string | null;
  missing_conditions: Array<Record<string, unknown>>;
  duration_ms: number | null;
  task_id: string | null;
  pack_id: string | null;
  created_at: string;
}

interface WorkbenchResult {
  spec_version: string;
  generated_at: string;
  project: { root: string; name: string };
  range: string;
  filters: { status: string | null; project: string | null; search: string | null; limit: number };
  overview: {
    total: number;
    pass: number;
    failed: number;
    unknown: number;
    pass_rate: number | null;
    by_status: Record<string, number>;
    by_kind: Record<string, { total: number; pass: number; failed: number; unknown: number }>;
    daily: Array<{ date: string; total: number; pass: number; failed: number; unknown: number }>;
    by_project: Array<{
      project_root: string;
      name: string;
      total: number;
      pass: number;
      failed: number;
      unknown: number;
      pass_rate: number | null;
    }>;
    failure_reasons: Array<{ key: string; count: number }>;
    average_duration_ms: number | null;
    sessions: number;
  };
  records: WorkbenchRecord[];
}

test('workbench record validates input, is idempotent and updates in place', async (t) => {
  const { root, project } = await setupProject(t);
  const base = {
    host: 'deepseek-harness',
    question: 'Does the build pass?',
    kind: 'pack',
    verdict: 'PASS',
    session_id: 'sess-record-1',
    turn: 2,
    attempt: 0,
    turn_start_seq: 10,
    occurred_at: '2026-12-20T08:00:00Z',
  };
  const first = await recordViaCli(project, base);
  assert.equal(first.status, 'recorded');
  assert.match(first.record_id, /^wv_[0-9a-f]{32}$/);
  assert.equal(first.verdict, 'PASS');
  assert.equal(first.kind, 'pack');

  const repeated = await recordViaCli(project, { ...base, question: '  Does the build pass?  ' });
  assert.equal(repeated.status, 'unchanged');
  assert.equal(repeated.record_id, first.record_id);

  const updateFile = path.join(project, 'turn-update.json');
  await writeFile(
    updateFile,
    JSON.stringify({
      ...base,
      verdict: 'FAILED',
      summary: 'tests failed after edit',
      duration_ms: 1234,
      missing_conditions: [{ check_id: 'check-maintainer-test', reason: 'tests failed' }],
    }),
    'utf8',
  );
  const updated = parseJson<{ status: string; record_id: string }>(
    run(project, ['workbench', 'record', '--file', 'turn-update.json']),
  );
  assert.equal(updated.status, 'updated');
  assert.equal(updated.record_id, first.record_id);

  const again = parseJson<{ status: string }>(
    run(project, ['workbench', 'record', '--file', 'turn-update.json']),
  );
  assert.equal(again.status, 'unchanged');

  const query = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--now', FIXED_NOW]),
  );
  assert.equal(query.overview.total, 1);
  assert.equal(query.overview.pass, 0);
  assert.equal(query.overview.failed, 1);
  assert.equal(query.overview.unknown, 0);
  assert.equal(query.overview.pass_rate, 0);
  assert.equal(query.overview.average_duration_ms, 1234);
  assert.equal(query.overview.sessions, 1);
  const record = query.records[0];
  assert.equal(record?.record_id, first.record_id);
  assert.equal(record?.source, 'ledger');
  assert.equal(record?.host, 'deepseek-harness');
  assert.equal(record?.project_root, project);
  assert.equal(record?.project_name, 'project');
  assert.equal(record?.session_id, 'sess-record-1');
  assert.equal(record?.turn, 2);
  assert.equal(record?.attempt, 0);
  assert.equal(record?.turn_start_seq, 10);
  assert.equal(record?.question, 'Does the build pass?');
  assert.equal(record?.kind, 'pack');
  assert.equal(record?.mode, 'audit');
  assert.equal(record?.read_only, false);
  assert.equal(record?.enforced, false);
  assert.equal(record?.verdict, 'FAILED');
  assert.equal(record?.summary, 'tests failed after edit');
  assert.equal(record?.duration_ms, 1234);
  assert.deepEqual(record?.missing_conditions, [{ check_id: 'check-maintainer-test', reason: 'tests failed' }]);
  assert.equal(record?.created_at, '2026-12-20T08:00:00.000Z');

  const invalidJson = run(project, ['workbench', 'record'], '{not json');
  assert.equal(invalidJson.status, 3);
  assert.match(invalidJson.stderr, /workbench record JSON is invalid/);

  const invalidRecord = run(project, ['workbench', 'record'], '{"host":"deepseek-harness"}');
  assert.equal(invalidRecord.status, 3);
  assert.match(invalidRecord.stderr, /kind/);

  const missingConfigDir = path.join(root, 'no-config');
  await mkdir(missingConfigDir, { recursive: true });
  const missingConfig = run(missingConfigDir, ['workbench', 'query', '--json']);
  assert.equal(missingConfig.status, 3);
  assert.match(missingConfig.stderr, /assay\.config\.json not found/);

  const help = run(project, ['workbench', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /assay workbench record/);
  assert.match(help.stdout, /assay workbench query/);
  const queryHelp = run(project, ['workbench', 'query', '--help']);
  assert.equal(queryHelp.status, 0, queryHelp.stderr);
  assert.match(queryHelp.stdout, /workbench query/);
  const unknownSubcommand = run(project, ['workbench', 'wat']);
  assert.equal(unknownSubcommand.status, 3);
  assert.match(unknownSubcommand.stderr, /unknown workbench subcommand/);
});

test('workbench ranges and daily buckets follow the local calendar day', async (t) => {
  const { project } = await setupProject(t);
  const now = new Date(2026, 11, 20, 12, 0, 0);
  const earlyToday = new Date(2026, 11, 20, 0, 30, 0).toISOString();
  const lateYesterday = new Date(2026, 11, 19, 23, 30, 0).toISOString();
  for (const [occurred_at, question] of [
    [earlyToday, 'early local run'],
    [lateYesterday, 'late local run'],
  ] as const) {
    const recorded = await recordViaCli(project, {
      host: 'deepseek-harness',
      question,
      kind: 'pack',
      verdict: 'PASS',
      session_id: 'sess-local-day',
      turn: 1,
      attempt: 0,
      occurred_at,
    });
    assert.equal(recorded.status, 'recorded');
  }
  const today = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', 'today', '--now', now.toISOString()]),
  );
  assert.equal(today.overview.total, 1, 'local 00:30 belongs to today');
  assert.equal(today.overview.daily.length, 1);
  assert.equal(today.overview.daily[0]?.date, '2026-12-20');
  assert.equal(today.records[0]?.question, 'early local run');

  const week = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', '7d', '--now', now.toISOString()]),
  );
  assert.equal(week.overview.total, 2);
  assert.equal(week.overview.daily.at(-1)?.date, '2026-12-20');
  assert.equal(week.overview.daily.at(-1)?.total, 1);
  assert.equal(week.overview.daily.at(-2)?.date, '2026-12-19');
  assert.equal(week.overview.daily.at(-2)?.total, 1);
});

test('workbench query merges ledger and legacy runs, aggregates metrics and applies filters', async (t) => {
  const { root, project } = await setupProject(t);
  const otherProject = path.join(root, 'other-project');
  const [legacyRun1, legacyRun2] = seedLegacyPackRuns(project, [
    {
      completionRequestId: 'crq-legacy-1',
      verdict: 'FAILED',
      createdAt: '2026-12-19T08:00:00Z',
      startedAt: '2026-12-19T07:59:58.000Z',
      finishedAt: '2026-12-19T08:00:00.000Z',
      summary: 'Legacy gate failure',
      missingConditions: [{ check_id: 'check-maintainer-test', reason: 'legacy tests failed' }],
      protocol: { sessionId: 'sess-legacy-1', turn: 7, attempt: 0 },
    },
    {
      completionRequestId: 'crq-legacy-2',
      verdict: 'PASS',
      createdAt: '2026-12-19T09:00:00Z',
      startedAt: '2026-12-19T08:59:58.000Z',
      finishedAt: '2026-12-19T09:00:00.000Z',
      summary: 'Legacy gate pass',
      missingConditions: [],
    },
  ]);
  assert.ok(legacyRun1 && legacyRun2);

  const ledgerSeeds = [
    {
      host: 'deepseek-harness',
      session_id: 'sess-live-1',
      turn: 1,
      attempt: 0,
      turn_start_seq: 5,
      question: 'Fix the failing test',
      kind: 'pack',
      verdict: 'PASS',
      mode: 'enforce',
      read_only: false,
      action: 'allow',
      enforced: true,
      completion_status: 'REQUESTED',
      completion_request_id: 'crq-live-1',
      run_id: 'run-live-1',
      summary: 'all checks passed',
      duration_ms: 1000,
      occurred_at: '2026-12-20T09:00:00Z',
    },
    {
      host: 'deepseek-harness',
      session_id: 'sess-live-1',
      turn: 2,
      attempt: 0,
      turn_start_seq: 9,
      question: 'Explain the API',
      kind: 'answer',
      verdict: 'FAILED',
      mode: 'audit',
      read_only: true,
      answer_verdict: 'FAILED',
      answer_status: 'FINAL',
      answer_run_id: 'run-live-answer-2',
      completion_request_id: 'crq-live-2',
      summary: 'answer missing evidence',
      missing_conditions: [{ check_id: 'check-answer-satisfaction', reason: 'claim not supported' }],
      duration_ms: 3000,
      occurred_at: '2026-12-20T10:00:00Z',
    },
    {
      host: 'deepseek-harness',
      session_id: 'sess-live-2',
      turn: 0,
      attempt: 0,
      question: 'Deploy to staging',
      kind: 'pack',
      verdict: 'UNKNOWN',
      summary: 'evidence unavailable',
      missing_conditions: [{ check_id: 'check-deploy', reason: 'provider timeout' }],
      duration_ms: 2000,
      occurred_at: '2026-12-18T08:00:00Z',
    },
    {
      host: 'deepseek-harness',
      project_root: otherProject,
      session_id: 'sess-other',
      turn: 3,
      attempt: 1,
      question: 'Run smoke',
      kind: 'pack',
      verdict: 'PASS',
      duration_ms: 5000,
      occurred_at: '2026-12-16T08:00:00Z',
    },
    {
      host: 'deepseek-harness',
      session_id: 'sess-legacy-2',
      turn: 4,
      attempt: 0,
      question: 'Validate release',
      kind: 'pack',
      verdict: 'PASS',
      completion_request_id: 'crq-legacy-2',
      run_id: legacyRun2,
      summary: 'ledger supersedes legacy view',
      duration_ms: 1500,
      occurred_at: '2026-12-19T09:00:00Z',
    },
  ];
  for (const seed of ledgerSeeds) {
    const result = await recordViaCli(project, seed);
    assert.equal(result.status, 'recorded');
  }

  const all = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--now', FIXED_NOW]),
  );
  assert.equal(all.spec_version, '0.1.0');
  assert.equal(all.generated_at, '2026-12-20T12:00:00.000Z');
  assert.equal(all.range, 'all');
  assert.equal(all.project.root, project);
  assert.equal(all.project.name, 'project');
  assert.deepEqual(all.filters, { status: null, project: null, search: null, limit: 100 });
  assert.equal(all.overview.total, 6);
  assert.equal(all.overview.pass, 3);
  assert.equal(all.overview.failed, 2);
  assert.equal(all.overview.unknown, 1);
  assert.equal(all.overview.pass_rate, 0.5);
  assert.deepEqual(all.overview.by_status, { PASS: 3, FAILED: 2, UNKNOWN: 1 });
  assert.deepEqual(all.overview.by_kind, {
    pack: { total: 5, pass: 3, failed: 1, unknown: 1 },
    answer: { total: 1, pass: 0, failed: 1, unknown: 0 },
    gate_fault: { total: 0, pass: 0, failed: 0, unknown: 0 },
    conflict: { total: 0, pass: 0, failed: 0, unknown: 0 },
    refused: { total: 0, pass: 0, failed: 0, unknown: 0 },
  });
  assert.equal(all.overview.average_duration_ms, 2417);
  assert.equal(all.overview.duration_samples, 6);
  assert.equal(all.overview.sessions, 5);
  assert.deepEqual(all.overview.failure_reasons, [
    { key: 'check-answer-satisfaction', count: 1 },
    { key: 'check-deploy', count: 1 },
    { key: 'check-maintainer-test', count: 1 },
  ]);
  assert.deepEqual(
    all.overview.daily.map((bucket) => ({
      date: bucket.date,
      total: bucket.total,
      pass: bucket.pass,
      failed: bucket.failed,
      unknown: bucket.unknown,
    })),
    [
      { date: '2026-12-16', total: 1, pass: 1, failed: 0, unknown: 0 },
      { date: '2026-12-17', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-18', total: 1, pass: 0, failed: 0, unknown: 1 },
      { date: '2026-12-19', total: 2, pass: 1, failed: 1, unknown: 0 },
      { date: '2026-12-20', total: 2, pass: 1, failed: 1, unknown: 0 },
    ],
  );
  assert.equal(all.overview.by_project.length, 2);
  const currentSummary = all.overview.by_project.find((item) => item.name === 'project');
  assert.deepEqual(currentSummary, {
    project_root: project,
    name: 'project',
    total: 5,
    pass: 2,
    failed: 2,
    unknown: 1,
    pass_rate: 0.4,
  });
  const otherSummary = all.overview.by_project.find((item) => item.name === 'other-project');
  assert.deepEqual(otherSummary, {
    project_root: otherProject,
    name: 'other-project',
    total: 1,
    pass: 1,
    failed: 0,
    unknown: 0,
    pass_rate: 1,
  });

  assert.equal(all.records.length, 6);
  assert.deepEqual(
    all.records.map((record) => record.created_at),
    [
      '2026-12-20T10:00:00.000Z',
      '2026-12-20T09:00:00.000Z',
      '2026-12-19T09:00:00.000Z',
      '2026-12-19T08:00:00.000Z',
      '2026-12-18T08:00:00.000Z',
      '2026-12-16T08:00:00.000Z',
    ],
  );
  const answerLedger = all.records[0];
  assert.equal(answerLedger?.source, 'ledger');
  assert.equal(answerLedger?.kind, 'answer');
  assert.equal(answerLedger?.read_only, true);
  assert.equal(answerLedger?.answer_verdict, 'FAILED');
  assert.equal(answerLedger?.answer_status, 'FINAL');
  assert.equal(answerLedger?.answer_run_id, 'run-live-answer-2');
  assert.equal(answerLedger?.session_id, 'sess-live-1');
  assert.equal(answerLedger?.turn, 2);
  assert.equal(answerLedger?.question, 'Explain the API');

  const legacyFailure = all.records.find((record) => record.run_id === legacyRun1);
  assert.ok(legacyFailure);
  assert.equal(legacyFailure.source, 'legacy');
  assert.equal(legacyFailure.host, 'deepseek-harness');
  assert.equal(legacyFailure.kind, 'pack');
  assert.equal(legacyFailure.verdict, 'FAILED');
  assert.equal(legacyFailure.session_id, 'sess-legacy-1');
  assert.equal(legacyFailure.turn, 7);
  assert.equal(legacyFailure.attempt, 0);
  assert.equal(legacyFailure.question, null);
  assert.equal(legacyFailure.completion_request_id, 'crq-legacy-1');
  assert.equal(legacyFailure.summary, 'Legacy gate failure');
  assert.equal(legacyFailure.duration_ms, 2000);
  assert.equal(legacyFailure.task_id, 'p0-discount');
  assert.equal(legacyFailure.pack_id, 'p0-discount');
  assert.equal(legacyFailure.project_root, project);
  assert.deepEqual(legacyFailure.missing_conditions, [
    { check_id: 'check-maintainer-test', reason: 'legacy tests failed' },
  ]);

  const deduped = all.records.filter((record) => record.run_id === legacyRun2);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]?.source, 'ledger');
  assert.equal(deduped[0]?.summary, 'ledger supersedes legacy view');
  assert.equal(deduped[0]?.completion_request_id, 'crq-legacy-2');

  const today = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', 'today', '--now', FIXED_NOW]),
  );
  assert.equal(today.range, 'today');
  assert.equal(today.overview.total, 2);
  assert.equal(today.overview.pass, 1);
  assert.equal(today.overview.failed, 1);
  assert.equal(today.overview.unknown, 0);
  assert.equal(today.overview.pass_rate, 0.5);
  assert.equal(today.overview.daily.length, 1);
  assert.equal(today.overview.daily[0]?.date, '2026-12-20');
  assert.equal(today.overview.daily[0]?.total, 2);
  assert.deepEqual(today.records.map((record) => record.verdict), ['FAILED', 'PASS']);

  const sevenDays = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', '7d', '--now', FIXED_NOW]),
  );
  assert.equal(sevenDays.overview.total, 6);
  assert.equal(sevenDays.overview.pass_rate, 0.5);
  assert.equal(sevenDays.overview.daily.length, 7);
  assert.equal(sevenDays.overview.daily[0]?.date, '2026-12-14');
  assert.equal(sevenDays.overview.daily[6]?.date, '2026-12-20');
  assert.deepEqual(
    sevenDays.overview.daily.map((bucket) => bucket.total),
    [0, 0, 1, 0, 1, 2, 2],
  );

  const thirtyDays = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', '30d', '--now', FIXED_NOW]),
  );
  assert.equal(thirtyDays.overview.total, 6);
  assert.equal(thirtyDays.overview.daily.length, 30);
  assert.equal(thirtyDays.overview.daily[0]?.date, '2026-11-21');
  assert.equal(thirtyDays.overview.daily[29]?.date, '2026-12-20');

  const failedOnly = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--status', 'FAILED', '--now', FIXED_NOW]),
  );
  assert.equal(failedOnly.overview.total, 6);
  assert.equal(failedOnly.records.length, 2);
  assert.deepEqual(failedOnly.records.map((record) => record.verdict), ['FAILED', 'FAILED']);
  assert.equal(failedOnly.records[0]?.question, 'Explain the API');
  assert.equal(failedOnly.records[1]?.run_id, legacyRun1);

  const unknownOnly = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--status', 'unknown', '--now', FIXED_NOW]),
  );
  assert.equal(unknownOnly.records.length, 1);
  assert.equal(unknownOnly.records[0]?.question, 'Deploy to staging');

  const searchQuestion = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--search', 'deploy', '--now', FIXED_NOW]),
  );
  assert.equal(searchQuestion.overview.total, 6);
  assert.equal(searchQuestion.records.length, 1);
  assert.equal(searchQuestion.records[0]?.question, 'Deploy to staging');

  const searchCondition = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--search', 'CHECK-MAINTAINER', '--now', FIXED_NOW]),
  );
  assert.equal(searchCondition.records.length, 1);
  assert.equal(searchCondition.records[0]?.run_id, legacyRun1);
  assert.equal(searchCondition.records[0]?.session_id, 'sess-legacy-1');

  const projectFilter = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--project', 'other-project', '--now', FIXED_NOW]),
  );
  assert.equal(projectFilter.overview.total, 1);
  assert.equal(projectFilter.overview.pass, 1);
  assert.equal(projectFilter.overview.pass_rate, 1);
  assert.equal(projectFilter.overview.by_project.length, 1);
  assert.equal(projectFilter.overview.by_project[0]?.name, 'other-project');
  assert.equal(projectFilter.records.length, 1);
  assert.equal(projectFilter.records[0]?.question, 'Run smoke');

  const currentProjectFilter = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--project', 'project', '--now', FIXED_NOW]),
  );
  assert.equal(currentProjectFilter.overview.total, 5);
  assert.equal(currentProjectFilter.overview.pass, 2);
  assert.equal(currentProjectFilter.overview.failed, 2);
  assert.equal(currentProjectFilter.overview.unknown, 1);
  assert.equal(currentProjectFilter.overview.pass_rate, 0.4);

  const limited = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--limit', '2', '--now', FIXED_NOW]),
  );
  assert.equal(limited.filters.limit, 2);
  assert.equal(limited.overview.total, 6);
  assert.equal(limited.records.length, 2);
  assert.deepEqual(limited.records.map((record) => record.created_at), [
    '2026-12-20T10:00:00.000Z',
    '2026-12-20T09:00:00.000Z',
  ]);

  const human = run(project, ['workbench', 'query', '--range', '7d', '--now', FIXED_NOW]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /Workbench: project/);
  assert.match(human.stdout, /6 total, 3 PASS, 2 FAILED, 1 UNKNOWN, pass rate 50\.0%/);
  assert.match(human.stdout, /Records:   6 shown \(limit 100\)/);
  assert.match(human.stdout, /\[PASS\] .* session=sess-live-1#turn1 Fix the failing test/);
  assert.match(human.stdout, /\[FAILED\] .* session=sess-legacy-1#turn7 Legacy gate failure/);
  assert.match(human.stdout, /other-project\(1, 100\.0%\)/);

  for (const args of [
    ['workbench', 'query', '--range', 'year', '--json'],
    ['workbench', 'query', '--status', 'MAYBE', '--json'],
    ['workbench', 'query', '--limit', '0', '--json'],
    ['workbench', 'query', '--limit', '501', '--json'],
    ['workbench', 'query', '--limit', 'abc', '--json'],
    ['workbench', 'query', '--now', 'not-a-time', '--json'],
    ['workbench', 'query', '--unknown-flag', 'x', '--json'],
  ]) {
    const invalid = run(project, args);
    assert.equal(invalid.status, 3, `${args.join(' ')} should fail with tool error`);
    assert.match(invalid.stderr, /assay: /);
  }
  const tooLongSearch = run(project, ['workbench', 'query', '--search', 'x'.repeat(201), '--json']);
  assert.equal(tooLongSearch.status, 3);
  assert.match(tooLongSearch.stderr, /--search must be at most 200 characters/);
  const positional = run(project, ['workbench', 'query', 'extra', '--json']);
  assert.equal(positional.status, 3);
  assert.match(positional.stderr, /takes options only/);
});

test('workbench query surfaces legacy answer runs without session links', async (t) => {
  const { project } = await setupProject(t);
  const workspaceDir = path.join(project, 'workspaces', 'demo');
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(path.join(workspaceDir, 'README.md'), '# Demo\n', 'utf8');
  const answer = run(
    project,
    ['answer', 'verify', '--workspace', 'workspaces/demo', '--json'],
    JSON.stringify({
      question: 'Is the sky blue?',
      answer: 'The sky appears blue during the day.',
      judgment: { result: 'PASS', reason: 'accepted by host judge' },
    }),
  );
  const answerOutput = JSON.parse(answer.stdout) as {
    status: string;
    run_id?: string;
    verdict?: VerdictState;
  };
  assert.ok(answer.status === 0 || answer.status === 1 || answer.status === 2, answer.stderr || answer.stdout);
  assert.equal(answerOutput.status, 'FINAL', answer.stderr || answer.stdout);
  assert.ok(answerOutput.run_id);
  assert.ok(answerOutput.verdict);

  const result = parseJson<WorkbenchResult>(
    run(project, ['workbench', 'query', '--json', '--range', 'all', '--now', FIXED_NOW]),
  );
  assert.equal(result.overview.total, 1);
  assert.equal(result.overview.by_kind.answer.total, 1);
  assert.equal(result.overview.sessions, 0);
  assert.equal(
    result.overview[answerOutput.verdict === 'PASS' ? 'pass' : answerOutput.verdict === 'FAILED' ? 'failed' : 'unknown'],
    1,
  );
  assert.equal(result.overview.pass_rate, answerOutput.verdict === 'PASS' ? 1 : 0);
  const record = result.records[0];
  assert.equal(record?.source, 'legacy');
  assert.equal(record?.kind, 'answer');
  assert.equal(record?.host, 'mcp-only');
  assert.equal(record?.session_id, null);
  assert.equal(record?.turn, null);
  assert.equal(record?.attempt, null);
  assert.equal(record?.turn_start_seq, null);
  assert.equal(record?.question, null);
  assert.equal(record?.read_only, true);
  assert.equal(record?.run_id, answerOutput.run_id);
  assert.equal(record?.verdict, answerOutput.verdict);
  assert.ok(record?.completion_request_id);
  assert.equal(record?.task_id, 'assay-answer');
  assert.equal(record?.pack_id, 'assay-answer-verify');
  assert.equal(record?.project_root, project);
  assert.equal(result.overview.by_project[0]?.total, 1);
});
