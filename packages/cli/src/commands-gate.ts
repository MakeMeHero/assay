import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';
import { runGate, summarizeGateShadow, type GateHost, type GateRunInput } from '@assay/gate';
import {
  handleClaudeHook,
  hookSettingsSnippetForCommand,
  readAdapterConfig,
  writeAdapterConfig,
  writeHookSettingsCommand,
  type ClaudeAdapterConfig,
  type ClaudeHookEvent,
} from '@assay/adapter-claude-code';
import { findHostCatalogEntry, probeHost } from '@assay/adapter-contract';
import { handleCodexHook } from '@assay/adapter-codex';
import { handleCursorHook } from '@assay/adapter-cursor';
import { readHookAdapterConfig, type HookAdapterResult, type HookAdapterRuntime } from '@assay/adapter-hook-host';
import { handleQoderCnHook } from '@assay/adapter-qoder-cn';
import { handleWorkBuddyHook } from '@assay/adapter-workbuddy';
import { runMcpServer } from '@assay/mcp';
import { canonicalPath, ConfigError, findConfigPath, loadConfig, type ResolvedConfig } from './config.js';
import { onePositional, requireFlag, UsageError, type ParsedArgs } from './args.js';
import { resolveWorkspace } from './support.js';
import { verdictExit } from './commands-manage.js';
import { cliQuotedCommand, findProjectPack, installGitHook, readAdapterWorkspace, resolveCliInvocation } from './hosts.js';
import { nextActionsOf, protocolEnvelope } from './protocol.js';

function numberFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = parsed.flags.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new UsageError(`--${name} must be a non-negative number, got: ${raw}`);
  }
  return value;
}

function hostFromName(name: string): GateHost {
  if (
    name === 'claude-code' ||
    name === 'hermes' ||
    name === 'deepseek-harness' ||
    name === 'qoder-cn' ||
    name === 'workbuddy' ||
    name === 'cursor' ||
    name === 'codex'
  ) {
    return {
      host: name,
      hook_enabled: true,
      can_block_stop: true,
      can_resume_same_context: true,
    };
  }
  if (name === 'mcp-only') {
    return { host: 'mcp-only', hook_enabled: false, can_block_stop: false, can_resume_same_context: false };
  }
  if (name === 'cli') {
    return { host: 'cli', hook_enabled: false, can_block_stop: false, can_resume_same_context: false };
  }
  throw new UsageError(
    `--host must be claude-code, hermes, deepseek-harness, qoder-cn, workbuddy, cursor, codex, cli or mcp-only, got: ${name}`,
  );
}

function printFeedback(feedback: {
  display_label: string;
  summary: string;
  missing_conditions: Array<{
    check_id: string;
    expected: string;
    actual: string;
    execution_status: string;
    reason: string;
    evidence_refs: string[];
  }>;
  next_action: string;
}): void {
  process.stdout.write(`label:      ${feedback.display_label}\n`);
  process.stdout.write(`summary:    ${feedback.summary}\n`);
  if (feedback.missing_conditions.length > 0) {
    process.stdout.write('missing conditions:\n');
    for (const condition of feedback.missing_conditions) {
      process.stdout.write(
        `  - ${condition.check_id}: expected ${condition.expected}, actual ${condition.actual}/${condition.execution_status}; ${condition.reason}\n`,
      );
      if (condition.evidence_refs.length > 0) {
        process.stdout.write(`    evidence: ${condition.evidence_refs.join(', ')}\n`);
      }
    }
  }
  process.stdout.write(`next:       ${feedback.next_action}\n`);
}

export async function commandGateRun(cwd: string, parsed: ParsedArgs): Promise<number> {
  const packArgument = parsed.flags.get('pack');
  const config = loadConfig(cwd);
  const packPath = packArgument ? path.resolve(cwd, packArgument) : findProjectPack(config.directory);
  if (!packPath) {
    throw new UsageError('no Pack found in this project; pass --pack <pack.yaml> or run "assay start" first');
  }
  const workspaceArgument = parsed.flags.get('workspace') ?? readAdapterWorkspace(config.directory) ?? '.';
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  const mode = (parsed.flags.get('mode') ?? 'audit') as 'audit' | 'enforce';
  if (mode !== 'audit' && mode !== 'enforce') {
    throw new UsageError(`--mode must be audit or enforce, got: ${mode}`);
  }
  const host = hostFromName(parsed.flags.get('host') ?? 'cli');
  const maxRounds = numberFlag(parsed, 'max-rounds');
  const maxElapsed = numberFlag(parsed, 'max-elapsed-ms');
  const maxTokens = numberFlag(parsed, 'max-tokens');
  const elapsedMs = numberFlag(parsed, 'elapsed-ms');
  const tokens = numberFlag(parsed, 'tokens');
  const completionRequestId = parsed.flags.get('completion-request-id');

  const input: GateRunInput = {
    config: {
      database: config.database,
      evidenceDir: config.evidenceDir,
      workspaceRoots: config.workspaceRoots,
      ...(config.judge ? { judge: config.judge } : {}),
    },
    packPath,
    workspace,
    mode,
    ...(completionRequestId ? { completionRequestId } : {}),
    repoId: parsed.flags.get('repo') ?? 'default',
    host,
    budget: {
      ...(maxRounds === undefined ? {} : { max_rounds: Math.trunc(maxRounds) }),
      ...(maxElapsed === undefined ? {} : { max_elapsed_ms: maxElapsed }),
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    },
    usage: {
      ...(elapsedMs === undefined ? {} : { elapsed_ms: elapsedMs }),
      ...(tokens === undefined ? {} : { tokens }),
    },
    actor: 'assay-cli',
  };
  const result = await runGate(input);
  const decision = result.decision;
  if (parsed.booleans.has('json')) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        run_id: result.run_id,
        completion_request_id: result.completion_request.completion_request_id,
        reused: result.reused,
        verdict: decision.verdict,
        missing_conditions: decision.feedback.missing_conditions,
        next_actions: nextActionsOf(decision.feedback),
        workspace_fingerprint: result.verdict.evidence_scope.workspace_fingerprint,
        decision,
      })}\n`,
    );
    return verdictExit(decision.verdict);
  }
  process.stdout.write(`run_id:             ${result.run_id}\n`);
  process.stdout.write(`completion_request: ${result.completion_request.completion_request_id}\n`);
  process.stdout.write(`reused:             ${result.reused ? 'yes (idempotent completion request)' : 'no'}\n`);
  process.stdout.write(`verdict:            ${decision.verdict}\n`);
  process.stdout.write(`action:             ${decision.action}\n`);
  process.stdout.write(`mode:               ${decision.mode} (enforced: ${decision.enforced ? 'yes' : 'no'})\n`);
  process.stdout.write(`completion_status:  ${decision.completion_status}\n`);
  process.stdout.write(`remediation_round:  ${decision.remediation_round}\n`);
  process.stdout.write(`failure_signature:  ${decision.failure_signature ?? '<none>'}\n`);
  process.stdout.write(`idempotency_key:    ${decision.idempotency_key}\n`);
  process.stdout.write(
    `coverage:           ${decision.coverage.passed} passed, ${decision.coverage.failed} failed, ` +
      `${decision.coverage.unknown} unknown of ${decision.coverage.total_checks} checks\n`,
  );
  for (const reason of decision.reasons) {
    process.stdout.write(`reason:             ${reason.code}: ${reason.message}\n`);
  }
  printFeedback(decision.feedback);
  if (result.decision.action === 'deny_continue') {
    process.stderr.write('gate decision: deny_continue (host must return the missing conditions to the same task context)\n');
  }
  return verdictExit(decision.verdict);
}

export async function commandGateShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const completionRequestId = onePositional(parsed, 'completion_request_id');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const records = store.listCompletionRequestsByExternalId(completionRequestId);
    if (records.length === 0) {
      process.stderr.write(`No completion request found: ${completionRequestId}\n`);
      return 3;
    }
    for (const record of records) {
      process.stdout.write(`completion_request: ${record.completion_request_id}\n`);
      process.stdout.write(`task:               ${record.task_id} (goal revision ${record.goal_revision})\n`);
      process.stdout.write(`pack:               ${record.pack_id}@${record.pack_revision} (${record.pack_digest})\n`);
      process.stdout.write(`run_id:             ${record.run_id ?? '<none>'}\n`);
      process.stdout.write(`verdict:            ${record.verdict ?? '<none>'}\n`);
      process.stdout.write(`action:             ${record.action ?? '<none>'}\n`);
      process.stdout.write(`mode/enforced:      ${record.mode}/${record.enforced ? 'yes' : 'no'}\n`);
      process.stdout.write(`remediation_round:  ${record.remediation_round}\n`);
      process.stdout.write(`failure_signature:  ${record.failure_signature ?? '<none>'}\n`);
      process.stdout.write(`workspace_fp:       ${record.workspace_fingerprint ?? '<none>'}\n`);
      process.stdout.write(`decision:           ${JSON.stringify(record.decision, null, 2)}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandGateReview(cwd: string, parsed: ParsedArgs): Promise<number> {
  const completionRequestId = onePositional(parsed, 'completion_request_id');
  const result = requireFlag(parsed, 'result');
  if (result !== 'correct' && result !== 'incorrect' && result !== 'unknown') {
    throw new UsageError('--result must be correct, incorrect or unknown');
  }
  const reviewer = requireFlag(parsed, 'reviewer').trim();
  if (reviewer.length === 0) throw new UsageError('--reviewer must not be empty');
  const notes = parsed.flags.get('notes') ?? null;
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const record = store.reviewCompletionRequest({
      completion_request_id: completionRequestId,
      result,
      reviewer,
      notes,
    });
    process.stdout.write(`completion_request: ${record.completion_request_id}\n`);
    process.stdout.write(`task:               ${record.task_id}\n`);
    process.stdout.write(`verdict/action:     ${record.verdict ?? '<none>'}/${record.action ?? '<none>'}\n`);
    process.stdout.write(`review:             ${record.review_result} by ${record.reviewer}\n`);
    if (record.review_notes) process.stdout.write(`notes:              ${record.review_notes}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function commandGateReport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const summary = summarizeGateShadow(store.listCompletionRequestsForShadow());
    const out = parsed.flags.get('out');
    if (out) {
      const target = path.resolve(cwd, out);
      await writeFile(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      process.stdout.write(`gate shadow report: ${target}\n`);
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function commandTaskShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const taskId = onePositional(parsed, 'task_id');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const task = store.getTask(taskId);
    if (!task) {
      process.stderr.write(`No task found: ${taskId}\n`);
      return 3;
    }
    process.stdout.write(`task:        ${task.task_id}\n`);
    process.stdout.write(`state:       ${task.state}\n`);
    process.stdout.write(`goal_revision: ${task.goal_revision}\n`);
    process.stdout.write(`goal:        ${task.goal}\n`);
    const remediation = store.getRemediationState(taskId);
    if (remediation) {
      process.stdout.write(
        `remediation: rounds=${remediation.rounds_used} repeated=${remediation.repeated_signature_count} ` +
          `elapsed_ms=${remediation.elapsed_ms} tokens=${remediation.tokens}\n`,
      );
    }
    for (const claim of store.listClaims(taskId)) {
      process.stdout.write(`claim:       ${claim.id} [${claim.provenance}] ${claim.statement}\n`);
    }
    for (const request of store.listCompletionRequests(taskId)) {
      process.stdout.write(
        `request:     ${request.completion_request_id} verdict=${request.verdict ?? '<none>'} ` +
          `action=${request.action ?? '<none>'} enforced=${request.enforced ? 'yes' : 'no'} ` +
          `round=${request.remediation_round}\n`,
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString('utf8');
}

function hookDegradedOutput(message: string): void {
  process.stdout.write(`${JSON.stringify({ systemMessage: `Assay: ${message}` })}\n`);
}

export async function commandHookClaude(cwd: string): Promise<number> {
  let event: ClaudeHookEvent;
  try {
    const text = await readStdin();
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('hook input is not an object');
    event = parsed as ClaudeHookEvent;
  } catch (error) {
    hookDegradedOutput(`hook 输入无法解析，未验证：${(error as Error).message}`);
    return 0;
  }

  try {
    const eventCwd = typeof event.cwd === 'string' && event.cwd.length > 0 ? event.cwd : cwd;
    const configPath = findConfigPath(eventCwd);
    if (!configPath) {
      hookDegradedOutput('未找到 assay.config.json，hook 未启用（未验证）');
      return 0;
    }
    const config = loadConfig(eventCwd);
    const projectRoot = path.dirname(config.path);
    const adapterConfig = readAdapterConfig(projectRoot);
    if (!adapterConfig) {
      hookDegradedOutput('未配置 .assay/claude-code.json，hook 未启用（未验证）');
      return 0;
    }
    const store = new Store(config.database);
    try {
      const result = await handleClaudeHook(event, {
        projectRoot,
        config: adapterConfig,
        projectConfig: {
          database: config.database,
          evidenceDir: config.evidenceDir,
          workspaceRoots: config.workspaceRoots,
          ...(config.judge ? { judge: config.judge } : {}),
        },
        store,
      });
      process.stdout.write(`${JSON.stringify(result.output)}\n`);
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    hookDegradedOutput(`门禁故障，未强制/未验证：${(error as Error).message}`);
    return 0;
  }
}

export async function commandHookHost(cwd: string, hostId: string, eventName?: string): Promise<number> {
  let event: Record<string, unknown>;
  try {
    const text = await readStdin();
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('hook input is not an object');
    event = parsed as Record<string, unknown>;
  } catch (error) {
    hookDegradedOutput(`hook 输入无法解析，未验证：${(error as Error).message}`);
    return 0;
  }

  try {
    const eventCwd = typeof event.cwd === 'string' && event.cwd.length > 0 ? event.cwd : cwd;
    const configPath = findConfigPath(eventCwd);
    if (!configPath) {
      hookDegradedOutput('未找到 assay.config.json，hook 未启用（未验证）');
      return 0;
    }
    const config = loadConfig(eventCwd);
    const projectRoot = path.dirname(config.path);
    const adapterConfigFile = path.join(projectRoot, '.assay', `${hostId}.json`);
    let adapterConfig;
    try {
      adapterConfig = readHookAdapterConfig(adapterConfigFile);
    } catch (error) {
      hookDegradedOutput(`适配器配置无效，未验证：${(error as Error).message}`);
      return 0;
    }
    if (!adapterConfig) {
      hookDegradedOutput(`未配置 .assay/${hostId}.json，hook 未启用（未验证）`);
      return 0;
    }
    const store = new Store(config.database);
    try {
      const runtime: HookAdapterRuntime = {
        projectRoot,
        config: adapterConfig,
        projectConfig: {
          database: config.database,
          evidenceDir: config.evidenceDir,
          workspaceRoots: config.workspaceRoots,
          ...(config.judge ? { judge: config.judge } : {}),
        },
        store,
      };
      let result: HookAdapterResult;
      if (hostId === 'qoder-cn') {
        result = await handleQoderCnHook(event, runtime);
      } else if (hostId === 'workbuddy') {
        result = await handleWorkBuddyHook(event, runtime);
      } else if (hostId === 'cursor') {
        result = await handleCursorHook(event, runtime, eventName === undefined ? {} : { event: eventName });
      } else if (hostId === 'codex') {
        result = await handleCodexHook(event, runtime, eventName === undefined ? {} : { event: eventName });
      } else {
        hookDegradedOutput(`未知 hook 宿主：${hostId}（未验证）`);
        return 0;
      }
      process.stdout.write(`${JSON.stringify(result.output)}\n`);
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    hookDegradedOutput(`门禁故障，未强制/未验证：${(error as Error).message}`);
    return 0;
  }
}

export async function commandHookInstall(cwd: string, parsed: ParsedArgs): Promise<number> {
  const requestedTaskId = parsed.flags.get('task-id')?.trim();
  const packArgument = requireFlag(parsed, 'pack');
  const workspaceArgument = parsed.flags.get('workspace') ?? '.';
  const mode = (parsed.flags.get('mode') ?? 'audit') as 'audit' | 'enforce';
  if (mode !== 'audit' && mode !== 'enforce') {
    throw new UsageError(`--mode must be audit or enforce, got: ${mode}`);
  }
  let config: ResolvedConfig;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    if (error instanceof ConfigError) throw new UsageError(`${error.message}; run "assay init" first`);
    throw error;
  }
  const projectRoot = path.dirname(config.path);
  const packPath = path.resolve(cwd, packArgument);
  if (!existsSync(packPath)) throw new UsageError(`pack does not exist: ${packPath}`);
  const pack = loadPackFile(packPath);
  const taskId = requestedTaskId || pack.task_id;
  if (taskId !== pack.task_id) {
    throw new UsageError(
      `Pack ${pack.pack_id}@${pack.revision} targets task ${pack.task_id}; --task-id must match it`,
    );
  }
  if (mode === 'enforce') {
    if (pack.status !== 'qualified' || pack.qualification?.recommended_use !== 'enforce_eligible') {
      throw new UsageError(
        'enforce requires a qualified Pack with recommended_use=enforce_eligible; keep audit until P2-A review passes',
      );
    }
    if (!parsed.booleans.has('acknowledge-enforce')) {
      throw new UsageError('--mode enforce requires --acknowledge-enforce after the P2-A enforce sign-off');
    }
  }
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);

  const requestedGoal = parsed.flags.get('goal')?.trim();
  if (requestedGoal && requestedGoal !== pack.task_goal) {
    throw new UsageError(`Pack task_goal is "${pack.task_goal}"; --goal must match the frozen Pack goal`);
  }
  const goal = pack.task_goal;
  const store = new Store(config.database);
  try {
    const existing = store.getTask(taskId);
    if (!existing) {
      store.createTask({
        task_id: taskId,
        goal,
        goal_revision: pack.goal_revision,
        workspace_roots: config.workspaceRoots,
        actor: 'assay-cli',
      });
    } else if (existing.goal !== goal || existing.goal_revision !== pack.goal_revision) {
      process.stderr.write(
        `warning: task ${taskId} exists with a different goal/goal revision; the gate will reject until a new Pack revision is approved\n`,
      );
    }
  } finally {
    store.close();
  }

  const maxRounds = numberFlag(parsed, 'max-rounds');
  const maxElapsed = numberFlag(parsed, 'max-elapsed-ms');
  const maxTokens = numberFlag(parsed, 'max-tokens');
  const claudeEntry = findHostCatalogEntry('claude-code');
  const probe = claudeEntry ? probeHost(claudeEntry) : null;
  const installedHostVersion =
    probe?.installed && probe.version && probe.version !== 'builtin' ? probe.version : undefined;
  const adapterConfig: ClaudeAdapterConfig = {
    spec_version: '0.1.0',
    task_id: taskId,
    pack: path.relative(config.directory, canonicalPath(packPath)).split(path.sep).join('/'),
    workspace: path.relative(config.directory, workspace).split(path.sep).join('/') || '.',
    mode,
    repo_id: parsed.flags.get('repo') ?? 'default',
    ...(installedHostVersion === undefined ? {} : { host_version: installedHostVersion }),
    ...(maxRounds === undefined ? {} : { max_rounds: maxRounds }),
    ...(maxElapsed === undefined ? {} : { max_elapsed_ms: maxElapsed }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
  };
  if (installedHostVersion === undefined) {
    process.stderr.write(
      'warning: cannot determine Claude Code version; the adapter cannot apply its declared version guard until `claude --version` works\n',
    );
  } else {
    process.stdout.write(`host version:   ${installedHostVersion}\n`);
  }
  const configFile = writeAdapterConfig(projectRoot, adapterConfig);
  const explicitCliPath = parsed.flags.get('cli-path')?.trim();
  if (explicitCliPath && !existsSync(explicitCliPath)) {
    throw new UsageError('cannot resolve the Assay CLI path; pass --cli-path <packages/cli/dist/index.js>');
  }
  const invocation = resolveCliInvocation({ cliPath: explicitCliPath });
  const hookCli = `${cliQuotedCommand(invocation)} hook claude`;
  process.stdout.write(`adapter config: ${configFile}\n`);
  process.stdout.write(`mode:           ${mode} (default audit; enforce requires P2-A sign-off)\n`);
  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    process.stderr.write('warning: the Pack is not frozen/qualified; Stop verification will fail until it is approved\n');
  }
  // The Stop hook must outlive the slowest Pack check, otherwise a slow test
  // suite gets killed by the host before verification can return a verdict.
  const slowestCheckSeconds = Math.max(0, ...pack.checks.map((check) => check.timeout_seconds));
  const stopTimeoutSeconds = Math.min(900, Math.max(120, slowestCheckSeconds + 60));
  const allEvents = parsed.booleans.has('all-events');
  const hookOptions = { allEvents, stopTimeoutSeconds };
  if (parsed.booleans.has('write')) {
    const settingsFile = writeHookSettingsCommand(projectRoot, hookCli, hookOptions);
    process.stdout.write(`hook settings: ${settingsFile}\n`);
    process.stdout.write(
      `hook events:   ${allEvents ? 'Stop + prompt/tool/session audit events' : 'Stop only'} (timeout ${stopTimeoutSeconds}s)\n`,
    );
  } else {
    process.stdout.write('Claude Code hook settings snippet (merge into .claude/settings.json, or rerun with --write):\n');
    process.stdout.write(`${JSON.stringify(hookSettingsSnippetForCommand(hookCli, hookOptions), null, 2)}\n`);
  }
  const sample = readFileSync(configFile, 'utf8').trim();
  process.stdout.write(`config document:\n${sample}\n`);
  return 0;
}

export async function commandMcpServe(cwd: string, workspace?: string): Promise<number> {
  const root = workspace ? path.resolve(cwd, workspace) : cwd;
  let config: ResolvedConfig | null = null;
  try {
    config = loadConfig(root);
  } catch {
    config = null;
  }
  const store = config ? new Store(config.database) : null;
  try {
    await runMcpServer({
      context: {
        cwd: root,
        config: config
          ? {
              database: config.database,
              evidenceDir: config.evidenceDir,
              workspaceRoots: config.workspaceRoots,
              ...(config.judge ? { judge: config.judge } : {}),
            }
          : null,
        store,
      },
      input: process.stdin,
      output: process.stdout,
    });
    return 0;
  } finally {
    store?.close();
  }
}

export async function commandGitHookInstall(cwd: string, parsed: ParsedArgs): Promise<number> {
  let config: ResolvedConfig;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    if (error instanceof ConfigError) throw new UsageError(`${error.message}; run "assay init" first`);
    throw error;
  }
  const projectRoot = path.dirname(config.path);
  const packPath = findProjectPack(projectRoot);
  if (!packPath) throw new UsageError('no frozen Pack found; run "assay start" first');
  const explicitCliPath = parsed.flags.get('cli-path')?.trim();
  if (explicitCliPath && !existsSync(explicitCliPath)) {
    throw new UsageError('cannot resolve the Assay CLI path; pass --cli-path <path>');
  }
  const invocation = resolveCliInvocation({ cliPath: explicitCliPath });
  const hook = parsed.booleans.has('pre-commit') ? 'pre-commit' : 'pre-push';
  const packRelative = path.relative(config.directory, canonicalPath(packPath)).split(path.sep).join('/');
  const result = await installGitHook({
    projectRoot,
    invocation,
    hook,
    packRelative,
    force: parsed.booleans.has('force'),
  });
  process.stdout.write(`git hook:      ${result.file} (${result.action})\n`);
  process.stdout.write(`pack:          ${packRelative}\n`);
  process.stdout.write('mode:          enforce (blocks on FAILED / UNKNOWN / tool error)\n');
  process.stdout.write('bypass:        git push --no-verify (documented; CI still enforces)\n');
  return 0;
}