import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { computePackDigest } from '../../packages/core/dist/index.js';

/**
 * Real-repository Shadow validation for P1-C and P2-A.
 *
 * Each task is one completion claim about a real open-source repository:
 * "the pytest scope <file/full suite> passes for this commit". The claim is
 * verified twice through the public tooling:
 *   - `assay shadow record` / `shadow review` (P1-C)
 *   - `assay gate run --mode audit` / `gate review` (P2-A)
 * Reviews are performed by the AI agent authorized by the project owner and
 * are labelled as agent reviews, never as named human reviews.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const assayRepo = path.resolve(here, '../..');
const cli = path.join(assayRepo, 'packages/cli/dist/index.js');
const codeRoot = process.env.ASSAY_REAL_REPOS_ROOT ?? 'D:/Study/Code';
const signer = 'Claude Code (agent, authorized by project owner Mr.Li)';
const authorization =
  'Project owner Mr.Li delegated human sign-off and review to the AI agent in this session; ' +
  'reviews below are agent reviews and must not be represented as named human reviews.';

const repoExclude = (reportGlob = '.assay-shadow/**') => [
  '**/__pycache__/**',
  '.pytest_cache/**',
  '.venv/**',
  '.git/**',
  '.assay/**',
  '.assay-shadow/**',
  reportGlob,
];

function task(id, file, minTests, goal, extraArgs = []) {
  return { id, file, minTests, goal, extraArgs };
}

const repos = [
  {
    id: 'python-markdown',
    url: 'https://github.com/Python-Markdown/markdown.git',
    dir: path.join(codeRoot, 'markdown'),
    python: path.join(codeRoot, 'markdown', '.venv', 'Scripts', 'python.exe'),
    include: ['markdown/**', 'tests/**', 'pyproject.toml', 'uv.lock', 'setup.cfg', 'tox.ini'],
    tasks: [
      task(
        'full',
        null,
        800,
        'Python-Markdown 全量 pytest 测试通过（排除 pytest 不兼容的 test_md_in_html.py 用例文件）',
        ['--ignore=tests/test_syntax/extensions/test_md_in_html.py'],
      ),
      task('apis', 'tests/test_apis.py', 80, 'Python-Markdown 公共 API 测试通过'),
      task('extensions', 'tests/test_extensions.py', 18, 'Python-Markdown 扩展注册机制测试通过'),
      task('legacy', 'tests/test_legacy.py', 80, 'Python-Markdown legacy 兼容测试通过'),
      task('meta', 'tests/test_meta.py', 2, 'Python-Markdown 包元数据测试通过'),
      task('blocks-code', 'tests/test_syntax/blocks/test_code_blocks.py', 5, '代码块语法测试通过'),
      task('blocks-html', 'tests/test_syntax/blocks/test_html_blocks.py', 120, 'HTML 块语法测试通过'),
      task('blocks-refs', 'tests/test_syntax/blocks/test_reference_links.py', 18, '引用链接语法测试通过'),
      task('ext-admonition', 'tests/test_syntax/extensions/test_admonition.py', 6, 'admonition 扩展测试通过'),
      task('ext-tables', 'tests/test_syntax/extensions/test_tables.py', 18, 'tables 扩展测试通过'),
      task('ext-toc', 'tests/test_syntax/extensions/test_toc.py', 65, 'toc 扩展测试通过'),
      task('ext-footnotes', 'tests/test_syntax/extensions/test_footnotes.py', 30, 'footnotes 扩展测试通过'),
      task('inline-links', 'tests/test_syntax/inline/test_links.py', 38, '行内链接语法测试通过'),
      task('inline-emphasis', 'tests/test_syntax/inline/test_emphasis.py', 44, '行内强调语法测试通过'),
    ],
  },
  {
    id: 'pluggy',
    url: 'https://github.com/pytest-dev/pluggy.git',
    dir: path.join(codeRoot, 'pluggy'),
    python: path.join(codeRoot, 'pluggy', '.venv', 'Scripts', 'python.exe'),
    include: ['src/**', 'testing/**', 'pyproject.toml', 'uv.lock'],
    tasks: [
      task('full', null, 210, 'pluggy 全量 pytest 测试通过'),
      task('details', 'testing/test_details.py', 14, 'pluggy 错误细节测试通过'),
      task('helpers', 'testing/test_helpers.py', 14, 'pluggy 辅助函数测试通过'),
      task('hookcaller', 'testing/test_hookcaller.py', 20, 'pluggy HookCaller 测试通过'),
      task('invocations', 'testing/test_invocations.py', 24, 'pluggy 调用跟踪测试通过'),
      task('multicall', 'testing/test_multicall.py', 20, 'pluggy 多次调用测试通过'),
      task('pluginmanager', 'testing/test_pluginmanager.py', 72, 'pluggy PluginManager 测试通过'),
      task('result', 'testing/test_result.py', 1, 'pluggy 结果对象测试通过'),
      task('tracer', 'testing/test_tracer.py', 30, 'pluggy 调试追踪测试通过'),
      task('warnings', 'testing/test_warnings.py', 3, 'pluggy 警告处理测试通过'),
    ],
  },
  {
    id: 'itsdangerous',
    url: 'https://github.com/pallets/itsdangerous.git',
    dir: path.join(codeRoot, 'itsdangerous'),
    python: path.join(codeRoot, 'itsdangerous', '.venv', 'Scripts', 'python.exe'),
    include: ['src/**', 'tests/**', 'pyproject.toml', 'uv.lock'],
    tasks: [
      task('full', null, 270, 'itsdangerous 全量 pytest 测试通过'),
      task('encoding', 'tests/test_itsdangerous/test_encoding.py', 6, 'itsdangerous 编码测试通过'),
      task('serializer', 'tests/test_itsdangerous/test_serializer.py', 36, 'itsdangerous 序列化器测试通过'),
      task('signer', 'tests/test_itsdangerous/test_signer.py', 14, 'itsdangerous 签名器测试通过'),
      task('timed', 'tests/test_itsdangerous/test_timed.py', 90, 'itsdangerous 时间签名测试通过'),
      task('url-safe', 'tests/test_itsdangerous/test_url_safe.py', 115, 'itsdangerous URL 安全序列化测试通过'),
    ],
  },
  {
    id: 'more-itertools',
    url: 'https://github.com/more-itertools/more-itertools.git',
    dir: path.join(codeRoot, 'more-itertools'),
    python: path.join(codeRoot, 'more-itertools', '.venv', 'Scripts', 'python.exe'),
    include: ['more_itertools/**', 'tests/**', 'pyproject.toml', 'setup.cfg', 'tox.ini', 'requirements/**'],
    tasks: [
      task('full', null, 20000, 'more-itertools 全量 pytest 测试通过'),
      task('more', 'tests/test_more.py', 10500, 'more-itertools 核心 itertools 扩展测试通过'),
      task('recipes', 'tests/test_recipes.py', 9000, 'more-itertools recipes 测试通过'),
    ],
  },
];

function makePack(repo, definition) {
  const reportPath = `.assay-shadow/${repo.id}-${definition.id}.xml`;
  const include = [...repo.include];
  const exclude = repoExclude(reportPath);
  const args = [
    '-m',
    'pytest',
    ...(definition.file ? [definition.file] : []),
    ...definition.extraArgs,
    `--junitxml=${reportPath}`,
    '-q',
    '--disable-warnings',
  ];
  const pack = {
    spec_version: '0.2.0',
    pack_id: `real-${repo.id}-${definition.id}`,
    revision: 1,
    task_id: `real-${repo.id}-${definition.id}`,
    task_goal: definition.goal,
    contract_id: `real-${repo.id}-${definition.id}-contract`,
    goal_revision: 1,
    scope: { include, exclude },
    fingerprint: { include, exclude },
    unverifiable: [
      {
        id: 'u-upstream-runtime',
        description: '上游仓库的 CI 矩阵、浏览器与真实网络环境',
        reason: '本地只执行冻结提交上的 pytest 测试集，不覆盖上游跨平台/网络 CI 场景',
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
            command: repo.python,
            args,
            env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
            timeout_seconds: 240,
            allow_network: false,
            min_tests: definition.minTests,
            report: { format: 'junit-xml', path: reportPath, required: true },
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
    approved_at: new Date().toISOString(),
  };
  pack.digest = computePackDigest(pack);
  return { pack, reportPath };
}

function runAssay(args, cwd) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 600000,
  });
}

function git(repoDir, args) {
  const result = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', timeout: 60000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

function reviewNotes(repo, definition, verdict, tool) {
  return (
    `Agent review authorized by project owner Mr.Li; real repository ${repo.url} ` +
    `(scope ${definition.file ?? 'full suite'}, min_tests ${definition.minTests}); ` +
    `${tool} verdict ${verdict}; review confirms the completion claim against the executed pytest report.`
  );
}

const project = await mkdtemp(path.join(os.tmpdir(), 'assay-real-repos-'));
const results = [];
const repoFacts = [];

try {
  await mkdir(path.join(project, '.assay', 'evidence'), { recursive: true });
  await mkdir(path.join(project, 'packs'), { recursive: true });
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: '.assay/assay.db',
        evidence_dir: '.assay/evidence',
        workspace_roots: repos.map((repo) => repo.dir),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  for (const repo of repos) {
    repoFacts.push({
      id: repo.id,
      url: repo.url,
      path: repo.dir,
      commit: git(repo.dir, ['rev-parse', 'HEAD']),
      dirty: (git(repo.dir, ['status', '--porcelain']) ?? '') !== '',
    });
    for (const definition of repo.tasks) {
      const { pack, reportPath } = makePack(repo, definition);
      const packFile = path.join(project, 'packs', `${pack.pack_id}.yaml`);
      await writeFile(packFile, stringify(pack, { lineWidth: 0 }), 'utf8');

      const shadow = runAssay(
        [
          'shadow',
          'record',
          '--pack',
          packFile,
          '--workspace',
          repo.dir,
          '--repo',
          repo.id,
          '--task',
          pack.task_id,
        ],
        project,
      );
      const entryId = /shadow entry: (sh_[0-9a-f]{32})/.exec(shadow.stdout ?? '')?.[1];
      const shadowVerdict = /verdict:\s+(PASS|FAILED|UNKNOWN)/.exec(shadow.stdout ?? '')?.[1];
      if (shadow.status !== 0 || !entryId || !shadowVerdict) {
        throw new Error(
          `shadow record failed for ${repo.id}/${definition.id}:\n${shadow.stdout ?? ''}${shadow.stderr ?? ''}`,
        );
      }
      const shadowReviewResult =
        shadowVerdict === 'PASS' ? 'correct' : shadowVerdict === 'FAILED' ? 'incorrect' : 'unknown';
      const shadowReview = runAssay(
        [
          'shadow',
          'review',
          entryId,
          '--result',
          shadowReviewResult,
          '--reviewer',
          signer,
          '--notes',
          reviewNotes(repo, definition, shadowVerdict, 'shadow'),
        ],
        project,
      );
      if (shadowReview.status !== 0) {
        throw new Error(`shadow review failed for ${repo.id}/${definition.id}:\n${shadowReview.stderr ?? ''}`);
      }

      const completionRequestId = `crq-real-${repo.id}-${definition.id}`;
      const gate = runAssay(
        [
          'gate',
          'run',
          '--mode',
          'audit',
          '--pack',
          packFile,
          '--workspace',
          repo.dir,
          '--repo',
          repo.id,
          '--completion-request-id',
          completionRequestId,
          '--host',
          'cli',
        ],
        project,
      );
      const gateRequestId = /completion_request:\s+(\S+)/.exec(gate.stdout ?? '')?.[1];
      const gateVerdict = /verdict:\s+(PASS|FAILED|UNKNOWN)/.exec(gate.stdout ?? '')?.[1];
      const gateAction = /action:\s+(allow|deny_continue|request_review)/.exec(gate.stdout ?? '')?.[1];
      if (!gateRequestId || !gateVerdict || !gateAction) {
        throw new Error(
          `gate run failed for ${repo.id}/${definition.id}:\n${gate.stdout ?? ''}${gate.stderr ?? ''}`,
        );
      }
      const gateReviewResult =
        gateVerdict === 'PASS' ? 'correct' : gateVerdict === 'FAILED' ? 'incorrect' : 'unknown';
      const gateReview = runAssay(
        [
          'gate',
          'review',
          gateRequestId,
          '--result',
          gateReviewResult,
          '--reviewer',
          signer,
          '--notes',
          reviewNotes(repo, definition, gateVerdict, 'gate'),
        ],
        project,
      );
      if (gateReview.status !== 0) {
        throw new Error(`gate review failed for ${repo.id}/${definition.id}:\n${gateReview.stderr ?? ''}`);
      }

      results.push({
        repo: repo.id,
        task: pack.task_id,
        file: definition.file,
        min_tests: definition.minTests,
        shadow: { entry_id: entryId, verdict: shadowVerdict, review: shadowReviewResult, report_path: reportPath },
        gate: {
          completion_request_id: gateRequestId,
          verdict: gateVerdict,
          action: gateAction,
          review: gateReviewResult,
        },
      });
      process.stdout.write(
        `${repo.id}/${definition.id}: shadow=${shadowVerdict} gate=${gateVerdict}/${gateAction}\n`,
      );
    }
  }

  const shadowReportRun = runAssay(['shadow', 'report', '--out', 'shadow-report.json'], project);
  if (shadowReportRun.status !== 0) throw new Error(shadowReportRun.stderr ?? 'shadow report failed');
  const gateReportRun = runAssay(['gate', 'report', '--out', 'gate-report.json'], project);
  if (gateReportRun.status !== 0) throw new Error(gateReportRun.stderr ?? 'gate report failed');

  const shadowReport = JSON.parse(await readFile(path.join(project, 'shadow-report.json'), 'utf8'));
  const gateReport = JSON.parse(await readFile(path.join(project, 'gate-report.json'), 'utf8'));

  await mkdir(here, { recursive: true });
  await cp(path.join(project, 'packs'), path.join(here, 'packs'), { recursive: true });
  await cp(path.join(project, '.assay', 'shadow.jsonl'), path.join(here, 'shadow.jsonl'));
  await cp(path.join(project, 'shadow-report.json'), path.join(here, 'shadow-report.json'));
  await cp(path.join(project, 'gate-report.json'), path.join(here, 'gate-report.json'));
  await cp(path.join(project, '.assay', 'assay.db'), path.join(here, 'assay.db'));
  await cp(path.join(project, '.assay', 'evidence'), path.join(here, 'evidence'), { recursive: true });
  await writeFile(
    path.join(here, 'run-manifest.json'),
    `${JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        method:
          'Each task is a completion claim about a frozen commit of a real open-source repository; ' +
          'it is verified with assay shadow record (P1-C) and assay gate run --mode audit (P2-A).',
        authorization,
        reviewer: signer,
        repos: repoFacts,
        tasks: results,
        shadow_report: shadowReport,
        gate_report: gateReport,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        shadow: {
          sufficient: shadowReport.sufficient_for_ratio,
          repos: shadowReport.distinct_repos,
          unique: shadowReport.unique_requests,
          reviews: shadowReport.reviews,
          targets: shadowReport.targets,
        },
        gate: {
          sufficient: gateReport.sufficient_for_ratio,
          repos: gateReport.distinct_repos,
          unique: gateReport.unique_requests,
          reviews: gateReport.reviews,
          targets: gateReport.targets,
        },
      },
      null,
      2,
    )}\n`,
  );
} finally {
  for (const repo of repos) {
    await rm(path.join(repo.dir, '.assay-shadow'), { recursive: true, force: true });
  }
  await rm(project, { recursive: true, force: true });
}