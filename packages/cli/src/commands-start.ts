import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task, VerificationPack, VerdictState } from '@assay/core';
import { isInside } from '@assay/providers';
import { loadPackFile } from '@assay/schemas';
import { Store, type RunRow } from '@assay/storage';
import { commandOnboard } from './commands-onboard.js';
import { findConfigPath, loadConfig, type ResolvedConfig } from './config.js';
import { UsageError, type ParsedArgs } from './args.js';
import {
  findProjectPack,
  parseHostSelection,
  readHostAdapterObservations,
  type HostAdapterObservation,
} from './hosts.js';

const DEFAULT_GOAL = '完成本次任务，现有测试全部通过，且没有回归';
const ANSWER_PACK_ID = 'assay-answer-verify';
const ANSWER_TASK_ID = 'assay-answer';

function defaultGoal(packPath: string): string {
  if (existsSync(packPath)) {
    try {
      const goal = loadPackFile(packPath).task_goal?.trim();
      if (goal) return goal;
    } catch {
      // An unreadable previous Pack cannot supply a default.
    }
  }
  return DEFAULT_GOAL;
}

type AdapterInfo = Pick<HostAdapterObservation, 'pack' | 'mode' | 'workspace'>;

interface ProjectSnapshot {
  projectRoot: string;
  configFound: boolean;
  config: ResolvedConfig | null;
  configError: string | null;
  adapter: AdapterInfo;
  adapters: HostAdapterObservation[];
  packPath: string | null;
  pack: VerificationPack | null;
  packError: string | null;
  hooksConfigured: boolean;
  databaseError: string | null;
  runCount: number;
  latestRun: RunRow | null;
  verdict: VerdictState | null;
  task: Task | null;
}

function readRuns(config: ResolvedConfig): {
  databaseError: string | null;
  runCount: number;
  latestRun: RunRow | null;
  verdict: VerdictState | null;
  task: Task | null;
} {
  const empty = { databaseError: null, runCount: 0, latestRun: null, verdict: null, task: null };
  if (!existsSync(config.database)) return empty;
  let store: Store;
  try {
    store = new Store(config.database);
  } catch (error) {
    return { ...empty, databaseError: (error as Error).message };
  }
  try {
    // Reply verification creates its own run rows; they are not task runs and
    // must not become the "last" task verdict shown by status/home.
    const runs = store
      .listRuns()
      .filter((run) => run.pack_id !== ANSWER_PACK_ID && run.task_id !== ANSWER_TASK_ID);
    const latestRun = runs.length > 0 ? (runs[runs.length - 1] as RunRow) : null;
    return {
      databaseError: null,
      runCount: runs.length,
      latestRun,
      verdict: latestRun ? (store.getVerdict(latestRun.id)?.verdict ?? null) : null,
      task: latestRun ? store.getTask(latestRun.task_id) : null,
    };
  } catch (error) {
    return { ...empty, databaseError: (error as Error).message };
  } finally {
    store.close();
  }
}

function inspectProject(cwd: string): ProjectSnapshot {
  const configPath = findConfigPath(cwd);
  if (!configPath) {
    return {
      projectRoot: path.resolve(cwd),
      configFound: false,
      config: null,
      configError: null,
      adapter: { pack: null, mode: null, workspace: null },
      adapters: [],
      packPath: null,
      pack: null,
      packError: null,
      hooksConfigured: false,
      databaseError: null,
      runCount: 0,
      latestRun: null,
      verdict: null,
      task: null,
    };
  }
  const projectRoot = path.dirname(configPath);
  const adapters = readHostAdapterObservations(projectRoot);
  const adapter = adapters[0] ?? { pack: null, mode: null, workspace: null };
  const packPath = findProjectPack(projectRoot, adapter.pack);
  let config: ResolvedConfig | null = null;
  let configError: string | null = null;
  try {
    config = loadConfig(projectRoot);
  } catch (error) {
    configError = (error as Error).message;
  }
  let pack: VerificationPack | null = null;
  let packError: string | null = null;
  if (packPath) {
    try {
      pack = loadPackFile(packPath);
    } catch (error) {
      packError = (error as Error).message;
    }
  }
  const runs = config
    ? readRuns(config)
    : { databaseError: null, runCount: 0, latestRun: null, verdict: null, task: null };
  return {
    projectRoot,
    configFound: true,
    config,
    configError,
    adapter,
    adapters,
    packPath,
    pack,
    packError,
    hooksConfigured: adapters.some((item) => item.hookConfigured),
    ...runs,
  };
}

function displayPath(projectRoot: string, target: string): string {
  const relative = path.relative(projectRoot, target);
  if (relative.length === 0) return '.';
  return relative.split(path.sep).join('/');
}

function shortDigest(digest: string | null): string {
  if (!digest) return '<none>';
  return digest.length > 16 ? `${digest.slice(0, 16)}...` : digest;
}

function workspaceArgument(snapshot: ProjectSnapshot): string {
  const configured = snapshot.adapter.workspace;
  if (configured && configured.length > 0) return configured;
  return '.';
}

function packArgument(snapshot: ProjectSnapshot): string {
  if (!snapshot.packPath) return 'pack.yaml';
  return displayPath(snapshot.projectRoot, snapshot.packPath);
}

export function renderHome(cwd: string): string {
  const snapshot = inspectProject(cwd);
  const lines: string[] = [];
  lines.push('Assay (符验) - verification with evidence');
  lines.push('');
  lines.push('Start here:');
  if (!snapshot.configFound) {
    lines.push('  assay start --goal "<what must be true when the task is done>"');
    lines.push('      init + compile + freeze + smoke-run + install host hooks, skill and MCP');
    lines.push('  assay status');
    lines.push('  assay manual');
  } else {
    const pieces: string[] = [snapshot.config ? 'configured' : 'config invalid'];
    if (snapshot.pack) pieces.push(`${packArgument(snapshot)} ${snapshot.pack.status}`);
    else if (snapshot.packError) pieces.push('Pack unreadable');
    else pieces.push('no Pack yet');
    pieces.push(snapshot.hooksConfigured ? 'hooks on' : 'hooks off');
    if (snapshot.latestRun) pieces.push(`last run ${snapshot.verdict ?? 'UNKNOWN'}`);
    lines.push(`  project: ${snapshot.projectRoot}`);
    lines.push(`  state:   ${pieces.join('; ')}`);
    lines.push('');
    lines.push('  assay status        # full status and next actions');
    if (snapshot.pack) {
      lines.push(`  assay pack run --pack ${packArgument(snapshot)} --workspace ${workspaceArgument(snapshot)}`);
    } else {
      lines.push('  assay start         # create the missing Pack');
    }
    lines.push('  assay manual');
  }
  lines.push('');
  lines.push('All commands: assay help');
  lines.push('Exit codes: 0=PASS, 1=FAILED, 2=UNKNOWN, 3=tool error');
  return `${lines.join('\n')}\n`;
}

export function commandStatus(cwd: string): number {
  const snapshot = inspectProject(cwd);
  const lines: string[] = [];
  lines.push(`Assay status`);
  lines.push(`  project:   ${snapshot.projectRoot}`);
  if (!snapshot.configFound) {
    lines.push('  config:    missing');
    lines.push('  state:     not initialized');
    lines.push('');
    lines.push('Next:');
    lines.push('  assay start --goal "<what must be true when the task is done>"');
    lines.push('  assay manual');
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
  if (!snapshot.config) {
    lines.push('  config:    FAIL');
    if (snapshot.configError) lines.push(`  reason:    ${snapshot.configError}`);
    lines.push('');
    lines.push('Next:');
    lines.push('  assay doctor   # show the underlying error');
    lines.push('  assay start    # recreate the config if it cannot be repaired');
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }

  lines.push(`  config:    ok (${displayPath(snapshot.projectRoot, snapshot.config.path)})`);
  lines.push(`  database:  ${snapshot.databaseError ? `FAIL (${snapshot.databaseError})` : `ok (${displayPath(snapshot.projectRoot, snapshot.config.database)})`}`);
  lines.push(`  workspace: ${workspaceArgument(snapshot)}`);
  const evidence = snapshot.config.evidenceDir;
  const inside = snapshot.config.workspaceRoots.some((root) => isInside(root, evidence));
  lines.push(
    `  evidence:  ${displayPath(snapshot.projectRoot, evidence)}${inside ? ' (inside the configured workspace root; runs on it will be rejected)' : ''}`,
  );
  if (snapshot.pack) {
    lines.push(
      `  pack:      ok (${packArgument(snapshot)}) ${snapshot.pack.pack_id}@${snapshot.pack.revision} ${snapshot.pack.status}`,
    );
    lines.push(`  goal:      ${snapshot.pack.task_goal}`);
    lines.push(`  digest:    ${shortDigest(snapshot.pack.digest)}`);
    if (snapshot.pack.status !== 'frozen' && snapshot.pack.status !== 'qualified') {
      lines.push('  warning:   Pack is not frozen/qualified; it cannot run until approved');
    }
  } else if (snapshot.packError) {
    lines.push(`  pack:      FAIL (${snapshot.packError})`);
  } else {
    lines.push('  pack:      missing');
  }
  const configuredHosts = snapshot.adapters.filter((item) => item.hookConfigured);
  const relativeHookFile = (item: HostAdapterObservation): string => {
    if (!item.hookFile) return 'configured';
    const relative = path.relative(snapshot.projectRoot, item.hookFile);
    return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
      ? relative.split(path.sep).join('/')
      : item.hookFile;
  };
  const hooksLine =
    configuredHosts.length === 0
      ? 'missing'
      : configuredHosts.length === 1 && configuredHosts[0]?.host === 'claude-code'
        ? `ok (${configuredHosts[0].mode ?? 'audit'}) ${relativeHookFile(configuredHosts[0])}`
        : `ok (${[...new Set(configuredHosts.map((item) => item.mode ?? 'audit'))].join('/')}) ${configuredHosts
            .map((item) => item.host)
            .join(', ')}`;
  lines.push(`  hooks:     ${hooksLine}`);
  if (snapshot.adapters.length > 0) {
    lines.push(
      `  hosts:     ${snapshot.adapters
        .map((item) => `${item.host} ${item.hookConfigured ? 'hooks ok' : 'hooks missing'}`)
        .join(', ')}`,
    );
  }
  const enforceReady =
    snapshot.adapters.some((item) => item.mode === 'enforce') && snapshot.pack?.status === 'qualified';
  lines.push(
    `  blocking:  ${enforceReady ? 'yes (enforce)' : 'no — audit mode records only, does not block completion; enforce requires a qualified Pack'}`,
  );
  lines.push(`  runs:      ${snapshot.runCount} total`);
  if (snapshot.latestRun) {
    lines.push(`  last:      ${snapshot.verdict ?? 'UNKNOWN'} ${snapshot.latestRun.started_at} ${snapshot.latestRun.id}`);
  }
  if (snapshot.task) {
    const auditNote = snapshot.latestRun?.mode === 'audit' ? ' (audit mode keeps the task open)' : '';
    lines.push(`  task:      ${snapshot.task.task_id} ${snapshot.task.state}${auditNote}`);
  }

  lines.push('');
  lines.push('Next:');
  if (snapshot.packError) {
    lines.push('  assay start --force --goal "<what must be true when the task is done>"');
  } else if (!snapshot.pack) {
    lines.push('  assay start --goal "<what must be true when the task is done>"');
  } else if (snapshot.pack.status !== 'frozen' && snapshot.pack.status !== 'qualified') {
    lines.push(`  assay start --force --goal "${snapshot.pack.task_goal}"`);
  } else {
    lines.push(`  Verify once:     assay pack run --pack ${packArgument(snapshot)} --workspace ${workspaceArgument(snapshot)}`);
    if (snapshot.latestRun) {
      lines.push(`  Read the report: assay report show ${snapshot.latestRun.id}`);
    }
  }
  if (!snapshot.hooksConfigured && snapshot.pack) {
    if (snapshot.adapters.some((item) => item.host === 'claude-code')) {
      lines.push(
        `  Install hooks:   assay hook install --pack ${packArgument(snapshot)} --workspace ${workspaceArgument(snapshot)} --write`,
      );
    } else {
      lines.push('  Install hooks:   assay host setup --host <id> --write   # claude-code, qoder-cn, cursor, codex, workbuddy, deepseek-harness');
    }
  }
  const hostCheckId = snapshot.adapters[0]?.host ?? 'claude-code';
  lines.push(`  Host check:      assay doctor --host ${hostCheckId}`);
  lines.push('  Manual:          assay manual');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function promptGoal(defaultValue: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return defaultValue;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (
      await rl.question(
        `start: what must be true when this task is done?\n       press Enter to use: ${defaultValue}\n> `,
      )
    ).trim();
    return answer.length > 0 ? answer : defaultValue;
  } finally {
    rl.close();
  }
}

function forwardedOnboardArgs(parsed: ParsedArgs, goal: string | null): ParsedArgs {
  const flags = new Map(parsed.flags);
  if (goal !== null) flags.set('goal', goal);
  const booleans = new Set(parsed.booleans);
  booleans.delete('yes');
  return { positionals: [], flags, booleans };
}

export async function commandStart(cwd: string, parsed: ParsedArgs): Promise<number> {
  const rawHosts = parsed.flags.get('host');
  if (rawHosts !== undefined) {
    const selected = parseHostSelection(rawHosts);
    if (!selected || selected.length === 0) throw new UsageError('--host requires at least one host id');
    parsed.flags.set('host', selected.join(','));
  }
  const explicitProject = parsed.flags.get('project');
  const inspected = inspectProject(cwd);
  const projectRoot = explicitProject
    ? path.resolve(cwd, explicitProject)
    : inspected.configFound
      ? inspected.projectRoot
      : path.resolve(cwd);
  const snapshot = explicitProject ? inspectProject(projectRoot) : inspected;

  const packOption = parsed.flags.get('pack');
  const outOption = parsed.flags.get('out');
  const force = parsed.booleans.has('force');
  const existingPack =
    snapshot.configFound && snapshot.projectRoot === projectRoot ? snapshot.packPath : null;
  const reuseExisting = packOption === undefined && outOption === undefined && existingPack !== null;
  const reusePack = reuseExisting && !force;
  const packPath =
    packOption !== undefined
      ? path.resolve(projectRoot, packOption)
      : outOption !== undefined
        ? path.resolve(projectRoot, outOption)
        : reusePack && existingPack
          ? existingPack
          : path.resolve(projectRoot, 'pack.yaml');

  if (reusePack && snapshot.pack) {
    const requestedGoal = parsed.flags.get('goal')?.trim();
    const requestedTaskId = parsed.flags.get('task-id')?.trim();
    if (requestedGoal && requestedGoal !== snapshot.pack.task_goal) {
      throw new UsageError(
        `existing Pack targets goal "${snapshot.pack.task_goal}"; rerun with --force to regenerate`,
      );
    }
    if (requestedTaskId && requestedTaskId !== snapshot.pack.task_id) {
      throw new UsageError(
        `existing Pack targets task ${snapshot.pack.task_id}; rerun with --force to regenerate`,
      );
    }
  }

  let goal = parsed.flags.get('goal')?.trim() ?? null;
  const needsGoal =
    goal === null &&
    !reusePack &&
    packOption === undefined &&
    (!existsSync(packPath) || force);

  if (needsGoal) {
    const fallback = defaultGoal(packPath);
    if (parsed.booleans.has('yes') || !process.stdin.isTTY) {
      goal = fallback;
      process.stdout.write(`start: no --goal supplied, using default goal: ${goal}\n`);
      process.stdout.write('start: change it later with: assay start --force --goal "<goal>"\n');
    } else {
      goal = await promptGoal(fallback);
    }
  }

  const forwarded = forwardedOnboardArgs(parsed, goal);
  forwarded.flags.delete('project');
  const adapterWorkspace = parsed.flags.get('workspace') ?? snapshot.adapter.workspace ?? null;
  if (reusePack && existingPack) {
    forwarded.flags.set('pack', displayPath(projectRoot, existingPack));
    if (adapterWorkspace) forwarded.flags.set('workspace', adapterWorkspace);
    forwarded.flags.delete('goal');
    forwarded.flags.delete('task-id');
  }
  if (projectRoot !== path.resolve(cwd)) {
    process.stdout.write(`start: project root ${projectRoot}\n`);
  }
  if (reusePack && existingPack) {
    process.stdout.write(
      `start: reusing Pack ${displayPath(projectRoot, existingPack)} (workspace ${adapterWorkspace ?? '.'})\n`,
    );
  }

  const exit = await commandOnboard(projectRoot, forwarded);
  if (exit === 0) {
    const relativePack = displayPath(projectRoot, packPath) || 'pack.yaml';
    const workspace = parsed.flags.get('workspace') ?? (reusePack ? snapshot.adapter.workspace ?? '.' : '.');
    process.stdout.write('\nstart: everyday commands\n');
    process.stdout.write('  assay status                                    # what is set up now\n');
    process.stdout.write(
      `  assay pack run --pack ${relativePack} --workspace ${workspace}   # verify once on demand\n`,
    );
    process.stdout.write('  assay manual                                    # open the illustrated manual\n');
  }
  return exit;
}

function manualCandidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [
    path.resolve(here, '..', '..', '..', '符验使用手册.html'),
    path.resolve(here, '..', 'manual', '符验使用手册.html'),
  ];
}

function openFile(file: string): void {
  const command =
    process.platform === 'win32'
      ? { bin: 'explorer.exe', args: [file] }
      : process.platform === 'darwin'
        ? { bin: 'open', args: [file] }
        : { bin: 'xdg-open', args: [file] };
  const child = spawn(command.bin, command.args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    process.stderr.write('manual: could not open a browser; open the path above manually\n');
  });
  child.unref();
}

export function commandManual(parsed: ParsedArgs): number {
  const file = manualCandidates().find((candidate) => existsSync(candidate));
  if (!file) {
    process.stderr.write('assay: 符验使用手册.html not found next to this CLI build\n');
    return 3;
  }
  process.stdout.write(`manual: ${file}\n`);
  if (!parsed.booleans.has('path')) openFile(file);
  return 0;
}