/**
 * Assay (符验) × DeepSeek Harness (dsh) Cordis plugin.
 *
 * DeepSeek Harness is an "everything is a plugin" agent harness: plugins export
 * `apply(ctx)` and register listeners for the `agent/*` lifecycle events. This
 * plugin is a thin adapter that never implements verification logic itself:
 *
 * - `agent/created` records a `task.started` event.
 * - `agent/turn-stopping` is the completion boundary (serial, awaited). The
 *   plugin reads the session log, records `agent.completion_requested`, runs
 *   `assay gate run` for the project Pack and maps the gate decision:
 *   PASS -> allow, FAILED (`deny_continue`) -> `agent.steer(message)`, which
 *   makes the driver run another step in the same context with the missing
 *   conditions, UNKNOWN (`request_review`) -> allow without claiming verified.
 *   Read-only turns (no mutating tool calls) skip the Pack gate and run the
 *   answer-verification lane only, mirroring the Claude Code adapter.
 * - `agent/disposed` records a `session.ended` event.
 *
 * Per-project settings live in `<session cwd>/.assay/deepseek-harness.json`.
 * Without that file the plugin does nothing (L1 skill/MCP/git paths still work)
 * and never claims a completion was verified.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const name = 'assay-deepseek-harness';
export const inject = [] as const;

export const HOST = 'deepseek-harness';
export const ADAPTER_VERSION = '0.1.0';
export const ADAPTER_NAME = '@assay/adapter-deepseek-harness';

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_FEEDBACK_CHARS = 6000;

/**
 * DSH built-in tools that never mutate the workspace. Any other tool (edit,
 * write, apply_patch, bash, pwsh, MCP tools, unknown tools) makes the turn a
 * coding turn that must pass the project Pack gate.
 */
const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'skill',
  'web_search',
  'web_fetch',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'ask_user_question',
]);

export interface DshVersionRange {
  min: string;
  max_exclusive: string;
}

export interface DshConfig {
  assay_cli: string;
  assay_command: string[] | null;
  node: string;
  project_root: string;
  task_id: string;
  pack: string;
  workspace: string;
  mode: 'audit' | 'enforce';
  repo_id: string;
  timeout_seconds: number;
  answer_verify: boolean;
  dsh_version: string;
  dsh_version_range: DshVersionRange | null;
}

export interface DshLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface AssayProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface DshRuntime {
  now(): string;
  loadConfig(cwd: string): DshConfig | null;
  runAssay(config: DshConfig, args: string[], inputText?: string): Promise<AssayProcessResult>;
  logger: DshLogger;
}

export interface DshContentBlock {
  type?: unknown;
  text?: unknown;
  [key: string]: unknown;
}

export interface DshMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  source?: { kind?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

export interface DshEventEnvelope {
  type?: unknown;
  seq?: unknown;
  data?: unknown;
  [key: string]: unknown;
}

export interface DshSessionLike {
  id?: unknown;
  header?: { cwd?: unknown; [key: string]: unknown };
  readEvents?: () => Promise<readonly DshEventEnvelope[]>;
  snapshotEvents?: (...args: unknown[]) => readonly DshEventEnvelope[];
  ownEvents?: () => readonly DshEventEnvelope[];
  deriveMessages?: () => DshMessage[];
  events?: readonly DshEventEnvelope[];
}

export interface DshUserMessage {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: string };
}

export interface DshAgentLike {
  id?: unknown;
  session?: DshSessionLike;
  steer?: (message: DshUserMessage) => void;
}

export interface DshMissingCondition {
  check_id?: string;
  criterion_id?: string;
  expected?: string;
  actual?: string;
  execution_status?: string;
  reason?: string;
  evidence_refs?: string[];
  [key: string]: unknown;
}

export interface DshGateFeedback {
  display_label?: string;
  summary?: string;
  missing_conditions?: DshMissingCondition[];
  next_action?: string;
  [key: string]: unknown;
}

export interface DshGateDecision {
  action?: string;
  mode?: string;
  enforced?: boolean;
  verdict?: string;
  completion_status?: string;
  remediation_round?: number;
  feedback?: DshGateFeedback;
  [key: string]: unknown;
}

export interface DshEventDocument {
  event_id: string;
  idempotency_key: string;
  host: string;
  host_version: string;
  adapter_version: string;
  kind: string;
  occurred_at: string;
  session_id: string;
  task_id: string;
  goal_revision: number;
  payload: Record<string, unknown>;
}

export interface TurnSnapshot {
  question: string;
  answer: string;
  read_only: boolean;
  assistant_count: number;
  tool_names: string[];
}

export type TurnStoppingAction = 'allow' | 'block' | 'request_review' | 'unverified' | 'refused' | 'error';

export interface TurnStoppingOutcome {
  ran: boolean;
  refused: boolean;
  duplicate: boolean;
  conflict: boolean;
  fault: boolean;
  degraded: boolean;
  verdict: 'PASS' | 'FAILED' | 'UNKNOWN' | null;
  action: TurnStoppingAction;
  enforced: boolean;
  steered: boolean;
  read_only: boolean;
  completion_status: string | null;
  run_id: string | null;
  completion_request_id: string | null;
  feedback: { summary: string; missing_conditions: DshMissingCondition[] } | null;
  message: string;
  answer: Record<string, unknown> | null;
}

export interface DshPluginConfig {
  config_path?: string;
  configPath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(entries.map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

/** Canonical JSON digest identical to `@assay/core`'s `sha256`. */
function sha256(value: unknown): string {
  const input = typeof value === 'string' ? value : JSON.stringify(normalize(value));
  return `sha256:${createHash('sha256').update(input).digest('hex')}`;
}

function defaultLogger(): DshLogger {
  return {
    info: (message) => console.info(message),
    warn: (message) => console.warn(message),
  };
}

function lastNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.length > 0 ? (lines[lines.length - 1] as string) : null;
}

function parseLastJsonLine(stdout: string): unknown {
  const line = lastNonEmptyLine(stdout);
  if (line === null) return null;
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}

function versionTuple(value: string): number[] | null {
  const match = value.match(/\b(\d+(?:\.\d+)*)\b/);
  if (!match?.[1]) return null;
  return match[1].split('.').map((part) => Number(part));
}

export function isVersionSupported(version: string, range: DshVersionRange): boolean {
  const current = versionTuple(version);
  const minimum = versionTuple(range.min);
  const maximum = versionTuple(range.max_exclusive);
  if (current === null || minimum === null || maximum === null) return false;
  const width = Math.max(current.length, minimum.length, maximum.length);
  const pad = (parts: number[]): number[] => [...parts, ...new Array<number>(width - parts.length).fill(0)];
  const cur = pad(current);
  const min = pad(minimum);
  const max = pad(maximum);
  const compare = (left: number[], right: number[]): number => {
    for (let index = 0; index < width; index += 1) {
      const l = left[index] as number;
      const r = right[index] as number;
      if (l !== r) return l - r;
    }
    return 0;
  };
  return compare(cur, min) >= 0 && compare(cur, max) < 0;
}

export function resolveConfigPath(cwd: string, explicitPath?: string): string | null {
  const explicit = explicitPath?.trim();
  if (explicit) return path.resolve(cwd, explicit);
  const candidate = path.join(cwd, '.assay', 'deepseek-harness.json');
  return existsSync(candidate) ? candidate : null;
}

export function loadDshConfig(cwd: string, explicitPath?: string, logger: DshLogger = defaultLogger()): DshConfig | null {
  const file = resolveConfigPath(cwd, explicitPath);
  if (file === null || !existsSync(file)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) throw new Error('config must be a JSON object');
    const rawCommand = raw.assay_command;
    let assayCommand: string[] | null = null;
    if (rawCommand !== undefined && rawCommand !== null) {
      if (
        !Array.isArray(rawCommand) ||
        rawCommand.length === 0 ||
        !rawCommand.every((part) => typeof part === 'string' && part.length > 0)
      ) {
        throw new Error('assay_command must be a non-empty list of strings');
      }
      assayCommand = rawCommand.map(String);
    }
    const rawRange = raw.dsh_version_range;
    let versionRange: DshVersionRange | null = null;
    if (rawRange !== undefined && rawRange !== null) {
      if (!isRecord(rawRange)) throw new Error('dsh_version_range must be an object');
      if (typeof rawRange.min !== 'string' || typeof rawRange.max_exclusive !== 'string') {
        throw new Error('dsh_version_range requires string min and max_exclusive');
      }
      versionRange = { min: rawRange.min, max_exclusive: rawRange.max_exclusive };
    }
    const mode = String(raw.mode ?? 'audit');
    if (mode !== 'audit' && mode !== 'enforce') throw new Error('mode must be audit or enforce');
    const assayCli = typeof raw.assay_cli === 'string' ? raw.assay_cli : '';
    if (assayCli.length === 0 && assayCommand === null) {
      throw new Error('assay_cli or assay_command is required');
    }
    const timeout = Number(raw.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS);
    const str = (value: unknown, fallback: string): string =>
      typeof value === 'string' && value.length > 0 ? value : fallback;
    return {
      assay_cli: assayCli,
      assay_command: assayCommand,
      node: str(raw.node, 'node'),
      project_root: str(raw.project_root, cwd),
      task_id: str(raw.task_id, 'deepseek-harness-task'),
      pack: str(raw.pack, 'pack.yaml'),
      workspace: str(raw.workspace, '.'),
      mode,
      repo_id: str(raw.repo_id, 'default'),
      timeout_seconds: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_SECONDS,
      answer_verify: raw.answer_verify !== false,
      dsh_version: str(raw.dsh_version, 'unknown'),
      dsh_version_range: versionRange,
    };
  } catch (error) {
    logger.warn(`Assay: cannot load ${file}: ${describeError(error)}`);
    return null;
  }
}

function quoteWindowsArg(value: string): string {
  return /[\s"]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

function runProcess(
  command: string[],
  cwd: string,
  inputText: string | null,
  timeoutMs: number,
): Promise<AssayProcessResult> {
  return new Promise((resolve) => {
    const [bin, ...args] = command;
    if (!bin) {
      resolve({ code: null, stdout: '', stderr: '', error: 'empty Assay command' });
      return;
    }
    let child;
    try {
      const needsCmdShim = process.platform === 'win32' && bin !== 'node' && !/\.exe$/i.test(bin);
      if (needsCmdShim) {
        const line = [bin, ...args].map(quoteWindowsArg).join(' ');
        child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      }
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: describeError(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: AssayProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Best-effort kill; the settled guard keeps the first result.
      }
      finish({ code: null, stdout, stderr, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once('error', (error: Error) => {
      finish({ code: null, stdout, stderr, error: error.message });
    });
    child.once('close', (code: number | null) => {
      finish({ code, stdout, stderr });
    });
    try {
      child.stdin?.end(inputText ?? undefined);
    } catch {
      // A process that exits before reading stdin still settles via close/error.
    }
  });
}

export function createNodeRuntime(
  options: Partial<DshRuntime> & { explicitConfigPath?: string } = {},
): DshRuntime {
  const logger = options.logger ?? defaultLogger();
  return {
    now: options.now ?? (() => new Date().toISOString()),
    loadConfig:
      options.loadConfig ??
      ((cwd) => loadDshConfig(cwd, options.explicitConfigPath, logger)),
    runAssay:
      options.runAssay ??
      ((config, args, inputText) => {
        const prefix = config.assay_command ?? [config.node, config.assay_cli];
        return runProcess(
          [...prefix, ...args],
          config.project_root,
          inputText ?? null,
          config.timeout_seconds * 1000,
        );
      }),
    logger,
  };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Project the session log onto the facts one completion boundary needs: the
 * last human question, the final assistant answer of `turn`, how many
 * assistant messages this turn has committed (the remediation attempt counter)
 * and which tools the turn called.
 */
export function extractTurnSnapshot(events: readonly DshEventEnvelope[], turn: number): TurnSnapshot {
  let question = '';
  let answer = '';
  let assistantCount = 0;
  const toolNames: string[] = [];
  for (const event of events) {
    if (!isRecord(event)) continue;
    const data = isRecord(event.data) ? event.data : {};
    const eventTurn = typeof data.turn === 'number' && Number.isFinite(data.turn) ? data.turn : null;
    const inTurn = eventTurn === null || eventTurn === turn;
    if (event.type === 'user/message') {
      const source = isRecord(data.source) ? data.source : {};
      if (source.kind === 'user') {
        const text = extractText(data.content);
        if (text.length > 0) question = text;
      }
    } else if (event.type === 'assistant/message') {
      const message = isRecord(data.message) ? data.message : {};
      const text = extractText(message.content);
      if (inTurn) {
        assistantCount += 1;
        if (text.length > 0) answer = text;
      }
    } else if (event.type === 'tool/call') {
      if (inTurn && typeof data.name === 'string') toolNames.push(data.name);
    }
  }
  return {
    question,
    answer,
    read_only: toolNames.every((toolName) => READ_ONLY_TOOL_NAMES.has(toolName)),
    assistant_count: assistantCount,
    tool_names: toolNames,
  };
}

async function readSessionEvents(session: DshSessionLike | undefined): Promise<DshEventEnvelope[]> {
  if (!session) return [];
  try {
    if (typeof session.readEvents === 'function') {
      const events = await session.readEvents();
      if (Array.isArray(events)) return [...events];
    }
  } catch {
    // Fall through to the synchronous accessors.
  }
  try {
    if (typeof session.ownEvents === 'function') {
      const events = session.ownEvents();
      if (Array.isArray(events)) return [...events];
    }
  } catch {
    // Fall through to snapshotEvents.
  }
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      if (Array.isArray(events)) return [...events];
    }
  } catch {
    // Fall through to a plain events array.
  }
  return Array.isArray(session.events) ? [...session.events] : [];
}

function sessionIdOf(agent: DshAgentLike): string {
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  const sessionId = agent.session?.id;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'unknown';
}

function sessionCwd(agent: DshAgentLike): string | null {
  const cwd = agent.session?.header?.cwd;
  return typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : null;
}

export function completionRequestIdFor(sessionId: string, turn: number, snapshot: TurnSnapshot): string {
  const material = {
    host: HOST,
    session_id: sessionId,
    turn,
    assistant_count: snapshot.assistant_count,
    final_answer_digest: sha256(snapshot.answer),
  };
  return `dsh_${sha256(material).slice('sha256:'.length, 'sha256:'.length + 32)}`;
}

function completionIdempotencyKey(config: DshConfig, completionRequestId: string): string {
  return sha256({
    version: 1,
    task_id: config.task_id,
    goal_revision: 1,
    pack_id: null,
    pack_revision: null,
    pack_digest: null,
    completion_request_id: completionRequestId,
  });
}

function buildEvent(
  config: DshConfig,
  kind: string,
  payload: Record<string, unknown>,
  sessionId: string,
  occurredAt: string,
  idempotencyKey: string,
): DshEventDocument {
  const payloadDigest = sha256({ version: 1, payload });
  const eventId = `evt_${sha256({
    version: 1,
    host: HOST,
    session_id: sessionId,
    kind,
    payload_digest: payloadDigest,
  }).slice('sha256:'.length)}`;
  return {
    event_id: eventId,
    idempotency_key: idempotencyKey,
    host: HOST,
    host_version: config.dsh_version,
    adapter_version: ADAPTER_VERSION,
    kind,
    occurred_at: occurredAt,
    session_id: sessionId,
    task_id: config.task_id,
    goal_revision: 1,
    payload,
  };
}

export function createCompletionEvent(
  config: DshConfig,
  sessionId: string,
  turn: number,
  snapshot: TurnSnapshot,
  occurredAt: string = new Date().toISOString(),
): DshEventDocument {
  const completionRequestId = completionRequestIdFor(sessionId, turn, snapshot);
  const payload = {
    completion_request_id: completionRequestId,
    turn,
    attempt: snapshot.assistant_count,
    read_only: snapshot.read_only,
    final_answer_digest: sha256(snapshot.answer),
    tool_names_digest: sha256(snapshot.tool_names),
    tool_call_count: snapshot.tool_names.length,
  };
  return buildEvent(
    config,
    'agent.completion_requested',
    payload,
    sessionId,
    occurredAt,
    completionIdempotencyKey(config, completionRequestId),
  );
}

type EventIngestStatus = 'accepted' | 'duplicate' | 'conflict' | 'error';

async function recordEvent(
  runtime: DshRuntime,
  config: DshConfig,
  event: DshEventDocument,
  idempotencyKey = event.idempotency_key,
): Promise<EventIngestStatus> {
  const outbound = { ...event, idempotency_key: idempotencyKey };
  let result: AssayProcessResult;
  try {
    result = await runtime.runAssay(config, ['event', 'record'], JSON.stringify(outbound));
  } catch (error) {
    runtime.logger.warn(`Assay: event record error: ${describeError(error)}`);
    return 'error';
  }
  if (result.error) {
    runtime.logger.warn(`Assay: event record error: ${result.error}`);
    return 'error';
  }
  if (result.code === 2) {
    runtime.logger.warn(
      `Assay: protocol event conflict for ${event.event_id}; the stored event is kept (未验证)`,
    );
    return 'conflict';
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    runtime.logger.warn(`Assay: event record failed (${String(result.code)}): ${detail}`);
    return 'error';
  }
  const parsed = parseLastJsonLine(result.stdout);
  if (isRecord(parsed)) {
    if (parsed.status === 'conflict') return 'conflict';
    if (parsed.status === 'duplicate') return 'duplicate';
  }
  return 'accepted';
}

export function formatFeedback(decision: DshGateDecision): string {
  const feedback = isRecord(decision.feedback) ? decision.feedback : {};
  const lines: string[] = [];
  const label = typeof feedback.display_label === 'string' ? feedback.display_label : '';
  lines.push(`Assay 完成门禁：${label}`.trim());
  if (typeof feedback.summary === 'string' && feedback.summary.length > 0) lines.push(feedback.summary);
  const missing = Array.isArray(feedback.missing_conditions) ? feedback.missing_conditions : [];
  if (missing.length > 0) {
    lines.push('缺失条件：');
    for (const item of missing.slice(0, 10)) {
      const condition = isRecord(item) ? item : {};
      const refs = Array.isArray(condition.evidence_refs) ? condition.evidence_refs.map(String) : [];
      const evidence = refs.length > 0 ? `；证据 ${refs.slice(0, 5).join(', ')}` : '';
      lines.push(
        `- ${String(condition.check_id ?? '')}：期望 ${String(condition.expected ?? '')}，` +
          `实际 ${String(condition.actual ?? '')}/${String(condition.execution_status ?? '')}；` +
          `${String(condition.reason ?? '').slice(0, 500)}${evidence}`,
      );
    }
  }
  const nextAction = typeof feedback.next_action === 'string' ? feedback.next_action : '';
  lines.push(`下一步：${nextAction}`);
  return lines.join('\n').trim().slice(0, MAX_FEEDBACK_CHARS);
}

function emptyOutcome(): TurnStoppingOutcome {
  return {
    ran: false,
    refused: false,
    duplicate: false,
    conflict: false,
    fault: false,
    degraded: false,
    verdict: null,
    action: 'allow',
    enforced: false,
    steered: false,
    read_only: true,
    completion_status: null,
    run_id: null,
    completion_request_id: null,
    feedback: null,
    message: '',
    answer: null,
  };
}

interface GateResponse {
  run_id?: string;
  reused?: boolean;
  verdict?: string;
  decision?: DshGateDecision;
  [key: string]: unknown;
}

async function runGate(
  runtime: DshRuntime,
  config: DshConfig,
  completionRequestId: string,
): Promise<GateResponse | null> {
  const args = [
    'gate',
    'run',
    '--pack',
    config.pack,
    '--workspace',
    config.workspace,
    '--mode',
    config.mode,
    '--host',
    HOST,
    '--completion-request-id',
    completionRequestId,
    '--repo',
    config.repo_id,
    '--json',
  ];
  let result: AssayProcessResult;
  try {
    result = await runtime.runAssay(config, args);
  } catch (error) {
    runtime.logger.warn(`Assay: gate invocation failed, 未强制/未验证: ${describeError(error)}`);
    return null;
  }
  if (result.error) {
    runtime.logger.warn(`Assay: gate invocation failed, 未强制/未验证: ${result.error}`);
    return null;
  }
  const parsed = parseLastJsonLine(result.stdout);
  if (parsed === null) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    runtime.logger.warn(
      `Assay: gate produced no JSON (exit ${String(result.code)}), 未强制/未验证: ${detail}`,
    );
    return null;
  }
  if (!isRecord(parsed)) {
    runtime.logger.warn('Assay: gate JSON is not an object, 未强制/未验证');
    return null;
  }
  if (result.code !== 0 && result.code !== 1 && result.code !== 2) {
    runtime.logger.warn(`Assay: gate tool error (exit ${String(result.code)}), 未强制/未验证`);
    return null;
  }
  return parsed as GateResponse;
}

async function runAnswerGate(
  runtime: DshRuntime,
  config: DshConfig,
  question: string,
  answer: string,
): Promise<Record<string, unknown> | null> {
  if (!question.trim() || !answer.trim()) return null;
  let result: AssayProcessResult;
  try {
    result = await runtime.runAssay(
      config,
      ['answer', 'verify', '--workspace', config.workspace, '--json'],
      JSON.stringify({ question, answer }),
    );
  } catch (error) {
    runtime.logger.warn(`Assay: answer verification invocation failed, 未验证: ${describeError(error)}`);
    return null;
  }
  if (result.error) {
    runtime.logger.warn(`Assay: answer verification invocation failed, 未验证: ${result.error}`);
    return null;
  }
  const parsed = parseLastJsonLine(result.stdout);
  if (!isRecord(parsed)) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    runtime.logger.warn(`Assay: answer verification produced no JSON, 未验证: ${detail}`);
    return null;
  }
  if (parsed.status === 'JUDGE_REQUIRED') {
    runtime.logger.info(
      'Assay: answer verification needs a fresh-conversation host judge (JUDGE_REQUIRED); not auto-judged',
    );
    return parsed;
  }
  if (parsed.verdict === 'PASS') {
    runtime.logger.info(`Assay: answer verified (run ${String(parsed.run_id ?? '')})`);
  } else {
    runtime.logger.warn(
      `Assay: answer verification ${String(parsed.verdict ?? 'UNKNOWN')} (run ${String(parsed.run_id ?? '')}); this reply is not verified`,
    );
  }
  return parsed;
}

function createSteerMessage(text: string): DshUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'assay' },
  };
}

export interface SessionCreatedPayloadLike {
  agent?: DshAgentLike;
  source?: unknown;
}

export async function handleSessionCreated(
  payload: SessionCreatedPayloadLike,
  runtime: DshRuntime,
): Promise<void> {
  const agent = payload?.agent;
  if (!agent) return;
  const cwd = sessionCwd(agent);
  if (cwd === null) return;
  const config = runtime.loadConfig(cwd);
  if (config === null) return;
  const sessionId = sessionIdOf(agent);
  const event = buildEvent(
    config,
    'task.started',
    { source: typeof payload.source === 'string' ? payload.source : 'unknown' },
    sessionId,
    runtime.now(),
    '',
  );
  await recordEvent(runtime, config, event, event.event_id);
}

export async function handleSessionDisposed(
  payload: { agent?: DshAgentLike },
  runtime: DshRuntime,
): Promise<void> {
  const agent = payload?.agent;
  if (!agent) return;
  const cwd = sessionCwd(agent);
  if (cwd === null) return;
  const config = runtime.loadConfig(cwd);
  if (config === null) return;
  const sessionId = sessionIdOf(agent);
  const event = buildEvent(
    config,
    'session.ended',
    { reason: 'disposed' },
    sessionId,
    runtime.now(),
    '',
  );
  await recordEvent(runtime, config, event, event.event_id);
}

export interface TurnStoppingPayloadLike {
  agent?: DshAgentLike;
  turn?: unknown;
  signal?: unknown;
}

export async function handleTurnStopping(
  payload: TurnStoppingPayloadLike,
  runtime: DshRuntime,
): Promise<TurnStoppingOutcome> {
  const outcome = emptyOutcome();
  const agent = payload?.agent;
  if (!agent || typeof agent !== 'object') return outcome;
  const cwd = sessionCwd(agent);
  if (cwd === null) return outcome;
  const config = runtime.loadConfig(cwd);
  if (config === null) return outcome;

  if (config.dsh_version_range !== null && !isVersionSupported(config.dsh_version, config.dsh_version_range)) {
    const message =
      `Assay: DeepSeek Harness 版本 ${config.dsh_version} 超出声明范围 ` +
      `>=${config.dsh_version_range.min} <${config.dsh_version_range.max_exclusive}，适配器拒绝加载（未验证）`;
    runtime.logger.warn(message);
    return { ...outcome, refused: true, action: 'refused', message };
  }

  const sessionId = sessionIdOf(agent);
  const turn = typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : 0;
  const events = await readSessionEvents(agent.session);
  const snapshot = extractTurnSnapshot(events, turn);
  const completionRequestId = completionRequestIdFor(sessionId, turn, snapshot);
  const event = createCompletionEvent(config, sessionId, turn, snapshot, runtime.now());
  const ingest = await recordEvent(runtime, config, event);
  if (ingest === 'conflict') {
    const message = '协议冲突：同一事件键的负载摘要不一致，拒绝处理（未验证）';
    runtime.logger.warn(`Assay: ${message}`);
    return {
      ...outcome,
      conflict: true,
      verdict: 'UNKNOWN',
      action: 'allow',
      read_only: snapshot.read_only,
      completion_request_id: completionRequestId,
      message,
    };
  }
  const duplicate = ingest === 'duplicate';

  let answer: Record<string, unknown> | null = null;
  if (config.answer_verify && snapshot.question.length > 0 && snapshot.answer.length > 0) {
    answer = await runAnswerGate(runtime, config, snapshot.question, snapshot.answer);
  }

  if (snapshot.read_only) {
    return {
      ...outcome,
      duplicate,
      action: 'allow',
      read_only: true,
      completion_request_id: completionRequestId,
      answer,
      message:
        answer && answer.verdict === 'PASS'
          ? '回复验证 PASS（只读轮次，未运行项目 Pack 门禁）'
          : '只读轮次：未运行项目 Pack 门禁（未验证）',
    };
  }

  const gate = await runGate(runtime, config, completionRequestId);
  if (gate === null) {
    const message = '门禁故障，未强制/未验证';
    runtime.logger.warn(`Assay: ${message}`);
    return {
      ...outcome,
      ran: true,
      duplicate,
      fault: true,
      verdict: 'UNKNOWN',
      action: 'allow',
      read_only: false,
      completion_request_id: completionRequestId,
      answer,
      message,
    };
  }

  const decision: DshGateDecision = isRecord(gate.decision) ? gate.decision : {};
  const rawVerdict = typeof decision.verdict === 'string' ? decision.verdict : gate.verdict;
  const verdict: TurnStoppingOutcome['verdict'] =
    rawVerdict === 'PASS' || rawVerdict === 'FAILED' || rawVerdict === 'UNKNOWN' ? rawVerdict : null;
  const feedback = isRecord(decision.feedback)
    ? {
        summary: typeof decision.feedback.summary === 'string' ? decision.feedback.summary : '',
        missing_conditions: Array.isArray(decision.feedback.missing_conditions)
          ? (decision.feedback.missing_conditions as DshMissingCondition[])
          : [],
      }
    : null;
  const base: TurnStoppingOutcome = {
    ...outcome,
    ran: true,
    duplicate: duplicate || gate.reused === true,
    verdict,
    enforced: decision.enforced === true,
    read_only: false,
    completion_status: typeof decision.completion_status === 'string' ? decision.completion_status : null,
    run_id: typeof gate.run_id === 'string' ? gate.run_id : null,
    completion_request_id: completionRequestId,
    feedback,
    answer,
  };
  const action = typeof decision.action === 'string' ? decision.action : '';

  if (action === 'deny_continue') {
    const reason = formatFeedback(decision);
    if (typeof agent.steer !== 'function') {
      const message = `未强制/未验证：宿主未提供 agent.steer，无法回到同一上下文修复。${feedback?.summary ?? ''}`;
      runtime.logger.warn(`Assay: ${message}`);
      return { ...base, action: 'allow', enforced: false, degraded: true, message };
    }
    try {
      agent.steer(createSteerMessage(reason));
    } catch (error) {
      const message = `Assay: steer 调用失败，未强制/未验证：${describeError(error)}`;
      runtime.logger.warn(message);
      return { ...base, action: 'allow', enforced: false, degraded: true, fault: true, message };
    }
    runtime.logger.info('Assay: 验证失败，已通过 agent.steer() 回到同一上下文继续修复');
    return { ...base, action: 'block', steered: true, message: reason };
  }
  if (action === 'request_review') {
    const message = '未验证，需人工确认（轮次放行，但完成未验证）';
    runtime.logger.warn(`Assay: ${message}`);
    return { ...base, action: 'request_review', message };
  }
  if (action === 'allow') {
    const verified = decision.verdict === 'PASS' && base.completion_status === 'verified';
    const label = typeof decision.feedback?.display_label === 'string' ? decision.feedback.display_label : '';
    const message = verified ? label || '已验证（PASS）' : `${label || '未强制/未验证'}；完成未验证`;
    if (verified) runtime.logger.info(`Assay: ${message}`);
    else runtime.logger.warn(`Assay: ${message}`);
    return { ...base, action: 'allow', message };
  }
  const message = `Assay: 未知门禁动作 ${action || '<empty>'}，未强制/未验证`;
  runtime.logger.warn(message);
  return { ...base, action: 'unverified', enforced: false, message };
}

export interface CordisContextLike {
  on(event: string, listener: (...args: never[]) => unknown): void;
  get?(name: string): unknown;
}

export function isRootAgent(ctx: CordisContextLike, agent: DshAgentLike): boolean {
  try {
    const agents = ctx.get?.('agents') as { rootOf?: (value: unknown) => unknown } | undefined;
    if (agents && typeof agents.rootOf === 'function') {
      return agents.rootOf(agent) === agent;
    }
  } catch {
    // Without a resolvable subagent tree, treat the agent as the root.
  }
  return true;
}

export function apply(ctx: CordisContextLike, config: DshPluginConfig = {}): void {
  if (!ctx || typeof ctx.on !== 'function') return;
  const explicitConfigPath = config.config_path ?? config.configPath;
  const runtime = createNodeRuntime({ explicitConfigPath });

  ctx.on('agent/created', async (payload: SessionCreatedPayloadLike) => {
    try {
      if (!payload?.agent || !isRootAgent(ctx, payload.agent)) return;
      await handleSessionCreated(payload, runtime);
    } catch (error) {
      runtime.logger.warn(`Assay: session start hook error: ${describeError(error)}`);
    }
  });

  ctx.on('agent/turn-stopping', async (payload: TurnStoppingPayloadLike) => {
    try {
      if (!payload?.agent || !isRootAgent(ctx, payload.agent)) return;
      await handleTurnStopping(payload, runtime);
    } catch (error) {
      runtime.logger.warn(`Assay: turn-stopping hook error (未验证): ${describeError(error)}`);
    }
  });

  ctx.on('agent/disposed', (payload: { agent?: DshAgentLike }) => {
    try {
      if (!payload?.agent || !isRootAgent(ctx, payload.agent)) return;
      void handleSessionDisposed(payload, runtime).catch((error: unknown) => {
        runtime.logger.warn(`Assay: session end hook error: ${describeError(error)}`);
      });
    } catch (error) {
      runtime.logger.warn(`Assay: session end hook error: ${describeError(error)}`);
    }
  });

  runtime.logger.info(`Assay: DeepSeek Harness adapter registered (${ADAPTER_VERSION})`);
}
