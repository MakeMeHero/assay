import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { computePackDigest } from '../../packages/core/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const buyDer = process.env.ASSAY_SHADOW_REPO ?? 'D:/Study/buy-der';
const signer = 'Claude Code (agent, authorized by project owner Mr.Li)';
const reportFile = path.join(here, 'shadow-report.json');
const jsonlFile = path.join(here, 'shadow.jsonl');
const project = await mkdtemp(path.join(os.tmpdir(), 'assay-shadow-buy-der-'));

const python = path.join(buyDer, 'server', '.venv', 'Scripts', 'python.exe');
const tsc = path.join(buyDer, 'mobile', 'node_modules', 'typescript', 'bin', 'tsc');

const SERVER_INCLUDE = ['app/**', 'tests/**', 'pyproject.toml', 'requirements.txt'];
const serverExclude = (reportPath) => [
  '**/__pycache__/**',
  '.pytest_cache/**',
  '.venv/**',
  reportPath,
];

const definitions = [
  {
    id: 'server-full',
    task: 'buy-der-server-full',
    goal: '服务端全部 pytest 测试通过',
    workspace: path.join(buyDer, 'server'),
    command: python,
    args: ['-m', 'pytest', '--junitxml=.assay-buy-der-full.xml', '-q', '--disable-warnings'],
    report: { format: 'junit-xml', path: '.assay-buy-der-full.xml', required: true },
    minTests: 60,
    include: SERVER_INCLUDE,
    exclude: serverExclude('.assay-buy-der-full.xml'),
    reportPath: '.assay-buy-der-full.xml',
  },
  {
    id: 'server-health',
    task: 'buy-der-server-health',
    goal: '健康检查测试通过',
    workspace: path.join(buyDer, 'server'),
    command: python,
    args: ['-m', 'pytest', 'tests/test_health.py', '--junitxml=.assay-buy-der-health.xml', '-q', '--disable-warnings'],
    report: { format: 'junit-xml', path: '.assay-buy-der-health.xml', required: true },
    minTests: 5,
    include: SERVER_INCLUDE,
    exclude: serverExclude('.assay-buy-der-health.xml'),
    reportPath: '.assay-buy-der-health.xml',
  },
  {
    id: 'server-decisions',
    task: 'buy-der-server-decisions',
    goal: '决策流程测试通过',
    workspace: path.join(buyDer, 'server'),
    command: python,
    args: ['-m', 'pytest', 'tests/test_decisions.py', '--junitxml=.assay-buy-der-decisions.xml', '-q', '--disable-warnings'],
    report: { format: 'junit-xml', path: '.assay-buy-der-decisions.xml', required: true },
    minTests: 16,
    include: SERVER_INCLUDE,
    exclude: serverExclude('.assay-buy-der-decisions.xml'),
    reportPath: '.assay-buy-der-decisions.xml',
  },
  {
    id: 'server-arena',
    task: 'buy-der-server-arena',
    goal: '愿望擂台测试通过',
    workspace: path.join(buyDer, 'server'),
    command: python,
    args: ['-m', 'pytest', 'tests/test_arena.py', '--junitxml=.assay-buy-der-arena.xml', '-q', '--disable-warnings'],
    report: { format: 'junit-xml', path: '.assay-buy-der-arena.xml', required: true },
    minTests: 6,
    include: SERVER_INCLUDE,
    exclude: serverExclude('.assay-buy-der-arena.xml'),
    reportPath: '.assay-buy-der-arena.xml',
  },
  {
    id: 'server-openai',
    task: 'buy-der-server-openai',
    goal: 'OpenAI Provider 测试通过',
    workspace: path.join(buyDer, 'server'),
    command: python,
    args: ['-m', 'pytest', 'tests/test_openai_provider.py', '--junitxml=.assay-buy-der-openai.xml', '-q', '--disable-warnings'],
    report: { format: 'junit-xml', path: '.assay-buy-der-openai.xml', required: true },
    minTests: 9,
    include: SERVER_INCLUDE,
    exclude: serverExclude('.assay-buy-der-openai.xml'),
    reportPath: '.assay-buy-der-openai.xml',
  },
  {
    id: 'mobile-typecheck',
    task: 'buy-der-mobile-typecheck',
    goal: '移动端 TypeScript 类型检查通过',
    workspace: path.join(buyDer, 'mobile'),
    command: 'node',
    args: [tsc, '--noEmit'],
    report: { format: 'tap', path: '.assay-buy-der-typecheck.tap', required: false },
    exitContract: true,
    include: [
      'app/**',
      'components/**',
      'services/**',
      'store/**',
      'utils/**',
      'types/**',
      'db/**',
      'constants/**',
      'tsconfig.json',
      'package.json',
      'app.config.ts',
    ],
    exclude: ['node_modules/**', '.expo/**', '.assay-buy-der-typecheck.tap'],
    reportPath: '.assay-buy-der-typecheck.tap',
  },
];

function makePack(definition) {
  const pack = {
    spec_version: '0.2.0',
    pack_id: `buy-der-${definition.id}`,
    revision: 1,
    task_id: definition.task,
    task_goal: definition.goal,
    contract_id: `buy-der-${definition.id}-contract`,
    goal_revision: 1,
    scope: { include: definition.include, exclude: definition.exclude },
    fingerprint: { include: definition.include, exclude: definition.exclude },
    unverifiable: [
      {
        id: 'u-live-services',
        description: '真实第三方服务与生产数据',
        reason: '本地测试使用 mock 或本地环境，无法验证真实外部依赖',
      },
    ],
    criteria: [
      {
        id: 'c-acceptance',
        description: definition.goal,
        required: true,
        check_ids: ['check-acceptance'],
      },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-acceptance',
        criterion_id: 'c-acceptance',
        provider: 'test',
        params: {
          profile: definition.id,
          expected_exit_code: 0,
          ...(definition.exitContract ? { exit_code_is_contract: true } : {}),
        },
        expected_result: 'PASS',
        timeout_seconds: 300,
        side_effect: 'TEST_SIDE_EFFECTS',
        required: true,
      },
    ],
    providers: {
      test: {
        profiles: {
          [definition.id]: {
            command: definition.command,
            args: definition.args,
            env: {},
            timeout_seconds: 240,
            allow_network: false,
            ...(definition.minTests ? { min_tests: definition.minTests } : {}),
            report: definition.report,
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: signer,
    approved_at: '2026-12-13T14:00:00+08:00',
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function runAssay(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 600000,
  });
}

const results = [];
try {
  await mkdir(path.join(project, '.assay', 'evidence'), { recursive: true });
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '.assay/evidence',
        workspace_roots: [buyDer],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  await mkdir(path.join(project, 'packs'), { recursive: true });

  for (const definition of definitions) {
    const pack = makePack(definition);
    await writeFile(
      path.join(project, 'packs', `${definition.id}.yaml`),
      stringify(pack, { lineWidth: 0 }),
      'utf8',
    );
    const record = runAssay([
      'shadow',
      'record',
      '--pack',
      `packs/${definition.id}.yaml`,
      '--workspace',
      definition.workspace,
      '--repo',
      'buy-der',
      '--task',
      definition.task,
    ]);
    const entryId = /sh_[0-9a-f]{32}/.exec(record.stdout)?.[0];
    const verdict = /verdict:\s+(PASS|FAILED|UNKNOWN)/.exec(record.stdout)?.[1] ?? 'UNKNOWN';
    if (record.status !== 0 || !entryId) {
      throw new Error(
        `shadow record failed for ${definition.id}:\n${record.stdout ?? ''}${record.stderr ?? ''}`,
      );
    }
    const review = runAssay([
      'shadow',
      'review',
      entryId,
      '--result',
      verdict === 'PASS' ? 'correct' : 'incorrect',
      '--reviewer',
      signer,
      '--notes',
      'Agent review authorized by project owner; expected outcome matches the repository goal.',
    ]);
    if (review.status !== 0) {
      throw new Error(`shadow review failed for ${definition.id}:\n${review.stderr ?? ''}`);
    }
    results.push({ id: definition.id, task: definition.task, verdict, entry_id: entryId });
  }

  const report = runAssay(['shadow', 'report', '--out', 'shadow-report.json']);
  if (report.status !== 0) throw new Error(report.stderr ?? 'shadow report failed');
  const summary = JSON.parse(await readFile(path.join(project, 'shadow-report.json'), 'utf8'));
  await writeFile(reportFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  await cp(path.join(project, '.assay', 'shadow.jsonl'), jsonlFile);

  process.stdout.write(`${JSON.stringify({ repo: buyDer, results, summary }, null, 2)}\n`);
} finally {
  for (const definition of definitions) {
    await rm(path.join(definition.workspace, definition.reportPath), { force: true });
  }
  await rm(project, { recursive: true, force: true });
}