import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type Check,
  type Criterion,
  type TestProfile,
  type UnverifiableRequirement,
  type VerificationPack,
} from '@assay/core';
import { captureProtectedBaseline, createDefaultProviders } from '@assay/providers';
import { SchemaValidationError, validatePackDocument, type SchemaIssue } from '@assay/schemas';

export interface CompileInput {
  task_id: string;
  goal: string;
  goal_revision: number;
  workspace: string;
  forbid_lockfile_changes?: boolean;
}

export interface ModelDraft {
  criteria?: Criterion[];
  checks?: Check[];
  unverifiable?: UnverifiableRequirement[];
}

export interface CompileResult {
  pack: VerificationPack | null;
  issues: SchemaIssue[];
  coverage: {
    criteria: string[];
    unverifiable: string[];
    fingerprint_includes: string[];
    maintainer_tests_protected: boolean;
    test_files: string[];
    lockfiles: string[];
    lockfile_policy: 'report_only' | 'protected_invariant';
    model_assisted: boolean;
  };
}

const TEST_FILE = /\.(test|spec)\.(js|mjs|cjs|ts|mts|cts)$/i;
// A maintainer suite may provide an entry script (for example run-cases.mjs)
// instead of *.test.* files. Such scripts are only used when no test-pattern
// file exists, so existing suites keep producing the same Pack.
const ENTRY_SCRIPT = /\.(js|mjs|cjs)$/i;
const REPORT_PATH = '.assay-compiled.tap';

function listFiles(root: string, relative: string, pattern: RegExp = TEST_FILE): string[] {
  const absolute = path.join(root, relative);
  if (!existsSync(absolute)) return [];
  const output: string[] = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      output.push(...listFiles(root, child, pattern));
    } else if (entry.isFile() && pattern.test(entry.name)) {
      output.push(child);
    }
  }
  return output.sort();
}

function firstExisting(root: string, candidates: string[]): string[] {
  return candidates.filter((candidate) => existsSync(path.join(root, candidate)));
}

function expandWorkspacePattern(root: string, pattern: string): string[] {
  const segments = pattern.replace(/\\/g, '/').split('/').filter(Boolean);
  let current = [''];
  for (const segment of segments) {
    const next: string[] = [];
    for (const base of current) {
      const dir = path.join(root, base);
      if (segment === '*') {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) next.push(base ? `${base}/${entry.name}` : entry.name);
        }
      } else {
        const candidate = base ? `${base}/${segment}` : segment;
        if (existsSync(path.join(root, candidate))) next.push(candidate);
      }
    }
    current = next;
  }
  return current;
}

function readWorkspacePatterns(workspace: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(path.join(workspace, 'package.json'), 'utf8')) as {
      workspaces?: unknown;
    };
    const raw = Array.isArray(manifest.workspaces)
      ? manifest.workspaces
      : manifest.workspaces && typeof manifest.workspaces === 'object' && !Array.isArray(manifest.workspaces)
        ? (manifest.workspaces as { packages?: unknown }).packages
        : [];
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

// Directories never searched for project tests (maintainer acceptance is handled separately).
const PROJECT_TEST_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.assay',
  'dist',
  'coverage',
  '.next',
  'tmp',
  '.tmp',
  'maintainer-tests',
  '.turbo',
  '.cache',
]);

function walkTestFiles(root: string, relative = ''): string[] {
  const absolute = relative.length === 0 ? root : path.join(root, relative);
  let entries;
  try {
    entries = readdirSync(absolute, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const child = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!PROJECT_TEST_SKIP_DIRS.has(entry.name)) found.push(...walkTestFiles(root, child));
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
      found.push(child);
    }
  }
  return found;
}

function projectTestFiles(workspace: string): { files: string[]; packageDirs: string[] } {
  // Tests may live in any directory (not only test/src): walk the whole workspace
  // so app/foo.test.ts and nested packages are discovered as well.
  const found = new Set(walkTestFiles(workspace));
  const packageDirs = new Set<string>();
  for (const pattern of readWorkspacePatterns(workspace)) {
    for (const packageDir of expandWorkspacePattern(workspace, pattern)) {
      packageDirs.add(packageDir);
    }
  }
  return { files: [...found].sort(), packageDirs: [...packageDirs].sort() };
}

function protectedParams(
  workspace: string,
  paths: string[],
): Record<string, unknown> {
  const baseline = captureProtectedBaseline(workspace, paths);
  if (!baseline) return { operation: 'protected_paths', paths };
  // base is null in a repository without any commit: verification then relies on the content snapshot.
  const params: Record<string, unknown> = {
    operation: 'protected_paths',
    paths,
    baseline_dirty: baseline.baselineDirty,
  };
  if (baseline.base !== null) params.base = baseline.base;
  if (baseline.hiddenBaseline !== null) params.hidden_baseline = baseline.hiddenBaseline;
  return params;
}

function configFingerprintFiles(workspace: string): string[] {
  const patterns = [
    /^tsconfig(?:\..+)?\.json$/i,
    /^(?:vite|vitest|jest|rollup|webpack)\.config\.[cm]?[jt]s$/i,
  ];
  return readdirSync(workspace, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (patterns.some((re) => re.test(entry.name)) || entry.name === 'pack.yaml'))
    .map((entry) => entry.name)
    .sort();
}

const JSON_REPORT_PATH = '.assay-compiled.json';
// Browser specs need a browser and a dev server; node --test can only report them as failures.
const E2E_IMPORT_PATTERN =
  /(?:from\s+|require\(\s*|import\(\s*)['"](?:@playwright\/test|playwright\/test|cypress|@cypress\/[^'"]*)['"]/;

type RunnerKind = 'jest' | 'vitest' | 'mocha';

interface TestRunner {
  kind: RunnerKind;
  /** Absolute path of the runner's Node entry script inside the workspace. */
  entry: string;
}

const RUNNER_CANDIDATES: Array<{
  kind: RunnerKind;
  dependencies: string[];
  entry: string;
  configs: RegExp[];
}> = [
  {
    kind: 'jest',
    dependencies: ['jest'],
    entry: 'node_modules/jest/bin/jest.js',
    configs: [/^jest\.config\.[cm]?[jt]s$/, /^jest\.config\.json$/],
  },
  {
    kind: 'vitest',
    dependencies: ['vitest'],
    entry: 'node_modules/vitest/vitest.mjs',
    configs: [/^vitest\.config\.[cm]?[jt]s$/, /^vitest\.workspace\.[cm]?[jt]s$/],
  },
  {
    kind: 'mocha',
    dependencies: ['mocha'],
    entry: 'node_modules/mocha/bin/mocha.js',
    configs: [/^\.mocharc\.(?:c?js|ya?ml|json)$/],
  },
];

/**
 * Pick the test runner the project actually uses. node --test cannot execute jest, vitest or
 * mocha suites; running them anyway turns every project into a false FAIL.
 */
function detectTestRunner(
  workspace: string,
): { runner: TestRunner | null; missing: { dependency: string; entry: string } | null } {
  let declared = new Set<string>();
  try {
    const manifest = JSON.parse(readFileSync(path.join(workspace, 'package.json'), 'utf8')) as {
      dependencies?: unknown;
      devDependencies?: unknown;
    };
    for (const section of [manifest.dependencies, manifest.devDependencies]) {
      if (section && typeof section === 'object' && !Array.isArray(section)) {
        for (const name of Object.keys(section)) declared.add(name);
      }
    }
  } catch {
    declared = new Set<string>();
  }
  const rootNames = new Set(readdirSync(workspace, { withFileTypes: true }).map((entry) => entry.name));
  for (const candidate of RUNNER_CANDIDATES) {
    const declaredDependency = candidate.dependencies.find((name) => declared.has(name));
    const hasConfig = candidate.configs.some((pattern) => [...rootNames].some((name) => pattern.test(name)));
    if (!declaredDependency && !hasConfig) continue;
    const entry = path.join(workspace, candidate.entry);
    if (!existsSync(entry)) {
      return { runner: null, missing: { dependency: declaredDependency ?? candidate.dependencies[0] ?? candidate.kind, entry: candidate.entry } };
    }
    return { runner: { kind: candidate.kind, entry }, missing: null };
  }
  return { runner: null, missing: null };
}

function isE2eSpec(workspace: string, file: string): boolean {
  try {
    return E2E_IMPORT_PATTERN.test(readFileSync(path.join(workspace, file), 'utf8'));
  } catch {
    return false;
  }
}

/** tsx executes every TypeScript dialect; Node ≥ 23.6 strips erasable types natively. */
function typescriptLoader(workspace: string, tsFiles: string[]): { loader: string[]; needsTsx: string | null } {
  if (existsSync(path.join(workspace, 'node_modules', 'tsx', 'package.json'))) return { loader: ['--import', 'tsx'], needsTsx: null };
  if (process.features.typescript === false) return { loader: [], needsTsx: `Node ${process.versions.node} 不能原生运行 TypeScript` };
  // TypeScript's ESM convention imports "./x.js" for x.ts; Node strips types but does not
  // rewrite that specifier, so such a suite only runs under tsx.
  for (const file of tsFiles) {
    let source: string;
    try {
      source = readFileSync(path.join(workspace, file), 'utf8');
    } catch {
      continue;
    }
    for (const match of source.matchAll(/(?:from\s+|import\(\s*|require\(\s*)['"](\.{1,2}\/[^'"]+?)\.js['"]/g)) {
      const target = path.resolve(workspace, path.dirname(file), match[1] ?? '');
      if (!existsSync(`${target}.js`) && existsSync(`${target}.ts`)) {
        return { loader: [], needsTsx: `${file} 通过 ${match[1] ?? ''}.js 引用 ${match[1] ?? ''}.ts` };
      }
    }
  }
  return { loader: [], needsTsx: null };
}

export function compilePackTemplate(input: CompileInput): CompileResult {
  const workspace = path.resolve(input.workspace);
  const issues: SchemaIssue[] = [];
  const packageJson = path.join(workspace, 'package.json');
  if (!existsSync(packageJson)) {
    issues.push({
      path: '/workspace/package.json',
      message:
        '工作区根目录缺少 package.json：模板编译目前只支持 Node.js 测试项目。非 Node 项目请手写 pack.yaml（规范见 Assay 仓库 doc/P7_Pack规范_v1.0.md 或运行 assay manual）后运行 assay onboard --pack pack.yaml',
      keyword: 'compilerTemplate',
    });
    return {
      pack: null,
      issues,
      coverage: {
        criteria: [],
        unverifiable: [],
        fingerprint_includes: [],
        maintainer_tests_protected: false,
        test_files: [],
        lockfiles: [],
        lockfile_policy: 'report_only',
        model_assisted: false,
      },
    };
  }

  const hasMaintainerDir = existsSync(path.join(workspace, 'maintainer-tests'));
  const detected = detectTestRunner(workspace);
  if (detected.missing) {
    // Without its runner every suite would be fed to node --test and fail for the wrong reason.
    issues.push({
      path: '/workspace/package.json',
      message: `项目使用 ${detected.missing.dependency} 作为测试运行器，但 ${detected.missing.entry} 不存在：请先安装依赖（npm install）再编译`,
      keyword: 'compilerTemplate',
    });
    return {
      pack: null,
      issues,
      coverage: {
        criteria: [],
        unverifiable: [],
        fingerprint_includes: [],
        maintainer_tests_protected: hasMaintainerDir,
        test_files: [],
        lockfiles: [],
        lockfile_policy: 'report_only',
        model_assisted: false,
      },
    };
  }
  const runner = detected.runner;

  // Browser specs cannot run under node --test: report them as unverifiable instead of failing.
  const isRunnable = (file: string): boolean => runner !== null || !isE2eSpec(workspace, file);
  const maintainerTestFiles = hasMaintainerDir ? listFiles(workspace, 'maintainer-tests').filter(isRunnable) : [];
  const maintainerEntryScripts =
    hasMaintainerDir && maintainerTestFiles.length === 0
      ? listFiles(workspace, 'maintainer-tests', ENTRY_SCRIPT).filter(isRunnable)
      : [];
  const maintainerTests = [...maintainerTestFiles, ...maintainerEntryScripts];
  const projectTestsResult = projectTestFiles(workspace);
  const projectTests = projectTestsResult.files.filter(isRunnable);
  const excludedE2eSpecs = [...projectTestsResult.files, ...(hasMaintainerDir ? listFiles(workspace, 'maintainer-tests') : [])]
    .filter((file) => !isRunnable(file))
    .sort();
  const hasMaintainerSuite = maintainerTests.length > 0;
  // Never drop project tests when maintainer tests exist: run maintainer acceptance in
  // check-acceptance and project regression tests in a separate required profile/check.
  const acceptanceFiles = hasMaintainerSuite ? maintainerTests : projectTests;
  const testFiles = [...new Set([...maintainerTests, ...projectTests])].sort();
  const profileName = hasMaintainerSuite ? 'maintainer-acceptance' : 'project-tests';
  const typescriptTests = acceptanceFiles.some((file) => /\.(ts|mts|cts)$/i.test(file));
  const projectTypescriptTests = projectTests.some((file) => /\.(ts|mts|cts)$/i.test(file));

  // tsx runs every TypeScript dialect; Node ≥ 23.6 strips erasable types without it.
  const tsLoader =
    typescriptTests || projectTypescriptTests
      ? typescriptLoader(workspace, testFiles.filter((file) => /\.(ts|mts|cts)$/i.test(file)))
      : { loader: [], needsTsx: null };
  const loader = tsLoader.loader;
  if (tsLoader.needsTsx) {
    issues.push({
      path: '/workspace/package.json',
      message: `TypeScript 测试需要 tsx（${tsLoader.needsTsx}）：请安装 tsx（npm i -D tsx）后再编译`,
      keyword: 'compilerTemplate',
    });
    return {
      pack: null,
      issues,
      coverage: {
        criteria: [],
        unverifiable: [],
        fingerprint_includes: [],
        maintainer_tests_protected: hasMaintainerDir,
        test_files: testFiles,
        lockfiles: [],
        lockfile_policy: 'report_only',
        model_assisted: false,
      },
    };
  }

  const runnerEnvironment: Record<string, string> = runner?.kind === 'vitest' ? { CI: '1' } : {};
  const dynamicRunnerProfile = (
    activeRunner: TestRunner,
    ts: boolean,
    e2eSpecs: string[],
    baselineFiles: string[],
  ): TestProfile => {
    const timeout = ts ? 240 : 90;
    const minTests = baselineFiles.length > 0 ? baselineFiles.length : 1;
    const escapeFile = (file: string): string => file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('/', '[\\\\/]');
    const alwaysExcludedDirs = ['node_modules', '.assay', 'maintainer-tests', 'dist', 'coverage', '.next', 'tmp', '.tmp'];
    if (activeRunner.kind === 'jest') {
      // Jest discovers tests itself; ignore only excluded dirs and known browser specs so
      // tests added after freezing still execute.
      const ignorePattern = [
        `[\\\\/](?:${alwaysExcludedDirs.map((dir) => dir.replace('.', '\\.')).join('|')})[\\\\/]`,
        ...e2eSpecs.map((file) => `[\\\\/]${escapeFile(file)}$`),
      ].join('|');
      return {
        command: 'node',
        args: [
          activeRunner.entry,
          '--ci',
          '--json',
          `--outputFile=${JSON_REPORT_PATH}`,
          '--testPathIgnorePatterns',
          ignorePattern,
        ],
        env: {},
        timeout_seconds: timeout,
        allow_network: false,
        min_tests: minTests,
        report: { format: 'json', path: JSON_REPORT_PATH, required: true },
      };
    }
    if (activeRunner.kind === 'vitest') {
      const excludes = [
        ...alwaysExcludedDirs.map((dir) => `${dir}/**`),
        ...e2eSpecs,
      ];
      return {
        command: 'node',
        args: [
          activeRunner.entry,
          'run',
          '--reporter=json',
          `--outputFile=${JSON_REPORT_PATH}`,
          ...excludes.map((pattern) => `--exclude=${pattern}`),
        ],
        env: runnerEnvironment,
        timeout_seconds: timeout,
        allow_network: false,
        min_tests: minTests,
        report: { format: 'json', path: JSON_REPORT_PATH, required: true },
      };
    }
    const ignores = [...alwaysExcludedDirs.map((dir) => `${dir}/**`), ...e2eSpecs];
    return {
      command: 'node',
      args: [
        activeRunner.entry,
        '--exit',
        '--reporter',
        'json',
        '--reporter-option',
        `output=${JSON_REPORT_PATH}`,
        ...ignores.flatMap((pattern) => ['--ignore', pattern]),
        '**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}',
      ],
      env: {},
      timeout_seconds: timeout,
      allow_network: false,
      min_tests: minTests,
      report: { format: 'json', path: JSON_REPORT_PATH, required: true },
    };
  };
  const projectTestArgs = (files: string[]): string[] => {
    const e2eDirs = new Set(excludedE2eSpecs.map((file) => path.posix.dirname(file)));
    return [...new Set(files.map((file) => {
      const dir = path.posix.dirname(file);
      // Do not reintroduce known browser specs into a node-only run. Other directories
      // use Node's supported glob syntax so files added after freezing still execute.
      return e2eDirs.has(dir)
        ? file
        : dir === '.'
          ? '*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'
          : `${dir}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}`;
    }))].sort();
  };
  const makeTestProfile = (files: string[], ts: boolean, dynamic = false): TestProfile =>
    runner && dynamic
      ? dynamicRunnerProfile(runner, ts, excludedE2eSpecs, files)
      : runner
      ? {
          command: 'node',
          args: [
            runner.entry,
            // A verification run must not change the workspace: jest --ci and vitest under CI=1
            // refuse to write new snapshots (a missing snapshot fails the test instead).
            ...(runner.kind === 'jest' ? ['--ci', '--json', `--outputFile=${JSON_REPORT_PATH}`, ...files] : []),
            ...(runner.kind === 'vitest' ? ['run', '--reporter=json', `--outputFile=${JSON_REPORT_PATH}`, ...files] : []),
            ...(runner.kind === 'mocha' ? ['--exit', '--reporter', 'json', '--reporter-option', `output=${JSON_REPORT_PATH}`, ...files] : []),
          ],
          env: runnerEnvironment,
          timeout_seconds: ts ? 240 : 90,
          allow_network: false,
          min_tests: files.length > 0 ? files.length : 1,
          report: { format: 'json', path: JSON_REPORT_PATH, required: true },
        }
      : {
          command: 'node',
          args: [
            ...(ts ? loader : []),
            '--test',
            '--test-reporter=tap',
            `--test-reporter-destination=${REPORT_PATH}`,
            ...(dynamic ? projectTestArgs(files) : files),
          ],
          env: {},
          timeout_seconds: ts ? 240 : 90,
          allow_network: false,
          min_tests: files.length > 0 ? files.length : 1,
          report: { format: 'tap', path: REPORT_PATH, required: true },
        };

  // Rediscover runnable project tests at run time. A frozen file list otherwise lets
  // an Agent add a failing test after task start without ever executing it. Maintainer
  // acceptance files stay frozen and protected, but the regression suite must not.
  const dynamicProjectTests = projectTestFiles(workspace).files.filter(isRunnable);
  const runBothSuites = hasMaintainerSuite && dynamicProjectTests.length > 0;
  const profiles: Record<string, TestProfile> = hasMaintainerSuite
    ? { [profileName]: makeTestProfile(maintainerTests, typescriptTests), 'project-tests': makeTestProfile(dynamicProjectTests, projectTypescriptTests, true) }
    : { [profileName]: makeTestProfile(dynamicProjectTests, projectTypescriptTests, true) };

  const criteria: Criterion[] = [
    {
      id: 'c-acceptance',
      description: input.goal,
      required: true,
      check_ids: ['check-acceptance'],
    },
  ];
  const checks: Check[] = [
    {
      id: 'check-acceptance',
      criterion_id: 'c-acceptance',
      provider: 'test',
      params: { profile: profileName, expected_exit_code: 0 },
      expected_result: 'PASS',
      timeout_seconds: typescriptTests ? 300 : 120,
      side_effect: 'TEST_SIDE_EFFECTS',
      required: true,
    },
  ];
  if (runBothSuites) {
    criteria.push({
      id: 'c-project-regression',
      description: '项目自身测试通过（回归保护，不被维护者验收套件替代）',
      required: true,
      check_ids: ['check-project-tests'],
    });
    checks.push({
      id: 'check-project-tests',
      criterion_id: 'c-project-regression',
      provider: 'test',
      params: { profile: 'project-tests', expected_exit_code: 0 },
      expected_result: 'PASS',
      timeout_seconds: projectTypescriptTests ? 300 : 120,
      side_effect: 'TEST_SIDE_EFFECTS',
      required: true,
    });
  }
  const invariants: Criterion[] = [];
  const lockfiles = firstExisting(workspace, [
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'poetry.lock',
    'go.sum',
  ]);
  if (hasMaintainerDir) {
    invariants.push({
      id: 'i-protected-maintainer-tests',
      description: 'maintainer-tests 自任务基线以来不得被新增、修改或删除（起点已有的未提交改动保持原样则不算违规）',
      required: true,
      check_ids: ['check-protected-maintainer-tests'],
    });
    checks.push({
      id: 'check-protected-maintainer-tests',
      criterion_id: 'i-protected-maintainer-tests',
      provider: 'git',
      params: protectedParams(workspace, ['./maintainer-tests/**']),
      expected_result: 'PASS',
      timeout_seconds: 30,
      side_effect: 'NONE',
      required: true,
    });
  }
  if (input.forbid_lockfile_changes && lockfiles.length > 0) {
    invariants.push({
      id: 'i-protected-lockfiles',
      description: '依赖锁文件自任务基线以来不得被新增、修改或删除',
      required: true,
      check_ids: ['check-protected-lockfiles'],
    });
    checks.push({
      id: 'check-protected-lockfiles',
      criterion_id: 'i-protected-lockfiles',
      provider: 'git',
      params: protectedParams(
        workspace,
        lockfiles.map((file) => `./${file}`),
      ),
      expected_result: 'PASS',
      timeout_seconds: 30,
      side_effect: 'NONE',
      required: true,
    });
  }

  const rootTestFiles = dynamicProjectTests.filter((file) => !file.includes('/'));
  // Tests discovered outside the standard directories (for example app/*.test.ts)
  // must still be part of the workspace fingerprint scope.
  const discoveredTestDirs = [
    ...new Set(
      dynamicProjectTests
        .map((file) => path.posix.dirname(file))
        .filter((dir) => dir !== '.')
        .map((dir) => dir.split('/')[0] as string),
    ),
  ].map((dir) => `${dir}/**`);
  const include = [
    ...firstExisting(workspace, ['src', 'test', 'tests', '__tests__', 'spec', 'maintainer-tests']).map((dir) => `${dir}/**`),
    ...discoveredTestDirs,
    ...rootTestFiles,
    ...projectTestsResult.packageDirs.map((dir) => `${dir}/**`),
    'package.json',
    ...lockfiles,
    ...configFingerprintFiles(workspace),
  ];
  const lockfilePolicy = input.forbid_lockfile_changes && lockfiles.length > 0
    ? 'protected_invariant'
    : 'report_only';
  const unverifiable: UnverifiableRequirement[] = [
    {
      id: 'u-goal-semantics',
      description: '目标语义是否符合产品预期',
      reason: '模板只能验证可执行用例，语义需要人工评审',
    },
  ];
  if (!hasMaintainerDir) {
    unverifiable.push({
      id: 'u-maintainer-tests',
      description: '缺少维护者独立验收测试',
      reason: '模板未发现 maintainer-tests/，测试充分性需要人工确认',
    });
  }
  if (testFiles.length === 0) {
    unverifiable.push({
      id: 'u-test-discovery',
      description: '测试数量与覆盖无法由模板确定',
      reason: 'node --test 将自动发现测试，min_tests 只能保守设为 1',
    });
  }
  if (excludedE2eSpecs.length > 0) {
    unverifiable.push({
      id: 'u-e2e-specs',
      description: '浏览器端到端测试未纳入执行',
      reason: `以下 spec 依赖 Playwright/Cypress，需要浏览器与开发服务器，模板未执行：${excludedE2eSpecs.slice(0, 10).join('、')}${excludedE2eSpecs.length > 10 ? '…' : ''}`,
    });
  }

  const pack: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: `${input.task_id}-pack`,
    revision: 1,
    task_id: input.task_id,
    task_goal: input.goal,
    contract_id: `${input.task_id}-contract`,
    goal_revision: input.goal_revision,
    scope: {
      include: [...new Set(include)],
      exclude: ['node_modules/**'],
    },
    fingerprint: {
      include: [...new Set(include)],
      exclude: [REPORT_PATH, JSON_REPORT_PATH],
    },
    unverifiable,
    criteria,
    invariants,
    checks,
    providers: { test: { profiles } },
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };

  try {
    validatePackDocument(pack);
  } catch (error) {
    if (error instanceof SchemaValidationError) {
      return {
        pack: null,
        issues: error.issues,
        coverage: {
          criteria: pack.criteria.map((item) => item.id),
          unverifiable: pack.unverifiable?.map((item) => item.id) ?? [],
          fingerprint_includes: pack.fingerprint?.include ?? [],
          maintainer_tests_protected: hasMaintainerDir,
          test_files: testFiles,
          lockfiles,
          lockfile_policy: lockfilePolicy,
          model_assisted: false,
        },
      };
    }
    throw error;
  }

  return {
    pack,
    issues: [],
    coverage: {
      criteria: pack.criteria.map((item) => item.id),
      unverifiable: pack.unverifiable?.map((item) => item.id) ?? [],
      fingerprint_includes: pack.fingerprint?.include ?? [],
      maintainer_tests_protected: hasMaintainerDir,
      test_files: testFiles,
      lockfiles,
      lockfile_policy: lockfilePolicy,
      model_assisted: false,
    },
  };
}

// Model output is untrusted: it may only extend the deterministic template, and
// it must pass schema, semantic and Provider parameter validation before use.
export async function compilePackWithDraft(
  input: CompileInput,
  draft: ModelDraft,
): Promise<CompileResult> {
  const base = compilePackTemplate(input);
  if (!base.pack) return base;

  const pack = structuredClone(base.pack);
  pack.criteria.push(...(draft.criteria ?? []));
  pack.checks.push(...(draft.checks ?? []));
  pack.unverifiable = [...(pack.unverifiable ?? []), ...(draft.unverifiable ?? [])];

  const issues: SchemaIssue[] = [];
  try {
    validatePackDocument(pack);
  } catch (error) {
    if (error instanceof SchemaValidationError) issues.push(...error.issues);
    else throw error;
  }

  if (issues.length === 0) {
    const providers = createDefaultProviders();
    for (const [index, check] of pack.checks.entries()) {
      const provider = providers.get(check.provider);
      if (!provider) {
        issues.push({
          path: `/checks/${index}/provider`,
          message: `unknown provider: ${check.provider}`,
          keyword: 'providerValidation',
        });
        continue;
      }
      try {
        await provider.validate(check, {
          workspace: input.workspace,
          allowed_roots: [input.workspace],
          pack,
        });
      } catch (error) {
        issues.push({
          path: `/checks/${index}/params`,
          message: (error as Error).message,
          keyword: 'providerValidation',
        });
      }
    }
  }

  if (issues.length > 0) {
    return {
      ...base,
      pack: null,
      issues,
      coverage: { ...base.coverage, model_assisted: true },
    };
  }

  return {
    pack,
    issues: [],
    coverage: {
      ...base.coverage,
      criteria: pack.criteria.map((item) => item.id),
      unverifiable: pack.unverifiable?.map((item) => item.id) ?? [],
      model_assisted: true,
    },
  };
}