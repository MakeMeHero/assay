import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssayEvent, eventIdFor, eventPayloadDigest, sha256 } from '@assay/core';
import { Store } from '@assay/storage';
import type { GateDecision, GateRunInput, GateRunResult } from '@assay/gate';
import { handleClaudeHook, hookSettingsSnippetForCommand, writeHookSettingsCommand, type AdapterRuntime } from '../src/index.js';

function countEvents(rt: AdapterRuntime, sessionId: string, kind: string): number {
  return rt.store.listProtocolEvents(sessionId).filter((event) => event.kind === kind).length;
}

function tempDir(t: TestContext): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'assay-adapter-'));
  t.after(() => {
    // Best-effort cleanup; the OS temp directory is disposable.
  });
  return directory;
}

function decision(overrides: Partial<GateDecision> = {}): GateDecision {
  return {
    action: 'deny_continue',
    mode: 'enforce',
    enforced: true,
    verdict: 'FAILED',
    feedback: {
      summary: '验证未通过：1 个缺失条件。',
      missing_conditions: [
        {
          check_id: 'check-maintainer-test',
          criterion_id: 'c-maintainer-acceptance',
          expected: 'PASS',
          actual: 'FAIL',
          execution_status: 'COMPLETED',
          reason: 'test report records 3 failures and 0 errors',
          evidence_refs: ['ev-1'],
        },
      ],
      next_action: '门禁只会重新验证，不会重放历史写操作。',
      display_label: '验证失败，回到原任务上下文修复（第 1/2 轮）',
    },
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: 0,
      failed: 1,
      unknown: 0,
      uncovered_criteria: [],
      optional_unknown_checks: [],
    },
    remediation_round: 1,
    idempotency_key: 'sha256:idem',
    failure_signature: 'sha256:failure',
    completion_status: 'needs_review',
    reasons: [{ code: 'REMEDIATE_IN_CONTEXT', message: 'repair round 1/2' }],
    ...overrides,
  };
}

function runtime(t: TestContext, overrides: Partial<AdapterRuntime> = {}): AdapterRuntime {
  const dir = tempDir(t);
  return {
    projectRoot: dir,
    config: {
      spec_version: '0.1.0',
      task_id: 'claude-task',
      pack: 'pack.yaml',
      workspace: '.',
      mode: 'enforce',
    },
    projectConfig: { database: ':memory:', evidenceDir: path.join(dir, 'evidence'), workspaceRoots: [dir] },
    store: new Store(':memory:'),
    ...overrides,
  };
}

test('UserPromptSubmit creates the task and tool events are deduplicated', async (t) => {
  const rt = runtime(t);
  try {
    const started = await handleClaudeHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'session-1',
        prompt: 'Fix the failing discount test',
        cwd: rt.projectRoot,
      },
      rt,
    );
    assert.deepEqual(started.output, {});
    assert.equal(rt.store.getTask('claude-task')?.goal, 'Fix the failing discount test');
    assert.equal(countEvents(rt, 'session-1', 'task.started'), 1);

    await handleClaudeHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'session-1',
        prompt: 'Fix the failing discount test',
        cwd: rt.projectRoot,
      },
      rt,
    );
    assert.equal(countEvents(rt, 'session-1', 'task.started'), 1);

    await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'session-1',
        tool_name: 'Edit',
        tool_use_id: 'tool-1',
        tool_input: { file_path: 'src/discount.js' },
        tool_response: { ok: true },
      },
      rt,
    );
    await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'session-1',
        tool_name: 'Edit',
        tool_use_id: 'tool-1',
        tool_input: { file_path: 'src/discount.js' },
        tool_response: { ok: true },
      },
      rt,
    );
    assert.equal(countEvents(rt, 'session-1', 'tool.completed'), 1);
  } finally {
    rt.store.close();
  }
});

test('Stop returns a top-level block decision with only missing-condition feedback', async (t) => {
  const transcript = path.join(tempDir(t), 'transcript.jsonl');
  writeFileSync(transcript, '{"type":"assistant"}\n', 'utf8');
  const calls: GateRunInput[] = [];
  const rt = runtime(t, {
    gateRunner: async (input) => {
      calls.push(input);
      return {
        run_id: 'run_1',
        decision: decision(),
        verdict: { verdict: 'FAILED' } as GateRunResult['verdict'],
        reused: false,
        completion_request: { completion_request_id: input.completionRequestId } as GateRunResult['completion_request'],
        report: null,
      };
    },
  });
  try {
    const event = {
      hook_event_name: 'Stop',
      session_id: 'session-stop',
      transcript_path: transcript,
      stop_hook_active: false,
      cwd: rt.projectRoot,
    };
    const first = await handleClaudeHook(event, rt);
    assert.equal(first.action, 'block');
    assert.equal(first.output.decision, 'block');
    const reason = String(first.output.reason);
    assert.match(reason, /check-maintainer-test/);
    assert.match(reason, /不会重放/);
    assert.match(reason, /ev-1/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.host.host, 'claude-code');
    assert.equal(calls[0]?.host.can_block_stop, true);

    const duplicate = await handleClaudeHook(event, rt);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.completionRequestId, calls[0]?.completionRequestId);
    assert.equal(duplicate.action, 'block');

    appendFileSync(transcript, '{"type":"assistant","content":"continued"}\n');
    await handleClaudeHook({ ...event, stop_hook_active: true }, rt);
    assert.notEqual(calls[2]?.completionRequestId, calls[0]?.completionRequestId);
  } finally {
    rt.store.close();
  }
});

test('non-blocking decisions produce a visible system message and allow the stop', async (t) => {
  const rt = runtime(t, {
    gateRunner: async () => ({
      run_id: 'run_2',
      decision: decision({
        action: 'request_review',
        enforced: true,
        completion_status: 'needs_review',
        feedback: { ...decision().feedback, display_label: '未验证，需人工确认' },
      }),
      verdict: { verdict: 'UNKNOWN' } as GateRunResult['verdict'],
      reused: false,
      completion_request: {} as GateRunResult['completion_request'],
      report: null,
    }),
  });
  try {
    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 'session-review', stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'allow');
    assert.equal(result.output.decision, undefined);
    assert.match(String(result.output.systemMessage), /需人工确认/);
  } finally {
    rt.store.close();
  }
});

test('gate errors fail open with an explicit unverified message', async (t) => {
  const rt = runtime(t, {
    gateRunner: async () => {
      throw new Error('database is locked');
    },
  });
  try {
    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 'session-error', stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'allow');
    assert.equal(result.output.decision, undefined);
    assert.match(String(result.output.systemMessage), /门禁故障/);
    assert.match(String(result.output.systemMessage), /未验证/);
    assert.ok(rt.store.listAudit().some((entry) => entry.action === 'GATE_HOOK_ERROR'));
  } finally {
    rt.store.close();
  }
});
test('elapsed time is derived from the observed task start for the same session', async (t) => {
  let current = '2026-12-13T00:00:00.000Z';
  const calls: GateRunInput[] = [];
  const rt = runtime(t, {
    now: () => current,
    gateRunner: async (input) => {
      calls.push(input);
      return {
        run_id: 'run_time',
        decision: decision({ feedback: { ...decision().feedback, display_label: '未验证，需人工确认' } }),
        verdict: { verdict: 'FAILED' } as GateRunResult['verdict'],
        reused: false,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
  });
  try {
    await handleClaudeHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 'session-time', prompt: 'Do the task' },
      rt,
    );
    current = '2026-12-13T00:00:05.000Z';
    await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 'session-time', stop_hook_active: false },
      rt,
    );
    assert.equal(calls[0]?.usage?.elapsed_ms, 5000);
  } finally {
    rt.store.close();
  }
});

test('an out-of-range host version is refused before any event or gate run', async (t) => {
  let gateCalls = 0;
  const rt = runtime(t, {
    hostVersion: '3.0.0',
    gateRunner: async () => {
      gateCalls += 1;
      throw new Error('gate must not run for a refused adapter');
    },
  });
  try {
    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 'session-version', stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'allow');
    assert.equal(result.refused, true);
    assert.match(String(result.output.systemMessage), /3\.0\.0/);
    assert.match(String(result.output.systemMessage), /升级/);
    assert.equal(gateCalls, 0);
    assert.equal(rt.store.listProtocolEvents().length, 0);
    assert.ok(rt.store.listAudit().some((entry) => entry.action === 'ADAPTER_REFUSED_HOST_VERSION'));
  } finally {
    rt.store.close();
  }
});

test('Stop records a unified completion event and replays reuse the same request id', async (t) => {
  const calls: GateRunInput[] = [];
  const rt = runtime(t, {
    gateRunner: async (input) => {
      calls.push(input);
      return {
        run_id: 'run_unified',
        decision: decision({ action: 'deny_continue' }),
        verdict: { verdict: 'FAILED' } as GateRunResult['verdict'],
        reused: calls.length > 1,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
  });
  try {
    const event = { hook_event_name: 'Stop', session_id: 'session-unified', stop_hook_active: false };
    await handleClaudeHook(event, rt);
    const events = rt.store.listProtocolEvents('session-unified');
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, 'agent.completion_requested');
    assert.equal(events[0]?.trust, 'HOST_OBSERVED');
    const payload = events[0]?.payload as Record<string, unknown>;
    assert.equal(payload.completion_request_id, calls[0]?.completionRequestId);

    const duplicate = await handleClaudeHook(event, rt);
    assert.equal(duplicate.duplicate, true);
    assert.equal(rt.store.listProtocolEvents('session-unified').length, 1);
    assert.equal(calls[1]?.completionRequestId, calls[0]?.completionRequestId);
  } finally {
    rt.store.close();
  }
});

test('a conflicting replay with the same event key is rejected as a protocol conflict', async (t) => {
  let gateCalls = 0;
  const rt = runtime(t, {
    gateRunner: async () => {
      gateCalls += 1;
      throw new Error('gate must not run for a conflicting event');
    },
  });
  try {
    const sessionId = 'session-conflict';
    const stablePayload = {
      hook_event_name: 'Stop',
      transcript_path: null,
      stop_hook_active: false,
      transcript_size: null,
    };
    const digest = eventPayloadDigest(stablePayload);
    const completionRequestId = `crq_${sha256({
      version: 1,
      host: 'claude-code',
      session_id: sessionId,
      payload_digest: digest,
    }).slice('sha256:'.length)}`;
    const fullPayload = { ...stablePayload, completion_request_id: completionRequestId };
    const eventId = eventIdFor({
      host: 'claude-code',
      session_id: sessionId,
      kind: 'agent.completion_requested',
      payload_digest: eventPayloadDigest(fullPayload),
    });
    const idempotencyKey = sha256({
      version: 1,
      task_id: 'claude-task',
      goal_revision: 1,
      pack_id: null,
      pack_revision: null,
      pack_digest: null,
      completion_request_id: completionRequestId,
    });
    const conflicting = createAssayEvent({
      event_id: eventId,
      idempotency_key: idempotencyKey,
      host: 'claude-code',
      host_version: '2.1.346',
      adapter_version: '0.1.0',
      kind: 'agent.completion_requested',
      occurred_at: '2026-12-13T00:00:00.000Z',
      session_id: sessionId,
      task_id: 'claude-task',
      goal_revision: 1,
      payload: { ...fullPayload, note: 'tampered' },
    });
    rt.store.recordProtocolEvent(conflicting);

    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: sessionId, stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'allow');
    assert.equal(result.conflict, true);
    assert.match(String(result.output.systemMessage), /协议冲突/);
    assert.equal(gateCalls, 0);
    assert.equal(rt.store.listProtocolEventConflicts().length, 1);
    assert.equal(rt.store.listProtocolEvents(sessionId).length, 1);
  } finally {
    rt.store.close();
  }
});

test('Stop also runs answer verification from the transcript turn when available', async (t) => {
  const transcript = path.join(tempDir(t), 'transcript.jsonl');
  writeFileSync(
    transcript,
    [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: '用户列表是什么接口，参数是什么' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '接口是 GET /api/users，参数 page、size' }] },
      }),
      '',
    ].join('\n'),
    'utf8',
  );
  const answerCalls: Array<{ question: string; answer: string; workspace: string }> = [];
  let projectGateCalls = 0;
  const passDecision = decision({
    action: 'allow',
    mode: 'audit',
    enforced: false,
    verdict: 'PASS',
    feedback: {
      summary: '全部必需条件已通过。',
      missing_conditions: [],
      next_action: '无需修复。',
      display_label: '已验证（PASS）',
    },
    remediation_round: 0,
    failure_signature: null,
    completion_status: 'verified',
    reasons: [{ code: 'VERDICT_PASS', message: 'ok' }],
  });
  const rt = runtime(t, {
    gateRunner: async () => {
      projectGateCalls += 1;
      return {
        run_id: 'run_project',
        decision: passDecision,
        verdict: { verdict: 'PASS' } as GateRunResult['verdict'],
        reused: false,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
    answerGateRunner: async (input) => {
      answerCalls.push({ question: input.question, answer: input.answer, workspace: input.workspace });
      return {
        run_id: 'run_answer',
        completion_request_id: 'crq_answer',
        independence: 'same_model_isolated',
        decision: passDecision,
        verdict: { verdict: 'PASS' } as GateRunResult['verdict'],
        reused: false,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
  });
  try {
    const result = await handleClaudeHook(
      {
        hook_event_name: 'Stop',
        session_id: 'session-answer',
        transcript_path: transcript,
        stop_hook_active: false,
      },
      rt,
    );
    assert.equal(result.action, 'allow');
    assert.equal(projectGateCalls, 0);
    assert.equal(answerCalls.length, 1);
    assert.equal(answerCalls[0]?.question, '用户列表是什么接口，参数是什么');
    assert.equal(answerCalls[0]?.answer, '接口是 GET /api/users，参数 page、size');
    assert.equal(answerCalls[0]?.workspace, rt.projectRoot);
    assert.equal(result.answer_run_id, 'run_answer');
    assert.equal(result.answer_decision?.verdict, 'PASS');
    assert.match(String(result.output.systemMessage), /Assay 回复验证/);
    assert.match(String(result.output.systemMessage), /run_answer/);
  } finally {
    rt.store.close();
  }
});

test('read-only answer lane FAILED blocks in enforce mode, while multi-part transcript text is combined', async (t) => {
  const transcript = path.join(tempDir(t), 'transcript-qa.jsonl');
  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'MAX_RETRY 是多少？' }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '结论第一段：MAX_RETRY 是 99。' }] } }),
      JSON.stringify({ isMeta: true, type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>internal</system-reminder>' }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '补充第二段：见 config.ts。' }] } }),
      '',
    ].join('\n'),
    'utf8',
  );
  const failDecision = decision({ action: 'allow', mode: 'audit', enforced: false });
  let capturedAnswer = '';
  let projectGateCalls = 0;
  const rt = runtime(t, {
    gateRunner: async () => {
      projectGateCalls += 1;
      return {
        run_id: 'run_project',
        decision: failDecision,
        verdict: { verdict: 'FAILED' } as GateRunResult['verdict'],
        reused: false,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
    answerGateRunner: async (input) => {
      capturedAnswer = input.answer;
      return {
        run_id: 'run_answer',
        completion_request_id: 'crq_answer',
        independence: 'same_model_host_isolated',
        decision: failDecision,
        verdict: { verdict: 'FAILED' } as GateRunResult['verdict'],
        reused: false,
        completion_request: {} as GateRunResult['completion_request'],
        report: null,
      };
    },
  });
  try {
    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 's-qa-fail', transcript_path: transcript, stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'block');
    assert.equal(projectGateCalls, 0);
    assert.match(capturedAnswer, /结论第一段：MAX_RETRY 是 99。/);
    assert.match(capturedAnswer, /补充第二段：见 config\.ts。/);
  } finally {
    rt.store.close();
  }
});

test('Stop hook settings replace stale Assay entries while preserving foreign hooks', (t) => {
  const dir = tempDir(t);
  const settingsFile = path.join(dir, '.claude', 'settings.json');
  mkdirSync(path.dirname(settingsFile), { recursive: true });
  writeFileSync(
    settingsFile,
    JSON.stringify(
      {
        permissions: { allow: ['Read'] },
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: 'node impeccable.js', timeout: 30 }] },
            { hooks: [{ type: 'command', command: 'node "C:/old/assay.js" hook claude', timeout: 120 }] },
          ],
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "C:/old/assay.js" hook claude', timeout: 15 }] }],
          PostToolUse: [
            {
              hooks: [
                { type: 'command', command: 'node "C:/old/assay.js" hook claude', timeout: 15 },
                { type: 'command', command: 'node lint.js', timeout: 15 },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeHookSettingsCommand(dir, 'node "D:/new/assay.js" hook claude', { stopTimeoutSeconds: 360 });
  const written = JSON.parse(readFileSync(settingsFile, 'utf8')) as {
    permissions: Record<string, unknown>;
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  assert.deepEqual(written.permissions, { allow: ['Read'] });
  const stopCommands = written.hooks.Stop?.flatMap((entry) => entry.hooks.map((hook) => hook.command)) ?? [];
  assert.deepEqual(stopCommands, ['node impeccable.js', 'node "D:/new/assay.js" hook claude']);
  assert.equal(written.hooks.Stop?.[1]?.hooks[0]?.timeout, 360);
  // Stale audit hooks are pruned when switching back to Stop-only.
  assert.equal(written.hooks.UserPromptSubmit, undefined);
  const postCommands = written.hooks.PostToolUse?.flatMap((entry) => entry.hooks.map((hook) => hook.command)) ?? [];
  assert.deepEqual(postCommands, ['node lint.js']);

  // Re-running is idempotent and does not duplicate the Assay hook.
  writeHookSettingsCommand(dir, 'node "D:/new/assay.js" hook claude', { stopTimeoutSeconds: 360 });
  const again = JSON.parse(readFileSync(settingsFile, 'utf8')) as typeof written;
  assert.deepEqual(again, written);

  // Opting into audit events registers all five events with the Stop timeout kept.
  writeHookSettingsCommand(dir, 'node "D:/new/assay.js" hook claude', { allEvents: true, stopTimeoutSeconds: 360 });
  const all = JSON.parse(readFileSync(settingsFile, 'utf8')) as typeof written;
  for (const event of ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SessionEnd']) {
    const commands = all.hooks[event]?.flatMap((entry) => entry.hooks.map((hook) => hook.command)) ?? [];
    assert.ok(commands.includes('node "D:/new/assay.js" hook claude'), `missing ${event}`);
  }
  const snippet = hookSettingsSnippetForCommand('node cli.js hook claude') as {
    hooks: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(snippet.hooks), ['Stop']);
});

test('enforce mode blocks TASK_NOT_RUNNABLE state conflicts instead of failing open to allow', async (t) => {
  const rt = runtime(t, {
    gateRunner: async () => {
      throw Object.assign(
        new Error('Task claude-task is VERIFIED_CLOSED; a closed or overridden task requires a new goal revision and Pack'),
        { code: 'TASK_NOT_RUNNABLE' },
      );
    },
  });
  try {
    const result = await handleClaudeHook(
      { hook_event_name: 'Stop', session_id: 's-closed', stop_hook_active: false },
      rt,
    );
    assert.equal(result.action, 'block');
    assert.equal(result.degraded, true);
  } finally {
    rt.store.close();
  }
});
