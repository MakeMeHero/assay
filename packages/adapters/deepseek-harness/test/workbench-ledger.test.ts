import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractTurnSnapshot,
  handleSessionCreated,
  handleTurnStopping,
  readWorkbenchProjectRegistry,
  resetAnswerGateSkipCache,
  writeWorkbenchProjectRegistry,
  type AssayProcessResult,
  type DshAgentLike,
  type DshConfig,
  type DshEventEnvelope,
  type DshLogger,
  type DshRuntime,
  type DshSessionLike,
  type DshUserMessage,
} from '../src/index.js';

type Scenario = 'pass' | 'failed' | 'unknown' | 'fault';
type AnswerMode = 'pass' | 'judge_required';

function makeConfig(overrides: Partial<DshConfig> = {}): DshConfig {
  return {
    assay_cli: 'assay-cli.js',
    assay_command: null,
    node: 'node',
    project_root: '/project',
    task_id: 'dsh-workbench-task',
    pack: 'pack.yaml',
    workspace: '.',
    mode: 'enforce',
    repo_id: 'default',
    timeout_seconds: 30,
    answer_verify: false,
    answer_verify_timeout_seconds: 20,
    dsh_version: '0.3.0-rc.4',
    dsh_version_range: null,
    ...overrides,
  };
}

function makeLogger(logs: string[]): DshLogger {
  return {
    info: (message) => logs.push(`info:${message}`),
    warn: (message) => logs.push(`warn:${message}`),
  };
}

function makeRuntime(
  runner: (config: DshConfig, args: string[], inputText?: string) => Promise<AssayProcessResult>,
  config: DshConfig | null,
  logs: string[] = [],
  extras: { workbenchDir?: string; explicitConfigPath?: string; now?: () => string } = {},
): DshRuntime {
  return {
    now: extras.now ?? (() => '2026-12-19T00:00:00.000Z'),
    loadConfig: () => config,
    runAssay: runner,
    logger: makeLogger(logs),
    ...(extras.workbenchDir === undefined ? {} : { workbenchDir: extras.workbenchDir }),
    ...(extras.explicitConfigPath === undefined ? {} : { explicitConfigPath: extras.explicitConfigPath }),
  };
}

function sessionEvents(
  options: {
    mutating?: boolean;
    assistantCount?: number;
    question?: string;
    answer?: string;
    turn?: number;
    seqs?: boolean;
  } = {},
): DshEventEnvelope[] {
  const turn = options.turn ?? 1;
  const includeSeq = options.seqs !== false;
  const nextSeq = (events: DshEventEnvelope[]): number | undefined => (includeSeq ? events.length : undefined);
  const events: DshEventEnvelope[] = [
    {
      type: 'turn/start',
      ...(nextSeq([]) === undefined ? {} : { seq: 0 }),
      data: { turn },
    },
    {
      type: 'user/message',
      ...(includeSeq ? { seq: 1 } : {}),
      data: {
        id: 'm-user',
        role: 'user',
        content: [{ type: 'text', text: options.question ?? 'Fix the failing test' }],
        source: { kind: 'user' },
      },
    },
  ];
  if (options.mutating ?? true) {
    events.push({
      type: 'tool/call',
      ...(nextSeq(events) === undefined ? {} : { seq: nextSeq(events) }),
      data: { turn, step: 1, callId: 'call-1', name: 'edit', arguments: '{}' },
    });
  }
  const assistantCount = options.assistantCount ?? 1;
  for (let index = 0; index < assistantCount; index += 1) {
    events.push({
      type: 'assistant/message',
      ...(nextSeq(events) === undefined ? {} : { seq: nextSeq(events) }),
      data: {
        turn,
        step: 1 + index,
        message: {
          id: `m-assistant-${index}`,
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: index === assistantCount - 1 ? (options.answer ?? 'Done') : `step ${index + 1}`,
            },
          ],
        },
      },
    });
  }
  return events;
}

function fakeAgent(events: DshEventEnvelope[], cwd = '/project') {
  const steered: DshUserMessage[] = [];
  const session: DshSessionLike = {
    id: 'dsh-session-1',
    header: { cwd },
    readEvents: async () => events,
  };
  const agent: DshAgentLike = {
    id: 'dsh-session-1',
    session,
    steer: (message: DshUserMessage) => {
      steered.push(message);
    },
  };
  return { agent, steered, session };
}

function verdictExit(verdict: unknown): number {
  if (verdict === 'PASS') return 0;
  if (verdict === 'FAILED') return 1;
  return 2;
}

function syntheticDecision(scenario: Scenario): Record<string, unknown> {
  if (scenario === 'pass') {
    return {
      action: 'allow',
      mode: 'enforce',
      enforced: true,
      verdict: 'PASS',
      completion_status: 'verified',
      feedback: {
        display_label: '已验证（PASS）',
        summary: '全部必需条件已通过。',
        missing_conditions: [],
        next_action: '无需修复。',
      },
    };
  }
  if (scenario === 'failed') {
    return {
      action: 'deny_continue',
      mode: 'enforce',
      enforced: true,
      verdict: 'FAILED',
      completion_status: 'needs_review',
      feedback: {
        display_label: '验证失败，回到原任务上下文修复（第 1/2 轮）',
        summary: '验证未通过：1 个缺失条件。',
        missing_conditions: [
          {
            check_id: 'check-dsh-test',
            criterion_id: 'c-dsh',
            expected: 'PASS',
            actual: 'FAIL',
            execution_status: 'COMPLETED',
            reason: 'test report records 1 failure and 0 errors',
            evidence_refs: ['ev-1'],
          },
        ],
        next_action: '只修复这些条件。',
      },
    };
  }
  return {
    action: 'request_review',
    mode: 'enforce',
    enforced: true,
    verdict: 'UNKNOWN',
    completion_status: 'needs_review',
    feedback: {
      display_label: '未验证，需人工确认',
      summary: '无法完成验证。',
      missing_conditions: [],
      next_action: '人工确认。',
    },
  };
}

interface LedgerCliState {
  records: Array<Record<string, unknown>>;
  gateCalls: number;
  answerCalls: number;
  answerInputs: Array<Record<string, unknown>>;
  eventCalls: number;
  storedEvents: Set<string>;
  runs: Map<string, { runId: string; decision: Record<string, unknown> }>;
}

function makeLedgerCli(
  options: {
    scenario?: Scenario;
    answerMode?: AnswerMode;
    failWorkbenchRecord?: boolean;
    eventConflict?: boolean;
  } = {},
) {
  const scenario = options.scenario ?? 'pass';
  const answerMode = options.answerMode ?? 'judge_required';
  const state: LedgerCliState = {
    records: [],
    gateCalls: 0,
    answerCalls: 0,
    answerInputs: [],
    eventCalls: 0,
    storedEvents: new Set(),
    runs: new Map(),
  };
  const runner = async (
    _config: DshConfig,
    args: string[],
    inputText?: string,
  ): Promise<AssayProcessResult> => {
    if (args[0] === 'event' && args[1] === 'record') {
      state.eventCalls += 1;
      if (options.eventConflict) {
        return { code: 2, stdout: `${JSON.stringify({ status: 'conflict' })}\n`, stderr: '' };
      }
      const event = JSON.parse(inputText ?? '{}') as Record<string, unknown>;
      const key = `${String(event.event_id)}:${String(event.idempotency_key)}`;
      if (state.storedEvents.has(key)) {
        return { code: 0, stdout: `${JSON.stringify({ status: 'duplicate' })}\n`, stderr: '' };
      }
      state.storedEvents.add(key);
      return { code: 0, stdout: `${JSON.stringify({ status: 'accepted' })}\n`, stderr: '' };
    }
    if (args[0] === 'workbench' && args[1] === 'record') {
      if (options.failWorkbenchRecord) {
        return { code: 3, stdout: '', stderr: 'ledger unavailable' };
      }
      state.records.push(JSON.parse(inputText ?? '{}') as Record<string, unknown>);
      return {
        code: 0,
        stdout: `${JSON.stringify({ status: 'recorded', record_id: 'wv_test' })}\n`,
        stderr: '',
      };
    }
    if (args[0] === 'gate' && args[1] === 'run') {
      state.gateCalls += 1;
      const completionRequestId = args[args.indexOf('--completion-request-id') + 1] ?? '';
      if (scenario === 'fault') return { code: 3, stdout: '', stderr: 'gate fault' };
      const existing = state.runs.get(completionRequestId);
      if (existing) {
        return {
          code: verdictExit(existing.decision.verdict),
          stdout: `${JSON.stringify({
            protocol_version: '1.0',
            run_id: existing.runId,
            completion_request_id: completionRequestId,
            reused: true,
            verdict: existing.decision.verdict,
            decision: existing.decision,
          })}\n`,
          stderr: '',
        };
      }
      const runId = `run_dsh_${state.runs.size + 1}`;
      const decision = syntheticDecision(scenario);
      state.runs.set(completionRequestId, { runId, decision });
      return {
        code: verdictExit(decision.verdict),
        stdout: `${JSON.stringify({
          protocol_version: '1.0',
          run_id: runId,
          completion_request_id: completionRequestId,
          reused: false,
          verdict: decision.verdict,
          decision,
        })}\n`,
        stderr: '',
      };
    }
    if (args[0] === 'answer' && args[1] === 'verify') {
      state.answerCalls += 1;
      state.answerInputs.push(JSON.parse(inputText ?? '{}') as Record<string, unknown>);
      if (answerMode === 'pass') {
        return {
          code: 0,
          stdout: `${JSON.stringify({
            protocol_version: '1.0',
            status: 'FINAL',
            verdict: 'PASS',
            run_id: 'run_answer_1',
            completion_request_id: 'crq_answer_1',
            decision: {
              verdict: 'PASS',
              feedback: { summary: 'reply accepted', missing_conditions: [] },
            },
          })}\n`,
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: `${JSON.stringify({
          protocol_version: '1.0',
          status: 'JUDGE_REQUIRED',
          completion_request_id: 'crq_pending',
          judge_request: {},
        })}\n`,
        stderr: '',
      };
    }
    return { code: 3, stdout: '', stderr: `unexpected args: ${args.join(' ')}` };
  };
  return { state, runner };
}

async function executeLedgerTurn(
  options: {
    scenario?: Scenario;
    answerMode?: AnswerMode;
    config?: Partial<DshConfig>;
    events?: DshEventEnvelope[];
    failWorkbenchRecord?: boolean;
    eventConflict?: boolean;
    workbenchDir?: string;
  } = {},
) {
  const config = makeConfig(options.config ?? {});
  const cli = makeLedgerCli({
    scenario: options.scenario ?? 'pass',
    answerMode: options.answerMode ?? 'judge_required',
    ...(options.failWorkbenchRecord ? { failWorkbenchRecord: true } : {}),
    ...(options.eventConflict ? { eventConflict: true } : {}),
  });
  const events = options.events ?? sessionEvents();
  const agentState = fakeAgent(events);
  const logs: string[] = [];
  const runtime = makeRuntime(cli.runner, config, logs, {
    ...(options.workbenchDir === undefined ? {} : { workbenchDir: options.workbenchDir }),
  });
  const outcome = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
  return { outcome, state: cli.state, logs, agentState, runtime, config };
}

test('extractTurnSnapshot captures turn_start_seq and question_seq from session events', () => {
  const events = sessionEvents({ turn: 2 });
  const snapshot = extractTurnSnapshot(events, 2);
  assert.equal(snapshot.turn_start_seq, 0);
  assert.equal(snapshot.question_seq, 1);
  assert.equal(snapshot.question, 'Fix the failing test');
  assert.equal(snapshot.assistant_count, 1);

  const noSeqs = extractTurnSnapshot(sessionEvents({ seqs: false }), 1);
  assert.equal(noSeqs.turn_start_seq, null);
  assert.equal(noSeqs.question_seq, null);

  const otherTurn = extractTurnSnapshot(events, 3);
  assert.equal(otherTurn.turn_start_seq, null);
  assert.equal(otherTurn.question_seq, 1);
});

test('PASS and FAILED+steer turns write complete ledger records', async () => {
  const pass = await executeLedgerTurn({ scenario: 'pass' });
  assert.equal(pass.state.records.length, 1);
  const passRecord = pass.state.records[0]!;
  assert.equal(passRecord.host, 'deepseek-harness');
  assert.equal(passRecord.project_root, '/project');
  assert.equal(passRecord.workspace, '.');
  assert.equal(passRecord.session_id, 'dsh-session-1');
  assert.equal(passRecord.turn, 1);
  assert.equal(passRecord.attempt, 1);
  assert.equal(passRecord.turn_start_seq, 0);
  assert.equal(passRecord.question, 'Fix the failing test');
  assert.equal(passRecord.kind, 'pack');
  assert.equal(passRecord.read_only, false);
  assert.equal(passRecord.mode, 'enforce');
  assert.equal(passRecord.completion_request_id, pass.outcome.completion_request_id);
  assert.equal(passRecord.run_id, 'run_dsh_1');
  assert.equal(passRecord.verdict, 'PASS');
  assert.equal(passRecord.action, 'allow');
  assert.equal(passRecord.enforced, true);
  assert.equal(passRecord.completion_status, 'verified');
  assert.equal(passRecord.summary, '全部必需条件已通过。');
  assert.deepEqual(passRecord.missing_conditions, []);
  assert.equal(passRecord.answer_verdict, null);
  assert.equal(passRecord.answer_status, null);
  assert.equal(passRecord.answer_run_id, null);
  assert.equal(typeof passRecord.duration_ms, 'number');
  assert.ok((passRecord.duration_ms as number) >= 0);
  assert.equal(passRecord.occurred_at, '2026-12-19T00:00:00.000Z');

  const failed = await executeLedgerTurn({ scenario: 'failed' });
  assert.equal(failed.outcome.action, 'block');
  assert.equal(failed.outcome.steered, true);
  assert.equal(failed.state.records.length, 1);
  const failedRecord = failed.state.records[0]!;
  assert.equal(failedRecord.kind, 'pack');
  assert.equal(failedRecord.verdict, 'FAILED');
  assert.equal(failedRecord.action, 'deny_continue');
  assert.equal(failedRecord.enforced, true);
  assert.equal(failedRecord.completion_status, 'needs_review');
  assert.equal(failedRecord.run_id, 'run_dsh_1');
  assert.equal(failedRecord.summary, '验证未通过：1 个缺失条件。');
  assert.deepEqual(failedRecord.missing_conditions, [
    {
      check_id: 'check-dsh-test',
      criterion_id: 'c-dsh',
      expected: 'PASS',
      actual: 'FAIL',
      execution_status: 'COMPLETED',
      reason: 'test report records 1 failure and 0 errors',
      evidence_refs: ['ev-1'],
    },
  ]);
});

test('UNKNOWN, gate faults and protocol conflicts are recorded without claiming verification', async () => {
  const unknown = await executeLedgerTurn({ scenario: 'unknown' });
  const unknownRecord = unknown.state.records[0]!;
  assert.equal(unknownRecord.kind, 'pack');
  assert.equal(unknownRecord.verdict, 'UNKNOWN');
  assert.equal(unknownRecord.action, 'request_review');
  assert.equal(unknownRecord.enforced, true);
  assert.equal(unknownRecord.completion_status, 'needs_review');
  assert.equal(unknownRecord.summary, '无法完成验证。');

  const fault = await executeLedgerTurn({ scenario: 'fault' });
  assert.equal(fault.state.gateCalls, 1);
  const faultRecord = fault.state.records[0]!;
  assert.equal(faultRecord.kind, 'gate_fault');
  assert.equal(faultRecord.verdict, 'UNKNOWN');
  assert.equal(faultRecord.action, 'allow');
  assert.equal(faultRecord.enforced, false);
  assert.equal(faultRecord.run_id, null);
  assert.equal(faultRecord.summary, '门禁故障，未强制/未验证');
  assert.deepEqual(faultRecord.missing_conditions, []);

  const conflict = await executeLedgerTurn({ scenario: 'pass', eventConflict: true });
  assert.equal(conflict.outcome.conflict, true);
  assert.equal(conflict.state.gateCalls, 0);
  const conflictRecord = conflict.state.records[0]!;
  assert.equal(conflictRecord.kind, 'conflict');
  assert.equal(conflictRecord.verdict, 'UNKNOWN');
  assert.equal(conflictRecord.action, 'allow');
  assert.equal(conflictRecord.enforced, false);
  assert.equal(conflictRecord.run_id, null);
  assert.match(String(conflictRecord.summary), /协议冲突/);
  assert.equal(conflictRecord.completion_request_id, conflict.outcome.completion_request_id);
});

test('unsupported host versions are recorded as refused without events or gate calls', async () => {
  const refused = await executeLedgerTurn({
    scenario: 'pass',
    config: {
      dsh_version: '0.4.0',
      dsh_version_range: { min: '0.3.0', max_exclusive: '0.4.0' },
    },
  });
  assert.equal(refused.outcome.refused, true);
  assert.equal(refused.state.eventCalls, 0);
  assert.equal(refused.state.gateCalls, 0);
  assert.equal(refused.state.records.length, 1);
  const record = refused.state.records[0]!;
  assert.equal(record.kind, 'refused');
  assert.equal(record.verdict, 'UNKNOWN');
  assert.equal(record.action, 'refused');
  assert.equal(record.enforced, false);
  assert.equal(record.run_id, null);
  assert.equal(record.turn_start_seq, 0);
  assert.equal(record.question, 'Fix the failing test');
  assert.match(String(record.summary), /版本/);
});

test('read-only turns record answer verdicts and align completion_request_id with answer verify', async () => {
  const pass = await executeLedgerTurn({
    scenario: 'failed',
    answerMode: 'pass',
    config: { answer_verify: true },
    events: sessionEvents({
      mutating: false,
      question: '用户列表是什么接口',
      answer: 'GET /api/users',
    }),
  });
  assert.equal(pass.outcome.read_only, true);
  assert.equal(pass.state.gateCalls, 0);
  assert.equal(pass.state.answerCalls, 1);
  const answerInput = pass.state.answerInputs[0]!;
  assert.equal(answerInput.question, '用户列表是什么接口');
  assert.equal(answerInput.answer, 'GET /api/users');
  assert.equal(answerInput.completion_request_id, pass.outcome.completion_request_id);
  const passRecord = pass.state.records[0]!;
  assert.equal(passRecord.kind, 'answer');
  assert.equal(passRecord.read_only, true);
  assert.equal(passRecord.verdict, 'PASS');
  assert.equal(passRecord.action, 'allow');
  assert.equal(passRecord.enforced, false);
  assert.equal(passRecord.run_id, null);
  assert.equal(passRecord.completion_status, null);
  assert.equal(passRecord.answer_verdict, 'PASS');
  assert.equal(passRecord.answer_status, 'FINAL');
  assert.equal(passRecord.answer_run_id, 'run_answer_1');
  assert.equal(passRecord.summary, 'reply accepted');
  assert.deepEqual(passRecord.missing_conditions, []);

  const pending = await executeLedgerTurn({
    scenario: 'failed',
    answerMode: 'judge_required',
    config: { answer_verify: true },
    events: sessionEvents({ mutating: false }),
  });
  assert.equal(pending.outcome.read_only, true);
  assert.equal(pending.state.gateCalls, 0);
  const pendingRecord = pending.state.records[0]!;
  assert.equal(pendingRecord.kind, 'answer');
  assert.equal(pendingRecord.verdict, 'UNKNOWN');
  assert.equal(pendingRecord.read_only, true);
  assert.equal(pendingRecord.answer_verdict, null);
  assert.equal(pendingRecord.answer_status, 'JUDGE_REQUIRED');
  assert.equal(pendingRecord.answer_run_id, null);
  assert.match(String(pendingRecord.summary), /只读轮次/);

  const disabled = await executeLedgerTurn({
    scenario: 'failed',
    config: { answer_verify: false },
    events: sessionEvents({ mutating: false }),
  });
  assert.equal(disabled.state.answerCalls, 0);
  const disabledRecord = disabled.state.records[0]!;
  assert.equal(disabledRecord.kind, 'answer');
  assert.equal(disabledRecord.verdict, 'UNKNOWN');
  assert.equal(disabledRecord.answer_verdict, null);
  assert.equal(disabledRecord.answer_status, null);
  assert.equal(disabledRecord.answer_run_id, null);
  assert.equal(disabledRecord.summary, '只读轮次：未运行项目 Pack 门禁（未验证）');
});

test('skipped answer verification is recorded as SKIPPED without blocking the turn', async () => {
  resetAnswerGateSkipCache();
  try {
    const config = makeConfig({ answer_verify: true });
    const cli = makeLedgerCli({ scenario: 'failed', answerMode: 'judge_required' });
    const runner = async (cfg: DshConfig, args: string[], inputText?: string): Promise<AssayProcessResult> => {
      if (args[0] === 'answer' && args[1] === 'verify') {
        return {
          code: 0,
          stdout: `${JSON.stringify({ protocol_version: '1.0', status: 'SKIPPED', code: 'CONFIG_NOT_FOUND', reason: 'assay.config.json not found' })}\n`,
          stderr: '',
        };
      }
      return cli.runner(cfg, args, inputText);
    };
    const events = sessionEvents({ mutating: false, question: '今天苏州天气', answer: '晴到多云' });
    const agentState = fakeAgent(events);
    const runtime = makeRuntime(runner, config, []);
    const outcome = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    assert.equal(outcome.action, 'allow');
    assert.equal(outcome.steered, false);
    assert.equal(agentState.steered.length, 0);
    assert.equal(cli.state.records.length, 1);
    const record = cli.state.records[0]!;
    assert.equal(record.kind, 'answer');
    assert.equal(record.verdict, 'UNKNOWN');
    assert.equal(record.action, 'allow');
    assert.equal(record.answer_status, 'SKIPPED');
    assert.equal(record.answer_verdict, null);
    assert.equal(record.summary, 'assay.config.json not found');
  } finally {
    resetAnswerGateSkipCache();
  }
});

test('coding turns keep answer verification as a side label without overriding the pack verdict', async () => {
  const result = await executeLedgerTurn({
    scenario: 'failed',
    answerMode: 'pass',
    config: { answer_verify: true },
    events: sessionEvents({ mutating: true }),
  });
  assert.equal(result.state.gateCalls, 1);
  assert.equal(result.state.answerCalls, 1);
  const record = result.state.records[0]!;
  assert.equal(record.kind, 'pack');
  assert.equal(record.verdict, 'FAILED');
  assert.equal(record.action, 'deny_continue');
  assert.equal(record.answer_verdict, 'PASS');
  assert.equal(record.answer_status, 'FINAL');
  assert.equal(record.answer_run_id, 'run_answer_1');
  assert.equal(record.summary, '验证未通过：1 个缺失条件。');
  assert.equal((record.missing_conditions as unknown[]).length, 1);
});

test('duplicate turn-stopping boundaries keep the same ledger identity and remediation attempts stay distinct', async () => {
  const config = makeConfig();
  const cli = makeLedgerCli({ scenario: 'failed' });
  let events = sessionEvents({ assistantCount: 1 });
  const agentState = fakeAgent(events);
  const logs: string[] = [];
  const runtime = makeRuntime(cli.runner, config, logs);

  const first = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
  const second = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
  assert.equal(second.duplicate, true);
  assert.equal(second.completion_request_id, first.completion_request_id);
  assert.equal(cli.state.records.length, 2);
  const firstRecord = cli.state.records[0]!;
  const secondRecord = cli.state.records[1]!;
  for (const key of [
    'host',
    'project_root',
    'session_id',
    'turn',
    'attempt',
    'turn_start_seq',
    'question',
    'kind',
    'verdict',
    'completion_request_id',
    'run_id',
  ]) {
    assert.deepEqual(secondRecord[key], firstRecord[key], `duplicate records differ at ${key}`);
  }

  events = sessionEvents({ assistantCount: 2 });
  const retryAgent = fakeAgent(events);
  retryAgent.agent.id = 'dsh-session-1';
  const third = await handleTurnStopping({ agent: retryAgent.agent, turn: 1 }, runtime);
  assert.notEqual(third.completion_request_id, first.completion_request_id);
  assert.equal(cli.state.records.length, 3);
  const thirdRecord = cli.state.records[2]!;
  assert.equal(thirdRecord.turn, 1);
  assert.equal(thirdRecord.attempt, 2);
  assert.equal(thirdRecord.completion_request_id, third.completion_request_id);
  assert.equal(thirdRecord.question, firstRecord.question);
});

test('ledger write failures are logged and never alter the gate outcome', async () => {
  const result = await executeLedgerTurn({ scenario: 'pass', failWorkbenchRecord: true });
  assert.equal(result.outcome.action, 'allow');
  assert.equal(result.outcome.verdict, 'PASS');
  assert.equal(result.outcome.enforced, true);
  assert.equal(result.state.gateCalls, 1);
  assert.equal(result.state.records.length, 0);
  assert.ok(result.logs.some((line) => line.startsWith('warn:Assay: workbench record failed')));
});

test('project registry writes atomically, dedupes and keeps the most recent projects first', (t: TestContext) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'assay-dsh-registry-'));
  t.after(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const workbenchDir = path.join(base, 'dsh-home', 'plugins', 'assay');
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  mkdirSync(path.join(projectA, '.assay'), { recursive: true });
  mkdirSync(path.join(projectB, '.assay'), { recursive: true });

  const first = writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectA,
    config_path: path.join(projectA, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-18T00:00:00.000Z',
  });
  assert.equal(first.length, 1);
  const second = writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-19T00:00:00.000Z',
  });
  assert.deepEqual(second.map((entry) => entry.project_root), [projectB, projectA]);
  const third = writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectA,
    config_path: path.join(projectA, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-20T00:00:00.000Z',
  });
  assert.deepEqual(third.map((entry) => entry.project_root), [projectA, projectB]);
  assert.equal(third.length, 2);
  const file = path.join(workbenchDir, 'projects.json');
  assert.ok(existsSync(file));
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { spec_version: string; projects: unknown[] };
  assert.equal(parsed.spec_version, '0.1.0');
  assert.equal(parsed.projects.length, 2);
  assert.deepEqual(
    readdirSync(workbenchDir).filter((name) => name.startsWith('.projects.')),
    [],
  );
  assert.deepEqual(readWorkbenchProjectRegistry(workbenchDir).map((entry) => entry.project_root), [projectA, projectB]);

  writeFileSync(file, '{ not json', 'utf8');
  assert.deepEqual(readWorkbenchProjectRegistry(workbenchDir), []);
  const recovered = writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(recovered.length, 1);
  assert.equal(readWorkbenchProjectRegistry(workbenchDir)[0]?.project_root, projectB);
});

test('session and turn hooks update the workbench project registry', async (t: TestContext) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'assay-dsh-register-'));
  t.after(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const workbenchDir = path.join(base, 'plugins', 'assay');
  const projectRoot = path.join(base, 'project');
  mkdirSync(path.join(projectRoot, '.assay'), { recursive: true });
  const configFile = path.join(projectRoot, '.assay', 'deepseek-harness.json');
  writeFileSync(configFile, '{}', 'utf8');
  const config = makeConfig({ project_root: projectRoot });
  const cli = makeLedgerCli({ scenario: 'pass' });
  const logs: string[] = [];
  let now = '2026-12-19T01:00:00.000Z';
  const runtime = makeRuntime(cli.runner, config, logs, {
    workbenchDir,
    explicitConfigPath: configFile,
    now: () => now,
  });
  const agentState = fakeAgent(sessionEvents(), projectRoot);
  await handleSessionCreated({ agent: agentState.agent, source: 'startup' }, runtime);
  const afterCreate = readWorkbenchProjectRegistry(workbenchDir);
  assert.equal(afterCreate.length, 1);
  assert.equal(afterCreate[0]?.project_root, projectRoot);
  assert.equal(afterCreate[0]?.config_path, configFile);
  assert.equal(afterCreate[0]?.last_used_at, '2026-12-19T01:00:00.000Z');

  now = '2026-12-19T02:00:00.000Z';
  await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
  const afterTurn = readWorkbenchProjectRegistry(workbenchDir);
  assert.equal(afterTurn.length, 1);
  assert.equal(afterTurn[0]?.last_used_at, '2026-12-19T02:00:00.000Z');
  assert.equal(cli.state.records.length, 1);
});
