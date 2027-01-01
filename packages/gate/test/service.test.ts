import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computePackDigest, sha256, type VerificationPack } from '@assay/core';
import { createDefaultProviders, LlmJudgeProvider } from '@assay/providers';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';
import { buildAnswerFooter, runAnswerGate, runGate, type GateServiceConfig } from '../src/index.js';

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
  // The two-line fixture no longer yields a phantom third line (trailing newline ≠ empty line).
  assert.match(userMessage, /\[E1\] src\/users\.ts:1-2/);
  const report = project.store.getReport(result.run_id);
  assert.equal(report?.checks.length, 2);
  assert.equal(report?.checks.every((check) => check.result === 'PASS'), true);

  const second = await runAnswerGate(input);
  assert.equal(second.reused, true);
  assert.equal(second.run_id, result.run_id);
  assert.equal(requests.length, 1);
});

test('answer footer summarizes long points into complete sentences without ellipsis', () => {
  const footer = buildAnswerFooter({
    verdict: 'PASS',
    question: '这是一个非常非常长的问题，用来验证页脚判定依据的摘要逻辑是否能够在不使用省略号的情况下把内容压缩到四十字以内并保持可读。',
    answer: '这是非常长的回复内容，第一句说明结论与实现细节，第二句继续补充更多背景和设计取舍，第三句重复强调结论正确并给出额外说明。',
    checks: [
      {
        check_id: 'check-answer-references',
        actual: 'PASS',
        reason: 'ANSWER_REFERENCES_GROUNDED: 1 file citation(s) and 0 route claim(s) found in the workspace',
      },
      {
        check_id: 'check-answer-satisfaction',
        actual: 'PASS',
        reason:
          'JUDGE_PASS: 这是一段很长的评审理由，用来确认超过六十个字时会被完整摘要处理而不是直接带省略号截断，并且每一点都以完整句子结尾',
      },
    ],
  });
  assert.doesNotMatch(footer, /<br>/);
  const detailRows = footer.split('\n').filter((line) => /^\| (?:判定依据 )?\| \d+\. /.test(line));
  assert.ok(detailRows.length >= 1 && detailRows.length <= 5);
  const points = detailRows.map((line) => line.replace(/^\| (?:判定依据 )?\| /, '').replace(/ \|$/, ''));
  points.forEach((rawPoint, index) => {
    assert.match(rawPoint, /^\d+\. /);
    const point = rawPoint.replace(/^\d+\. /, '');
    const max = index === 2 || index === 3 ? 60 : 40;
    assert.ok(point.length >= 10, `point too short (${point.length}): ${point}`);
    assert.ok(point.length <= max, `point too long (${point.length}): ${point}`);
    assert.match(point, /。$/, `point must be a complete sentence: ${point}`);
  });
  assert.doesNotMatch(detailRows.join('\n'), /…|\.\.\./);
  for (const point of points) {
    assert.doesNotMatch(point, /(?:并且|而且|但是|因为|所以|将|把|压缩到|超过|确认)$/);
  }
});

test('answer footer summarizes text that opens with file paths instead of a placeholder', () => {
  const footer = buildAnswerFooter({
    verdict: 'UNKNOWN',
    question:
      'D:\\Study\\Assay   D:\\Study\\dsh-assay  我这个项目是否是一个完整的项目，可以帮助用户去校验AI输出的是否符合用户问题的标准',
    answer:
      'D:\\Study\\Assay\\packages\\gate\\src\\answer.ts 定义了回复验证的两项必过检查，其中引用检查是确定性的，语义检查依赖评审。',
    checks: [],
    missing: [],
  });
  assert.match(footer, /\| 判定依据 \| 1\. 问题：我这个项目是否是一个完整的项目。 \|/);
  assert.match(
    footer,
    /\|  \| 2\. 回复：定义了回复验证的两项必过检查，其中引用检查是确定性的，语义检查依赖评审。 \|/,
  );
  assert.doesNotMatch(footer, /已概括用户本轮问题|已概括本轮回复内容|…|\.\.\./);
});

test('answer gate binds explicit acceptance criteria into the judge request and the evidence digest', async (t) => {
  const project = await answerSetup(t, false);
  const baseInput = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
    now: () => '2026-12-15T00:00:00.000Z',
  };
  const plain = await runAnswerGate(baseInput);
  const withCriteria = await runAnswerGate({
    ...baseInput,
    criteria: [' 必须说明分页默认值 ', '', '必须说明分页默认值'],
  });
  if (plain.status !== 'JUDGE_REQUIRED' || withCriteria.status !== 'JUDGE_REQUIRED') {
    throw new Error('expected JUDGE_REQUIRED');
  }
  assert.match(withCriteria.judge_request.user_prompt, /\[Acceptance criteria\][^\n]*\n1\. 必须说明分页默认值$/m);
  assert.match(withCriteria.judge_request.system_prompt, /Acceptance criteria: the user listed explicit points/);
  assert.doesNotMatch(plain.judge_request.user_prompt, /\[Acceptance criteria\]/);
  assert.notEqual(withCriteria.judge_request.evidence_digest, plain.judge_request.evidence_digest);
  assert.notEqual(withCriteria.completion_request_id, plain.completion_request_id);

  // A judgment issued for the criteria-less request must not close the criteria-bound one.
  const mixed = await runAnswerGate({
    ...baseInput,
    criteria: ['必须说明分页默认值'],
    judgment: { result: 'PASS', reason: 'x', evidence_refs: ['E1'], evidence_digest: plain.judge_request.evidence_digest },
  });
  if (mixed.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(mixed.verdict.verdict, 'UNKNOWN');
  assert.match(mixed.footer_markdown, /4\. 语义：无法确认：工作区证据已变化或未绑定。/);

  const closed = await runAnswerGate({
    ...baseInput,
    criteria: ['必须说明分页默认值'],
    judgment: {
      result: 'FAIL',
      reason: '验收点 1 未满足：没有说明分页默认值',
      evidence_refs: [],
      evidence_digest: withCriteria.judge_request.evidence_digest,
    },
  });
  if (closed.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(closed.verdict.verdict, 'FAILED');
  assert.match(closed.footer_markdown, /\|  \| 4\. 语义：未通过，验收点 1 未满足：没有说明分页默认值。 \|/);
});

test('answer gate tells the host when a reply cites nothing, so PASS is structurally impossible', async (t) => {
  const project = await answerSetup(t, false);
  const baseInput = {
    config: project.config,
    workspace: project.workspace,
    question: '默认端口是多少',
    answer: '限流是保护服务免受过多请求的常见手段。',
    store: project.store,
    now: () => '2026-12-15T00:00:00.000Z',
  };
  const pending = await runAnswerGate(baseInput);
  if (pending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  assert.deepEqual(pending.judge_request.allowed_refs, []);
  assert.match(pending.next, /No workspace evidence snippets were collected from this reply, so the judge cannot return PASS/);

  // A judge that returns PASS anyway is downgraded, and the footer names the real cause instead of blaming the judge.
  const overruled = await runAnswerGate({
    ...baseInput,
    judgment: { result: 'PASS', reason: 'looks fine', evidence_refs: [], evidence_digest: pending.judge_request.evidence_digest },
  });
  if (overruled.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(overruled.verdict.verdict, 'UNKNOWN');
  assert.match(overruled.footer_markdown, /\|  \| 4\. 语义：无法确认：回复未引用可核对的工作区内容。 \|/);

  // The same evidence-free reply can still be judged FAILED for not addressing the question, so the judge call is not wasted.
  const unaddressed = await runAnswerGate({
    ...baseInput,
    judgment: { result: 'FAIL', reason: '未回答：默认端口是多少', evidence_refs: [], evidence_digest: pending.judge_request.evidence_digest },
  });
  if (unaddressed.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(unaddressed.verdict.verdict, 'FAILED');
  assert.match(unaddressed.footer_markdown, /\|  \| 4\. 语义：未通过，未回答：默认端口是多少。 \|/);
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

test('answer gate returns JUDGE_REQUIRED without a judge and completes with a fresh-conversation host judgment', async (t) => {
  const project = await answerSetup(t, false);
  const baseInput = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
    now: () => '2026-12-15T00:00:00.000Z',
  };
  const pending = await runAnswerGate(baseInput);
  if (pending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  assert.ok(pending.completion_request_id.startsWith('crq_'));
  assert.equal(pending.judge_request.prompt_version, 'answer-judge-v3');
  assert.deepEqual(pending.judge_request.allowed_refs, ['E1']);
  assert.match(pending.judge_request.system_prompt, /independent reply reviewer/);
  assert.match(pending.judge_request.user_prompt, /用户列表是什么接口/);
  assert.match(pending.judge_request.user_prompt, /GET \/api\/users/);
  assert.match(pending.judge_request.user_prompt, /\[E1\] src\/users\.ts:1-2/);
  assert.equal(pending.judge_request.references.result, 'PASS');
  assert.match(pending.judge_request.evidence_digest, /^sha256:[a-f0-9]{64}$/);
  assert.match(pending.judge_request.system_prompt, /evidence_refs.*evidence_digest/);
  assert.match(pending.next, /FRESH isolated conversation/);

  const passed = await runAnswerGate({
    ...baseInput,
    judgment: {
      result: 'PASS',
      reason: '接口和参数与代码一致',
      evidence_refs: ['E1'],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (passed.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(passed.verdict.verdict, 'PASS');
  assert.equal(passed.independence, 'same_model_host_isolated');
  assert.ok(passed.run_id.startsWith('run_'));
  assert.equal(
    passed.footer_markdown,
    [
      '| Assay 回复验证 | 结果 |',
      '| --- | --- |',
      '| 验证结果 | PASS |',
      '| 条件验证 | 引用检查 PASS；语义检查 PASS |',
      '| 判定依据 | 1. 问题：用户列表是什么接口。 |',
      '|  | 2. 回复：接口是 GET /api/users，见 src/users.ts:1。 |',
      '|  | 3. 引用：引用的文件与接口均在工作区真实存在。 |',
      '|  | 4. 语义：通过，接口和参数与代码一致。 |',
      '|  | 5. 结论：回复满足用户问题。 |',
    ].join('\n'),
  );
  assert.doesNotMatch(passed.footer_markdown, /<br>/);
  const detailRows = passed.footer_markdown.split('\n').filter((line) => /^\| (?:判定依据 )?\| \d+\. /.test(line));
  assert.ok(detailRows.length >= 1 && detailRows.length <= 5);
  const footerPoints = detailRows.map((line) => line.replace(/^\| (?:判定依据 )?\| /, '').replace(/ \|$/, ''));
  footerPoints.forEach((rawPoint, index) => {
    assert.match(rawPoint, /^\d+\. /);
    const point = rawPoint.replace(/^\d+\. /, '');
    const max = index === 2 || index === 3 ? 60 : 40;
    assert.ok(point.length >= 10, `point too short (${point.length}): ${point}`);
    assert.ok(point.length <= max, `point too long (${point.length}): ${point}`);
    assert.match(point, /。$/, `point must be complete: ${point}`);
  });
  assert.doesNotMatch(detailRows.join('\n'), /…|\.\.\./);
  const semanticEvidence = project.store.listEvidenceForRun(passed.run_id).filter((item) => item.provider === 'llm_judge');
  assert.equal(semanticEvidence.length, 1);
  assert.equal(semanticEvidence[0]?.provenance, 'HOST_OBSERVED');
  assert.equal(semanticEvidence[0]?.collection_method, 'host_model_fresh_conversation');
  assert.equal(semanticEvidence[0]?.independently_observed, true);
  assert.equal(semanticEvidence[0]?.self_reported, false);

  const repeated = await runAnswerGate({
    ...baseInput,
    judgment: {
      result: 'PASS',
      reason: '接口和参数与代码一致',
      evidence_refs: ['E1'],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (repeated.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(repeated.reused, true);
  assert.equal(repeated.run_id, passed.run_id);

  const failed = await runAnswerGate({
    ...baseInput,
    judgment: {
      result: 'FAIL',
      reason: '回答没有说明分页默认值',
      evidence_refs: [],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (failed.status !== 'FINAL') throw new Error('expected FINAL');
  assert.notEqual(failed.completion_request_id, passed.completion_request_id);
  assert.equal(failed.verdict.verdict, 'FAILED');
  assert.equal(failed.independence, 'same_model_host_isolated');
  assert.match(failed.footer_markdown, /\| 条件验证 \| 引用检查 PASS；语义检查 FAIL \|/);
  assert.match(failed.footer_markdown, /\|  \| 4\. 语义：未通过，回答没有说明分页默认值。 \|/);
  assert.match(failed.footer_markdown, /\|  \| 5\. 结论：回复未满足用户问题。 \|/);
  assert.doesNotMatch(failed.footer_markdown, /<br>/);
  assert.doesNotMatch(failed.footer_markdown, /JUDGE_FAIL|缺失条件|…|\.\.\./);
});

test('answer gate refuses a host judgment after its cited workspace evidence changes', async (t) => {
  const project = await answerSetup(t, false);
  const base = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
  };
  const pending = await runAnswerGate(base);
  if (pending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');

  await writeFile(
    path.join(project.workspace, 'src/users.ts'),
    "export const listUsersRoute = '/api/users-v2'; export const legacyListUsers = '/api/users';\n",
    'utf8',
  );
  const result = await runAnswerGate({
    ...base,
    completionRequestId: pending.completion_request_id,
    judgment: {
      result: 'PASS',
      reason: '接口与代码一致',
      evidence_refs: ['E1'],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });

  if (result.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  assert.match(
    String(result.decision.feedback.missing_conditions.find((condition) => condition.check_id === 'check-answer-satisfaction')?.reason),
    /JUDGE_EVIDENCE_CHANGED/,
  );
  assert.match(result.footer_markdown, /工作区证据已变化/);
});

test('answer gate scopes an explicit request id to the answer and judgment contents', async (t) => {
  const project = await answerSetup(t, false);
  const base = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    store: project.store,
    completionRequestId: 'caller-request-id',
  };
  const firstAnswer = { ...base, answer: '接口是 GET /api/users，见 `src/users.ts:1`。' };
  const firstPending = await runAnswerGate(firstAnswer);
  if (firstPending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  assert.match(firstPending.completion_request_id, /^crq_/);
  const first = await runAnswerGate({
    ...firstAnswer,
    judgment: {
      result: 'PASS',
      reason: '接口与代码一致',
      evidence_refs: ['E1'],
      evidence_digest: firstPending.judge_request.evidence_digest,
    },
  });
  if (first.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(first.verdict.verdict, 'PASS');

  const secondAnswer = { ...base, answer: '接口是 GET /api/users，参数包含 offset，见 `src/users.ts:1`。' };
  const secondPending = await runAnswerGate(secondAnswer);
  assert.equal(secondPending.status, 'JUDGE_REQUIRED');
  if (secondPending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  assert.notEqual(secondPending.completion_request_id, firstPending.completion_request_id);
  const second = await runAnswerGate({
    ...secondAnswer,
    judgment: {
      result: 'FAIL',
      reason: '接口与证据不一致',
      evidence_refs: ['E1'],
      evidence_digest: secondPending.judge_request.evidence_digest,
    },
  });
  if (second.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(second.verdict.verdict, 'FAILED');
  assert.notEqual(second.completion_request_id, first.completion_request_id);
  assert.notEqual(second.run_id, first.run_id);
});

test('answer gate keeps host judgment UNKNOWN when PASS cites no valid evidence', async (t) => {
  const project = await answerSetup(t, false);
  const base = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
  };
  const pending = await runAnswerGate(base);
  if (pending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  const noRefs = await runAnswerGate({
    ...base,
    judgment: {
      result: 'PASS',
      reason: 'looks fine',
      evidence_refs: [],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (noRefs.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(noRefs.verdict.verdict, 'UNKNOWN');
  assert.match(
    String(noRefs.decision.feedback.missing_conditions.find((condition) => condition.check_id === 'check-answer-satisfaction')?.reason),
    /JUDGE_PASS_WITHOUT_EVIDENCE/,
  );
  assert.match(noRefs.footer_markdown, /\| 条件验证 \| 引用检查 PASS；语义检查 UNKNOWN \|/);
  assert.match(noRefs.footer_markdown, /\|  \| 4\. 语义：无法确认：评审称通过但缺证据引用。 \|/);
  assert.match(noRefs.footer_markdown, /\|  \| 5\. 结论：无法判断是否满足用户问题。 \|/);
  assert.doesNotMatch(noRefs.footer_markdown, /<br>/);
  assert.doesNotMatch(noRefs.footer_markdown, /JUDGE_PASS_WITHOUT_EVIDENCE|缺失条件|…|\.\.\./);

  const badRef = await runAnswerGate({
    ...base,
    judgment: {
      result: 'PASS',
      reason: 'looks fine',
      evidence_refs: ['E9'],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (badRef.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(badRef.verdict.verdict, 'UNKNOWN');
  assert.match(
    String(badRef.decision.feedback.missing_conditions.find((condition) => condition.check_id === 'check-answer-satisfaction')?.reason),
    /JUDGE_INVALID_EVIDENCE_REFS: E9/,
  );
  assert.match(badRef.footer_markdown, /4\. 语义：无法确认：证据标签不存在（E9）。/);
  assert.doesNotMatch(badRef.footer_markdown, /JUDGE_INVALID_EVIDENCE_REFS|…|\.\.\./);
});

test('answer gate keeps a host judgment without an evidence digest UNKNOWN', async (t) => {
  const project = await answerSetup(t, false);
  const result = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
    judgment: { result: 'PASS', reason: '接口与代码一致', evidence_refs: ['E1'] },
  });
  if (result.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  assert.match(
    String(result.decision.feedback.missing_conditions.find((condition) => condition.check_id === 'check-answer-satisfaction')?.reason),
    /JUDGE_EVIDENCE_CHANGED/,
  );
});

test('answer gate finalizes FAILED without a judge when cited references are missing', async (t) => {
  const project = await answerSetup(t, false);
  const result = await runAnswerGate({
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/nope，见 `src/users.ts:99`。',
    store: project.store,
  });
  if (result.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(result.verdict.verdict, 'FAILED');
  assert.equal(result.independence, null);
  assert.match(result.footer_markdown, /\| 条件验证 \| 引用检查 FAIL；语义检查 UNKNOWN \|/);
  assert.match(result.footer_markdown, /2\. 回复：接口是 GET \/api\/nope，见 src\/users\.ts:99。/);
  assert.match(result.footer_markdown, /\|  \| 3\. 引用：未通过，引用的行号超出文件范围等2项。 \|/);
  assert.match(result.footer_markdown, /\|  \| 4\. 语义：无法确认：未配置评审模型。 \|/);
  assert.match(result.footer_markdown, /\|  \| 5\. 结论：回复未满足用户问题。 \|/);
  assert.doesNotMatch(result.footer_markdown, /<br>/);
  assert.doesNotMatch(result.footer_markdown, /ANSWER_REFERENCE_NOT_FOUND|JUDGE_NOT_CONFIGURED|缺失条件|…|\.\.\./);
});

test('answer gate rejects judge PASS without evidence refs in the API judge path', async (t) => {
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
  assert.match(failedCall.footer_markdown, /评审模型网络请求失败/);
  assert.doesNotMatch(failedCall.footer_markdown, /JUDGE_NETWORK_ERROR/);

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
  assert.match(unusable.footer_markdown, /评审输出无法使用/);
  assert.doesNotMatch(unusable.footer_markdown, /JUDGE_OUTPUT_UNUSABLE/);
});

test('answer gate rejects host judgment that was never issued by stage 1, and footer fallback is UNKNOWN', async (t) => {
  const project = await answerSetup(t, false);
  const base = {
    config: project.config,
    workspace: project.workspace,
    question: '用户列表是什么接口',
    answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
    store: project.store,
  };
  // Compute what evidence_digest would be by issuing stage 1 for a different answer first,
  // then submitting a judgment for the target answer that never went through stage 1.
  const pending = await runAnswerGate(base);
  if (pending.status !== 'JUDGE_REQUIRED') throw new Error('expected JUDGE_REQUIRED');
  const unrelatedDigest = sha256('never-issued-stage-1');
  const forged = await runAnswerGate({
    ...base,
    completionRequestId: 'forged-stage2',
    judgment: {
      result: 'PASS',
      reason: '直接自报 PASS，未经过第一阶段发行',
      evidence_refs: ['E1'],
      evidence_digest: unrelatedDigest,
    },
  });
  if (forged.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(forged.verdict.verdict, 'UNKNOWN');
  const semantic = forged.report?.checks.find((item) => item.check_id === 'check-answer-satisfaction');
  assert.equal(semantic?.result, 'UNKNOWN');
  assert.match(semantic?.reason ?? '', /JUDGE_STAGE_NOT_ISSUED/);
  assert.match(forged.footer_markdown, /未找到匹配的第一阶段评审请求/);

  // After real stage 1 issuance the same flow still passes.
  const valid = await runAnswerGate({
    ...base,
    judgment: {
      result: 'PASS',
      reason: '接口与代码一致',
      evidence_refs: ['E1'],
      evidence_digest: pending.judge_request.evidence_digest,
    },
  });
  if (valid.status !== 'FINAL') throw new Error('expected FINAL');
  assert.equal(valid.verdict.verdict, 'PASS');
  assert.equal(pending.judge_request.evidence_digest !== unrelatedDigest, true);

  const fallbackFooter = buildAnswerFooter({
    verdict: 'UNKNOWN',
    question: 'q',
    answer: 'a',
    checks: [],
    missing: [],
  });
  assert.match(fallbackFooter, /\| 条件验证 \| 引用检查 UNKNOWN；语义检查 UNKNOWN \|/);
});
