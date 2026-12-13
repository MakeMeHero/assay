import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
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

test('tools/list exposes only the seven Agent-facing tools', async () => {
  assert.equal(MCP_TOOLS.length, 7);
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
  assert.equal(list.result.tools.length, 7);
  const parseError = messages.find((message) => message.id === null);
  assert.equal(parseError?.error?.code, -32700);
  const unknown = messages.find((message) => message.id === 4);
  assert.equal(unknown?.error?.code, -32601);
  assert.equal(messages.some((message) => message.id === 3), false);
});