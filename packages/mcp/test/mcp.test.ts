import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { Store } from '@assay/storage';
import type { GateDecision, GateRunResult } from '@assay/gate';
import {
  FORBIDDEN_TOOL_NAMES,
  MCP_TOOLS,
  callMcpTool,
  runMcpServer,
  type McpContext,
} from '../src/index.js';

function tempDir(t: TestContext): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'assay-mcp-'));
  t.after(() => {
    // OS temp directory cleanup is best-effort in tests.
  });
  return directory;
}

function decision(): GateDecision {
  return {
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
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: 1,
      failed: 0,
      unknown: 0,
      uncovered_criteria: [],
      optional_unknown_checks: [],
    },
    remediation_round: 0,
    idempotency_key: 'sha256:idem',
    failure_signature: null,
    completion_status: 'verified',
    reasons: [{ code: 'VERDICT_PASS', message: 'ok' }],
  };
}

function context(t: TestContext): McpContext & { store: Store } {
  const dir = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  return {
    cwd: dir,
    config: { database: ':memory:', evidenceDir: path.join(dir, 'evidence'), workspaceRoots: [dir] },
    store,
  };
}

test('tools/list exposes only the eight Agent-facing tools', async () => {
  assert.equal(MCP_TOOLS.length, 8);
  const names = MCP_TOOLS.map((tool) => tool.name);
  for (const forbidden of FORBIDDEN_TOOL_NAMES) {
    assert.equal(names.includes(forbidden), false);
  }
});

test('forbidden approval tools are rejected and audited', async (t) => {
  const ctx = context(t);
  for (const forbidden of FORBIDDEN_TOOL_NAMES) {
    const result = await callMcpTool(forbidden, {}, ctx);
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as { error?: string };
    assert.equal(payload.error, 'FORBIDDEN_TOOL');
  }
  assert.equal(
    ctx.store.listAudit().filter((entry) => entry.action === 'MCP_FORBIDDEN_TOOL').length,
    FORBIDDEN_TOOL_NAMES.length,
  );
});

test('task start is idempotent and claims stay SELF_REPORTED', async (t) => {
  const ctx = context(t);
  const first = await callMcpTool('assay_task_start', { goal: 'Fix the test', task_id: 'task-1' }, ctx);
  assert.equal(first.isError, undefined);
  const firstPayload = first.structuredContent as { task: { state: string }; created: boolean };
  assert.equal(firstPayload.created, true);
  assert.equal(firstPayload.task.state, 'ACTIVE');

  const second = await callMcpTool('assay_task_start', { goal: 'Fix the test', task_id: 'task-1' }, ctx);
  const secondPayload = second.structuredContent as { created: boolean };
  assert.equal(secondPayload.created, false);

  const mismatch = await callMcpTool('assay_task_start', { goal: 'Different goal', task_id: 'task-1' }, ctx);
  assert.equal(mismatch.isError, true);

  const claim = await callMcpTool(
    'assay_claim_submit',
    { task_id: 'task-1', statement: 'I finished the task' },
    ctx,
  );
  assert.equal(claim.isError, undefined);
  const claims = ctx.store.listClaims('task-1');
  assert.equal(claims.length, 1);
  assert.equal(claims[0]?.provenance, 'SELF_REPORTED');
});

test('assay_verify is audit-only and reports the machine verdict and decision', async (t) => {
  const ctx = context(t);
  writeFileSync(path.join(ctx.cwd, 'pack.yaml'), 'placeholder', 'utf8');
  await callMcpTool('assay_task_start', { goal: 'Verify me', task_id: 'task-verify' }, ctx);
  const calls: Array<Parameters<NonNullable<McpContext['gateRunner']>>[0]> = [];
  const result = await callMcpTool(
    'assay_verify',
    { pack: 'pack.yaml', workspace: '.', completion_request_id: 'crq-mcp' },
    {
      ...ctx,
      gateRunner: async (input) => {
        calls.push(input);
        return {
          run_id: 'run_mcp',
          decision: decision(),
          verdict: { verdict: 'PASS' } as GateRunResult['verdict'],
          reused: false,
          completion_request: {} as GateRunResult['completion_request'],
          report: null,
        };
      },
    },
  );
  assert.equal(result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.mode, 'audit');
  assert.equal(calls[0]?.host.host, 'mcp-only');
  assert.equal(calls[0]?.host.can_block_stop, false);
  const payload = result.structuredContent as { verdict: string; run_id: string };
  assert.equal(payload.verdict, 'PASS');
  assert.equal(payload.run_id, 'run_mcp');
});

test('unknown run ids return a tool error instead of crashing', async (t) => {
  const ctx = context(t);
  const result = await callMcpTool('assay_verdict_get', { run_id: 'run_missing' }, ctx);
  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0]?.text ?? '{}') as { error?: string };
  assert.equal(payload.error, 'VERDICT_NOT_FOUND');
});

test('stdio server handles initialize, tools/list, parse errors and unknown methods', async (t) => {
  const ctx = context(t);
  const input = new PassThrough();
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const done = runMcpServer({ context: ctx, input, output });
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })}\n`,
  );
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  input.write('not json\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' })}\n`);
  input.end();
  await done;
  const messages = chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { id?: number | null; result?: unknown; error?: { code: number } });
  const initialize = messages.find((message) => message.id === 1) as {
    result: { protocolVersion: string; serverInfo: { name: string } };
  };
  assert.equal(initialize.result.protocolVersion, '2025-06-18');
  assert.equal(initialize.result.serverInfo.name, 'assay');
  const list = messages.find((message) => message.id === 2) as { result: { tools: unknown[] } };
  assert.equal(list.result.tools.length, 8);
  const parseError = messages.find((message) => message.id === null);
  assert.equal(parseError?.error?.code, -32700);
  const unknown = messages.find((message) => message.id === 4);
  assert.equal(unknown?.error?.code, -32601);
  assert.equal(messages.some((message) => message.id === 3), false);
});
test('assay_answer_verify verifies draft replies every turn, including read-only Q&A, in audit mode', async (t) => {
  const ctx = context(t);
  const calls: Array<{
    question: string;
    answer: string;
    context?: string;
    workspace: string;
    completionRequestId?: string;
    criteria?: string[];
    judgment?: { result: string; reason: string; evidence_refs: string[]; evidence_digest?: string };
  }> = [];
  const runner: NonNullable<McpContext['answerGateRunner']> = async (input) => {
    calls.push({
      question: input.question,
      answer: input.answer,
      ...(input.context ? { context: input.context } : {}),
      workspace: input.workspace,
      ...(input.completionRequestId ? { completionRequestId: input.completionRequestId } : {}),
      ...(input.criteria ? { criteria: input.criteria } : {}),
      ...(input.judgment ? { judgment: input.judgment } : {}),
    });
    return {
      status: 'FINAL',
      run_id: 'run_answer',
      completion_request_id: 'crq-answer',
      independence: 'same_model_host_isolated',
      decision: decision(),
      verdict: { verdict: 'PASS' } as GateRunResult['verdict'],
      reused: false,
      completion_request: {} as GateRunResult['completion_request'],
      report: null,
      footer_markdown: '| Assay 回复验证 | 结果 |\n| --- | --- |\n| 验证结果 | PASS |\n| 条件验证 | 引用检查 PASS；语义检查 PASS |\n| 判定依据 | 1. 问题：用户列表是什么接口，参数是什么。 |\n|  | 2. 回复：用户列表接口是 GET /api/users，参数是 page、size。 |\n|  | 3. 引用：引用的文件与接口均在工作区真实存在。 |\n|  | 4. 语义：通过，与代码一致。 |\n|  | 5. 结论：回复满足用户问题。 |',
    };
  };
  const result = await callMcpTool(
    'assay_answer_verify',
    {
      question: '用户列表是什么接口，参数是什么',
      answer: '用户列表接口是 GET /api/users，参数是 page、size。',
      context: '上一轮在问用户模块',
      completion_request_id: 'crq-answer',
      criteria: [' 必须说明分页默认值 ', '必须说明分页默认值'],
    },
    { ...ctx, answerGateRunner: runner },
  );
  assert.equal(result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.question, '用户列表是什么接口，参数是什么');
  assert.match(calls[0]?.answer ?? '', /GET \/api\/users/);
  assert.equal(calls[0]?.context, '上一轮在问用户模块');
  assert.deepEqual(calls[0]?.criteria, ['必须说明分页默认值']);
  assert.equal(calls[0]?.workspace, await realpath(ctx.cwd));
  assert.equal(calls[0]?.completionRequestId, 'crq-answer');
  assert.equal(calls[0]?.judgment, undefined);
  const payload = result.structuredContent as {
    status: string;
    verdict: string;
    run_id: string;
    completion_request_id: string;
    independence: string;
    footer_markdown: string;
  };
  assert.equal(payload.status, 'FINAL');
  assert.equal(payload.verdict, 'PASS');
  assert.equal(payload.run_id, 'run_answer');
  assert.equal(payload.completion_request_id, 'crq-answer');
  assert.equal(payload.independence, 'same_model_host_isolated');
  assert.match(payload.footer_markdown, /\| 验证结果 \| PASS \|/);

  const judged = await callMcpTool(
    'assay_answer_verify',
    {
      question: '用户列表是什么接口，参数是什么',
      answer: '用户列表接口是 GET /api/users，参数是 page、size。',
      judgment: { result: 'PASS', reason: '与代码一致', evidence_refs: ['E1'], evidence_digest: 'sha256:test' },
    },
    { ...ctx, answerGateRunner: runner },
  );
  assert.equal(judged.isError, undefined);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.judgment, {
    result: 'PASS',
    reason: '与代码一致',
    evidence_refs: ['E1'],
    evidence_digest: 'sha256:test',
  });

  const unknown = await callMcpTool(
    'assay_answer_verify',
    {
      question: '提交这次变更',
      answer: '已提交 abc1234。',
      judgment: { result: 'UNKNOWN', reason: 'git 操作无法从工作区证据观察', evidence_refs: [] },
    },
    { ...ctx, answerGateRunner: runner },
  );
  assert.equal(unknown.isError, undefined);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2]?.judgment, {
    result: 'UNKNOWN',
    reason: 'git 操作无法从工作区证据观察',
    evidence_refs: [],
  });

  const invalid = await callMcpTool('assay_answer_verify', { question: 'q', answer: '' }, ctx);
  assert.equal(invalid.isError, true);
  const invalidPayload = JSON.parse(invalid.content[0]?.text ?? '{}') as { error?: string };
  assert.equal(invalidPayload.error, 'INVALID_PARAMS');

  const badJudgment = await callMcpTool(
    'assay_answer_verify',
    { question: 'q', answer: 'a', judgment: { result: 'MAYBE', reason: 'x', evidence_refs: [] } },
    { ...ctx, answerGateRunner: runner },
  );
  assert.equal(badJudgment.isError, true);
  const badJudgmentPayload = JSON.parse(badJudgment.content[0]?.text ?? '{}') as { error?: string };
  assert.equal(badJudgmentPayload.error, 'INVALID_PARAMS');

  const badCriteria = await callMcpTool(
    'assay_answer_verify',
    { question: 'q', answer: 'a', criteria: '必须给出结论' },
    { ...ctx, answerGateRunner: runner },
  );
  assert.equal(badCriteria.isError, true);
  assert.equal((JSON.parse(badCriteria.content[0]?.text ?? '{}') as { error?: string }).error, 'INVALID_PARAMS');
  assert.equal(calls.length, 3);
});

test('assay_answer_verify returns JUDGE_REQUIRED with the fresh-conversation packet when no judge is configured', async (t) => {
  const ctx = context(t);
  const result = await callMcpTool(
    'assay_answer_verify',
    { question: '用户列表是什么接口', answer: '接口是 GET /api/users。' },
    {
      ...ctx,
      answerGateRunner: async () => ({
        status: 'JUDGE_REQUIRED',
        completion_request_id: 'crq-pending',
        judge_request: {
          prompt_version: 'answer-judge-v2',
          system_prompt: 'You are Assay\'s independent reply reviewer.',
          user_prompt: '[User question]\n用户列表是什么接口',
          allowed_refs: ['E1'],
          output_format: '{"result":"PASS"|"FAIL"|"UNKNOWN","reason":"<concise justification>","evidence_refs":["E1"]}',
          references: { result: 'PASS', reason: 'ANSWER_REFERENCES_GROUNDED' },
        },
        next: 'Open a FRESH isolated conversation with the same model.',
      }),
    },
  );
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent as {
    status: string;
    judge_request: { system_prompt: string; user_prompt: string; allowed_refs: string[] };
    next: string;
    note: string;
  };
  assert.equal(payload.status, 'JUDGE_REQUIRED');
  assert.match(payload.judge_request.system_prompt, /independent reply reviewer/);
  assert.deepEqual(payload.judge_request.allowed_refs, ['E1']);
  assert.match(payload.note, /FRESH isolated conversation/);
  assert.equal('verdict' in payload, false);
});
