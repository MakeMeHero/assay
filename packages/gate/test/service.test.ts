import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computePackDigest, type VerificationPack } from '@assay/core';
import { createDefaultProviders, LlmJudgeProvider } from '@assay/providers';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';
import { runAnswerGate, runGate, type GateServiceConfig } from '../src/index.js';

const repo = process.cwd();
const fixtures = path.join(repo, 'fixtures/p1');

interface Project {
  root: string;
  workspace: string;
  config: GateServiceConfig;
  store: Store;
}

async function setup(t: TestContext, workspaceName: 'base' | 'defective'): Promise<Project> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-gate-'));
  const project = path.join(root, 'project');
  await cp(path.join(fixtures, 'packs'), path.join(project, 'packs'), { recursive: true });
  await cp(path.join(fixtures, 'scripts'), path.join(project, 'scripts'), { recursive: true });
  await cp(path.join(fixtures, 'acceptance'), path.join(project, 'acceptance'), { recursive: true });
  await cp(path.join(fixtures, 'workspaces', workspaceName), path.join(project, 'workspace'), {
    recursive: true,
  });
  const config: GateServiceConfig = {
    database: path.join(root, 'assay.db'),
    evidenceDir: path.join(root, 'evidence'),
    workspaceRoots: [path.join(project, 'workspace')],
  };
  const store = new Store(config.database);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace: path.join(project, 'workspace'), config, store };
}

async function qualifiedPack(project: Project, sourceName: string, taskSuffix = ''): Promise<string> {
  const source = path.join(project.root, 'project', 'packs', `${sourceName}.yaml`);
  const pack = loadPackFile(source, { requireFrozen: true }) as VerificationPack;
  const qualified: VerificationPack = {
    ...pack,
    ...(taskSuffix
      ? {
          task_id: `${pack.task_id}-${taskSuffix}`,
          contract_id: `${pack.contract_id}-${taskSuffix}`,
          pack_id: `${pack.pack_id}-${taskSuffix}`,
        }
      : {}),
    status: 'qualified',
    qualification: {
      qualified_at: '2026-12-13T00:00:00Z',
      qualified_by: 'gate-test',
      report_digest: `sha256:${'9'.repeat(64)}`,
      recommended_use: 'enforce_eligible',
    },
  };
  qualified.digest = computePackDigest(qualified);
  const target = path.join(project.root, 'project', 'packs', `qualified-${sourceName}${taskSuffix}.json`);
  await writeFile(target, `${JSON.stringify(qualified, null, 2)}\n`, 'utf8');
  return target;
}

const capableHost = {
  host: 'claude-code' as const,
  hook_enabled: true,
  can_block_stop: true,
  can_resume_same_context: true,
};

async function workspaceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

test('audit FAILED/PASS do not change the task state or block', async (t) => {
  const project = await setup(t, 'defective');
  const packPath = await qualifiedPack(project, 'clean');
  const result = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'audit',
    completionRequestId: 'crq-audit-failed',
    host: capableHost,
    store: project.store,
  });
  assert.equal(result.verdict.verdict, 'FAILED');
  assert.equal(result.decision.action, 'allow');
  assert.equal(result.decision.enforced, false);
  assert.equal(result.decision.completion_status, 'failed_unverified');
  assert.equal(project.store.getTask(result.verdict.task_id)?.state, 'ACTIVE');
});

test('enforce FAILED remediates twice, then requests review and keeps the machine verdict on override', async (t) => {
  const project = await setup(t, 'defective');
  const packPath = await qualifiedPack(project, 'clean');
  let taskId = '';
  const runs: string[] = [];
  for (let round = 1; round <= 3; round += 1) {
    if (round > 1) {
      appendFileSync(path.join(project.workspace, 'src', 'discount.js'), `\n// remediation ${round}\n`);
    }
    const result = await runGate({
      config: project.config,
      packPath,
      workspace: project.workspace,
      mode: 'enforce',
      completionRequestId: `crq-round-${round}`,
      host: capableHost,
      store: project.store,
    });
    taskId = result.verdict.task_id;
    runs.push(result.run_id);
    if (round <= 2) {
      assert.equal(result.decision.action, 'deny_continue', `round ${round}`);
      assert.equal(result.decision.remediation_round, round);
      assert.equal(project.store.getTask(taskId)?.state, 'REMEDIATING');
    } else {
      assert.equal(result.decision.action, 'request_review');
      assert.equal(project.store.getTask(taskId)?.state, 'NEEDS_REVIEW');
    }
  }
  const lastRun = runs.at(-1) as string;
  project.store.addOverride(lastRun, 'reviewer', 'accepted manually');
  assert.equal(project.store.getVerdict(lastRun)?.verdict, 'FAILED');
  assert.equal(project.store.getTask(taskId)?.state, 'HUMAN_OVERRIDDEN');
  assert.equal(project.store.listCompletionRequests(taskId).length, 3);
});

test('the same failure signature requests review without consuming another round', async (t) => {
  const project = await setup(t, 'defective');
  const packPath = await qualifiedPack(project, 'clean', 'repeated');
  const first = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-repeat-1',
    host: capableHost,
    store: project.store,
  });
  assert.equal(first.decision.action, 'deny_continue');
  const second = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-repeat-2',
    host: capableHost,
    store: project.store,
  });
  assert.equal(second.decision.action, 'request_review');
  assert.equal(second.decision.remediation_round, 1);
  assert.ok(second.decision.reasons.some((reason) => reason.code === 'REPEATED_FAILURE_SIGNATURE'));
  assert.equal(project.store.getRemediationState(first.verdict.task_id)?.rounds_used, 1);
});

test('enforce UNKNOWN requests review and never claims verified', async (t) => {
  const project = await setup(t, 'base');
  const packPath = await qualifiedPack(project, 'stale');
  const result = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-unknown',
    host: capableHost,
    store: project.store,
  });
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  assert.equal(result.decision.action, 'request_review');
  assert.equal(result.decision.completion_status, 'needs_review');
  assert.equal(project.store.getTask(result.verdict.task_id)?.state, 'NEEDS_REVIEW');
});

test('enforce PASS closes the task and performs no business writes', async (t) => {
  const project = await setup(t, 'base');
  const packPath = await qualifiedPack(project, 'clean');
  const before = await workspaceFiles(project.workspace);
  const result = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-pass',
    host: capableHost,
    store: project.store,
  });
  const after = await workspaceFiles(project.workspace);
  assert.equal(result.verdict.verdict, 'PASS');
  assert.equal(result.decision.action, 'allow');
  assert.equal(result.decision.completion_status, 'verified');
  assert.equal(project.store.getTask(result.verdict.task_id)?.state, 'VERIFIED_CLOSED');
  assert.deepEqual(
    after.filter((file) => file !== '.assay-test-report.tap'),
    before.filter((file) => file !== '.assay-test-report.tap'),
  );
});

test('a repeated completion request reuses the run; a changed workspace creates a new run', async (t) => {
  const project = await setup(t, 'base');
  const packPath = await qualifiedPack(project, 'clean', 'idem');
  const first = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'audit',
    completionRequestId: 'crq-idem',
    host: capableHost,
    store: project.store,
  });
  const second = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'audit',
    completionRequestId: 'crq-idem',
    host: capableHost,
    store: project.store,
  });
  assert.equal(second.reused, true);
  assert.equal(second.run_id, first.run_id);
  assert.equal(project.store.listCompletionRequests(first.verdict.task_id).length, 1);

  await writeFile(path.join(project.workspace, 'src', 'discount.js'), `${await readFile(path.join(project.workspace, 'src', 'discount.js'), 'utf8')}\n// changed\n`);
  const third = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'audit',
    completionRequestId: 'crq-idem',
    host: capableHost,
    store: project.store,
  });
  assert.equal(third.reused, false);
  assert.notEqual(third.run_id, first.run_id);
  assert.equal(project.store.listCompletionRequests(first.verdict.task_id).length, 2);
});

test('an enforce-capable request on a non-capable host degrades to unverified allow', async (t) => {
  const project = await setup(t, 'defective');
  const packPath = await qualifiedPack(project, 'clean', 'degraded');
  const result = await runGate({
    config: project.config,
    packPath,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-degraded',
    host: { host: 'cli', hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
    store: project.store,
  });
  assert.equal(result.decision.action, 'allow');
  assert.equal(result.decision.enforced, false);
  assert.equal(result.decision.completion_status, 'unverified');
  assert.equal(project.store.getTask(result.verdict.task_id)?.state, 'UNVERIFIED_CLOSED');
});

test('a non-qualified pack cannot be enforced through the gate service', async (t) => {
  const project = await setup(t, 'defective');
  const frozen = path.join(project.root, 'project', 'packs', 'clean.yaml');
  const result = await runGate({
    config: project.config,
    packPath: frozen,
    workspace: project.workspace,
    mode: 'enforce',
    completionRequestId: 'crq-frozen',
    host: capableHost,
    store: project.store,
  });
  assert.equal(result.decision.mode, 'audit');
  assert.equal(result.decision.enforced, false);
  assert.ok(result.decision.reasons.some((reason) => reason.code === 'PACK_NOT_ENFORCE_ELIGIBLE'));
});
interface AnswerProject {
  root: string;
  workspace: string;
  config: GateServiceConfig;
  store: Store;
}

async function answerSetup(t: TestContext, withJudge: boolean): Promise<AnswerProject> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(
    path.join(workspace, 'src/users.ts'),
    "export const listUsersRoute = '/api/users';\nexport const queryParams = ['page', 'size'];\n",
    'utf8',
  );
  const config: GateServiceConfig = {
    database: path.join(root, 'assay.db'),
    evidenceDir: path.join(root, 'evidence'),
    workspaceRoots: [workspace],
    ...(withJudge
      ? {
          judge: {
            provider: 'openai-compatible' as const,
            base_url: 'https://judge.example/v1',
            model: 'same-model',
            api_key_env: 'ASSAY_TEST_JUDGE_KEY',
            api_key_file: path.join(root, 'missing-judge-secret.json'),
            independence: 'same_model_isolated' as const,
            timeout_ms: 5000,
          },
        }
      : {}),
  };
  const store = new Store(config.database);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace, config, store };
}

function judgeResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('answer gate verifies a read-only answer with grounded evidence and a same-model isolated judge', async (t) => {
  const project = await answerSetup(t, true);
  const previous = process.env.ASSAY_TEST_JUDGE_KEY;
  process.env.ASSAY_TEST_JUDGE_KEY = 'test-judge-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ASSAY_TEST_JUDGE_KEY;
    else process.env.ASSAY_TEST_JUDGE_KEY = previous;
  });
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const authHeaders: string[] = [];
  const providers = createDefaultProviders();
  providers.set(
    'llm_judge',
    new LlmJudgeProvider(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> });
      authHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
      return judgeResponse('{"result":"PASS","reason":"接口与参数与代码一致","evidence_refs":["E1"]}');
    }),
  );
  const workspaceFilesBefore = await workspaceFiles(project.workspace);
  const input = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口，参数是什么',
    answer: '用户列表接口是 GET /api/users，参数是 page 和 size，见 `src/users.ts:1`。',
    providers,
    store: project.store,
    now: () => '2026-12-15T00:00:00.000Z',
  };
  const result = await runAnswerGate(input);
  assert.equal(result.verdict.verdict, 'PASS');
  assert.equal(result.decision.action, 'allow');
  assert.equal(result.decision.mode, 'audit');
  assert.equal(result.independence, 'same_model_isolated');
  assert.ok(result.completion_request_id.startsWith('crq_'));
  assert.deepEqual(await workspaceFiles(project.workspace), workspaceFilesBefore);
  assert.equal(requests.length, 1);
  assert.ok(authHeaders[0]?.startsWith('Bearer test-judge-key'));
  const userMessage = requests[0]?.messages.find((message) => message.role === 'user')?.content ?? '';
  assert.match(userMessage, /用户列表是什么接口，参数是什么/);
  assert.match(userMessage, /GET \/api\/users/);
  assert.match(userMessage, /\[E1\] src\/users\.ts:1-3/);
  const report = project.store.getReport(result.run_id);
  assert.equal(report?.checks.length, 2);
  assert.equal(report?.checks.every((check) => check.result === 'PASS'), true);

  const second = await runAnswerGate(input);
  assert.equal(second.reused, true);
  assert.equal(second.run_id, result.run_id);
  assert.equal(requests.length, 1);
});

test('answer gate fails when cited lines or routes are absent from the workspace', async (t) => {
  const project = await answerSetup(t, true);
  const previous = process.env.ASSAY_TEST_JUDGE_KEY;
  process.env.ASSAY_TEST_JUDGE_KEY = 'test-judge-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ASSAY_TEST_JUDGE_KEY;
    else process.env.ASSAY_TEST_JUDGE_KEY = previous;
  });
  const providers = createDefaultProviders();
  providers.set('llm_judge', new LlmJudgeProvider(async () => judgeResponse('{"result":"FAIL","reason":"接口不存在","evidence_refs":[]}')));
  const result = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/nope，见 `src/users.ts:99`。',
    providers,
    store: project.store,
  });
  assert.equal(result.verdict.verdict, 'FAILED');
  assert.equal(result.decision.action, 'allow');
  const missing = result.decision.feedback.missing_conditions.find(
    (condition) => condition.check_id === 'check-answer-references',
  );
  assert.ok(missing);
  assert.match(missing.reason, /ANSWER_REFERENCE_NOT_FOUND/);
  assert.match(missing.reason, /src\/users\.ts:99/);
  assert.match(missing.reason, /\/api\/nope/);
});

test('answer gate stays UNKNOWN without a configured judge and rejects judge PASS without evidence refs', async (t) => {
  const noJudge = await answerSetup(t, false);
  const unconfigured = await runAnswerGate({
    config: noJudge.config,
    workspace: noJudge.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: noJudge.store,
  });
  assert.equal(unconfigured.verdict.verdict, 'UNKNOWN');
  const judgeMissing = unconfigured.decision.feedback.missing_conditions.find(
    (condition) => condition.check_id === 'check-answer-satisfaction',
  );
  assert.ok(judgeMissing);
  assert.match(judgeMissing.reason, /JUDGE_NOT_CONFIGURED/);
  assert.equal(unconfigured.independence, null);

  const project = await answerSetup(t, true);
  const previous = process.env.ASSAY_TEST_JUDGE_KEY;
  process.env.ASSAY_TEST_JUDGE_KEY = 'test-judge-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ASSAY_TEST_JUDGE_KEY;
    else process.env.ASSAY_TEST_JUDGE_KEY = previous;
  });
  const providers = createDefaultProviders();
  providers.set(
    'llm_judge',
    new LlmJudgeProvider(async () => judgeResponse('{"result":"PASS","reason":"looks fine","evidence_refs":[]}')),
  );
  const result = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    providers,
    store: project.store,
  });
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  const unusable = result.decision.feedback.missing_conditions.find(
    (condition) => condition.check_id === 'check-answer-satisfaction',
  );
  assert.ok(unusable);
  assert.match(unusable.reason, /JUDGE_PASS_WITHOUT_EVIDENCE/);
});

test('answer gate fails closed when the judge call errors or returns non-JSON', async (t) => {
  const project = await answerSetup(t, true);
  const previous = process.env.ASSAY_TEST_JUDGE_KEY;
  process.env.ASSAY_TEST_JUDGE_KEY = 'test-judge-key';
  t.after(() => {
    if (previous === undefined) delete process.env.ASSAY_TEST_JUDGE_KEY;
    else process.env.ASSAY_TEST_JUDGE_KEY = previous;
  });

  const networkFailure = createDefaultProviders();
  networkFailure.set(
    'llm_judge',
    new LlmJudgeProvider(async () => {
      throw new Error('connect ECONNREFUSED');
    }),
  );
  const failedCall = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    providers: networkFailure,
    store: project.store,
  });
  assert.equal(failedCall.verdict.verdict, 'UNKNOWN');
  assert.ok(
    failedCall.decision.feedback.missing_conditions.some(
      (condition) =>
        condition.check_id === 'check-answer-satisfaction' && /JUDGE_NETWORK_ERROR/.test(condition.reason),
    ),
  );

  const malformed = createDefaultProviders();
  malformed.set(
    'llm_judge',
    new LlmJudgeProvider(async () => judgeResponse('not json at all')),
  );
  const unusable = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    providers: malformed,
    store: project.store,
    completionRequestId: 'crq-answer-malformed',
  });
  assert.equal(unusable.verdict.verdict, 'UNKNOWN');
  assert.ok(
    unusable.decision.feedback.missing_conditions.some(
      (condition) =>
        condition.check_id === 'check-answer-satisfaction' && /JUDGE_OUTPUT_UNUSABLE/.test(condition.reason),
    ),
  );
});
