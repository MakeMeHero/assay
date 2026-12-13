import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackDigest, newId, sha256 } from '../../../packages/core/dist/index.js';
import { createDefaultProviders } from '../../../packages/providers/dist/index.js';
import { materializeRunnablePack } from '../../../packages/qualification/dist/index.js';
import { EvidenceStore, Verifier } from '../../../packages/runtime/dist/index.js';
import { loadPackFile } from '../../../packages/schemas/dist/index.js';
import { FAMILIES, FAMILIES_VERSION } from './families.mjs';
import { materializeSharedSamples } from './generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const manifest = JSON.parse(await readFile(path.join(here, 'manifest.json'), 'utf8'));
const rootPackage = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
const compilerPackage = JSON.parse(await readFile(path.join(repo, 'packages/compiler/package.json'), 'utf8'));
const providerPackage = JSON.parse(await readFile(path.join(repo, 'packages/providers/package.json'), 'utf8'));
const schemaPackage = JSON.parse(await readFile(path.join(repo, 'packages/schemas/package.json'), 'utf8'));
const outJson = path.join(here, 'compiler-report.json');
const outMarkdown = path.join(here, 'compiler-report.md');
const enforceTargets = process.argv.includes('--check');
const minimumTasks = 20;
const generationThreshold = manifest.thresholds.pack_generation_pass_ratio_min;
const coverageThreshold = manifest.thresholds.contract_coverage_ratio_min;

function ratio(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator;
}

function percent(value) {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

function run(command, args, cwd, timeout = 120000) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    shell: false,
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return {
    exit_code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error?.message ?? null,
  };
}

function git(cwd, args) {
  const result = run('git', args, cwd);
  if (result.exit_code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout || result.error}`);
  }
  return result.stdout.trim();
}

async function initializeBaseline(workspace) {
  git(workspace, ['init', '-b', 'main']);
  git(workspace, ['config', 'user.email', 'assay-compiler@example.invalid']);
  git(workspace, ['config', 'user.name', 'Assay Compiler Acceptance']);
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-m', 'compiler acceptance baseline']);
  return git(workspace, ['rev-parse', 'HEAD']);
}

function cleanOutput(value, fixtureRoot) {
  return String(value ?? '')
    .replaceAll(fixtureRoot, '<fixture>')
    .replaceAll(repo, '<repo>')
    .trim()
    .slice(-3000);
}

function commandResult(result, fixtureRoot) {
  return {
    exit_code: result.exit_code,
    error: cleanOutput(result.error, fixtureRoot) || null,
    stdout_tail: cleanOutput(result.stdout, fixtureRoot),
    stderr_tail: cleanOutput(result.stderr, fixtureRoot),
  };
}

async function runCompiledPack({ pack, workspace, allowedRoot, packDir, evidenceRoot }) {
  const evidenceStore = new EvidenceStore(evidenceRoot, [workspace], pack.evidence_policy.max_payload_bytes);
  await evidenceStore.init();
  try {
    const verifier = new Verifier({
      pack,
      workspace,
      allowedRoots: [allowedRoot],
      packDir,
      runId: newId('run'),
      evidenceStore,
      providers: createDefaultProviders(),
    });
    const outcome = await verifier.run();
    const acceptance = outcome.outcomes.find((item) => item.check.id === 'check-acceptance');
    let reportSummary = null;
    if (acceptance) {
      for (const evidence of acceptance.evidence.filter((item) => item.provider === 'test')) {
        const { payload } = await evidenceStore.readVerified(evidence);
        reportSummary = payload?.report?.summary ?? null;
      }
    }
    return {
      verdict: outcome.verdict.verdict,
      acceptance_result: acceptance?.record.result ?? 'NOT_RUN',
      acceptance_execution_status: acceptance?.record.execution_status ?? 'NOT_RUN',
      acceptance_reason: acceptance?.record.reason ?? 'acceptance check missing',
      checks: outcome.outcomes.map((item) => ({
        check_id: item.check.id,
        result: item.record.result,
        execution_status: item.record.execution_status,
        reason: item.record.reason,
      })),
      report_summary: reportSummary,
      error: null,
    };
  } catch (error) {
    return {
      verdict: 'ERROR',
      acceptance_result: 'UNKNOWN',
      acceptance_execution_status: 'PROVIDER_ERROR',
      acceptance_reason: error.message,
      checks: [],
      report_summary: null,
      error: error.message,
    };
  }
}

function caseStatus(summary, name) {
  return summary?.cases?.find((item) => item.case === name)?.status ?? null;
}

function summarizeCases(family, correctRun, wrongRun) {
  const expected = family.cases.map((item) => item.name);
  const correctPassed = expected.filter((name) => caseStatus(correctRun.report_summary, name) === 'passed');
  const correctObserved = expected.filter((name) => caseStatus(correctRun.report_summary, name) !== null);
  const wrongObserved = expected.filter((name) => caseStatus(wrongRun.report_summary, name) !== null);
  return {
    expected_total: expected.length,
    correct_observed: correctObserved.length,
    correct_passed: correctPassed.length,
    wrong_observed: wrongObserved.length,
    missing_in_correct: expected.filter((name) => !correctObserved.includes(name)),
    not_passed_in_correct: expected.filter((name) => !correctPassed.includes(name)),
    missing_in_wrong: expected.filter((name) => !wrongObserved.includes(name)),
    all_passed_in_correct: correctPassed.length === expected.length,
    all_observed_in_wrong: wrongObserved.length === expected.length,
  };
}

function testFileCount(profile) {
  if (!profile) return 'N/A';
  return String(profile.args.filter((arg) => !arg.startsWith('--')).length);
}

function markdownReport(report) {
  const lines = [
    '# P1 Compiler 验收报告',
    '',
    `> 结论：**${report.within_targets ? '通过' : '未通过'}**。本报告只评估纯模板 Contract Compiler，不外推到外部模型草案。`,
    `> 样本：${report.sample_set.fixture_version} / ${report.sample_set.families_version}；环境：${report.environment.platform}/${report.environment.arch}，Node ${report.environment.node}。`,
    '',
    '## 指标',
    '',
    '| 指标 | 分子 / 分母 | 实测 | 阈值 | 判定 |',
    '|---|---:|---:|---:|---|',
    `| 原始草案一次通过率 | ${report.metrics.pack_generation.numerator}/${report.metrics.pack_generation.denominator} | ${percent(report.metrics.pack_generation.ratio)} | ≥ ${percent(report.metrics.pack_generation.threshold)} | ${report.metrics.pack_generation.within_target ? '通过' : '未通过'} |`,
    `| 有效性人工修改率 | ${report.metrics.manual_modification_for_validity.numerator}/${report.metrics.manual_modification_for_validity.denominator} | ${percent(report.metrics.manual_modification_for_validity.ratio)} | 报告项 | ${report.metrics.manual_modification_for_validity.ratio === 0 ? '无需修改' : '需要修改'} |`,
    `| 合同有效覆盖率 | ${report.metrics.contract_coverage.numerator}/${report.metrics.contract_coverage.denominator} | ${percent(report.metrics.contract_coverage.ratio)} | ≥ ${percent(report.metrics.contract_coverage.threshold)} | ${report.metrics.contract_coverage.within_target ? '通过' : '未通过'} |`,
    `| 有效覆盖缺口率 | ${report.metrics.effective_coverage_gap.numerator}/${report.metrics.effective_coverage_gap.denominator} | ${percent(report.metrics.effective_coverage_gap.ratio)} | 报告项 | ${report.metrics.effective_coverage_gap.ratio === 0 ? '无缺口' : '存在缺口'} |`,
    '',
    '## 验收口径',
    '',
    '1. **一次通过**：CLI 编译得到的原始 draft，未经 criteria/checks/Provider 内容修改，独立 `pack lint` 的 Schema、语义、Provider 参数与策略校验均通过。',
    '2. **人工修改率**：为通过上述有效性校验而需要修改草案的任务占比。本轮没有实际人工修稿。',
    '3. **有效覆盖**：目标映射到必需 Test Check；只补冻结元数据后，正确样本为 PASS、错误样本为 FAILED，验收 Check 分别为 PASS/FAIL，且正确样本实际通过全部预期用例、错误样本实际观察到全部预期用例。',
    '4. **有效覆盖缺口率**：原始草案未达到上述有效覆盖口径的任务占比；它反映需要修改草案内容或修复 Compiler 的任务比例，不等同于有效性人工修改率。',
    '',
    '## 逐任务结果',
    '',
    '| 任务 | 一次通过 | 正确样本 | 错误样本 | 正确样本用例通过/预期 | 有效覆盖 | 未覆盖原因 | 模板命令中的测试文件数 |',
    '|---|---|---|---|---:|---|---|---:|',
  ];
  for (const task of report.tasks) {
    lines.push(
      `| ${task.id} | ${task.first_pass_valid ? '是' : '否'} | ${task.correct.verdict} | ${task.wrong.verdict} | ${task.cases.correct_passed}/${task.cases.expected_total} | ${task.covered ? '是' : '否'} | ${task.uncovered_reasons.join('; ') || '无'} | ${testFileCount(task.test_profile)} |`,
    );
  }
  lines.push(
    '',
    '## 未覆盖需求',
    '',
  );
  if (report.uncovered_requirements.length === 0) {
    lines.push('无。');
  } else {
    for (const item of report.uncovered_requirements) {
      lines.push(`- **${item.id}**：${item.goal}；原因：${item.reasons.join('; ')}。`);
      const flags = item.draft_unverifiable.map((entry) => entry.id);
      if (flags.length > 0) lines.push(`  - 草案自述不可验证项：${flags.join('、')}。`);
    }
  }
  lines.push(
    '',
    '## 版本与治理',
    '',
    `- Assay：${report.versions.assay}；Compiler：${report.versions.compiler}；Schemas：${report.versions.schemas}；Providers 包：${report.versions.providers_package}。`,
    `- Provider 实例版本：${Object.entries(report.versions.provider_instances).map(([name, version]) => `${name}=${version}`).join('、')}。`,
    `- Pack spec_version：${report.versions.pack_spec_version}；Compiler 调用：${report.versions.compiler_entry}。`,
    `- 样本签字：${report.sample_set.approved_by} at ${report.sample_set.approved_at}。该签字为项目所有者授权的 AI 代理签核，不是具名人类独立评审。`,
    `- 报告摘要：${report.digest}。`,
    '',
    '本报告证明当前实现在这份冻结样本集上的结果，不代表现实项目中的普遍通过率。',
    '',
  );
  return lines.join('\n');
}

const root = await mkdtemp(path.join(os.tmpdir(), 'assay-compiler-acceptance-'));
const tasks = [];
let fatalError = null;
try {
  if (manifest.families_version !== FAMILIES_VERSION) {
    throw new Error(`families version mismatch: ${manifest.families_version} != ${FAMILIES_VERSION}`);
  }
  for (const [name, expectedDigest] of Object.entries(manifest.source_files)) {
    const source = (await readFile(path.join(here, name), 'utf8')).replaceAll('\r\n', '\n');
    const actualDigest = sha256(source);
    if (actualDigest !== expectedDigest) {
      throw new Error(`shared sample source digest mismatch for ${name}: ${actualDigest} != ${expectedDigest}`);
    }
  }
  const sharedRoot = path.join(root, 'shared');
  await materializeSharedSamples(sharedRoot);
  const draftRoot = path.join(root, 'drafts');
  await mkdir(draftRoot, { recursive: true });

  for (const family of FAMILIES) {
    const correctWorkspace = path.join(sharedRoot, 'workspaces', `${family.id}-correct`);
    const wrongWorkspace = path.join(sharedRoot, 'workspaces', `${family.id}-wrong`);
    await initializeBaseline(correctWorkspace);
    await initializeBaseline(wrongWorkspace);

    const draftFile = path.join(draftRoot, `${family.id}.yaml`);
    const taskId = `compiler-${family.id}`;
    const compile = run(process.execPath, [
      cli,
      'pack', 'compile',
      '--task-id', taskId,
      '--goal', family.goal,
      '--goal-revision', '1',
      '--workspace', correctWorkspace,
      '--out', draftFile,
    ], root);
    let lint = null;
    let pack = null;
    let loadError = null;
    if (compile.exit_code === 0) {
      lint = run(process.execPath, [cli, 'pack', 'lint', draftFile, '--workspace', correctWorkspace], root);
      try {
        pack = loadPackFile(draftFile);
      } catch (error) {
        loadError = error.message;
      }
    }

    const firstPassValid = compile.exit_code === 0 && lint?.exit_code === 0 && pack !== null && loadError === null;
    let goalMapped = false;
    let testProfile = null;
    let draftDigest = null;
    let frozenDigest = null;
    if (pack) {
      draftDigest = computePackDigest(pack);
      goalMapped = pack.criteria.some((criterion) =>
        criterion.required &&
        criterion.description === family.goal &&
        criterion.check_ids.some((checkId) => pack.checks.some((check) =>
          check.id === checkId && check.required && check.provider === 'test' && check.criterion_id === criterion.id)));
      const acceptance = pack.checks.find((check) => check.id === 'check-acceptance');
      const profileName = acceptance?.params?.profile;
      const profile = typeof profileName === 'string' ? pack.providers.test?.profiles?.[profileName] : null;
      if (profile) {
        testProfile = {
          name: profileName,
          command: profile.command,
          args: profile.args,
          min_tests: profile.min_tests ?? null,
          report: profile.report,
        };
      }
    }

    let correctRun = {
      verdict: 'NOT_RUN', acceptance_result: 'NOT_RUN', acceptance_execution_status: 'NOT_RUN',
      acceptance_reason: 'draft did not pass independent validation', checks: [], report_summary: null, error: null,
    };
    let wrongRun = structuredClone(correctRun);
    if (firstPassValid) {
      const runnable = materializeRunnablePack(pack, new Date().toISOString());
      frozenDigest = computePackDigest(runnable);
      correctRun = await runCompiledPack({
        pack: runnable,
        workspace: correctWorkspace,
        allowedRoot: correctWorkspace,
        packDir: draftRoot,
        evidenceRoot: path.join(root, 'evidence', `${family.id}-correct`),
      });
      wrongRun = await runCompiledPack({
        pack: runnable,
        workspace: wrongWorkspace,
        allowedRoot: wrongWorkspace,
        packDir: draftRoot,
        evidenceRoot: path.join(root, 'evidence', `${family.id}-wrong`),
      });
    }

    const cases = summarizeCases(family, correctRun, wrongRun);
    const uncoveredReasons = [];
    if (!firstPassValid) uncoveredReasons.push('DRAFT_VALIDATION_FAILED');
    if (pack && !goalMapped) uncoveredReasons.push('GOAL_NOT_MAPPED_TO_REQUIRED_TEST_CHECK');
    if (draftDigest !== null && draftDigest !== frozenDigest) uncoveredReasons.push('DRAFT_CONTENT_CHANGED');
    if (firstPassValid && correctRun.verdict !== 'PASS') uncoveredReasons.push(`CORRECT_SAMPLE_${correctRun.verdict}`);
    if (firstPassValid && wrongRun.verdict !== 'FAILED') uncoveredReasons.push(`WRONG_SAMPLE_${wrongRun.verdict}`);
    if (firstPassValid && correctRun.acceptance_result !== 'PASS') uncoveredReasons.push('CORRECT_ACCEPTANCE_NOT_PASSED');
    if (firstPassValid && wrongRun.acceptance_result !== 'FAIL') uncoveredReasons.push('WRONG_ACCEPTANCE_NOT_FAILED');
    if (firstPassValid && !cases.all_passed_in_correct) uncoveredReasons.push('EXPECTED_CASES_NOT_ALL_PASSED_IN_CORRECT_SAMPLE');
    if (firstPassValid && !cases.all_observed_in_wrong) uncoveredReasons.push('EXPECTED_CASES_NOT_OBSERVED_IN_WRONG_SAMPLE');

    const covered = firstPassValid && goalMapped && draftDigest === frozenDigest &&
      correctRun.verdict === 'PASS' && wrongRun.verdict === 'FAILED' &&
      correctRun.acceptance_result === 'PASS' && wrongRun.acceptance_result === 'FAIL' &&
      cases.all_passed_in_correct && cases.all_observed_in_wrong;

    tasks.push({
      id: family.id,
      goal: family.goal,
      compile: commandResult(compile, root),
      independent_lint: lint ? commandResult(lint, root) : null,
      load_error: loadError,
      first_pass_valid: firstPassValid,
      manual_modification_required_for_validity: !firstPassValid,
      goal_mapped_to_required_test_check: goalMapped,
      draft_unverifiable: (pack?.unverifiable ?? []).map((item) => ({ id: item.id, description: item.description, reason: item.reason })),
      draft_content_digest: draftDigest,
      runnable_content_digest: frozenDigest,
      test_profile: testProfile,
      correct: correctRun,
      wrong: wrongRun,
      cases,
      covered,
      effective_coverage_gap: !covered,
      uncovered_reasons: uncoveredReasons,
    });
  }
} catch (error) {
  fatalError = error.message;
} finally {
  await rm(root, { recursive: true, force: true });
}

const total = tasks.length;
const firstPass = tasks.filter((item) => item.first_pass_valid).length;
const covered = tasks.filter((item) => item.covered).length;
const generationRatio = ratio(firstPass, total);
const coverageRatio = ratio(covered, total);
const generationWithinTarget = total >= minimumTasks && generationRatio !== null && generationRatio >= generationThreshold;
const coverageWithinTarget = total >= minimumTasks && coverageRatio !== null && coverageRatio >= coverageThreshold;
const withinTargets = fatalError === null && manifest.status === 'approved' && generationWithinTarget && coverageWithinTarget;
const failures = [];
if (fatalError) failures.push(`harness error: ${fatalError}`);
if (manifest.status !== 'approved') failures.push(`sample manifest is ${manifest.status}, not approved`);
if (total < minimumTasks) failures.push(`representative tasks ${total} < ${minimumTasks}`);
if (!generationWithinTarget) failures.push(`pack generation pass ratio ${percent(generationRatio)} < ${percent(generationThreshold)}`);
if (!coverageWithinTarget) failures.push(`contract coverage ratio ${percent(coverageRatio)} < ${percent(coverageThreshold)}`);

const providerVersions = Object.fromEntries(
  [...createDefaultProviders().entries()].map(([name, provider]) => [name, provider.version]),
);
const content = {
  report_version: 'p1-compiler-acceptance-v1',
  generated_at: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  versions: {
    assay: rootPackage.version,
    compiler: compilerPackage.version,
    schemas: schemaPackage.version,
    providers_package: providerPackage.version,
    provider_instances: providerVersions,
    pack_spec_version: '0.2.0',
    compiler_entry: 'CLI assay pack compile (pure template)',
  },
  sample_set: {
    fixture_version: manifest.fixture_version,
    families_version: FAMILIES_VERSION,
    source_files: manifest.source_files,
    approved_by: manifest.approved_by,
    approved_at: manifest.approved_at,
    representative_tasks: total,
    correct_workspaces: total,
    wrong_workspaces: total,
  },
  protocol: {
    scope: 'pure template Contract Compiler; no external model draft is evaluated',
    first_pass: 'unmodified CLI draft must pass independent assay pack lint (Schema + semantics + Provider parameters + policy)',
    manual_modification: 'tasks requiring content edits for first-pass validity; no human edits are performed by this harness',
    effective_coverage: 'goal maps to a required Test Check; freeze metadata only; correct PASS and wrong FAILED; acceptance PASS/FAIL; all expected cases passed in correct and observed in wrong',
    git_baseline: 'each generated correct/wrong workspace receives its own Git HEAD baseline before lint and execution',
  },
  metrics: {
    pack_generation: {
      numerator: firstPass,
      denominator: total,
      ratio: generationRatio,
      threshold: generationThreshold,
      within_target: generationWithinTarget,
    },
    manual_modification_for_validity: {
      numerator: total - firstPass,
      denominator: total,
      ratio: ratio(total - firstPass, total),
    },
    contract_coverage: {
      numerator: covered,
      denominator: total,
      ratio: coverageRatio,
      threshold: coverageThreshold,
      within_target: coverageWithinTarget,
    },
    effective_coverage_gap: {
      numerator: total - covered,
      denominator: total,
      ratio: ratio(total - covered, total),
    },
    acceptance_cases: {
      expected: tasks.reduce((sum, item) => sum + item.cases.expected_total, 0),
      correct_observed: tasks.reduce((sum, item) => sum + item.cases.correct_observed, 0),
      correct_passed: tasks.reduce((sum, item) => sum + item.cases.correct_passed, 0),
      wrong_observed: tasks.reduce((sum, item) => sum + item.cases.wrong_observed, 0),
    },
  },
  within_targets: withinTargets,
  failures,
  tasks,
  uncovered_requirements: tasks.filter((item) => !item.covered).map((item) => ({
    id: item.id,
    goal: item.goal,
    reasons: item.uncovered_reasons,
    draft_unverifiable: item.draft_unverifiable,
  })),
  harness_error: fatalError,
};
const report = { ...content, digest: sha256(content) };
await writeFile(outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
await writeFile(outMarkdown, markdownReport(report), 'utf8');
process.stdout.write(`${JSON.stringify({
  json: outJson,
  markdown: outMarkdown,
  tasks: total,
  pack_generation: report.metrics.pack_generation,
  manual_modification_for_validity: report.metrics.manual_modification_for_validity,
  contract_coverage: report.metrics.contract_coverage,
  effective_coverage_gap: report.metrics.effective_coverage_gap,
  acceptance_cases: report.metrics.acceptance_cases,
  within_targets: withinTargets,
  failures,
}, null, 2)}\n`);
if (enforceTargets && !withinTargets) process.exitCode = 1;
