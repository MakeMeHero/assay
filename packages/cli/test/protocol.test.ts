import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const cli = path.join(repo, 'packages/cli/dist/index.js');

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
    input,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseLastJson(stdout: string): Record<string, any> {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
  assert.ok(lines.length > 0, `no JSON output:\n${stdout}`);
  return JSON.parse(lines.at(-1) as string) as Record<string, any>;
}

async function setupP0Project(t: TestContext): Promise<string> {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-protocol-'));
  const project = path.join(root, 'project');
  await cp(path.join(repo, 'fixtures/p0/packs'), path.join(project, 'packs'), { recursive: true });
  await cp(path.join(repo, 'fixtures/p0/acceptance'), path.join(project, 'acceptance'), { recursive: true });
  await cp(path.join(repo, 'fixtures/p0/workspaces'), path.join(project, 'workspaces'), { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const init = run(project, ['init']);
  assert.equal(init.status, 0, init.stderr);
  return project;
}

test('version --json exposes the Host Bridge protocol envelope and CLI version', async () => {
  const manifest = JSON.parse(
    await readFile(path.join(repo, 'packages/cli/package.json'), 'utf8'),
  ) as { version: string };
  const result = run(repo, ['version', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const json = parseLastJson(result.stdout);
  assert.equal(json.protocol_version, '1.0');
  assert.equal(json.cli_version, manifest.version);
});

test('gate run --json returns protocol_version, verdict, missing_conditions and next_actions', async (t) => {
  const project = await setupP0Project(t);
  const passed = run(project, ['gate', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/pass', '--json']);
  assert.equal(passed.status, 0, `${passed.stdout}${passed.stderr}`);
  const passedJson = parseLastJson(passed.stdout);
  assert.equal(passedJson.protocol_version, '1.0');
  assert.equal(passedJson.verdict, 'PASS');
  assert.ok(Array.isArray(passedJson.missing_conditions));
  assert.equal(passedJson.missing_conditions.length, 0);
  assert.ok(Array.isArray(passedJson.next_actions));
  assert.match(passedJson.run_id, /^run_[0-9a-f]{32}$/);
  assert.equal(passedJson.decision.verdict, 'PASS');

  const failed = run(project, ['gate', 'run', '--pack', 'packs/discount.yaml', '--workspace', 'workspaces/fail', '--json']);
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
  const failedJson = parseLastJson(failed.stdout);
  assert.equal(failedJson.protocol_version, '1.0');
  assert.equal(failedJson.verdict, 'FAILED');
  assert.ok(failedJson.missing_conditions.length > 0);
  assert.ok(failedJson.next_actions.length > 0);
  assert.equal(typeof failedJson.next_actions[0], 'string');
});

test('answer verify --json carries protocol_version and fixed verdict fields on JUDGE_REQUIRED, FINAL and SKIPPED', async (t) => {
  if (!existsSync(cli)) throw new Error(`CLI build missing: ${cli}; run npm run build first`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-protocol-answer-'));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'src'), { recursive: true });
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
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const pending = run(
    project,
    ['answer', 'verify', '--json'],
    JSON.stringify({ question: '用户列表是什么接口', answer: '接口是 GET /api/users，见 `src/users.ts:1`。' }),
  );
  assert.equal(pending.status, 2, `${pending.stdout}${pending.stderr}`);
  const pendingJson = parseLastJson(pending.stdout);
  assert.equal(pendingJson.protocol_version, '1.0');
  assert.equal(pendingJson.status, 'JUDGE_REQUIRED');
  assert.equal(pendingJson.verdict, 'UNKNOWN');
  assert.deepEqual(pendingJson.missing_conditions, []);
  assert.deepEqual(pendingJson.next_actions, [pendingJson.next]);
  assert.ok(pendingJson.judge_request);

  const passed = run(
    project,
    ['answer', 'verify', '--json'],
    JSON.stringify({
      question: '用户列表是什么接口',
      answer: '接口是 GET /api/users，见 `src/users.ts:1`。',
      judgment: {
        result: 'PASS',
        reason: '接口与代码一致',
        evidence_refs: ['E1'],
        evidence_digest: pendingJson.judge_request.evidence_digest,
      },
    }),
  );
  assert.equal(passed.status, 0, `${passed.stdout}${passed.stderr}`);
  const passedJson = parseLastJson(passed.stdout);
  assert.equal(passedJson.protocol_version, '1.0');
  assert.equal(passedJson.status, 'FINAL');
  assert.equal(passedJson.verdict, 'PASS');
  assert.deepEqual(passedJson.missing_conditions, []);
  assert.ok(Array.isArray(passedJson.next_actions));

  const plain = path.join(root, 'plain');
  await mkdir(plain, { recursive: true });
  const skipped = run(
    plain,
    ['answer', 'verify', '--json', '--optional'],
    JSON.stringify({ question: 'q', answer: 'a' }),
  );
  assert.equal(skipped.status, 0, `${skipped.stdout}${skipped.stderr}`);
  const skippedJson = parseLastJson(skipped.stdout);
  assert.equal(skippedJson.protocol_version, '1.0');
  assert.equal(skippedJson.status, 'SKIPPED');
  assert.equal(skippedJson.verdict, 'UNKNOWN');
  assert.deepEqual(skippedJson.missing_conditions, []);
  assert.equal(skippedJson.next_actions.length, 1);
});

test('workbench query/record --json include protocol_version', async (t) => {
  const project = await setupP0Project(t);
  const record = run(
    project,
    ['workbench', 'record'],
    JSON.stringify({
      spec_version: '0.1.0',
      record_id: 'wv_protocol_1',
      project_root: project,
      host: 'cli',
      kind: 'pack',
      verdict: 'PASS',
      action: 'allow',
      enforced: true,
      completion_status: 'verified',
      summary: 'protocol test record',
      missing_conditions: [],
      created_at: '2026-12-20T10:00:00.000Z',
    }),
  );
  assert.equal(record.status, 0, `${record.stdout}${record.stderr}`);
  const recordJson = parseLastJson(record.stdout);
  assert.equal(recordJson.protocol_version, '1.0');
  assert.equal(recordJson.record_id, 'wv_protocol_1');
  assert.ok(Array.isArray(recordJson.missing_conditions));
  assert.ok(Array.isArray(recordJson.next_actions));

  const query = run(project, ['workbench', 'query', '--json', '--range', 'all']);
  assert.equal(query.status, 0, `${query.stdout}${query.stderr}`);
  const queryJson = parseLastJson(query.stdout);
  assert.equal(queryJson.protocol_version, '1.0');
  assert.equal(queryJson.spec_version, '0.1.0');
  assert.ok(Array.isArray(queryJson.records));
  assert.ok(queryJson.overview);
});

test('host setup --json and doctor --json expose structured Host Bridge payloads', async (t) => {
  const project = await setupP0Project(t);
  const dryRun = run(project, ['host', 'setup', '--host', 'claude-code', '--json']);
  assert.equal(dryRun.status, 0, `${dryRun.stdout}${dryRun.stderr}`);
  const dryJson = parseLastJson(dryRun.stdout);
  assert.equal(dryJson.protocol_version, '1.0');
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.hosts.length, 1);
  assert.equal(dryJson.hosts[0].host, 'claude-code');
  assert.equal(dryJson.hosts[0].status, 'released');
  assert.equal(typeof dryJson.hosts[0].can_block_stop, 'boolean');
  assert.ok(dryJson.hosts[0].mcp_config);
  assert.deepEqual(dryJson.actions, []);
  assert.deepEqual(dryJson.errors, []);

  const doctor = run(project, ['doctor', '--json']);
  assert.equal(doctor.status, 0, `${doctor.stdout}${doctor.stderr}`);
  const doctorJson = parseLastJson(doctor.stdout);
  assert.equal(doctorJson.protocol_version, '1.0');
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.exit_code, 0);
  assert.equal(typeof doctorJson.cli_version, 'string');
  assert.ok(Array.isArray(doctorJson.providers));
  assert.equal(doctorJson.database.ok, true);

  const hostDoctor = run(project, ['doctor', '--host', 'deepseek-harness', '--json']);
  const hostJson = parseLastJson(hostDoctor.stdout);
  assert.equal(hostJson.protocol_version, '1.0');
  assert.equal(hostJson.host, 'deepseek-harness');
  assert.equal(typeof hostJson.ok, 'boolean');
  assert.equal(typeof hostJson.probe.installed, 'boolean');
  assert.ok(Array.isArray(hostJson.readiness));
  assert.equal(typeof hostJson.result.code, 'string');
  assert.equal(hostJson.exit_code, hostDoctor.status);
});
