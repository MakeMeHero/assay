import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssayEvent, type AdapterDescriptor } from '@assay/core';
import {
  contractObservation,
  runAdapterContract,
  type ContractAdapter,
  type ContractObservation,
  type ContractScenarioId,
} from '@assay/adapter-contract';
import {
  ADAPTER_NAME,
  ADAPTER_VERSION,
  HOST,
  apply,
  createCompletionEvent,
  extractTurnSnapshot,
  handleSessionCreated,
  handleSessionDisposed,
  handleTurnStopping,
  isRootAgent,
  isVersionSupported,
  loadDshConfig,
  resetAnswerGateSkipCache,
  writeExternalJudgeSettings,
  type AssayProcessResult,
  type DshAgentLike,
  type DshConfig,
  type DshEventEnvelope,
  type DshLogger,
  type DshRuntime,
  type DshSessionLike,
  type DshUserMessage,
} from '../src/index.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(entries.map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

function digestOfPayload(payload: unknown): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(canonicalize({ version: 1, payload })))
    .digest('hex')}`;
}

function makeConfig(overrides: Partial<DshConfig> = {}): DshConfig {
  return {
    assay_cli: 'assay-cli.js',
    assay_command: null,
    node: 'node',
    project_root: '/project',
    task_id: 'dsh-contract-task',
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

type FakeScenario = 'pass' | 'failed' | 'unknown' | 'fault';
type AnswerBehaviour = 'judge_required' | 'pass';

interface FakeRun {
  runId: string;
  decision: Record<string, unknown>;
}

interface FakeCliState {
  scenario: FakeScenario;
  answerBehaviour: AnswerBehaviour;
  validatorCalls: number;
  gateCalls: number;
  answerCalls: number;
  answerInputs: string[];
  runIds: string[];
  requestIds: string[];
  gateArgs: string[][];
  events: Array<Record<string, unknown>>;
  eventStatus: string[];
  runs: Map<string, FakeRun>;
  stored: Map<string, string>;
}

function verdictExit(verdict: unknown): number {
  if (verdict === 'PASS') return 0;
  if (verdict === 'FAILED') return 1;
  return 2;
}

function syntheticDecision(scenario: FakeScenario): Record<string, unknown> {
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

function fakeCli(scenario: FakeScenario = 'pass', answerBehaviour: AnswerBehaviour = 'judge_required') {
  const state: FakeCliState = {
    scenario,
    answerBehaviour,
    validatorCalls: 0,
    gateCalls: 0,
    answerCalls: 0,
    answerInputs: [],
    runIds: [],
    requestIds: [],
    gateArgs: [],
    events: [],
    eventStatus: [],
    runs: new Map(),
    stored: new Map(),
  };
  const runner = async (
    _config: DshConfig,
    args: string[],
    inputText?: string,
  ): Promise<AssayProcessResult> => {
    if (args[0] === 'event' && args[1] === 'record') {
      const event = JSON.parse(inputText ?? '{}') as Record<string, unknown>;
      state.events.push(event);
      const key = `${String(event.event_id)}:${String(event.idempotency_key)}`;
      const digest = digestOfPayload(event.payload ?? {});
      const existing = state.stored.get(key);
      if (existing !== undefined) {
        if (existing === digest) {
          state.eventStatus.push('duplicate');
          return {
            code: 0,
            stdout: `${JSON.stringify({ status: 'duplicate', event_id: event.event_id })}\n`,
            stderr: '',
          };
        }
        state.eventStatus.push('conflict');
        return {
          code: 2,
          stdout: `${JSON.stringify({ status: 'conflict', event_id: event.event_id })}\n`,
          stderr: '',
        };
      }
      state.stored.set(key, digest);
      state.eventStatus.push('accepted');
      return {
        code: 0,
        stdout: `${JSON.stringify({ status: 'accepted', event_id: event.event_id })}\n`,
        stderr: '',
      };
    }
    if (args[0] === 'gate' && args[1] === 'run') {
      state.gateCalls += 1;
      state.gateArgs.push(args);
      const completionRequestId = args[args.indexOf('--completion-request-id') + 1] ?? '';
      state.requestIds.push(completionRequestId);
      if (state.scenario === 'fault') {
        return { code: 3, stdout: '', stderr: 'gate fault' };
      }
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
      const decision = syntheticDecision(state.scenario);
      state.runs.set(completionRequestId, { runId, decision });
      state.validatorCalls += 1;
      state.runIds.push(runId);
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
      state.answerInputs.push(inputText ?? '');
      const answerInput = JSON.parse(inputText ?? '{}') as Record<string, unknown>;
      if (answerInput.judgment !== undefined) {
        return {
          code: 0,
          stdout: `${JSON.stringify({ protocol_version: '1.0', status: 'FINAL', verdict: 'PASS', run_id: 'run_answer_judge_1' })}\n`,
          stderr: '',
        };
      }
      if (state.answerBehaviour === 'pass') {
        return {
          code: 0,
          stdout: `${JSON.stringify({ protocol_version: '1.0', status: 'VERIFIED', verdict: 'PASS', run_id: 'run_answer_1' })}\n`,
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: `${JSON.stringify({
          protocol_version: '1.0',
          status: 'JUDGE_REQUIRED',
          verdict: 'UNKNOWN',
          run_id: 'run_answer_pending',
          judge_request: {
            prompt_version: 'answer-judge-v2',
            system_prompt: 'You are an independent reply reviewer.',
            user_prompt: 'Review the reply against the evidence.',
            evidence_digest: 'sha256:test',
            allowed_refs: ['E1'],
          },
        })}\n`,
        stderr: '',
      };
    }
    return { code: 3, stdout: '', stderr: `unexpected args: ${args.join(' ')}` };
  };
  return { state, runner };
}

function sessionEvents(
  options: { mutating?: boolean; assistantCount?: number; question?: string; answer?: string; turn?: number } = {},
): DshEventEnvelope[] {
  const turn = options.turn ?? 1;
  const events: DshEventEnvelope[] = [
    {
      type: 'turn/start',
      seq: 0,
      data: { turn },
    },
    {
      type: 'user/message',
      seq: 1,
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
      seq: events.length,
      data: { turn, step: 1, callId: 'call-1', name: 'edit', arguments: '{}' },
    });
  }
  const assistantCount = options.assistantCount ?? 1;
  for (let index = 0; index < assistantCount; index += 1) {
    events.push({
      type: 'assistant/message',
      seq: events.length,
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

function fakeAgent(options: { events?: DshEventEnvelope[]; cwd?: string; steer?: boolean } = {}) {
  const events = options.events ?? sessionEvents();
  const steered: DshUserMessage[] = [];
  const session: DshSessionLike = {
    id: 'dsh-session-1',
    header: { cwd: options.cwd ?? '/project' },
    readEvents: async () => events,
  };
  const agent: DshAgentLike = {
    id: 'dsh-session-1',
    session,
    ...(options.steer === false
      ? {}
      : {
          steer: (message: DshUserMessage) => {
            steered.push(message);
          },
        }),
  };
  return { agent, steered, session };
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
  workbenchDir?: string,
  extra: Partial<DshRuntime> = {},
): DshRuntime {
  return {
    now: () => '2026-12-19T00:00:00.000Z',
    loadConfig: () => config,
    runAssay: runner,
    logger: makeLogger(logs),
    ...(workbenchDir === undefined ? {} : { workbenchDir }),
    ...extra,
  };
}

async function executeTurn(options: {
  scenario?: FakeScenario;
  config?: Partial<DshConfig> | null;
  events?: DshEventEnvelope[];
  steer?: boolean;
  seedConflict?: boolean;
  answerBehaviour?: AnswerBehaviour;
  turn?: number;
  workbenchDir?: string;
  runtimeExtra?: Partial<DshRuntime>;
} = {}) {
  const turn = options.turn ?? 1;
  const config = options.config === null ? null : makeConfig(options.config ?? {});
  const cli = fakeCli(options.scenario ?? 'pass', options.answerBehaviour ?? 'judge_required');
  const events = options.events ?? sessionEvents({ turn });
  const agentState = fakeAgent({ events, steer: options.steer });
  if (options.seedConflict && config) {
    const snapshot = extractTurnSnapshot(events, turn);
    const event = createCompletionEvent(config, 'dsh-session-1', turn, snapshot, '2026-12-18T00:00:00.000Z');
    cli.state.stored.set(`${event.event_id}:${event.idempotency_key}`, 'sha256:tampered');
  }
  const logs: string[] = [];
  const runtime = makeRuntime(cli.runner, config, logs, options.workbenchDir, options.runtimeExtra);
  const outcome = await handleTurnStopping({ agent: agentState.agent, turn }, runtime);
  return { outcome, state: cli.state, agent: agentState.agent, steered: agentState.steered, config, logs };
}

function observationFrom(
  scenario: ContractScenarioId,
  result: Awaited<ReturnType<typeof executeTurn>>,
): ContractObservation {
  const { outcome, state } = result;
  return contractObservation(scenario, {
    host: HOST,
    verdict: outcome.verdict,
    action: outcome.action,
    enforced: outcome.enforced,
    active_verification: state.validatorCalls > 0,
    validator_calls: state.validatorCalls,
    run_ids: state.runIds,
    completion_request_ids: state.requestIds,
    feedback: outcome.feedback
      ? {
          summary: outcome.feedback.summary,
          missing_conditions: outcome.feedback.missing_conditions.map((condition) => ({
            check_id: String(condition.check_id ?? ''),
            ...(condition.criterion_id === undefined ? {} : { criterion_id: String(condition.criterion_id) }),
            expected: String(condition.expected ?? ''),
            actual: String(condition.actual ?? ''),
            ...(condition.execution_status === undefined
              ? {}
              : { execution_status: String(condition.execution_status) }),
            ...(condition.reason === undefined ? {} : { reason: String(condition.reason) }),
          })),
        }
      : null,
    completion_status: outcome.completion_status,
    same_context_continued: outcome.steered,
    duplicate_detected: outcome.duplicate,
    conflict: outcome.conflict,
    refused: outcome.refused,
    degraded: outcome.degraded,
    message: outcome.message,
  });
}

const descriptor: AdapterDescriptor = {
  adapter: ADAPTER_NAME,
  adapter_version: ADAPTER_VERSION,
  host: HOST,
  level: 'L2',
  host_version_range: { min: '0.3.0', max_exclusive: '0.4.0' },
  verified_host_versions: [],
  verified_at: 'unverified',
  capabilities: {
    hook_enabled: true,
    can_block_stop: true,
    can_resume_same_context: true,
    auto_event_collection: true,
  },
  degradation: 'l1-mcp',
};

const dshContractAdapter: ContractAdapter = {
  descriptor,
  async sampleEvents() {
    const config = makeConfig();
    const cli = fakeCli('pass');
    const runtime = makeRuntime(cli.runner, config);
    const agentState = fakeAgent();
    await handleSessionCreated({ agent: agentState.agent, source: 'startup' }, runtime);
    await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    await handleSessionDisposed({ agent: agentState.agent }, runtime);
    return cli.state.events.map((event) => createAssayEvent(event as never));
  },
  async run(scenario) {
    switch (scenario) {
      case 'normal-pass':
        return observationFrom(scenario, await executeTurn({ scenario: 'pass' }));
      case 'failed-return':
        return observationFrom(scenario, await executeTurn({ scenario: 'failed' }));
      case 'unknown-review':
        return observationFrom(scenario, await executeTurn({ scenario: 'unknown' }));
      case 'hook-missing':
        return observationFrom(scenario, await executeTurn({ scenario: 'failed', steer: false }));
      case 'duplicate-completion': {
        const config = makeConfig();
        const cli = fakeCli('failed');
        const agentState = fakeAgent();
        const runtime = makeRuntime(cli.runner, config);
        await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
        const outcome = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
        return observationFrom(scenario, {
          outcome,
          state: cli.state,
          agent: agentState.agent,
          steered: agentState.steered,
          config,
          logs: [],
        });
      }
      case 'fresh-completion': {
        const config = makeConfig();
        const cli = fakeCli('failed');
        let events = sessionEvents({ assistantCount: 1 });
        const steered: DshUserMessage[] = [];
        const agent: DshAgentLike = {
          id: 'dsh-session-1',
          session: {
            id: 'dsh-session-1',
            header: { cwd: '/project' },
            readEvents: async () => events,
          },
          steer: (message: DshUserMessage) => {
            steered.push(message);
          },
        };
        const runtime = makeRuntime(cli.runner, config);
        await handleTurnStopping({ agent, turn: 1 }, runtime);
        events = sessionEvents({ assistantCount: 2 });
        const outcome = await handleTurnStopping({ agent, turn: 1 }, runtime);
        return observationFrom(scenario, { outcome, state: cli.state, agent, steered, config, logs: [] });
      }
      case 'payload-conflict':
        return observationFrom(scenario, await executeTurn({ scenario: 'pass', seedConflict: true }));
      case 'gate-fault':
        return observationFrom(scenario, await executeTurn({ scenario: 'fault' }));
      case 'unsupported-version':
        return observationFrom(
          scenario,
          await executeTurn({
            config: {
              dsh_version: '0.5.0',
              dsh_version_range: { min: '0.3.0', max_exclusive: '0.4.0' },
            },
          }),
        );
    }
  },
};

test('deepseek-harness adapter passes the L2 adapter contract suite', async () => {
  const suite = await runAdapterContract(dshContractAdapter);
  assert.equal(suite.ok, true, JSON.stringify(suite.cases.filter((item) => !item.ok), null, 2));
  assert.equal(suite.passed, suite.total);
  assert.equal(suite.total, 11);
});

test('FAILED steers with missing conditions in the same context and never replays work', async () => {
  const result = await executeTurn({ scenario: 'failed' });
  assert.equal(result.outcome.action, 'block');
  assert.equal(result.outcome.steered, true);
  assert.equal(result.outcome.enforced, true);
  assert.equal(result.outcome.verdict, 'FAILED');
  assert.equal(result.steered.length, 1);
  const message = result.steered[0]!;
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'assay');
  assert.equal(typeof message.id, 'string');
  const text = message.content[0]?.text ?? '';
  assert.match(text, /check-dsh-test/);
  assert.match(text, /缺失条件/);
  assert.match(text, /只修复这些条件/);
  const gateArgs = result.state.gateArgs[0]!;
  assert.equal(gateArgs[gateArgs.indexOf('--host') + 1], 'deepseek-harness');
  assert.equal(gateArgs[gateArgs.indexOf('--completion-request-id') + 1], result.outcome.completion_request_id);
});

test('PASS allows the turn without steering', async () => {
  const result = await executeTurn({ scenario: 'pass' });
  assert.equal(result.outcome.action, 'allow');
  assert.equal(result.outcome.verdict, 'PASS');
  assert.equal(result.outcome.enforced, true);
  assert.equal(result.outcome.completion_status, 'verified');
  assert.equal(result.steered.length, 0);
  assert.equal(result.state.validatorCalls, 1);
});

test('UNKNOWN requests review without steering and never reports verified', async () => {
  const result = await executeTurn({ scenario: 'unknown' });
  assert.equal(result.outcome.action, 'request_review');
  assert.equal(result.outcome.verdict, 'UNKNOWN');
  assert.equal(result.outcome.completion_status, 'needs_review');
  assert.equal(result.outcome.steered, false);
  assert.equal(result.steered.length, 0);
  assert.match(result.outcome.message, /未验证/);
});

test('a missing config or cwd is a silent no-op that never claims verification', async () => {
  const missingConfig = await executeTurn({ config: null });
  assert.equal(missingConfig.outcome.ran, false);
  assert.equal(missingConfig.outcome.verdict, null);
  assert.equal(missingConfig.state.gateCalls, 0);
  assert.equal(missingConfig.state.events.length, 0);
  assert.equal(missingConfig.steered.length, 0);

  const cli = fakeCli('failed');
  const runtime = makeRuntime(cli.runner, makeConfig());
  const agent: DshAgentLike = { id: 'no-cwd', session: { id: 'no-cwd' } };
  const outcome = await handleTurnStopping({ agent, turn: 1 }, runtime);
  assert.equal(outcome.ran, false);
  assert.equal(cli.state.gateCalls, 0);
});

test('read-only turns run only the answer lane and never run the project Pack gate', async () => {
  const result = await executeTurn({
    scenario: 'failed',
    answerBehaviour: 'pass',
    config: { answer_verify: true },
    events: sessionEvents({ mutating: false, question: '用户列表是什么接口', answer: 'GET /api/users' }),
  });
  assert.equal(result.outcome.read_only, true);
  assert.equal(result.state.gateCalls, 0);
  assert.equal(result.state.answerCalls, 1);
  assert.equal(result.steered.length, 0);
  assert.equal(result.outcome.answer?.verdict, 'PASS');
  assert.match(result.outcome.message, /PASS/);

  const pending = await executeTurn({
    scenario: 'failed',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events: sessionEvents({ mutating: false }),
  });
  assert.equal(pending.outcome.read_only, true);
  assert.equal(pending.state.gateCalls, 0);
  assert.equal(pending.state.answerCalls, 1);
  assert.equal(pending.steered.length, 0);
  assert.equal(pending.outcome.answer?.status, 'JUDGE_REQUIRED');
});

function fakeJudgeLlm(replies: string[]) {
  const calls: Array<Record<string, unknown>> = [];
  const llm = {
    stream(input: Record<string, unknown>) {
      calls.push(input);
      const text = replies.shift() ?? '';
      return (async function* () {
        yield { type: 'text-delta', text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  return { llm, calls };
}

test('DSH judge settings drive the JUDGE_REQUIRED round-trip only when enabled', async (t: TestContext) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assay-dsh-judge-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const events = sessionEvents({ mutating: false, question: '用户列表是什么接口', answer: 'GET /api/users' });
  writeExternalJudgeSettings(
    dir,
    {
      useExternalJudge: true,
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    },
    '2026-12-20T00:00:00.000Z',
  );
  const judge = fakeJudgeLlm([JSON.stringify({ result: 'PASS', reason: '与代码一致', evidence_refs: ['E1'] })]);
  const enabled = await executeTurn({
    scenario: 'pass',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events,
    workbenchDir: dir,
    runtimeExtra: { getLlm: () => judge.llm },
  });
  assert.equal(enabled.outcome.read_only, true);
  assert.equal(enabled.state.gateCalls, 0);
  assert.equal(enabled.state.answerCalls, 2);
  assert.equal(enabled.outcome.answer?.verdict, 'PASS');
  const firstInput = JSON.parse(enabled.state.answerInputs[0] ?? '{}') as Record<string, unknown>;
  assert.equal(firstInput.judgment, undefined);
  const secondInput = JSON.parse(enabled.state.answerInputs[1] ?? '{}') as Record<string, unknown>;
  assert.deepEqual(secondInput.judgment, {
    result: 'PASS',
    reason: '与代码一致',
    evidence_refs: ['E1'],
    evidence_digest: 'sha256:test',
    model: 'deepseek/deepseek-chat',
  });
  assert.equal(judge.calls.length, 1);
  assert.equal(judge.calls[0]?.provider, 'deepseek');
  assert.equal(judge.calls[0]?.model, 'deepseek-chat');
  assert.equal(judge.calls[0]?.reasoningEffort, 'high');
  assert.equal(judge.calls[0]?.system, 'You are an independent reply reviewer.');

  writeExternalJudgeSettings(
    dir,
    { useExternalJudge: false, selection: { provider: 'deepseek', model: 'deepseek-chat' } },
    '2026-12-20T00:01:00.000Z',
  );
  const disabledJudge = fakeJudgeLlm([]);
  const disabled = await executeTurn({
    scenario: 'pass',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events,
    workbenchDir: dir,
    runtimeExtra: { getLlm: () => disabledJudge.llm },
  });
  assert.equal(disabled.state.answerCalls, 1);
  assert.equal(disabled.outcome.answer?.status, 'JUDGE_REQUIRED');
  assert.equal(disabledJudge.calls.length, 0);
  const disabledInput = JSON.parse(disabled.state.answerInputs[0] ?? '{}') as Record<string, unknown>;
  assert.equal(disabledInput.judgment, undefined);
});

test('DSH judge failures degrade to SKIPPED and never claim PASS', async (t: TestContext) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assay-dsh-judge-fail-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const events = sessionEvents({ mutating: false, question: '用户列表是什么接口', answer: 'GET /api/users' });
  writeExternalJudgeSettings(dir, { useExternalJudge: true, selection: null }, '2026-12-20T00:00:00.000Z');

  const noService = await executeTurn({
    scenario: 'pass',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events,
    workbenchDir: dir,
  });
  assert.equal(noService.outcome.answer?.status, 'SKIPPED');
  assert.equal(noService.outcome.answer?.code, 'JUDGE_SERVICE_UNAVAILABLE');
  assert.equal(noService.state.answerCalls, 1);

  const missingModel = await executeTurn({
    scenario: 'pass',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events,
    workbenchDir: dir,
    runtimeExtra: { getLlm: () => fakeJudgeLlm([]).llm, getModelSelection: () => null },
  });
  assert.equal(missingModel.outcome.answer?.code, 'JUDGE_MODEL_MISSING');

  const badJudge = fakeJudgeLlm(['not json', 'still not json']);
  const callFailed = await executeTurn({
    scenario: 'pass',
    answerBehaviour: 'judge_required',
    config: { answer_verify: true },
    events,
    workbenchDir: dir,
    runtimeExtra: {
      getLlm: () => badJudge.llm,
      getModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
  });
  assert.equal(callFailed.outcome.answer?.status, 'SKIPPED');
  assert.equal(callFailed.outcome.answer?.code, 'JUDGE_CALL_FAILED');
  assert.equal(callFailed.state.answerCalls, 1);
  assert.equal(badJudge.calls.length, 2);
});

test('unavailable answer verification skips fail-open with a short timeout, caches the skip and never steers', async () => {
  resetAnswerGateSkipCache();
  try {
    const config = makeConfig({ answer_verify: true, answer_verify_timeout_seconds: 7 });
    const cli = fakeCli('failed');
    const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
    const runner = async (
      cfg: DshConfig,
      args: string[],
      inputText?: string,
      options?: { timeoutMs?: number },
    ): Promise<AssayProcessResult> => {
      calls.push({ args, ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
      if (args[0] === 'answer' && args[1] === 'verify') {
        return { code: 3, stdout: '', stderr: 'assay: unknown command: answer\n' };
      }
      return cli.runner(cfg, args, inputText);
    };
    const logs: string[] = [];
    const runtime = makeRuntime(runner, config, logs);
    const agentState = fakeAgent({
      events: sessionEvents({ mutating: false, question: '今天苏州天气', answer: '晴到多云' }),
    });
    const outcome = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    assert.equal(outcome.action, 'allow');
    assert.equal(outcome.read_only, true);
    assert.equal(outcome.steered, false);
    assert.equal(agentState.steered.length, 0);
    assert.equal(outcome.answer?.status, 'SKIPPED');
    assert.equal(outcome.answer?.code, 'CLI_UNAVAILABLE');
    assert.match(outcome.message, /已跳过/);
    const answerCall = calls.find((call) => call.args[0] === 'answer');
    assert.ok(answerCall);
    assert.ok(answerCall.args.includes('--optional'));
    assert.equal(answerCall.timeoutMs, 7000);

    await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    assert.equal(calls.filter((call) => call.args[0] === 'answer').length, 1, 'skip should be cached');
    assert.ok(logs.some((line) => /cached CLI_UNAVAILABLE/.test(line)));
  } finally {
    resetAnswerGateSkipCache();
  }
});

test('answer verification timeout and SKIPPED JSON fail open without steering', async () => {
  resetAnswerGateSkipCache();
  try {
    const cases: Array<{ result: AssayProcessResult; expectedCode: string }> = [
      { result: { code: null, stdout: '', stderr: '', error: 'timeout after 20000ms' }, expectedCode: 'CLI_TIMEOUT' },
      {
        result: {
          code: 0,
          stdout: `${JSON.stringify({ protocol_version: '1.0', status: 'SKIPPED', code: 'CONFIG_NOT_FOUND', reason: 'assay.config.json not found' })}\n`,
          stderr: '',
        },
        expectedCode: 'CONFIG_NOT_FOUND',
      },
    ];
    for (const [index, item] of cases.entries()) {
      const config = makeConfig({ answer_verify: true, project_root: `/project-${index}` });
      const cli = fakeCli('failed');
      const runner = async (cfg: DshConfig, args: string[], inputText?: string): Promise<AssayProcessResult> => {
        if (args[0] === 'answer' && args[1] === 'verify') return item.result;
        return cli.runner(cfg, args, inputText);
      };
      const runtime = makeRuntime(runner, config);
      const agentState = fakeAgent({ events: sessionEvents({ mutating: false }) });
      const outcome = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
      assert.equal(outcome.action, 'allow');
      assert.equal(outcome.steered, false);
      assert.equal(agentState.steered.length, 0);
      assert.equal(outcome.answer?.status, 'SKIPPED');
      assert.equal(outcome.answer?.code, item.expectedCode);
    }
  } finally {
    resetAnswerGateSkipCache();
  }
});

test('answer verification timeout is retried on the next turn instead of being negative-cached', async () => {
  resetAnswerGateSkipCache();
  try {
    const config = makeConfig({ answer_verify: true, project_root: '/project-retry-timeout' });
    const cli = fakeCli('failed');
    let answerCalls = 0;
    const runner = async (
      cfg: DshConfig,
      args: string[],
      inputText?: string,
    ): Promise<AssayProcessResult> => {
      if (args[0] === 'answer' && args[1] === 'verify') {
        answerCalls += 1;
        return { code: null, stdout: '', stderr: '', error: 'timeout after 60000ms' };
      }
      return cli.runner(cfg, args, inputText);
    };
    const runtime = makeRuntime(runner, config);
    const agentState = fakeAgent({ events: sessionEvents({ mutating: false }) });
    const first = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    assert.equal(first.action, 'allow');
    assert.equal(first.answer?.status, 'SKIPPED');
    assert.equal(first.answer?.code, 'CLI_TIMEOUT');
    const second = await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
    assert.equal(second.answer?.code, 'CLI_TIMEOUT');
    assert.equal(answerCalls, 2, 'a transient timeout must not be cached for the whole session');
  } finally {
    resetAnswerGateSkipCache();
  }
});

test('gate faults fail open as unverified and never steer', async () => {
  const result = await executeTurn({ scenario: 'fault' });
  assert.equal(result.outcome.fault, true);
  assert.equal(result.outcome.verdict, 'UNKNOWN');
  assert.equal(result.outcome.action, 'allow');
  assert.equal(result.outcome.enforced, false);
  assert.equal(result.steered.length, 0);
  assert.match(result.outcome.message, /未强制\/未验证/);
});

test('host version outside the declared range refuses before recording events or running the gate', async () => {
  const result = await executeTurn({
    scenario: 'failed',
    config: {
      dsh_version: '0.4.0',
      dsh_version_range: { min: '0.3.0', max_exclusive: '0.4.0' },
    },
  });
  assert.equal(result.outcome.refused, true);
  assert.equal(result.outcome.action, 'refused');
  assert.equal(result.state.gateCalls, 0);
  assert.equal(result.state.events.length, 0);
  assert.match(result.outcome.message, /版本/);
  assert.match(result.outcome.message, /范围/);
});

test('session lifecycle hooks record unified events with the deepseek-harness host', async () => {
  const config = makeConfig();
  const cli = fakeCli('pass');
  const runtime = makeRuntime(cli.runner, config);
  const agentState = fakeAgent();
  await handleSessionCreated({ agent: agentState.agent, source: 'startup' }, runtime);
  await handleTurnStopping({ agent: agentState.agent, turn: 1 }, runtime);
  await handleSessionDisposed({ agent: agentState.agent }, runtime);
  const kinds = cli.state.events.map((event) => event.kind);
  assert.deepEqual(kinds, ['task.started', 'agent.completion_requested', 'session.ended']);
  for (const event of cli.state.events) {
    assert.equal(event.host, 'deepseek-harness');
    assert.equal(event.adapter_version, ADAPTER_VERSION);
    assert.equal(event.host_version, '0.3.0-rc.4');
  }
  const completion = cli.state.events[1]!;
  assert.equal(
    (completion.payload as Record<string, unknown>).completion_request_id,
    cli.state.gateArgs[0]![cli.state.gateArgs[0]!.indexOf('--completion-request-id') + 1],
  );
});

test('protocol conflicts are visible and stop before the gate', async () => {
  const result = await executeTurn({ scenario: 'pass', seedConflict: true });
  assert.equal(result.outcome.conflict, true);
  assert.equal(result.outcome.verdict, 'UNKNOWN');
  assert.equal(result.state.gateCalls, 0);
  assert.equal(result.steered.length, 0);
  assert.match(result.outcome.message, /协议冲突/);
});

test('apply registers the agent lifecycle listeners and filters subagent trees', () => {
  const registered: string[] = [];
  const ctx = {
    on(event: string) {
      registered.push(event);
    },
  };
  apply(ctx, {});
  assert.deepEqual(registered.sort(), ['agent/created', 'agent/disposed', 'agent/turn-stopping']);

  const root = { id: 'root' } as DshAgentLike;
  const child = { id: 'child' } as DshAgentLike;
  const treeCtx = {
    on() {},
    get(name: string) {
      return name === 'agents' ? { rootOf: (agent: unknown) => (agent === child ? root : agent) } : undefined;
    },
  };
  assert.equal(isRootAgent(treeCtx, root), true);
  assert.equal(isRootAgent(treeCtx, child), false);
  assert.equal(isRootAgent({ on() {}, get: () => undefined }, child), true);

  const subagentsTreeCtx = {
    on() {},
    get(name: string) {
      if (name === 'subagents') return { rootOf: (agent: unknown) => (agent === child ? root : agent) };
      // `agents` without rootOf mirrors real DSH where rootOf lives on `subagents`.
      if (name === 'agents') return {};
      return undefined;
    },
  };
  assert.equal(isRootAgent(subagentsTreeCtx, root), true);
  assert.equal(isRootAgent(subagentsTreeCtx, child), false);
  const throwingCtx = {
    on() {},
    get(name: string) {
      if (name === 'subagents') throw new Error('subagent registry unavailable');
      return undefined;
    },
  };
  assert.equal(isRootAgent(throwingCtx, child), true);
});

test('version range matching handles prerelease host versions', () => {
  const range = { min: '0.3.0', max_exclusive: '0.4.0' };
  assert.equal(isVersionSupported('0.3.0-rc.4', range), true);
  assert.equal(isVersionSupported('0.3.1', range), true);
  assert.equal(isVersionSupported('0.4.0', range), false);
  assert.equal(isVersionSupported('0.2.9', range), false);
  assert.equal(isVersionSupported('unknown', range), false);

  const dsh04Range = { min: '0.3.0', max_exclusive: '0.5.0' };
  assert.equal(isVersionSupported('0.3.0-rc.4', dsh04Range), true);
  assert.equal(isVersionSupported('0.4.0-rc.1', dsh04Range), true);
  assert.equal(isVersionSupported('0.4.0', dsh04Range), true);
  assert.equal(isVersionSupported('0.2.9', dsh04Range), false);
  assert.equal(isVersionSupported('0.5.0', dsh04Range), false);
  assert.equal(isVersionSupported('0.5.0-rc.1', dsh04Range), false);
});

test('dsh plugin manifest declares DSH 0.3 and 0.4 engine compatibility', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../dsh-plugin-package.json', import.meta.url), 'utf8'),
  ) as {
    version: string;
    engines: { dsh?: string };
    dsh: { client: { inject: string[] } };
  };
  assert.equal(manifest.engines.dsh, '>=0.3.0-0 <0.5.0-0');
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));
});

test('config loading reads the project config and rejects broken files without throwing', (t: TestContext) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'assay-dsh-config-'));
  t.after(() => {
    // The OS temp directory is disposable.
  });
  mkdirSync(path.join(root, '.assay'), { recursive: true });
  const file = path.join(root, '.assay', 'deepseek-harness.json');
  writeFileSync(
    file,
    JSON.stringify({
      assay_cli: '/tmp/assay-cli.js',
      project_root: root,
      task_id: 'dsh-task',
      pack: 'pack.yaml',
      workspace: '.',
      mode: 'enforce',
      answer_verify: false,
      dsh_version: '0.3.0-rc.4',
      dsh_version_range: { min: '0.3.0', max_exclusive: '0.4.0' },
    }),
    'utf8',
  );
  const loaded = loadDshConfig(root);
  assert.equal(loaded?.task_id, 'dsh-task');
  assert.equal(loaded?.mode, 'enforce');
  assert.equal(loaded?.answer_verify, false);
  assert.deepEqual(loaded?.dsh_version_range, { min: '0.3.0', max_exclusive: '0.4.0' });

  const logs: string[] = [];
  writeFileSync(file, '{ not json', 'utf8');
  assert.equal(loadDshConfig(root, undefined, makeLogger(logs)), null);
  assert.equal(logs.some((line) => line.startsWith('warn:Assay: cannot load')), true);

  writeFileSync(file, JSON.stringify({ mode: 'enforce' }), 'utf8');
  const bundledDefault = loadDshConfig(root);
  assert.ok(bundledDefault);
  assert.equal(bundledDefault?.assay_cli, '');
  assert.equal(bundledDefault?.assay_command, null);
  assert.equal(bundledDefault?.project_root, root);
});
