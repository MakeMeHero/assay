import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml, stringify } from 'yaml';
import { computePackDigest, type VerificationPack } from '@assay/core';
import { isInside } from '@assay/providers';
import { loadPackFile, validatePackDocument } from '@assay/schemas';
import { Store } from '@assay/storage';
import { canonicalPath, findConfigPath, loadConfig, type ResolvedConfig } from './config.js';
import { commandInit, commandPackCompile, commandPackLint, commandPackRun } from './commands-manage.js';
import { commandHookInstall } from './commands-gate.js';
import { UsageError, type ParsedArgs } from './args.js';
import {
  assayMcpEntry,
  findHostSetupSpec,
  findProjectPack,
  installDeepSeekHarnessPlugin,
  installGitHook,
  installHermesPlugin,
  installHookHost,
  installMcpConfig,
  isHookHostId,
  parseHostSelection,
  readHostAdapterObservations,
  resolveCliInvocation,
  verifyMcpServerEntry,
  writeSkillForHosts,
} from './hosts.js';
import { resolveWorkspace } from './support.js';

function commandArgs(
  positionals: string[],
  flags: Record<string, string | undefined>,
  booleans: string[] = [],
): ParsedArgs {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(flags)) {
    if (value !== undefined) map.set(key, value);
  }
  return { positionals, flags: map, booleans: new Set(booleans) };
}

function defaultTaskId(workspace: string): string {
  const base = path.basename(workspace) || 'assay-task';
  const slug = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 128);
  return slug.length > 0 ? slug : 'assay-task';
}

function defaultApprover(projectRoot: string): string {
  try {
    const result = spawnSync('git', ['config', 'user.name'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5000,
    });
    const name = result.stdout?.trim();
    if (result.status === 0 && name) return name;
  } catch {
    // Fall through to the OS user name.
  }
  try {
    return os.userInfo().username;
  } catch {
    return 'assay-local-user';
  }
}

/**
 * `assay init` writes `.assay/evidence` inside the project. When the verified
 * workspace is the project root itself, the runtime rejects that layout. Move
 * the evidence store to a sibling directory before the first run.
 */
function ensureEvidenceOutsideWorkspace(config: ResolvedConfig, workspace: string): ResolvedConfig {
  const evidence = canonicalPath(config.evidenceDir);
  const insideAnyRoot = [workspace, ...config.workspaceRoots].some((root) => isInside(canonicalPath(root), evidence));
  if (!insideAnyRoot) return config;
  const root = config.directory;
  const external = canonicalPath(path.resolve(root, '..', '.assay-evidence', path.basename(root) || 'project'));
  mkdirSync(external, { recursive: true });
  const document = JSON.parse(readFileSync(config.path, 'utf8')) as Record<string, unknown>;
  document.evidence_dir = path.relative(root, external).split(path.sep).join('/') || '.';
  writeFileSync(config.path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  process.stdout.write(`onboard: config    evidence_dir moved outside the workspace -> ${external}\n`);
  return loadConfig(root);
}

async function freezePack(packPath: string, approver: string, approvedAt: string): Promise<VerificationPack> {
  const text = await readFile(packPath, 'utf8');
  const document = packPath.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  const pack = validatePackDocument(document);
  const frozen: VerificationPack = {
    ...pack,
    digest: computePackDigest(pack),
    status: 'frozen',
    approved_by: approver,
    approved_at: approvedAt,
  };
  await writeFile(packPath, stringify(frozen, { lineWidth: 0 }), 'utf8');
  return loadPackFile(packPath, { requireFrozen: true });
}

export async function commandOnboard(cwd: string, parsed: ParsedArgs): Promise<number> {
  const projectRoot = path.resolve(cwd, parsed.flags.get('project') ?? '.');
  if (!existsSync(projectRoot)) throw new UsageError(`project directory does not exist: ${projectRoot}`);
  if (!statSync(projectRoot).isDirectory()) throw new UsageError(`project path is not a directory: ${projectRoot}`);
  const workspaceArgument = parsed.flags.get('workspace') ?? '.';
  const packOption = parsed.flags.get('pack');
  const out = parsed.flags.get('out') ?? 'pack.yaml';
  const force = parsed.booleans.has('force');
  // When --host is given, only those hosts are configured. Without it, keep the
  // hosts already configured in the project; a brand-new project defaults to
  // Claude Code (no implicit Claude writes once another host is in use).
  const selectedHosts = parseHostSelection(parsed.flags.get('host'));
  const existingHosts = readHostAdapterObservations(projectRoot).map((item) => item.host);
  const hostIds =
    selectedHosts && selectedHosts.length > 0
      ? selectedHosts
      : existingHosts.length > 0
        ? existingHosts
        : ['claude-code'];
  const cliPath = parsed.flags.get('cli-path')?.trim() || undefined;

  if (packOption && (parsed.flags.has('goal') || parsed.flags.has('task-id') || parsed.flags.has('out') || force)) {
    throw new UsageError('--pack cannot be combined with --goal, --task-id, --out or --force');
  }

  const configPath = findConfigPath(projectRoot);
  let config: ResolvedConfig;
  if (configPath) {
    config = loadConfig(projectRoot);
    process.stdout.write(`onboard: config    reuse ${config.path}\n`);
  } else {
    const exit = await commandInit(projectRoot);
    if (exit !== 0) return exit;
    config = loadConfig(projectRoot);
    process.stdout.write(`onboard: config    init ${config.path} (evidence ${config.evidenceDir})\n`);
  }
  const workspace = await resolveWorkspace(workspaceArgument, projectRoot, config.workspaceRoots);
  config = ensureEvidenceOutsideWorkspace(config, workspace);
  const workspaceRelative = path.relative(config.directory, workspace).split(path.sep).join('/') || '.';

  const packPath = path.resolve(projectRoot, packOption ?? out);
  let pack: VerificationPack;
  let previousPack: VerificationPack | null = null;
  let compiled = false;
  if (existsSync(packPath)) {
    try {
      previousPack = loadPackFile(packPath);
    } catch {
      // An unreadable previous Pack cannot be reused.
    }
  }

  if (packOption) {
    if (!existsSync(packPath)) throw new UsageError(`pack does not exist: ${packPath}`);
    pack = loadPackFile(packPath);
    process.stdout.write(`onboard: pack      use ${packPath}\n`);
  } else if (existsSync(packPath) && !force) {
    try {
      pack = loadPackFile(packPath);
    } catch (error) {
      throw new UsageError(`existing ${out} is not a loadable Pack (${(error as Error).message}); rerun with --force to regenerate`);
    }
    const requestedGoal = parsed.flags.get('goal')?.trim();
    const requestedTaskId = parsed.flags.get('task-id')?.trim();
    if (requestedGoal && requestedGoal !== pack.task_goal) {
      throw new UsageError(`existing Pack targets goal "${pack.task_goal}"; rerun with --force to regenerate`);
    }
    if (requestedTaskId && requestedTaskId !== pack.task_id) {
      throw new UsageError(`existing Pack targets task ${pack.task_id}; rerun with --force to regenerate`);
    }
    if (pack.status === 'revoked') throw new UsageError(`Pack ${out} is revoked`);
    process.stdout.write(`onboard: pack      reuse ${out} (${pack.pack_id}@${pack.revision}, ${pack.status})\n`);
  } else {
    let goal = parsed.flags.get('goal')?.trim();
    let taskId = parsed.flags.get('task-id')?.trim();
    if ((!goal || !taskId) && existsSync(packPath)) {
      try {
        const previous = loadPackFile(packPath);
        goal ??= previous.task_goal;
        taskId ??= previous.task_id;
      } catch {
        // An unreadable previous Pack cannot supply defaults.
      }
    }
    if (!goal) throw new UsageError('missing required option --goal (or point --pack at an existing Pack)');
    taskId ??= defaultTaskId(workspace);
    const outRelative = path.relative(projectRoot, packPath);
    if (!outRelative || outRelative.startsWith('..') || path.isAbsolute(outRelative)) {
      throw new UsageError('--out must be inside the project directory');
    }
    const exit = await commandPackCompile(
      projectRoot,
      commandArgs([], { 'task-id': taskId, goal, workspace: workspaceRelative, out: outRelative }),
    );
    if (exit !== 0) return exit;
    pack = loadPackFile(packPath);
    compiled = true;
    if (previousPack) {
      const revision = previousPack.revision + 1;
      const goalChanged = previousPack.task_goal !== pack.task_goal;
      const revised: VerificationPack = {
        ...pack,
        revision,
        goal_revision: goalChanged ? previousPack.goal_revision + 1 : previousPack.goal_revision,
        contract_id: `${pack.task_id}-contract-r${revision}`,
      };
      await writeFile(packPath, stringify(revised, { lineWidth: 0 }), 'utf8');
      pack = loadPackFile(packPath);
      process.stdout.write(`onboard: pack      revision ${previousPack.revision} -> ${revision}\n`);
    }
  }

  const lintExit = await commandPackLint(projectRoot, commandArgs([packPath], { workspace: workspaceRelative }));
  if (lintExit !== 0) return lintExit;

  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    const approver = parsed.flags.get('approved-by')?.trim() || defaultApprover(projectRoot);
    const approvedAt = new Date().toISOString();
    pack = await freezePack(packPath, approver, approvedAt);
    process.stdout.write(`onboard: freeze    status=frozen approved_by=${approver} approved_at=${approvedAt}\n`);
    process.stdout.write(`onboard: freeze    digest=${pack.digest}\n`);
  } else {
    process.stdout.write(`onboard: freeze    already ${pack.status} (${pack.digest})\n`);
  }
  // Update task state only after lint + freeze succeeded, so a failed freeze
  // cannot leave the task pointing at a goal whose Pack is still a draft. This
  // covers both generated Packs and hand-written Packs passed with --pack.
  {
    const store = new Store(config.database);
    try {
      const existingTask = store.getTask(pack.task_id);
      if (existingTask) {
        const goalChanged = existingTask.goal !== pack.task_goal || existingTask.goal_revision !== pack.goal_revision;
        if (goalChanged) {
          if (
            pack.goal_revision > existingTask.goal_revision ||
            (pack.goal_revision === existingTask.goal_revision && existingTask.goal !== pack.task_goal)
          ) {
            store.updateTaskGoal(pack.task_id, pack.task_goal, pack.goal_revision, 'assay-cli');
          }
        } else {
          const latest = store.getLatestPack(pack.pack_id);
          const packChanged = !latest || latest.revision !== pack.revision || latest.digest !== pack.digest;
          if (packChanged) store.reactivateTaskForNewPack(pack.task_id, 'assay-cli');
        }
      }
    } catch {
      // the smoke run reports any remaining task state conflict
    } finally {
      store.close();
    }
  }
  if (compiled && pack.unverifiable?.some((item) => item.id === 'u-test-discovery')) {
    process.stdout.write('onboard: pack      warning: no test files found; the template Pack cannot produce a meaningful PASS yet\n');
  }

  if (!parsed.booleans.has('skip-run')) {
    const runExit = await commandPackRun(
      projectRoot,
      commandArgs([], { pack: packPath, workspace: workspaceRelative }),
    );
    if (runExit !== 0 && runExit !== 1 && runExit !== 2) return runExit;
    process.stdout.write(
      `onboard: smoke     engine ok (exit ${runExit}); verdict reflects the current task state, not onboarding health\n`,
    );
  }

  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    throw new UsageError('Pack is not frozen after onboarding');
  }
  if (hostIds.includes('claude-code')) {
    const hookFlags: Record<string, string | undefined> = {
      'task-id': pack.task_id,
      pack: packPath,
      workspace: workspaceRelative,
    };
    if (cliPath) hookFlags['cli-path'] = cliPath;
    const hookExit = await commandHookInstall(projectRoot, commandArgs([], hookFlags, ['write']));
    if (hookExit !== 0) return hookExit;
  }

  const relativeConfig = path.relative(projectRoot, config.path) || 'assay.config.json';
  const relativePack = path.relative(projectRoot, packPath) || 'pack.yaml';
  process.stdout.write('\nonboard: done\n');
  process.stdout.write(`  config:  ${relativeConfig}\n`);
  process.stdout.write(`  pack:    ${relativePack} (${pack.pack_id}@${pack.revision}, ${pack.digest})\n`);
  if (hostIds.includes('claude-code')) {
    process.stdout.write('  adapter: .assay/claude-code.json\n');
    process.stdout.write('  hooks:   .claude/settings.json (audit mode; restart Claude Code to load them)\n');
  }
  const primaryHost = hostIds[0] ?? 'claude-code';
  process.stdout.write('\nNext:\n');
  if (hostIds.length === 1 && hostIds[0] === 'claude-code') {
    process.stdout.write('  1. Restart Claude Code in this project so the hooks load.\n');
  } else {
    const names = hostIds.map((id) => findHostSetupSpec(id)?.displayName ?? id).join(', ');
    process.stdout.write(`  1. Restart ${names} so the new skill and MCP entries load.\n`);
  }
  process.stdout.write('  2. See what is set up: assay status\n');
  process.stdout.write(`  3. Check the host:   assay doctor --host ${primaryHost}\n`);
  process.stdout.write('  4. Open the manual:  assay manual\n');
  process.stdout.write('  5. Keep the task goal in step with the Pack; use --force to rebuild after changing goals.\n');
  process.stdout.write('\nGate mode: audit — results are recorded, not enforced; enforce requires a qualified Pack.\n');

  if (hostIds.length > 0) {
    const skill = await writeSkillForHosts({ projectRoot, hostIds, global: false });
    process.stdout.write(`\nhosts:  ${hostIds.join(', ')}\n`);
    process.stdout.write(`  skill files: ${skill.files.length} (${skill.changed.length} changed)\n`);
    for (const id of hostIds) {
      const spec = findHostSetupSpec(id)!;
      if (spec.mcp) {
        const result = await installMcpConfig(spec, projectRoot, { force: true, cliPath });
        process.stdout.write(`  mcp ${id}: ${result.file} (${result.action})\n`);
        const verify = verifyMcpServerEntry(assayMcpEntry(projectRoot, cliPath));
        if (!verify.ok) {
          process.stderr.write(`assay: ${id} MCP verification failed: ${verify.detail}\n`);
          return 3;
        }
        process.stdout.write(`  verify ${id}: mcp ok (${verify.tools.length} tools)\n`);
      }
      if (id === 'hermes') {
        const result = await installHermesPlugin({
          projectRoot,
          packPath,
          taskId: pack.task_id,
          workspace: workspaceRelative,
          mode: 'audit',
          cliPath,
        });
        process.stdout.write(`  hermes: plugin ${result.pluginDir}\n`);
        process.stdout.write(`  hermes: config ${path.relative(projectRoot, result.configFile) || path.join('.assay', 'hermes.json')}\n`);
      }
      if (id === 'deepseek-harness') {
        const result = await installDeepSeekHarnessPlugin({
          projectRoot,
          packPath,
          taskId: pack.task_id,
          workspace: workspaceRelative,
          mode: 'audit',
          cliPath,
        });
        process.stdout.write(`  deepseek-harness: plugin ${result.pluginDir}\n`);
        process.stdout.write(
          `  deepseek-harness: config ${path.relative(projectRoot, result.configFile) || path.join('.assay', 'deepseek-harness.json')}\n`,
        );
        process.stdout.write(
          `  deepseek-harness: patch ${path.relative(projectRoot, result.patchFile) || path.join('.assay', 'deepseek-harness.patch.yml')} (launch: dsh --patch .assay/deepseek-harness.patch.yml)\n`,
        );
      }
      if (isHookHostId(id)) {
        const result = await installHookHost(id, {
          projectRoot,
          packPath,
          taskId: pack.task_id,
          workspace: workspaceRelative,
          mode: 'audit',
          cliPath,
        });
        process.stdout.write(
          `  ${id}: adapter ${path.relative(projectRoot, result.configFile) || path.join('.assay', `${id}.json`)}\n`,
        );
        process.stdout.write(`  ${id}: hooks ${result.hookFile} (${result.hooksChanged ? 'updated' : 'unchanged'})\n`);
        if (id === 'codex') {
          process.stdout.write('  codex: run /hooks inside Codex to review and trust the Assay Stop hook\n');
        }
        if (id === 'workbuddy') {
          process.stdout.write('  workbuddy: approve the assay MCP server in WorkBuddy connectors (自定义连接器)\n');
        }
      }
    }
    process.stdout.write('  capability:  L1 hosts rely on git/CI for the landing boundary; L2 hosts add session hooks/plugin\n');
  }
  const noGitHook = parsed.booleans.has('no-git-hook');
  const explicitGitHook = parsed.booleans.has('git-hook');
  const wantsGitHook = !noGitHook && (explicitGitHook || hostIds.length > 0);
  if (wantsGitHook) {
    if (!existsSync(path.join(projectRoot, '.git'))) {
      if (explicitGitHook) throw new UsageError('cannot install git hook: not a git repository');
      process.stdout.write('  git hook:   skipped (not a git repository)\n');
    } else {
      const gitPack = findProjectPack(projectRoot, packPath);
      if (!gitPack) throw new UsageError('cannot install git hook: no Pack found');
      const invocation = resolveCliInvocation({ cliPath });
      const result = await installGitHook({
        projectRoot,
        invocation,
        hook: 'pre-push',
        packRelative: path.relative(projectRoot, gitPack).split(path.sep).join('/'),
      });
      process.stdout.write(`  git hook:   ${result.file} (${result.action})\n`);
    }
  }
  return 0;
}