import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOST_PROTOCOL_VERSION,
  checkAssayCliVersion,
  isProtocolCompatible,
  mapGateVerdict,
  normalizeVerdict,
  parseJudgeOutput,
  parseLastJsonLine,
  queryWorkbench,
  resolveAssayCli,
  runAssayCli,
  runAssayJson,
  runJudgeRoundTrip,
  verifyAnswerWithBridge,
  type ResolvedAssayCli,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function writeFakeCli(dir: string, body: string, name = 'fake-assay.mjs'): ResolvedAssayCli {
  const file = path.join(dir, name);
  writeFileSync(file, body, 'utf8');
  return { source: 'project-config', command: process.execPath, args: [file], detail: `fake ${file}` };
}

const READ_STDIN = `let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
`;

test('resolveAssayCli prefers project config, then the bundled dependency, then PATH', (t: TestContext) => {
  const root = tempDir(t, 'assay-runtime-resolve-');
  const projectRoot = path.join(root, 'project');
  const adapterDir = path.join(root, 'plugin');
  const bundledDir = path.join(adapterDir, 'node_modules', '@makemehero008', 'assay');
  const binDir = path.join(root, 'bin');
  mkdirSync(path.join(projectRoot, '.assay'), { recursive: true });
  mkdirSync(path.join(bundledDir, 'dist'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(bundledDir, 'dist', 'assay.js'), '// bundled cli\n', 'utf8');
  writeFileSync(
    path.join(bundledDir, 'package.json'),
    JSON.stringify({ name: '@makemehero008/assay', version: '0.2.2', bin: { assay: 'dist/assay.js' } }),
    'utf8',
  );
  writeFileSync(path.join(binDir, 'assay'), '#!/usr/bin/env node\n', 'utf8');

  // Bundled beats PATH
  const fromBundled = resolveAssayCli({
    projectRoot,
    hostId: 'deepseek-harness',
    adapterDir,
    env: { PATH: binDir },
    platform: 'linux',
  });
  assert.equal(fromBundled?.source, 'bundled');
  assert.equal(fromBundled?.version, '0.2.2');
  assert.deepEqual(fromBundled?.args, [path.join(bundledDir, 'dist', 'assay.js')]);

  // PATH only when no bundled CLI is resolvable
  const pathOnly = resolveAssayCli({
    projectRoot,
    hostId: 'deepseek-harness',
    adapterDir: path.join(root, 'empty-adapter'),
    env: { PATH: binDir },
    platform: 'linux',
  });
  assert.equal(pathOnly?.source, 'path');
  assert.equal(pathOnly?.command, path.join(binDir, 'assay'));

  // Project config beats bundled
  writeFileSync(
    path.join(projectRoot, '.assay', 'deepseek-harness.json'),
    JSON.stringify({ assay_command: ['/custom/assay', '--flag'] }),
    'utf8',
  );
  const fromConfig = resolveAssayCli({ projectRoot, hostId: 'deepseek-harness', adapterDir, env: { PATH: binDir } });
  assert.equal(fromConfig?.source, 'project-config');
  assert.equal(fromConfig?.command, '/custom/assay');
  assert.deepEqual(fromConfig?.args, ['--flag']);

  writeFileSync(
    path.join(projectRoot, '.assay', 'deepseek-harness.json'),
    JSON.stringify({ assay_cli: '/custom/assay.js', node: '/custom/node' }),
    'utf8',
  );
  const fromCli = resolveAssayCli({ projectRoot, hostId: 'deepseek-harness', adapterDir, env: { PATH: binDir } });
  assert.equal(fromCli?.source, 'project-config');
  assert.equal(fromCli?.command, '/custom/node');
  assert.deepEqual(fromCli?.args, ['/custom/assay.js']);
});

test('resolveAssayCli parses Windows npm cmd shims and returns null when nothing is available', (t: TestContext) => {
  const root = tempDir(t, 'assay-runtime-shim-');
  const binDir = path.join(root, 'bin');
  const pkgDir = path.join(binDir, 'node_modules', '@makemehero008', 'assay', 'dist');
  mkdirSync(pkgDir, { recursive: true });
  const entry = path.join(pkgDir, 'assay.js');
  writeFileSync(entry, '// cli\n', 'utf8');
  writeFileSync(
    path.join(binDir, 'assay.cmd'),
    '@ECHO off\r\n"%~dp0\\node_modules\\@makemehero008\\assay\\dist\\assay.js" %*\r\n',
    'utf8',
  );
  const resolved = resolveAssayCli({
    projectRoot: root,
    hostId: 'deepseek-harness',
    projectConfig: null,
    adapterDir: path.join(root, 'empty'),
    env: { PATH: binDir },
    platform: 'win32',
  });
  assert.equal(resolved?.source, 'path');
  assert.equal(resolved?.command, process.execPath);
  assert.deepEqual(resolved?.args, [entry]);

  const missing = resolveAssayCli({
    projectRoot: root,
    hostId: 'deepseek-harness',
    projectConfig: null,
    adapterDir: path.join(root, 'empty'),
    env: { PATH: path.join(root, 'nowhere') },
    platform: 'linux',
  });
  assert.equal(missing, null);
});

test('runAssayCli spawns the CLI, pipes stdin and enforces timeouts', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-spawn-');
  const cli = writeFakeCli(
    dir,
    `${READ_STDIN}
const args = process.argv.slice(2);
if (args[0] === 'version') {
  process.stdout.write(JSON.stringify({ protocol_version: '1.0', cli_version: '0.2.2' }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ protocol_version: '1.0', echo: input.trim(), args }) + '\\n');
}
`,
  );
  const result = await runAssayCli(cli, ['answer', 'verify'], { inputText: '{"question":"q"}' });
  assert.equal(result.code, 0);
  const parsed = parseLastJsonLine(result.stdout) as Record<string, unknown>;
  assert.equal(parsed.protocol_version, '1.0');
  assert.equal(parsed.echo, '{"question":"q"}');

  const slow = writeFakeCli(dir, 'setTimeout(() => {}, 10_000);\n', 'slow-assay.mjs');
  const timedOut = await runAssayCli(slow, [], { timeoutMs: 50 });
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.error ?? '', /timeout after 50ms/);

  const missing = await runAssayCli(
    { source: 'path', command: path.join(dir, 'does-not-exist.exe'), args: [], detail: 'missing' },
    [],
    { timeoutMs: 1000 },
  );
  assert.ok(missing.error);
});

test('parseLastJsonLine scans upward past trailing noise', () => {
  assert.deepEqual(parseLastJsonLine('noise\n{"a":1}\ntrailing text\n'), { a: 1 });
  assert.equal(parseLastJsonLine('no json here'), null);
});

test('checkAssayCliVersion requires the version JSON protocol and compatible major version', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-version-');
  const good = writeFakeCli(
    dir,
    `process.stdout.write(JSON.stringify({ protocol_version: '1.0', cli_version: '0.2.2' }) + '\\n');\n`,
    'good.mjs',
  );
  const goodCheck = await checkAssayCliVersion(good);
  assert.equal(goodCheck.ok, true);
  assert.equal(goodCheck.cli_version, '0.2.2');
  assert.equal(goodCheck.protocol_version, '1.0');

  const old = writeFakeCli(dir, `process.stdout.write('assay 0.2.1\\n');\n`, 'old.mjs');
  const oldCheck = await checkAssayCliVersion(old);
  assert.equal(oldCheck.ok, false);
  assert.match(oldCheck.detail, /did not return the version JSON protocol/);

  const incompatible = writeFakeCli(
    dir,
    `process.stdout.write(JSON.stringify({ protocol_version: '2.0', cli_version: '1.0.0' }) + '\\n');\n`,
    'incompatible.mjs',
  );
  const incompatibleCheck = await checkAssayCliVersion(incompatible);
  assert.equal(incompatibleCheck.ok, false);
  assert.match(incompatibleCheck.detail, /incompatible Assay CLI protocol 2.0/);
});

test('runAssayJson fails closed on transport errors, bad JSON, unexpected exit codes and protocol mismatches', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-json-');
  const ok = writeFakeCli(
    dir,
    `process.stdout.write(JSON.stringify({ protocol_version: '1.0', verdict: 'FAILED', missing_conditions: [1], next_actions: ['fix'] }) + '\\n');
process.exit(1);\n`,
    'ok.mjs',
  );
  const success = await runAssayJson(ok, ['gate', 'run']);
  assert.equal(success.ok, true);
  assert.equal(success.code, 1);
  assert.equal(success.payload?.verdict, 'FAILED');

  const noJson = writeFakeCli(dir, `process.stdout.write('plain text\\n');\n`, 'no-json.mjs');
  const noJsonResult = await runAssayJson(noJson, ['gate', 'run']);
  assert.equal(noJsonResult.ok, false);
  assert.equal(noJsonResult.error?.code, 'CLI_UNAVAILABLE');

  const legacy = writeFakeCli(
    dir,
    `process.stdout.write(JSON.stringify({ verdict: 'PASS' }) + '\\n');\n`,
    'legacy.mjs',
  );
  const legacyResult = await runAssayJson(legacy, ['gate', 'run']);
  assert.equal(legacyResult.ok, false);
  assert.equal(legacyResult.error?.code, 'PROTOCOL_INCOMPATIBLE');
  assert.equal(isProtocolCompatible({ protocol_version: '1.0' }), true);
  assert.equal(isProtocolCompatible({ protocol_version: '2.1' }), false);
  assert.equal(isProtocolCompatible({}), false);

  const crashed = writeFakeCli(dir, `process.stderr.write('boom');\nprocess.exit(3);\n`, 'crashed.mjs');
  const crashedResult = await runAssayJson(crashed, ['gate', 'run']);
  assert.equal(crashedResult.ok, false);
  assert.equal(crashedResult.error?.code, 'CLI_UNAVAILABLE');
  assert.match(crashedResult.error?.message ?? '', /boom/);
});

test('verdict mapping only allows explicit PASS and fails closed to human review', () => {
  assert.equal(normalizeVerdict('pass'), 'PASS');
  assert.equal(normalizeVerdict('FAIL'), 'FAILED');
  assert.equal(normalizeVerdict('weird'), 'UNKNOWN');
  assert.deepEqual(mapGateVerdict('PASS'), {
    verdict: 'PASS',
    action: 'allow',
    shouldBlock: false,
    shouldContinue: false,
    requiresReview: false,
  });
  assert.deepEqual(mapGateVerdict('FAILED'), {
    verdict: 'FAILED',
    action: 'block',
    shouldBlock: true,
    shouldContinue: true,
    requiresReview: false,
  });
  assert.equal(mapGateVerdict('FAILED', { canBlock: false }).action, 'human_review');
  assert.equal(mapGateVerdict('UNKNOWN').action, 'human_review');
  assert.equal(mapGateVerdict(undefined).requiresReview, true);
});

test('parseJudgeOutput and runJudgeRoundTrip validate JSON judgments and retry once', async () => {
  const request = {
    system_prompt: 'sys',
    user_prompt: 'user',
    evidence_digest: 'sha256:test',
    allowed_refs: ['E1'],
  };
  assert.deepEqual(parseJudgeOutput('```json\n{"result":"FAIL","reason":"引用不匹配","evidence_refs":["E1"]}\n```'), {
    verdict: { result: 'FAILED', reason: '引用不匹配', evidence_refs: ['E1'] },
  });
  assert.match(parseJudgeOutput('not json').error ?? '', /不是有效 JSON/);

  const prompts: Array<{ system: string; user: string; suffix: string; maxTokens: number }> = [];
  let attempt = 0;
  const judgment = await runJudgeRoundTrip({
    request,
    model: 'deepseek/deepseek-chat',
    callModel: async (input) => {
      prompts.push(input);
      attempt += 1;
      return attempt === 1
        ? 'not json'
        : JSON.stringify({ result: 'PASS', reason: '一致', evidence_refs: ['E1'] });
    },
  });
  assert.deepEqual(judgment, {
    result: 'PASS',
    reason: '一致',
    evidence_refs: ['E1'],
    evidence_digest: 'sha256:test',
    model: 'deepseek/deepseek-chat',
  });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0]?.suffix, '');
  assert.match(prompts[1]?.suffix ?? '', /上次输出未通过格式校验/);
  assert.equal(prompts[0]?.maxTokens, 8192);

  await assert.rejects(
    () =>
      runJudgeRoundTrip({
        request,
        model: 'm',
        callModel: async () => '{"result":"MAYBE","reason":"x"}',
      }),
    /两次输出均未通过格式校验/,
  );
  await assert.rejects(
    () => runJudgeRoundTrip({ request: {}, model: 'm', callModel: async () => '{}' }),
    /缺少有效的 judge_request/,
  );
});

test('verifyAnswerWithBridge relays explicit criteria unchanged on both protocol steps', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-criteria-');
  const callsFile = path.join(dir, 'calls.jsonl');
  const cli = writeFakeCli(
    dir,
    `${READ_STDIN}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const parsedInput = input.trim().length > 0 ? JSON.parse(input) : {};
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, input: parsedInput }) + '\\n');
if (args[0] === 'answer') {
  if (parsedInput.judgment) {
    process.stdout.write(JSON.stringify({
      protocol_version: '1.0',
      status: 'FINAL',
      verdict: 'PASS',
      run_id: 'run_answer_criteria',
      decision: { verdict: 'PASS', feedback: { summary: 'ok', missing_conditions: [] } },
    }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    protocol_version: '1.0',
    status: 'JUDGE_REQUIRED',
    verdict: 'UNKNOWN',
    run_id: 'run_answer_pending',
    judge_request: {
      prompt_version: 'answer-judge-v3',
      system_prompt: 'review system',
      user_prompt: 'review user',
      evidence_digest: 'sha256:test',
      allowed_refs: ['E1'],
    },
  }) + '\\n');
  process.exit(2);
}
`,
  );
  const judge = { model: 'deepseek/deepseek-chat', callModel: async () => JSON.stringify({ result: 'PASS', reason: 'ok', evidence_refs: ['E1'] }) };
  const criteria = ['必须给出结论', '不超过三点'];
  const result = await verifyAnswerWithBridge({
    cli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_criteria', criteria },
    cwd: dir,
    resolveJudge: () => judge,
  });
  assert.equal(result.status, 'final');
  const relayed = (): Array<{ input: Record<string, unknown> }> =>
    readFileSync(callsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { input: Record<string, unknown> });
  const withCriteria = relayed();
  assert.equal(withCriteria.length, 2);
  assert.deepEqual(withCriteria[0]?.input.criteria, criteria);
  assert.deepEqual(withCriteria[1]?.input.criteria, criteria);
  assert.ok(withCriteria[1]?.input.judgment);

  const plain = await verifyAnswerWithBridge({
    cli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_plain' },
    cwd: dir,
  });
  assert.equal(plain.status, 'judge_required');
  assert.equal('criteria' in relayed().at(-1)!.input, false);
});

test('verifyAnswerWithBridge relays the JUDGE_REQUIRED round-trip and fails closed on errors', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-answer-');
  const callsFile = path.join(dir, 'calls.jsonl');
  const cli = writeFakeCli(
    dir,
    `${READ_STDIN}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const parsedInput = input.trim().length > 0 ? JSON.parse(input) : {};
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, input: parsedInput }) + '\\n');
if (args[0] === 'answer') {
  if (parsedInput.judgment) {
    process.stdout.write(JSON.stringify({
      protocol_version: '1.0',
      status: 'FINAL',
      verdict: 'PASS',
      run_id: 'run_answer_2',
      decision: { verdict: 'PASS', feedback: { summary: 'ok', missing_conditions: [] } },
    }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    protocol_version: '1.0',
    status: 'JUDGE_REQUIRED',
    verdict: 'UNKNOWN',
    run_id: 'run_answer_1',
    judge_request: {
      prompt_version: 'answer-judge-v2',
      system_prompt: 'review system',
      user_prompt: 'review user',
      evidence_digest: 'sha256:test',
      allowed_refs: ['E1'],
    },
  }) + '\\n');
  process.exit(2);
}
process.stdout.write(JSON.stringify({ protocol_version: '1.0', overview: {}, records: [] }) + '\\n');
`,
  );

  const promptInputs: Array<{ system: string; user: string; suffix: string }> = [];
  const result = await verifyAnswerWithBridge({
    cli,
    request: { question: '用户列表是什么接口', answer: 'GET /api/users', completionRequestId: 'crq_1' },
    workspace: '.',
    cwd: dir,
    resolveJudge: () => ({
      model: 'deepseek/deepseek-chat',
      callModel: async (input) => {
        promptInputs.push(input);
        return JSON.stringify({ result: 'PASS', reason: '与代码一致', evidence_refs: ['E1'] });
      },
    }),
  });
  assert.equal(result.status, 'final');
  assert.equal(result.status === 'final' ? result.verdict : null, 'PASS');
  assert.equal(result.runId, 'run_answer_2');
  assert.equal(promptInputs.length, 1);
  assert.equal(promptInputs[0]?.system, 'review system');
  assert.equal(promptInputs[0]?.user, 'review user');
  const calls = readFileSync(callsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; input: Record<string, unknown> });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.args.includes('--optional'), true);
  assert.equal(calls[0]?.input.judgment, undefined);
  assert.deepEqual(calls[1]?.input.judgment, {
    result: 'PASS',
    reason: '与代码一致',
    evidence_refs: ['E1'],
    evidence_digest: 'sha256:test',
    model: 'deepseek/deepseek-chat',
  });

  const noJudge = await verifyAnswerWithBridge({
    cli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_2' },
    cwd: dir,
  });
  assert.equal(noJudge.status, 'judge_required');

  const judgeFailed = await verifyAnswerWithBridge({
    cli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_3' },
    cwd: dir,
    judge: { model: 'm', callModel: async () => 'bad output' },
  });
  assert.equal(judgeFailed.status, 'skipped');
  assert.equal(judgeFailed.status === 'skipped' ? judgeFailed.code : null, 'JUDGE_CALL_FAILED');

  const skippedCli = writeFakeCli(
    dir,
    `${READ_STDIN}
process.stdout.write(JSON.stringify({ protocol_version: '1.0', status: 'SKIPPED', code: 'CONFIG_NOT_FOUND', reason: 'assay.config.json not found' }) + '\\n');\n`,
    'skipped.mjs',
  );
  const skipped = await verifyAnswerWithBridge({
    cli: skippedCli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_4' },
  });
  assert.deepEqual(skipped, {
    status: 'skipped',
    code: 'CONFIG_NOT_FOUND',
    reason: 'assay.config.json not found',
    cachedSkip: true,
  });

  const legacyCli = writeFakeCli(
    dir,
    `${READ_STDIN}
process.stdout.write(JSON.stringify({ status: 'FINAL', verdict: 'PASS' }) + '\\n');\n`,
    'legacy.mjs',
  );
  const legacy = await verifyAnswerWithBridge({
    cli: legacyCli,
    request: { question: 'q', answer: 'a', completionRequestId: 'crq_5' },
  });
  assert.equal(legacy.status, 'skipped');
  assert.equal(legacy.status === 'skipped' ? legacy.code : null, 'PROTOCOL_INCOMPATIBLE');
  assert.equal(legacy.status === 'skipped' ? legacy.cachedSkip : null, false);
});

test('queryWorkbench uses the versioned JSON protocol and fails closed on missing protocol_version', async (t: TestContext) => {
  const dir = tempDir(t, 'assay-runtime-workbench-');
  const ok = writeFakeCli(
    dir,
    `const args = process.argv.slice(2);
if (!args.includes('--json')) process.exit(4);
process.stdout.write(JSON.stringify({
  protocol_version: '1.0',
  spec_version: '0.1.0',
  overview: { total: 1 },
  records: [],
  cwd: process.cwd(),
}) + '\\n');\n`,
    'workbench.mjs',
  );
  const result = await queryWorkbench(ok, { projectRoot: dir, range: '7d', limit: 5, status: 'PASS' });
  assert.equal(result.ok, true);
  assert.equal(result.payload?.overview !== undefined, true);
  const rawArgs = result.raw.stdout;
  assert.match(rawArgs, /"protocol_version":"1\.0"/);

  const legacy = writeFakeCli(
    dir,
    `process.stdout.write(JSON.stringify({ spec_version: '0.1.0', overview: {}, records: [] }) + '\\n');\n`,
    'workbench-legacy.mjs',
  );
  const legacyResult = await queryWorkbench(legacy, { projectRoot: dir });
  assert.equal(legacyResult.ok, false);
  assert.equal(legacyResult.error?.code, 'PROTOCOL_INCOMPATIBLE');
});

test('the Host Bridge protocol version matches the CLI protocol constant', () => {
  const cliProtocol = readFileSync(
    path.join(here, '..', '..', '..', 'cli', 'src', 'protocol.ts'),
    'utf8',
  );
  assert.match(cliProtocol, new RegExp(`HOST_PROTOCOL_VERSION = '${HOST_PROTOCOL_VERSION.replace('.', '\\.')}'`));
});
