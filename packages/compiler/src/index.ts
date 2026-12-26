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

const PROJECT_TEST_DIRS = ['test', 'tests', '__tests__', 'spec', 'src'];

function projectTestFiles(workspace: string): { files: string[]; packageDirs: string[] } {
  const found = new Set<string>();
  const packageDirs = new Set<string>();
  for (const dir of PROJECT_TEST_DIRS) {
    for (const file of listFiles(workspace, dir, TEST_FILE)) found.add(file);
  }
  // Root-level *.test.* / *.spec.* files are common in small projects and must not be skipped.
  for (const entry of readdirSync(workspace, { withFileTypes: true })) {
    if (entry.isFile() && TEST_FILE.test(entry.name)) found.add(entry.name);
  }
  for (const pattern of readWorkspacePatterns(workspace)) {
    for (const packageDir of expandWorkspacePattern(workspace, pattern)) {
      packageDirs.add(packageDir);
      for (const dir of PROJECT_TEST_DIRS) {
        for (const file of listFiles(workspace, `${packageDir}/${dir}`, TEST_FILE)) found.add(file);
      }
    }
  }
  return { files: [...found].sort(), packageDirs: [...packageDirs].sort() };
}

function protectedParams(
  workspace: string,
  paths: string[],
): Record<string, unknown> {
  const baseline = captureProtectedBaseline(workspace, paths);
  return baseline
    ? { operation: 'protected_paths', paths, base: baseline.base, baseline_dirty: baseline.baselineDirty }
    : { operation: 'protected_paths', paths };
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

export function compilePackTemplate(input: CompileInput): CompileResult {
  const workspace = path.resolve(input.workspace);
  const issues: SchemaIssue[] = [];
  const packageJson = path.join(workspace, 'package.json');
  if (!existsSync(packageJson)) {
    issues.push({
      path: '/workspace/package.json',
      message: 'Node 模板要求工作区根目录存在 package.json',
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
  const maintainerTestFiles = hasMaintainerDir ? listFiles(workspace, 'maintainer-tests') : [];
  const maintainerEntryScripts =
    hasMaintainerDir && maintainerTestFiles.length === 0
      ? listFiles(workspace, 'maintainer-tests', ENTRY_SCRIPT)
      : [];
  const maintainerTests = [...maintainerTestFiles, ...maintainerEntryScripts];
  const projectTestsResult = projectTestFiles(workspace);
  const projectTests = projectTestsResult.files;
  const hasMaintainerSuite = maintainerTests.length > 0;
  // Never drop project tests when maintainer tests exist: run maintainer acceptance in
  // check-acceptance and project regression tests in a separate required profile/check.
  const acceptanceFiles = hasMaintainerSuite ? maintainerTests : projectTests;
  const testFiles = [...new Set([...maintainerTests, ...projectTests])].sort();
  const profileName = hasMaintainerSuite ? 'maintainer-acceptance' : 'project-tests';
  const typescriptTests = acceptanceFiles.some((file) => /\.(ts|mts|cts)$/i.test(file));
  const projectTypescriptTests = projectTests.some((file) => /\.(ts|mts|cts)$/i.test(file));

  const makeTestProfile = (files: string[], ts: boolean): TestProfile => ({
    command: 'node',
    args: [
      ...(ts ? ['--import', 'tsx'] : []),
      '--test',
      '--test-reporter=tap',
      `--test-reporter-destination=${REPORT_PATH}`,
      ...files,
    ],
    env: {},
    timeout_seconds: ts ? 240 : 90,
    allow_network: false,
    min_tests: files.length > 0 ? files.length : 1,
    report: { format: 'tap', path: REPORT_PATH, required: true },
  });

  const profile = makeTestProfile(acceptanceFiles, typescriptTests);
  const runBothSuites = hasMaintainerSuite && projectTests.length > 0;
  const profiles: Record<string, TestProfile> = runBothSuites
    ? { [profileName]: profile, 'project-tests': makeTestProfile(projectTests, projectTypescriptTests) }
    : { [profileName]: profile };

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

  const rootTestFiles = projectTests.filter((file) => !file.includes('/'));
  const include = [
    ...firstExisting(workspace, ['src', 'test', 'tests', '__tests__', 'spec', 'maintainer-tests']).map((dir) => `${dir}/**`),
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
      exclude: [REPORT_PATH],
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