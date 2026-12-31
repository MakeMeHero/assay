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

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  HOST_PROTOCOL_VERSION,
  isProtocolCompatible,
  parseLastJsonLine,
  resolveAssayCli,
  runAssayCli,
  runJudgeRoundTrip,
  type ResolvedAssayCli,
} from '@assay/adapter-runtime';

export const name = 'assay-deepseek-harness';
export const inject = [] as const;

export const HOST = 'deepseek-harness';
export const ADAPTER_VERSION = '0.1.0';
export const ADAPTER_NAME = '@assay/adapter-deepseek-harness';

const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_ANSWER_VERIFY_TIMEOUT_SECONDS = 60;
const ANSWER_GATE_SKIP_CACHE_TTL_MS = 5 * 60 * 1000;
// Only deterministic unavailability (bad config/workspace) may be cached for
// the session; a transient timeout or crash must be retried on the next reply.
const DETERMINISTIC_ANSWER_SKIP_CODES = new Set([
  'CONFIG_NOT_FOUND',
  'INVALID_CONFIG',
  'WORKSPACE_INVALID',
  'WORKSPACE_OUTSIDE_ROOTS',
]);
const MAX_FEEDBACK_CHARS = 6000;
const WORKBENCH_ROUTE_PATH = '/api/assay-workbench/overview';
const ASSAY_SETTINGS_ROUTE_PATH = '/api/assay-settings';
const WORKBENCH_PROJECTS_FILE = 'projects.json';
const JUDGE_SETTINGS_FILE = 'judge-settings.json';
const JUDGE_PROBE_TIMEOUT_MS = 15000;
const JUDGE_CALL_TIMEOUT_MS = 60000;
const JUDGE_MAX_TOKENS = 8192;
const JUDGE_PROBE_MAX_TOKENS = 2048;
const WORKBENCH_MAX_PROJECTS = 100;
const WORKBENCH_QUESTION_PREVIEW_CHARS = 500;
const WORKBENCH_SUMMARY_CHARS = 500;
const WORKBENCH_CACHE_TTL_MS = 5000;
const WORKBENCH_CACHE_MAX_ENTRIES = 200;
const WORKBENCH_MAX_CONCURRENCY = 4;
const WORKBENCH_QUERY_TIMEOUT_SECONDS = 20;
const WORKBENCH_CLI_LIMIT = 500;
const WORKBENCH_DEFAULT_LIMIT = 100;
const WORKBENCH_SEARCH_MAX_CHARS = 200;
const WORKBENCH_QUERY_RANGES = ['today', '7d', '30d', 'all'] as const;
type WorkbenchQueryRange = (typeof WORKBENCH_QUERY_RANGES)[number];
const WORKBENCH_STATUSES = ['PASS', 'FAILED', 'UNKNOWN'] as const;
type WorkbenchVerdict = (typeof WORKBENCH_STATUSES)[number];
const WORKBENCH_KINDS = ['pack', 'answer', 'gate_fault', 'conflict', 'refused'] as const;
type WorkbenchRecordKind = (typeof WORKBENCH_KINDS)[number];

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
  answer_verify_timeout_seconds: number;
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
  runAssay(
    config: DshConfig,
    args: string[],
    inputText?: string,
    options?: { timeoutMs?: number },
  ): Promise<AssayProcessResult>;
  logger: DshLogger;
  workbenchDir?: string;
  explicitConfigPath?: string;
  getLlm?: () => unknown;
  getModelController?: () => unknown;
  getModelSelection?: () => unknown;
  judgeTimeoutMs?: number;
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
  turn_start_seq: number | null;
  question_seq: number | null;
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
  project_root?: string;
  workbench_dir?: string;
  dsh_home?: string;
  judge_timeout_ms?: number;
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
    const timeout = Number(raw.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS);
    const answerTimeout = Number(raw.answer_verify_timeout_seconds ?? DEFAULT_ANSWER_VERIFY_TIMEOUT_SECONDS);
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
      answer_verify_timeout_seconds:
        Number.isFinite(answerTimeout) && answerTimeout > 0 ? answerTimeout : DEFAULT_ANSWER_VERIFY_TIMEOUT_SECONDS,
      dsh_version: str(raw.dsh_version, 'unknown'),
      dsh_version_range: versionRange,
    };
  } catch (error) {
    logger.warn(`Assay: cannot load ${file}: ${describeError(error)}`);
    return null;
  }
}

export interface WorkbenchProjectRegistryEntry {
  project_root: string;
  config_path: string;
  last_used_at: string;
}

export interface WorkbenchProjectRegistry {
  spec_version: '0.1.0';
  projects: WorkbenchProjectRegistryEntry[];
}

export function resolveWorkbenchDir(
  options: { workbenchDir?: string; dshHome?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const explicit = options.workbenchDir?.trim();
  if (explicit) return path.resolve(explicit);
  const env = options.env ?? process.env;
  const configuredHome = options.dshHome?.trim() || env.DSH_HOME?.trim();
  if (configuredHome) return path.join(path.resolve(configuredHome), 'plugins', 'assay');
  return path.join(homedir(), '.dsh', 'plugins', 'assay');
}

function projectRootKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function readWorkbenchProjectRegistry(workbenchDir: string): WorkbenchProjectRegistryEntry[] {
  const file = path.join(path.resolve(workbenchDir), WORKBENCH_PROJECTS_FILE);
  if (!existsSync(file)) return [];
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw) || !Array.isArray(raw.projects)) return [];
    const seen = new Set<string>();
    const entries: WorkbenchProjectRegistryEntry[] = [];
    for (const item of raw.projects) {
      if (!isRecord(item)) continue;
      if (typeof item.project_root !== 'string' || item.project_root.trim().length === 0) continue;
      const root = path.resolve(item.project_root.trim());
      const key = projectRootKey(root);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        project_root: root,
        config_path:
          typeof item.config_path === 'string' && item.config_path.trim().length > 0
            ? item.config_path.trim()
            : path.join(root, '.assay', 'deepseek-harness.json'),
        last_used_at:
          typeof item.last_used_at === 'string' && Number.isFinite(Date.parse(item.last_used_at))
            ? item.last_used_at
            : '',
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function writeWorkbenchProjectRegistry(
  workbenchDir: string,
  entry: WorkbenchProjectRegistryEntry,
): WorkbenchProjectRegistryEntry[] {
  const dir = path.resolve(workbenchDir);
  const file = path.join(dir, WORKBENCH_PROJECTS_FILE);
  const projectRoot = path.resolve(entry.project_root);
  const key = projectRootKey(projectRoot);
  const existing = readWorkbenchProjectRegistry(dir);
  const merged = [
    {
      project_root: projectRoot,
      config_path: path.resolve(entry.config_path),
      last_used_at: entry.last_used_at,
    },
    ...existing.filter((item) => projectRootKey(item.project_root) !== key),
  ]
    .sort((left, right) => right.last_used_at.localeCompare(left.last_used_at))
    .slice(0, WORKBENCH_MAX_PROJECTS);
  const document: WorkbenchProjectRegistry = { spec_version: '0.1.0', projects: merged };
  mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.projects.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is best-effort cleanup; the original error is more useful.
    }
    throw error;
  }
  return merged;
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface JudgeReasoningMeta {
  efforts: Array<{ id: string; name: string }>;
  defaultEffort: string;
}

export interface JudgeCatalogModel {
  id: string;
  name: string;
  description: string;
  reasoning: JudgeReasoningMeta | null;
}

export interface JudgeCatalogGroup {
  id: string;
  name: string;
  models: JudgeCatalogModel[];
}

export interface JudgeCatalogFailure {
  id: string;
  name: string;
  message: string;
}

export interface JudgeModelCatalog {
  groups: JudgeCatalogGroup[];
  defaultSelection: ModelSelection | null;
  failures: JudgeCatalogFailure[];
  catalogError: string;
}

export interface ExternalJudgeSettings {
  useExternalJudge: boolean;
  selection: ModelSelection | null;
}

export interface ExternalJudgeSettingsView {
  useExternalJudge: boolean;
  selection: ModelSelection | null;
  defaultSelection: ModelSelection | null;
  effectiveSelection: ModelSelection | null;
  groups: JudgeCatalogGroup[];
  failures: JudgeCatalogFailure[];
  catalogError: string;
}

export interface JudgeProbeResult {
  ok: boolean;
  message: string;
  status?: number;
  host?: string;
}

export interface DshLlmStreamInput {
  provider: string;
  model: string;
  reasoningEffort?: string;
  system?: string;
  messages: Array<{ role: string; content: Array<{ type: 'text'; text: string }> }>;
  maxTokens?: number;
  signal: AbortSignal;
}

export interface DshLlmLike {
  stream(input: DshLlmStreamInput): AsyncIterable<unknown>;
  listProviders?(): Promise<unknown> | unknown;
  listModels?(providerId: string): Promise<unknown> | unknown;
  resolveModelInfo?(providerId: string, modelId: string): Promise<unknown> | unknown;
}

export interface JudgeCatalogDeps {
  getLlm?: () => unknown;
  getModelController?: () => unknown;
  getModelSelection?: () => unknown;
}

export interface DshJudgeVerdict {
  result: 'PASS' | 'FAIL' | 'UNKNOWN';
  reason: string;
  evidence_refs: string[];
}

export interface DshJudgeJudgment extends DshJudgeVerdict {
  evidence_digest: string;
  model: string;
}

const DEFAULT_EXTERNAL_JUDGE_SETTINGS: ExternalJudgeSettings = {
  useExternalJudge: false,
  selection: null,
};

function judgeSettingsFilePath(workbenchDir: string): string {
  return path.join(path.resolve(workbenchDir), JUDGE_SETTINGS_FILE);
}

export function normalizeModelSelection(value: unknown): ModelSelection | null {
  if (!isRecord(value)) return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (provider.length === 0 || model.length === 0 || provider.length > 200 || model.length > 300) return null;
  const out: ModelSelection = { provider, model };
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim().length > 0) {
    out.reasoningEffort = value.reasoningEffort.trim().slice(0, 100);
  }
  return out;
}

function safeInvoke<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

async function safeAsyncInvoke<T>(fn: () => Promise<T> | T): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

function catalogModelInGroups(
  groups: readonly JudgeCatalogGroup[],
  sel: ModelSelection | null,
): JudgeCatalogModel | null {
  if (sel === null) return null;
  for (const group of groups) {
    if (group.id !== sel.provider) continue;
    const found = group.models.find((item) => item.id === sel.model);
    if (found !== undefined) return found;
  }
  return null;
}

function normalizeReasoningMeta(reasoning: unknown): JudgeReasoningMeta | null {
  if (!isRecord(reasoning) || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return null;
  const efforts = reasoning.efforts
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0)
    .map((entry) => ({
      id: entry.id as string,
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : (entry.id as string),
    }));
  if (efforts.length === 0) return null;
  return {
    efforts,
    defaultEffort: typeof reasoning.defaultEffort === 'string' ? reasoning.defaultEffort : '',
  };
}

export async function buildJudgeModelCatalog(deps: JudgeCatalogDeps = {}): Promise<JudgeModelCatalog> {
  const defaultFromAgent =
    typeof deps.getModelSelection === 'function'
      ? normalizeModelSelection(safeInvoke(deps.getModelSelection, null))
      : null;
  const modelController =
    typeof deps.getModelController === 'function' ? safeInvoke(deps.getModelController, null) : null;
  let catalogErr = '';
  if (isRecord(modelController) && typeof modelController.catalog === 'function') {
    try {
      const rawCatalog: unknown = await (modelController.catalog as () => unknown)();
      if (isRecord(rawCatalog) && Array.isArray(rawCatalog.groups)) {
        const groups = rawCatalog.groups
          .map((group): JudgeCatalogGroup | null => {
            if (!isRecord(group) || typeof group.id !== 'string' || group.id.length === 0) return null;
            const models = (Array.isArray(group.models) ? group.models : [])
              .map((model): JudgeCatalogModel | null => {
                if (!isRecord(model) || typeof model.id !== 'string' || model.id.length === 0) return null;
                return {
                  id: model.id,
                  name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
                  description: typeof model.description === 'string' ? model.description : '',
                  reasoning: normalizeReasoningMeta(model.reasoning),
                };
              })
              .filter((model): model is JudgeCatalogModel => model !== null);
            if (models.length === 0) return null;
            return {
              id: group.id,
              name: typeof group.name === 'string' && group.name.length > 0 ? group.name : group.id,
              models,
            };
          })
          .filter((group): group is JudgeCatalogGroup => group !== null);
        return {
          groups,
          defaultSelection: normalizeModelSelection(rawCatalog.default) ?? defaultFromAgent,
          failures: Array.isArray(rawCatalog.failures)
            ? rawCatalog.failures.filter(isRecord).map((failure) => ({
                id: String(failure.id ?? ''),
                name: String(failure.name ?? failure.id ?? ''),
                message: String(failure.message ?? ''),
              }))
            : [],
          catalogError: '',
        };
      }
    } catch (error) {
      catalogErr = describeError(error);
    }
  }
  const llm = typeof deps.getLlm === 'function' ? safeInvoke(deps.getLlm, null) : null;
  if (isRecord(llm) && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
    try {
      const rawProviders: unknown = await (llm.listProviders as () => unknown)();
      const groups: JudgeCatalogGroup[] = [];
      const failures: JudgeCatalogFailure[] = [];
      for (const provider of Array.isArray(rawProviders) ? rawProviders : []) {
        if (!isRecord(provider) || typeof provider.id !== 'string' || provider.id.length === 0) continue;
        const providerId = provider.id;
        const providerName =
          typeof provider.name === 'string' && provider.name.length > 0 ? provider.name : providerId;
        try {
          const rawModels: unknown = await (llm.listModels as (id: string) => unknown)(providerId);
          if (Array.isArray(rawModels) && rawModels.length > 0) {
            const entries: JudgeCatalogModel[] = [];
            for (const model of rawModels) {
              if (!isRecord(model) || typeof model.id !== 'string' || model.id.length === 0) continue;
              const modelId = model.id;
              let reasoning: JudgeReasoningMeta | null = null;
              if (typeof llm.resolveModelInfo === 'function') {
                const resolved = await safeAsyncInvoke(() =>
                  (llm.resolveModelInfo as (p: string, m: string) => unknown)(providerId, modelId),
                );
                if (isRecord(resolved)) reasoning = normalizeReasoningMeta(resolved.reasoning);
              }
              entries.push({
                id: modelId,
                name: typeof model.name === 'string' && model.name.length > 0 ? model.name : modelId,
                description: typeof model.description === 'string' ? model.description : '',
                reasoning,
              });
            }
            if (entries.length > 0) {
              groups.push({ id: providerId, name: providerName, models: entries });
            }
          }
        } catch (error) {
          failures.push({ id: providerId, name: providerName, message: describeError(error) });
        }
      }
      return { groups, defaultSelection: defaultFromAgent, failures, catalogError: '' };
    } catch (error) {
      catalogErr = catalogErr || describeError(error);
    }
  }
  return {
    groups: [],
    defaultSelection: defaultFromAgent,
    failures: [],
    catalogError: catalogErr || 'DSH 模型目录服务暂不可用',
  };
}

async function resolveEffectiveJudgeSelection(
  settings: ExternalJudgeSettings | null,
  deps: JudgeCatalogDeps = {},
): Promise<ModelSelection | null> {
  if (settings?.selection) return settings.selection;
  if (typeof deps.getModelSelection === 'function') {
    const current = normalizeModelSelection(safeInvoke(deps.getModelSelection, null));
    if (current) return current;
  }
  const catalog = await buildJudgeModelCatalog(deps);
  return catalog.defaultSelection;
}

function publicExternalJudgeSettings(
  settings: ExternalJudgeSettings,
  catalog: Partial<JudgeModelCatalog> = {},
): ExternalJudgeSettingsView {
  const groups = Array.isArray(catalog.groups) ? catalog.groups : [];
  const defaultSelection = normalizeModelSelection(catalog.defaultSelection);
  return {
    useExternalJudge: settings.useExternalJudge === true,
    selection: settings.selection ?? null,
    defaultSelection,
    effectiveSelection: settings.selection ?? defaultSelection,
    groups,
    failures: Array.isArray(catalog.failures) ? catalog.failures : [],
    catalogError: typeof catalog.catalogError === 'string' ? catalog.catalogError : '',
  };
}

export function readExternalJudgeSettings(workbenchDir: string): ExternalJudgeSettings {
  const file = judgeSettingsFilePath(workbenchDir);
  if (!existsSync(file)) return { ...DEFAULT_EXTERNAL_JUDGE_SETTINGS };
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) return { ...DEFAULT_EXTERNAL_JUDGE_SETTINGS };
    return {
      useExternalJudge: raw.use_external_judge === true,
      selection: normalizeModelSelection(raw.model_selection),
    };
  } catch {
    return { ...DEFAULT_EXTERNAL_JUDGE_SETTINGS };
  }
}

export function loadExternalJudgeSettings(workbenchDir: string): ExternalJudgeSettings | null {
  const settings = readExternalJudgeSettings(workbenchDir);
  if (!settings.useExternalJudge) return null;
  return settings;
}

export function writeExternalJudgeSettings(
  workbenchDir: string,
  settings: ExternalJudgeSettings,
  updatedAt: string,
): void {
  const dir = path.resolve(workbenchDir);
  mkdirSync(dir, { recursive: true });
  const file = judgeSettingsFilePath(dir);
  const temp = path.join(dir, `.judge-settings.${process.pid}.${randomUUID()}.tmp`);
  const document = {
    spec_version: '0.1.0',
    use_external_judge: settings.useExternalJudge === true,
    model_selection: normalizeModelSelection(settings.selection),
    updated_at: updatedAt,
  };
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Best-effort temp cleanup; keep the original failure.
    }
    throw error;
  }
}

async function callDshModelText(
  llm: DshLlmLike,
  selection: ModelSelection,
  input: { system?: string; user: string; suffix?: string; maxTokens?: number },
  options: { timeoutMs?: number } = {},
): Promise<{ text: string; finish: Record<string, unknown> | null }> {
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('DSH 模型服务（ctx.llm）不可用');
  }
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
      ? (options.timeoutMs as number)
      : JUDGE_CALL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const runOnce = async (effort: string | undefined): Promise<{ text: string; finish: Record<string, unknown> | null }> => {
    let text = '';
    let finish: Record<string, unknown> | null = null;
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: `${input.user}${input.suffix ?? ''}` }] }],
        maxTokens: input.maxTokens,
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (!isRecord(chunk)) continue;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'finish') finish = isRecord(chunk.reason) ? chunk.reason : null;
      }
    } catch (error) {
      if (timedOut || controller.signal.aborted) {
        throw Object.assign(new Error(`请求超时（${timeoutMs}ms）`), { code: 'JUDGE_TIMEOUT' });
      }
      throw error;
    }
    if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
      const failure = isRecord(finish.failure) ? finish.failure : {};
      const detail =
        typeof failure.message === 'string' && failure.message.length > 0
          ? failure.message
          : `模型调用中断：${String(finish.kind)}`;
      throw Object.assign(new Error(timedOut ? `请求超时（${timeoutMs}ms）` : detail), {
        code: timedOut ? 'JUDGE_TIMEOUT' : String(failure.code || ''),
      });
    }
    if (controller.signal.aborted) {
      throw Object.assign(new Error(timedOut ? `请求超时（${timeoutMs}ms）` : '模型请求已取消'), {
        code: timedOut ? 'JUDGE_TIMEOUT' : 'ABORTED',
      });
    }
    return { text, finish };
  };
  try {
    const effort =
      typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
        ? selection.reasoningEffort
        : undefined;
    try {
      return await runOnce(effort);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (
        effort !== undefined &&
        (code === 'UNSUPPORTED_REASONING_EFFORT' || /does not support reasoning effort/i.test(describeError(error)))
      ) {
        return await runOnce(undefined);
      }
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function probeExternalJudge(
  settings: unknown,
  options: { llm?: unknown; getLlm?: () => unknown; timeoutMs?: number } = {},
): Promise<JudgeProbeResult> {
  const selection = normalizeModelSelection(
    isRecord(settings) && 'selection' in settings ? settings.selection : settings,
  );
  if (!selection) return { ok: false, message: '未指定有效的 DSH 模型' };
  const llm = options.llm ?? (typeof options.getLlm === 'function' ? safeInvoke(options.getLlm, null) : null);
  if (!isRecord(llm) || typeof llm.stream !== 'function') {
    return { ok: false, message: 'DSH 模型服务（ctx.llm）不可用' };
  }
  const timeoutMs = options.timeoutMs ?? JUDGE_PROBE_TIMEOUT_MS;
  try {
    const out = await callDshModelText(
      llm as unknown as DshLlmLike,
      selection,
      {
        system: 'You are a connectivity probe. Reply with OK.',
        user: 'ping',
        maxTokens: JUDGE_PROBE_MAX_TOKENS,
      },
      { timeoutMs },
    );
    const reply = out.text.trim();
    if (reply.length === 0) {
      return { ok: false, message: '模型未返回有效内容（可能输出被截断或仅包含推理内容）' };
    }
    return {
      ok: true,
      status: 200,
      message: `${selection.provider}/${selection.model} · reply=${reply.slice(0, 60)}`,
      host: selection.provider,
    };
  } catch (error) {
    return { ok: false, message: describeError(error) };
  }
}

export async function runDshJudgeForRequest(
  llm: DshLlmLike,
  selection: ModelSelection,
  judgeRequest: unknown,
  options: { timeoutMs?: number } = {},
): Promise<DshJudgeJudgment> {
  const timeoutMs = options.timeoutMs ?? JUDGE_CALL_TIMEOUT_MS;
  const judgment = await runJudgeRoundTrip({
    request: judgeRequest,
    model: `${selection.provider}/${selection.model}`,
    maxTokens: JUDGE_MAX_TOKENS,
    callModel: async ({ system, user, suffix, maxTokens }) => {
      const out = await callDshModelText(
        llm,
        selection,
        { system, user, suffix, maxTokens },
        { timeoutMs },
      );
      return out.text;
    },
  });
  return {
    result: judgment.result === 'FAILED' ? 'FAIL' : judgment.result,
    reason: judgment.reason,
    evidence_refs: judgment.evidence_refs,
    evidence_digest: judgment.evidence_digest,
    model: judgment.model,
  };
}

type ParseJudgeSettingsSaveResult =
  | {
      ok: true;
      value: ExternalJudgeSettings;
      effectiveSelection: ModelSelection | null;
      catalog: JudgeModelCatalog | null;
    }
  | { ok: false; code: string; message: string; status?: number };

async function parseJudgeSettingsSave(
  raw: unknown,
  existing: ExternalJudgeSettings,
  deps: JudgeCatalogDeps = {},
): Promise<ParseJudgeSettingsSaveResult> {
  if (!isRecord(raw) || typeof raw.useExternalJudge !== 'boolean') {
    return { ok: false, code: 'invalid-request', message: 'settings.useExternalJudge must be a boolean' };
  }
  if (!raw.useExternalJudge) {
    return {
      ok: true,
      value: { useExternalJudge: false, selection: existing.selection },
      effectiveSelection: null,
      catalog: null,
    };
  }
  const rawSel = raw.selection !== undefined ? raw.selection : raw.modelSelection;
  let selection: ModelSelection | null = null;
  if (rawSel !== undefined && rawSel !== null && rawSel !== '') {
    selection = normalizeModelSelection(rawSel);
    if (!selection) {
      return {
        ok: false,
        code: 'invalid-request',
        message: 'selection must be { provider, model, reasoningEffort? } or null',
      };
    }
  }
  const catalog = await buildJudgeModelCatalog(deps);
  if (selection) {
    if (catalog.groups.length === 0 && catalog.catalogError) {
      return {
        ok: false,
        status: 503,
        code: 'catalog-unavailable',
        message: `暂时无法读取 DSH 可选模型列表：${catalog.catalogError}`,
      };
    }
    const found = catalogModelInGroups(catalog.groups, selection);
    if (!found) {
      return {
        ok: false,
        code: 'model-not-found',
        message: `所选模型不在 DSH 当前可选模型列表中：${selection.provider}/${selection.model}`,
      };
    }
    if (selection.reasoningEffort) {
      const efforts = found.reasoning !== null && Array.isArray(found.reasoning.efforts) ? found.reasoning.efforts : [];
      if (!efforts.some((item) => item.id === selection.reasoningEffort)) {
        return {
          ok: false,
          code: 'invalid-request',
          message: `所选推理强度不适用于该模型：${selection.reasoningEffort}`,
        };
      }
    }
  }
  const effectiveSelection = selection ?? catalog.defaultSelection;
  if (!effectiveSelection) {
    return {
      ok: false,
      code: 'missing-model',
      message: '未找到 DSH 默认模型，请先显式选择符验模型或在 DSH 设置中配置默认模型',
    };
  }
  return { ok: true, value: { useExternalJudge: true, selection }, effectiveSelection, catalog };
}

export interface AssaySettingsHandlerOptions {
  runtime?: DshRuntime;
  workbenchDir?: string;
  now?: () => string;
  probeTimeoutMs?: number;
  getLlm?: () => unknown;
  getModelController?: () => unknown;
  getModelSelection?: () => unknown;
}

export function createAssaySettingsHandler(
  options: AssaySettingsHandlerOptions = {},
): (request: WorkbenchHttpRequest) => Promise<Response> {
  const workbenchDir = path.resolve(
    options.workbenchDir ?? options.runtime?.workbenchDir ?? resolveWorkbenchDir(),
  );
  const now = options.now ?? options.runtime?.now ?? (() => new Date().toISOString());
  const deps: JudgeCatalogDeps = {
    getLlm: options.getLlm ?? options.runtime?.getLlm,
    getModelController: options.getModelController ?? options.runtime?.getModelController,
    getModelSelection: options.getModelSelection ?? options.runtime?.getModelSelection,
  };
  const resolveLlm = (): unknown =>
    typeof deps.getLlm === 'function' ? safeInvoke(deps.getLlm, null) : null;
  return async (request: WorkbenchHttpRequest): Promise<Response> => {
    if (typeof request?.method === 'string' && request.method.toUpperCase() !== 'POST') {
      return workbenchErrorResponse(405, 'method-not-allowed', 'only POST is supported');
    }
    if (typeof request?.json !== 'function') {
      return workbenchErrorResponse(400, 'invalid-request', 'request body is not readable');
    }
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return workbenchErrorResponse(400, 'invalid-request', 'body is not valid JSON');
    }
    if (!isRecord(rawBody)) {
      return workbenchErrorResponse(400, 'invalid-request', 'request body must be a JSON object');
    }
    if (rawBody.action === 'load') {
      const settings = readExternalJudgeSettings(workbenchDir);
      const catalog = await buildJudgeModelCatalog(deps);
      return workbenchJsonResponse(200, {
        ok: true,
        value: publicExternalJudgeSettings(settings, catalog),
      });
    }
    if (rawBody.action !== 'save') {
      return workbenchErrorResponse(400, 'invalid-request', 'action must be "load" or "save"');
    }
    const parsed = await parseJudgeSettingsSave(rawBody.settings, readExternalJudgeSettings(workbenchDir), deps);
    if (!parsed.ok) return workbenchErrorResponse(parsed.status ?? 400, parsed.code, parsed.message);
    const next = parsed.value;
    let connectivity: { ok: true; detail: string } | undefined;
    if (next.useExternalJudge) {
      const probe = await probeExternalJudge(parsed.effectiveSelection, {
        llm: resolveLlm(),
        ...(options.probeTimeoutMs === undefined ? {} : { timeoutMs: options.probeTimeoutMs }),
      });
      if (!probe.ok) return workbenchErrorResponse(400, 'connectivity-failed', probe.message);
      connectivity = { ok: true, detail: probe.message };
    }
    try {
      writeExternalJudgeSettings(workbenchDir, next, now());
    } catch (error) {
      return workbenchErrorResponse(500, 'save-failed', describeError(error));
    }
    const catalog = parsed.catalog ?? (await buildJudgeModelCatalog(deps));
    return workbenchJsonResponse(200, {
      ok: true,
      value: publicExternalJudgeSettings(next, catalog),
      ...(connectivity === undefined ? {} : { connectivity }),
    });
  };
}

function registerSessionProject(runtime: DshRuntime, config: DshConfig, cwd: string): void {
  if (!runtime.workbenchDir) return;
  try {
    const projectRoot = path.resolve(cwd, config.project_root);
    const configFile = resolveConfigPath(cwd, runtime.explicitConfigPath) ?? path.join(cwd, '.assay', 'deepseek-harness.json');
    writeWorkbenchProjectRegistry(runtime.workbenchDir, {
      project_root: projectRoot,
      config_path: path.resolve(configFile),
      last_used_at: runtime.now(),
    });
  } catch (error) {
    runtime.logger.warn(`Assay: project registry update failed: ${describeError(error)}`);
  }
}

/**
 * Resolve the Assay CLI for a DSH project config: explicit project config
 * override first, then the CLI bundled with this plugin (pinned dependency),
 * then `assay` on PATH. Returns null when none is available.
 */
export function resolveDshAssayCli(
  config: Pick<DshConfig, 'assay_cli' | 'assay_command' | 'node' | 'project_root'>,
  options: { adapterDir?: string; env?: NodeJS.ProcessEnv } = {},
): ResolvedAssayCli | null {
  const override =
    config.assay_cli.length > 0 || config.assay_command !== null
      ? { assay_cli: config.assay_cli, assay_command: config.assay_command, node: config.node }
      : null;
  return resolveAssayCli({
    projectRoot: config.project_root,
    hostId: HOST,
    projectConfig: override ?? {},
    ...(options.adapterDir === undefined ? {} : { adapterDir: options.adapterDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
}

export function createNodeRuntime(
  options: Partial<DshRuntime> & {
    explicitConfigPath?: string;
    workbenchDir?: string;
    dshHome?: string;
    adapterDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): DshRuntime {
  const logger = options.logger ?? defaultLogger();
  const workbenchDir =
    options.workbenchDir ??
    resolveWorkbenchDir(options.dshHome === undefined ? {} : { dshHome: options.dshHome });
  const explicitConfigPath = options.explicitConfigPath;
  return {
    now: options.now ?? (() => new Date().toISOString()),
    loadConfig:
      options.loadConfig ??
      ((cwd) => loadDshConfig(cwd, explicitConfigPath, logger)),
    runAssay:
      options.runAssay ??
      (async (config, args, inputText, runOptions) => {
        const cli = resolveDshAssayCli(config, {
          ...(options.adapterDir === undefined ? {} : { adapterDir: options.adapterDir }),
          ...(options.env === undefined ? {} : { env: options.env }),
        });
        if (cli === null) {
          return {
            code: null,
            stdout: '',
            stderr: '',
            error:
              'Assay CLI not found: set assay_cli/assay_command in .assay/deepseek-harness.json, install the plugin dependency, or put assay on PATH',
          };
        }
        return runAssayCli(cli, args, {
          cwd: config.project_root,
          ...(inputText === undefined || inputText === null ? {} : { inputText }),
          timeoutMs: runOptions?.timeoutMs ?? config.timeout_seconds * 1000,
          ...(options.env === undefined ? {} : { env: options.env }),
        });
      }),
    logger,
    workbenchDir,
    getLlm: options.getLlm ?? (() => undefined),
    getModelController: options.getModelController ?? (() => undefined),
    getModelSelection: options.getModelSelection ?? (() => null),
    ...(options.judgeTimeoutMs === undefined ? {} : { judgeTimeoutMs: options.judgeTimeoutMs }),
    ...(explicitConfigPath === undefined ? {} : { explicitConfigPath }),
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
  let turnStartSeq: number | null = null;
  let questionSeq: number | null = null;
  const toolNames: string[] = [];
  for (const event of events) {
    if (!isRecord(event)) continue;
    const data = isRecord(event.data) ? event.data : {};
    const eventTurn = typeof data.turn === 'number' && Number.isFinite(data.turn) ? data.turn : null;
    const inTurn = eventTurn === null || eventTurn === turn;
    const seq =
      typeof event.seq === 'number' && Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : null;
    if (event.type === 'turn/start') {
      if (eventTurn === turn && seq !== null) turnStartSeq = seq;
    } else if (event.type === 'user/message') {
      const source = isRecord(data.source) ? data.source : {};
      if (source.kind === 'user') {
        const text = extractText(data.content);
        if (text.length > 0) {
          question = text;
          questionSeq = seq;
        }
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
    turn_start_seq: turnStartSeq,
    question_seq: questionSeq,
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
  if (!isProtocolCompatible(parsed)) {
    runtime.logger.warn(
      `Assay: gate response protocol ${String(parsed.protocol_version ?? '<none>')} is incompatible with host bridge ${HOST_PROTOCOL_VERSION}; 未强制/未验证`,
    );
    return null;
  }
  return parsed as GateResponse;
}

const answerGateSkipCache = new Map<string, { code: string; reason: string; expiresAt: number }>();

export function resetAnswerGateSkipCache(): void {
  answerGateSkipCache.clear();
}

function answerGateSkipKey(config: DshConfig): string {
  const command = config.assay_command === null ? config.assay_cli : config.assay_command.join(' ');
  return `${projectRootKey(config.project_root)}::${config.workspace}::${command}`;
}

function answerSkippedRecord(code: string, reason: string): Record<string, unknown> {
  return { status: 'SKIPPED', code, reason };
}

function rememberAnswerSkip(config: DshConfig, code: string, reason: string): void {
  answerGateSkipCache.set(answerGateSkipKey(config), {
    code,
    reason,
    expiresAt: Date.now() + ANSWER_GATE_SKIP_CACHE_TTL_MS,
  });
}

type InvokeAnswerVerifyResult =
  | { ok: true; parsed: Record<string, unknown> }
  | { ok: false; code: string; reason: string; cachedSkip: boolean };

async function invokeAnswerVerifyCli(
  runtime: DshRuntime,
  config: DshConfig,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<InvokeAnswerVerifyResult> {
  let result: AssayProcessResult;
  try {
    result = await runtime.runAssay(
      config,
      ['answer', 'verify', '--workspace', config.workspace, '--json', '--optional'],
      JSON.stringify(payload),
      { timeoutMs },
    );
  } catch (error) {
    return { ok: false, code: 'CLI_UNAVAILABLE', reason: describeError(error), cachedSkip: false };
  }
  if (result.error) {
    const code = /timeout/i.test(result.error) ? 'CLI_TIMEOUT' : 'CLI_UNAVAILABLE';
    return { ok: false, code, reason: result.error, cachedSkip: false };
  }
  if (result.code !== 0 && result.code !== 1 && result.code !== 2) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 300);
    const deterministic = /unknown command|not recognized|command not found|ENOENT|no such file/i.test(detail);
    return {
      ok: false,
      code: 'CLI_UNAVAILABLE',
      reason: detail.length > 0 ? detail : `answer verification exited with code ${String(result.code)}`,
      cachedSkip: deterministic,
    };
  }
  const parsed = parseLastJsonLine(result.stdout);
  if (!isRecord(parsed)) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 300);
    return {
      ok: false,
      code: 'CLI_UNAVAILABLE',
      reason: detail.length > 0 ? detail : 'answer verification produced no JSON',
      cachedSkip: false,
    };
  }
  if (!isProtocolCompatible(parsed)) {
    return {
      ok: false,
      code: 'PROTOCOL_INCOMPATIBLE',
      reason: `answer verify protocol ${String(parsed.protocol_version ?? '<none>')} is incompatible with host bridge ${HOST_PROTOCOL_VERSION}`,
      cachedSkip: false,
    };
  }
  if (typeof parsed.status === 'string' && parsed.status.toUpperCase() === 'SKIPPED') {
    const code = typeof parsed.code === 'string' && parsed.code.length > 0 ? parsed.code : 'SKIPPED';
    const reason = typeof parsed.reason === 'string' && parsed.reason.length > 0 ? parsed.reason : code;
    return { ok: false, code, reason, cachedSkip: DETERMINISTIC_ANSWER_SKIP_CODES.has(code) };
  }
  return { ok: true, parsed };
}

export async function runAnswerGate(
  runtime: DshRuntime,
  config: DshConfig,
  question: string,
  answer: string,
  completionRequestId: string,
): Promise<Record<string, unknown> | null> {
  if (!question.trim() || !answer.trim()) return null;
  const cacheKey = answerGateSkipKey(config);
  const cached = answerGateSkipCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) {
      runtime.logger.warn(`Assay: answer verification skipped (cached ${cached.code}): ${cached.reason}`);
      return answerSkippedRecord(cached.code, cached.reason);
    }
    answerGateSkipCache.delete(cacheKey);
  }
  const dshJudgeSettings = runtime.workbenchDir === undefined ? null : loadExternalJudgeSettings(runtime.workbenchDir);
  const configuredTimeout = config.answer_verify_timeout_seconds;
  const timeoutMs =
    (Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : DEFAULT_ANSWER_VERIFY_TIMEOUT_SECONDS) * 1000;
  const basePayload: Record<string, unknown> = {
    question,
    answer,
    completion_request_id: completionRequestId,
  };
  const handleCliFailure = (failure: Extract<InvokeAnswerVerifyResult, { ok: false }>): Record<string, unknown> => {
    if (failure.cachedSkip) rememberAnswerSkip(config, failure.code, failure.reason);
    runtime.logger.warn(`Assay: answer verification skipped (${failure.code}), 未验证: ${failure.reason}`);
    return answerSkippedRecord(failure.code, failure.reason);
  };
  const first = await invokeAnswerVerifyCli(runtime, config, basePayload, timeoutMs);
  if (!first.ok) return handleCliFailure(first);
  let parsed = first.parsed;
  if (parsed.status === 'JUDGE_REQUIRED' && dshJudgeSettings !== null) {
    const judgeDeps: JudgeCatalogDeps = {
      getLlm: () => (typeof runtime.getLlm === 'function' ? runtime.getLlm() : undefined),
      getModelController: () =>
        typeof runtime.getModelController === 'function' ? runtime.getModelController() : undefined,
      getModelSelection: () =>
        typeof runtime.getModelSelection === 'function' ? runtime.getModelSelection() : null,
    };
    const llm = safeInvoke(judgeDeps.getLlm as () => unknown, null);
    const selection = await safeAsyncInvoke(() => resolveEffectiveJudgeSelection(dshJudgeSettings, judgeDeps));
    if (!llm || !selection) {
      const code = !llm ? 'JUDGE_SERVICE_UNAVAILABLE' : 'JUDGE_MODEL_MISSING';
      const reason = !llm
        ? 'DSH 模型服务（ctx.llm）不可用'
        : '未找到可用的 DSH 符验模型或默认模型';
      runtime.logger.warn(`Assay: DSH judge unavailable (${code}), 未验证: ${reason}`);
      return answerSkippedRecord(code, reason);
    }
    let judgment: DshJudgeJudgment;
    try {
      judgment = await runDshJudgeForRequest(
        llm as DshLlmLike,
        selection,
        parsed.judge_request,
        { ...(runtime.judgeTimeoutMs === undefined ? {} : { timeoutMs: runtime.judgeTimeoutMs }) },
      );
    } catch (error) {
      const reason = describeError(error);
      runtime.logger.warn(
        `Assay: DSH judge model call failed (${selection.provider}/${selection.model}), 未验证: ${reason}`,
      );
      return answerSkippedRecord('JUDGE_CALL_FAILED', reason);
    }
    const second = await invokeAnswerVerifyCli(
      runtime,
      config,
      { ...basePayload, judgment },
      timeoutMs,
    );
    if (!second.ok) return handleCliFailure(second);
    parsed = second.parsed;
  }
  answerGateSkipCache.delete(cacheKey);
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

interface AnswerWorkbenchSummary {
  mainVerdict: WorkbenchVerdict;
  answerVerdict: WorkbenchVerdict | null;
  answerStatus: string | null;
  answerRunId: string | null;
  summary: string | null;
  missingConditions: DshMissingCondition[];
}

function normalizeWorkbenchVerdict(value: unknown): WorkbenchVerdict | null {
  return value === 'PASS' || value === 'FAILED' || value === 'UNKNOWN' ? value : null;
}

function summarizeAnswerForWorkbench(answer: Record<string, unknown> | null): AnswerWorkbenchSummary {
  if (answer === null) {
    return {
      mainVerdict: 'UNKNOWN',
      answerVerdict: null,
      answerStatus: null,
      answerRunId: null,
      summary: null,
      missingConditions: [],
    };
  }
  const rawStatus = typeof answer.status === 'string' && answer.status.trim().length > 0 ? answer.status.trim() : null;
  const judgeRequired = rawStatus?.toUpperCase() === 'JUDGE_REQUIRED';
  const skipped = rawStatus?.toUpperCase() === 'SKIPPED';
  const verdict = normalizeWorkbenchVerdict(answer.verdict);
  const answerVerdict = judgeRequired || skipped ? null : verdict;
  const decision = isRecord(answer.decision) ? answer.decision : null;
  const feedback = decision !== null && isRecord(decision.feedback) ? decision.feedback : null;
  const rawSummary =
    feedback !== null && typeof feedback.summary === 'string' && feedback.summary.trim().length > 0
      ? feedback.summary.trim()
      : skipped && typeof answer.reason === 'string' && answer.reason.trim().length > 0
        ? answer.reason.trim()
        : null;
  const missingConditions =
    feedback !== null && Array.isArray(feedback.missing_conditions)
      ? (feedback.missing_conditions.filter(isRecord) as DshMissingCondition[]).slice(0, 20)
      : [];
  return {
    mainVerdict: judgeRequired || skipped ? 'UNKNOWN' : (answerVerdict ?? 'UNKNOWN'),
    answerVerdict,
    answerStatus: judgeRequired ? 'JUDGE_REQUIRED' : (rawStatus ?? (verdict === null ? null : 'FINAL')),
    answerRunId:
      typeof answer.run_id === 'string' && answer.run_id.trim().length > 0 ? answer.run_id.trim() : null,
    summary: rawSummary,
    missingConditions,
  };
}

function sanitizeWorkbenchMissingConditions(raw: readonly DshMissingCondition[]): DshMissingCondition[] {
  const result: DshMissingCondition[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!isRecord(item)) continue;
    const entry: DshMissingCondition = {};
    const fields: Array<[keyof Pick<DshMissingCondition, 'check_id' | 'criterion_id' | 'expected' | 'actual' | 'execution_status' | 'reason'>, number]> = [
      ['check_id', 200],
      ['criterion_id', 200],
      ['expected', 100],
      ['actual', 100],
      ['execution_status', 100],
      ['reason', 500],
    ];
    for (const [field, maxLength] of fields) {
      const value = item[field];
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed.length > 0) entry[field] = trimmed.slice(0, maxLength);
    }
    if (Array.isArray(item.evidence_refs)) {
      const refs = item.evidence_refs
        .filter((ref): ref is string => typeof ref === 'string')
        .map((ref) => ref.trim().slice(0, 300))
        .filter((ref) => ref.length > 0)
        .slice(0, 10);
      if (refs.length > 0) entry.evidence_refs = refs;
    }
    result.push(entry);
  }
  return result;
}

interface WorkbenchLedgerRecord {
  host: string;
  project_root: string;
  workspace: string;
  session_id: string;
  turn: number;
  attempt: number;
  turn_start_seq: number | null;
  question: string | null;
  kind: WorkbenchRecordKind;
  read_only: boolean;
  mode: 'audit' | 'enforce';
  completion_request_id: string | null;
  run_id: string | null;
  verdict: WorkbenchVerdict;
  action: string | null;
  enforced: boolean;
  completion_status: string | null;
  answer_verdict: WorkbenchVerdict | null;
  answer_status: string | null;
  answer_run_id: string | null;
  summary: string | null;
  missing_conditions: DshMissingCondition[];
  duration_ms: number;
  occurred_at: string;
}

async function recordWorkbenchTurn(
  runtime: DshRuntime,
  config: DshConfig,
  record: WorkbenchLedgerRecord,
): Promise<void> {
  let result: AssayProcessResult;
  try {
    result = await runtime.runAssay(config, ['workbench', 'record'], JSON.stringify(record));
  } catch (error) {
    runtime.logger.warn(`Assay: workbench record failed (${record.session_id}#${record.turn}): ${describeError(error)}`);
    return;
  }
  if (result.error) {
    runtime.logger.warn(`Assay: workbench record failed (${record.session_id}#${record.turn}): ${result.error}`);
    return;
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    runtime.logger.warn(
      `Assay: workbench record failed (${record.session_id}#${record.turn}, exit ${String(result.code)}): ${detail}`,
    );
  }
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
  registerSessionProject(runtime, config, cwd);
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
  const startedAt = Date.now();
  const outcome = emptyOutcome();
  const agent = payload?.agent;
  if (!agent || typeof agent !== 'object') return outcome;
  const cwd = sessionCwd(agent);
  if (cwd === null) return outcome;
  const config = runtime.loadConfig(cwd);
  if (config === null) return outcome;
  registerSessionProject(runtime, config, cwd);

  const sessionId = sessionIdOf(agent);
  const turn = typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : 0;
  const events = await readSessionEvents(agent.session);
  const snapshot = extractTurnSnapshot(events, turn);
  const completionRequestId = completionRequestIdFor(sessionId, turn, snapshot);
  const questionPreview =
    snapshot.question.trim().length > 0
      ? snapshot.question.trim().slice(0, WORKBENCH_QUESTION_PREVIEW_CHARS)
      : null;

  const persist = async (
    final: TurnStoppingOutcome,
    details: {
      kind: WorkbenchRecordKind;
      verdict: WorkbenchVerdict;
      read_only: boolean;
      action: string | null;
      enforced: boolean;
      summary: string | null;
      missing_conditions: DshMissingCondition[];
      answer: Record<string, unknown> | null;
    },
  ): Promise<TurnStoppingOutcome> => {
    const answerInfo = summarizeAnswerForWorkbench(details.answer);
    await recordWorkbenchTurn(runtime, config, {
      host: HOST,
      project_root: config.project_root,
      workspace: config.workspace,
      session_id: sessionId,
      turn,
      attempt: snapshot.assistant_count,
      turn_start_seq: snapshot.turn_start_seq,
      question: questionPreview,
      kind: details.kind,
      read_only: details.read_only,
      mode: config.mode,
      completion_request_id: completionRequestId,
      run_id: final.run_id,
      verdict: details.verdict,
      action: details.action,
      enforced: details.enforced,
      completion_status: final.completion_status,
      answer_verdict: answerInfo.answerVerdict,
      answer_status: answerInfo.answerStatus,
      answer_run_id: answerInfo.answerRunId,
      summary: details.summary === null ? null : details.summary.slice(0, WORKBENCH_SUMMARY_CHARS),
      missing_conditions: sanitizeWorkbenchMissingConditions(details.missing_conditions),
      duration_ms: Math.max(0, Date.now() - startedAt),
      occurred_at: runtime.now(),
    });
    return final;
  };

  if (config.dsh_version_range !== null && !isVersionSupported(config.dsh_version, config.dsh_version_range)) {
    const message =
      `Assay: DeepSeek Harness 版本 ${config.dsh_version} 超出声明范围 ` +
      `>=${config.dsh_version_range.min} <${config.dsh_version_range.max_exclusive}，适配器拒绝加载（未验证）`;
    runtime.logger.warn(message);
    return await persist(
      { ...outcome, refused: true, action: 'refused', message },
      {
        kind: 'refused',
        verdict: 'UNKNOWN',
        read_only: snapshot.read_only,
        action: 'refused',
        enforced: false,
        summary: message,
        missing_conditions: [],
        answer: null,
      },
    );
  }

  const event = createCompletionEvent(config, sessionId, turn, snapshot, runtime.now());
  const ingest = await recordEvent(runtime, config, event);
  if (ingest === 'conflict') {
    const message = '协议冲突：同一事件键的负载摘要不一致，拒绝处理（未验证）';
    runtime.logger.warn(`Assay: ${message}`);
    return await persist(
      {
        ...outcome,
        conflict: true,
        verdict: 'UNKNOWN',
        action: 'allow',
        read_only: snapshot.read_only,
        completion_request_id: completionRequestId,
        message,
      },
      {
        kind: 'conflict',
        verdict: 'UNKNOWN',
        read_only: snapshot.read_only,
        action: 'allow',
        enforced: false,
        summary: message,
        missing_conditions: [],
        answer: null,
      },
    );
  }
  const duplicate = ingest === 'duplicate';

  let answer: Record<string, unknown> | null = null;
  if (config.answer_verify && snapshot.question.length > 0 && snapshot.answer.length > 0) {
    answer = await runAnswerGate(runtime, config, snapshot.question, snapshot.answer, completionRequestId);
  }

  if (snapshot.read_only) {
    const answerInfo = summarizeAnswerForWorkbench(answer);
    const answerSkipped = answer !== null && typeof answer.status === 'string' && answer.status.toUpperCase() === 'SKIPPED';
    const final: TurnStoppingOutcome = {
      ...outcome,
      duplicate,
      action: 'allow',
      read_only: true,
      completion_request_id: completionRequestId,
      answer,
      message: answerSkipped
        ? '只读轮次：Assay 回复验证不可用，已跳过（未验证）'
        : answer && answer.verdict === 'PASS'
          ? '回复验证 PASS（只读轮次，未运行项目 Pack 门禁）'
          : '只读轮次：未运行项目 Pack 门禁（未验证）',
    };
    return await persist(final, {
      kind: 'answer',
      verdict: answerInfo.mainVerdict,
      read_only: true,
      action: 'allow',
      enforced: false,
      summary: answerInfo.summary ?? final.message,
      missing_conditions: answerInfo.missingConditions,
      answer,
    });
  }

  const gate = await runGate(runtime, config, completionRequestId);
  if (gate === null) {
    const message = '门禁故障，未强制/未验证';
    runtime.logger.warn(`Assay: ${message}`);
    const final: TurnStoppingOutcome = {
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
    return await persist(final, {
      kind: 'gate_fault',
      verdict: 'UNKNOWN',
      read_only: false,
      action: 'allow',
      enforced: false,
      summary: message,
      missing_conditions: [],
      answer,
    });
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
  const ledgerAction = action.length > 0 ? action : null;

  let final: TurnStoppingOutcome;
  if (action === 'deny_continue') {
    const reason = formatFeedback(decision);
    if (typeof agent.steer !== 'function') {
      const message = `未强制/未验证：宿主未提供 agent.steer，无法回到同一上下文修复。${feedback?.summary ?? ''}`;
      runtime.logger.warn(`Assay: ${message}`);
      final = { ...base, action: 'allow', enforced: false, degraded: true, message };
    } else {
      try {
        agent.steer(createSteerMessage(reason));
        runtime.logger.info('Assay: 验证失败，已通过 agent.steer() 回到同一上下文继续修复');
        final = { ...base, action: 'block', steered: true, message: reason };
      } catch (error) {
        const message = `Assay: steer 调用失败，未强制/未验证：${describeError(error)}`;
        runtime.logger.warn(message);
        final = { ...base, action: 'allow', enforced: false, degraded: true, fault: true, message };
      }
    }
  } else if (action === 'request_review') {
    const message = '未验证，需人工确认（轮次放行，但完成未验证）';
    runtime.logger.warn(`Assay: ${message}`);
    final = { ...base, action: 'request_review', message };
  } else if (action === 'allow') {
    const verified = decision.verdict === 'PASS' && base.completion_status === 'verified';
    const label = typeof decision.feedback?.display_label === 'string' ? decision.feedback.display_label : '';
    const message = verified ? label || '已验证（PASS）' : `${label || '未强制/未验证'}；完成未验证`;
    if (verified) runtime.logger.info(`Assay: ${message}`);
    else runtime.logger.warn(`Assay: ${message}`);
    final = { ...base, action: 'allow', message };
  } else {
    const message = `Assay: 未知门禁动作 ${action || '<empty>'}，未强制/未验证`;
    runtime.logger.warn(message);
    final = { ...base, action: 'unverified', enforced: false, message };
  }
  const feedbackSummary =
    feedback !== null && feedback.summary.trim().length > 0 ? feedback.summary.trim() : final.message;
  return await persist(final, {
    kind: 'pack',
    verdict: base.verdict ?? 'UNKNOWN',
    read_only: false,
    action: ledgerAction ?? final.action,
    enforced: final.enforced,
    summary: feedbackSummary,
    missing_conditions: feedback?.missing_conditions ?? [],
    answer,
  });
}

export interface CordisContextLike {
  on(event: string, listener: (...args: never[]) => unknown): void;
  get?(name: string): unknown;
  inject?(deps: readonly string[], callback: (ctx: CordisContextLike) => unknown): unknown;
  effect?(callback: () => unknown, label?: string): unknown;
}

export function isRootAgent(ctx: CordisContextLike, agent: DshAgentLike): boolean {
  try {
    // DSH exposes rootOf on the `subagents` service; keep `agents.rootOf` as a fallback for older hosts.
    const subagents = ctx.get?.('subagents') as { rootOf?: (value: unknown) => unknown } | undefined;
    if (subagents && typeof subagents.rootOf === 'function') {
      return subagents.rootOf(agent) === agent;
    }
    const agents = ctx.get?.('agents') as { rootOf?: (value: unknown) => unknown } | undefined;
    if (agents && typeof agents.rootOf === 'function') {
      return agents.rootOf(agent) === agent;
    }
  } catch {
    // Without a resolvable subagent tree, treat the agent as the root.
  }
  return true;
}

export interface WorkbenchHttpRequest {
  method?: string;
  json?: () => Promise<unknown>;
}

export interface ParsedWorkbenchOverviewQuery {
  range: WorkbenchQueryRange;
  status: WorkbenchVerdict | null;
  project: string | null;
  search: string | null;
  limit: number;
}

type ParseWorkbenchOverviewResult =
  | { ok: true; value: ParsedWorkbenchOverviewQuery }
  | { ok: false; message: string };

export function parseWorkbenchOverviewRequest(raw: unknown): ParseWorkbenchOverviewResult {
  if (!isRecord(raw)) return { ok: false, message: 'request body must be a JSON object' };
  const allowedKeys = new Set(['range', 'status', 'project', 'search', 'limit']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return { ok: false, message: `unknown field: ${key}` };
  }
  let range: WorkbenchQueryRange = 'all';
  if (raw.range !== undefined && raw.range !== null) {
    if (typeof raw.range !== 'string' || !(WORKBENCH_QUERY_RANGES as readonly string[]).includes(raw.range.trim())) {
      return { ok: false, message: `range must be one of ${WORKBENCH_QUERY_RANGES.join(', ')}` };
    }
    range = raw.range.trim() as WorkbenchQueryRange;
  }
  let status: WorkbenchVerdict | null = null;
  if (raw.status !== undefined && raw.status !== null) {
    if (typeof raw.status !== 'string') return { ok: false, message: 'status must be a string' };
    const normalized = raw.status.trim().toUpperCase();
    if (!(WORKBENCH_STATUSES as readonly string[]).includes(normalized)) {
      return { ok: false, message: `status must be one of ${WORKBENCH_STATUSES.join(', ')}` };
    }
    status = normalized as WorkbenchVerdict;
  }
  let project: string | null = null;
  if (raw.project !== undefined && raw.project !== null) {
    if (typeof raw.project !== 'string' || raw.project.trim().length === 0) {
      return { ok: false, message: 'project must be a non-empty string' };
    }
    project = raw.project.trim();
    if (project.length > 1000) return { ok: false, message: 'project must be at most 1000 characters' };
  }
  let search: string | null = null;
  if (raw.search !== undefined && raw.search !== null) {
    if (typeof raw.search !== 'string') return { ok: false, message: 'search must be a string' };
    const trimmed = raw.search.trim();
    if (trimmed.length > WORKBENCH_SEARCH_MAX_CHARS) {
      return { ok: false, message: `search must be at most ${WORKBENCH_SEARCH_MAX_CHARS} characters` };
    }
    search = trimmed.length > 0 ? trimmed : null;
  }
  let limit = WORKBENCH_DEFAULT_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null) {
    if (
      typeof raw.limit !== 'number' ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > WORKBENCH_CLI_LIMIT
    ) {
      return { ok: false, message: `limit must be an integer between 1 and ${WORKBENCH_CLI_LIMIT}` };
    }
    limit = raw.limit;
  }
  return { ok: true, value: { range, status, project, search, limit } };
}

interface DiscoveredWorkbenchProject {
  root: string;
  name: string;
}

interface WorkbenchProjectSummary {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  pass_rate: number | null;
}

interface WorkbenchKindStats {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
}

interface WorkbenchDailyBucket extends WorkbenchKindStats {
  date: string;
}

interface WorkbenchProjectOverview extends WorkbenchKindStats {
  project_root: string;
  name: string;
  pass_rate: number | null;
}

type CliWorkbenchPayload = Record<string, unknown> & {
  overview: Record<string, unknown>;
  records: unknown[];
};

interface ProjectQueryOutcome {
  root: string;
  name: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  data: CliWorkbenchPayload | null;
}

interface WorkbenchProjectCacheEntry {
  fingerprint: string;
  cachedAt: number;
  data: CliWorkbenchPayload;
}

export interface WorkbenchOverviewHandlerOptions {
  runtime: DshRuntime;
  workbenchDir?: string;
  projectRoot?: string | null;
  fallbackConfig?: DshConfig | null;
  workspaceRegistry?: () => unknown;
  cacheTtlMs?: number;
  maxConcurrency?: number;
  queryTimeoutSeconds?: number;
  now?: () => string;
  nowMs?: () => number;
}

function workbenchJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function workbenchErrorResponse(status: number, code: string, message: string): Response {
  return workbenchJsonResponse(status, { ok: false, error: { code, message } });
}

function isAssayProjectRoot(root: string): boolean {
  try {
    if (!statSync(root).isDirectory()) return false;
  } catch {
    return false;
  }
  return (
    existsSync(path.join(root, '.assay', 'assay.db')) ||
    existsSync(path.join(root, 'assay.config.json'))
  );
}

function workspacePathFrom(item: unknown): string | null {
  if (typeof item === 'string') return item.trim().length > 0 ? item : null;
  if (!isRecord(item)) return null;
  for (const key of ['path', 'project_root', 'projectRoot', 'root', 'cwd', 'workspacePath', 'workspace']) {
    const value = item[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return null;
}

async function discoverWorkbenchProjects(
  options: WorkbenchOverviewHandlerOptions,
): Promise<DiscoveredWorkbenchProject[]> {
  const candidates: string[] = [];
  if (typeof options.projectRoot === 'string' && options.projectRoot.trim().length > 0) {
    candidates.push(options.projectRoot.trim());
  }
  const workbenchDir = options.workbenchDir ?? options.runtime.workbenchDir;
  if (workbenchDir) {
    for (const entry of readWorkbenchProjectRegistry(workbenchDir)) candidates.push(entry.project_root);
  }
  if (typeof options.workspaceRegistry === 'function') {
    try {
      const list = await options.workspaceRegistry();
      const items = Array.isArray(list)
        ? list
        : isRecord(list) && Array.isArray(list.workspaces)
          ? list.workspaces
          : isRecord(list) && Array.isArray(list.items)
            ? list.items
            : [];
      for (const item of items) {
        const workspacePath = workspacePathFrom(item);
        if (workspacePath !== null) candidates.push(workspacePath);
      }
    } catch (error) {
      options.runtime.logger.warn(`Assay: workspaceRegistry discovery failed: ${describeError(error)}`);
    }
  }
  const seen = new Set<string>();
  const discovered: DiscoveredWorkbenchProject[] = [];
  for (const candidate of candidates) {
    if (discovered.length >= WORKBENCH_MAX_PROJECTS) break;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    const root = path.resolve(trimmed);
    const key = projectRootKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isAssayProjectRoot(root)) continue;
    discovered.push({ root, name: path.basename(root) || root });
  }
  return discovered;
}

function selectWorkbenchProjects(
  projects: readonly DiscoveredWorkbenchProject[],
  project: string | null,
): DiscoveredWorkbenchProject[] {
  if (project === null) return [...projects];
  const key = projectRootKey(project);
  return projects.filter((item) => projectRootKey(item.root) === key || item.name === project);
}

function projectFingerprint(root: string): string {
  const files = [
    '.assay/assay.db',
    '.assay/assay.db-wal',
    '.assay/assay.db-shm',
    '.assay/deepseek-harness.json',
    'assay.config.json',
  ];
  return files
    .map((rel) => {
      try {
        const stat = statSync(path.join(root, ...rel.split('/')));
        return `${rel}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${rel}:-`;
      }
    })
    .join('|');
}

function resolveProjectQueryConfig(
  projectRoot: string,
  options: WorkbenchOverviewHandlerOptions,
): DshConfig {
  const configFile = path.join(projectRoot, '.assay', 'deepseek-harness.json');
  let config: DshConfig | null = null;
  if (existsSync(configFile)) {
    config = loadDshConfig(projectRoot, configFile, options.runtime.logger);
    if (config === null) throw new Error('invalid .assay/deepseek-harness.json');
  } else if (options.fallbackConfig) {
    config = options.fallbackConfig;
  } else {
    throw new Error('missing .assay/deepseek-harness.json');
  }
  const timeoutLimit = options.queryTimeoutSeconds ?? WORKBENCH_QUERY_TIMEOUT_SECONDS;
  return {
    ...config,
    project_root: projectRoot,
    timeout_seconds: Math.max(1, Math.min(config.timeout_seconds, timeoutLimit)),
  };
}

function parseCliWorkbenchPayload(raw: unknown): CliWorkbenchPayload | null {
  if (!isRecord(raw) || !isRecord(raw.overview) || !Array.isArray(raw.records)) return null;
  return raw as CliWorkbenchPayload;
}

async function queryWorkbenchProject(
  project: DiscoveredWorkbenchProject,
  query: ParsedWorkbenchOverviewQuery,
  options: WorkbenchOverviewHandlerOptions,
  cache: Map<string, WorkbenchProjectCacheEntry>,
): Promise<ProjectQueryOutcome> {
  const queryArgs = [
    'workbench',
    'query',
    '--json',
    '--range',
    query.range,
    '--limit',
    String(WORKBENCH_CLI_LIMIT),
    ...(query.status === null ? [] : ['--status', query.status]),
    ...(query.search === null ? [] : ['--search', query.search]),
  ];
  const cacheKey = `${projectRootKey(project.root)}\u0000${query.range}\u0000${query.status ?? ''}\u0000${query.search ?? ''}`;
  const fingerprint = projectFingerprint(project.root);
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const cacheTtlMs = options.cacheTtlMs ?? WORKBENCH_CACHE_TTL_MS;
  const cached = cache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint && nowMs - cached.cachedAt < cacheTtlMs) {
    return { root: project.root, name: project.name, ok: true, error: null, data: cached.data };
  }
  let config: DshConfig;
  try {
    config = resolveProjectQueryConfig(project.root, options);
  } catch (error) {
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: { code: 'PROJECT_CONFIG_UNAVAILABLE', message: describeError(error) },
      data: null,
    };
  }
  let result: AssayProcessResult;
  try {
    result = await options.runtime.runAssay(config, queryArgs);
  } catch (error) {
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: { code: 'PROJECT_QUERY_FAILED', message: describeError(error) },
      data: null,
    };
  }
  if (result.error) {
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: { code: 'PROJECT_QUERY_FAILED', message: result.error },
      data: null,
    };
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: {
        code: 'PROJECT_QUERY_FAILED',
        message: `workbench query failed (exit ${String(result.code)})${detail.length > 0 ? `: ${detail}` : ''}`,
      },
      data: null,
    };
  }
  const parsedPayload = parseLastJsonLine(result.stdout);
  if (isRecord(parsedPayload) && !isProtocolCompatible(parsedPayload)) {
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: {
        code: 'PROTOCOL_INCOMPATIBLE',
        message: `workbench query protocol ${String(parsedPayload.protocol_version ?? '<none>')} is incompatible with host bridge ${HOST_PROTOCOL_VERSION}`,
      },
      data: null,
    };
  }
  const payload = parseCliWorkbenchPayload(parsedPayload);
  if (payload === null) {
    return {
      root: project.root,
      name: project.name,
      ok: false,
      error: { code: 'PROJECT_QUERY_INVALID', message: 'workbench query returned no valid JSON payload' },
      data: null,
    };
  }
  cache.set(cacheKey, { fingerprint, cachedAt: nowMs, data: payload });
  if (cache.size > WORKBENCH_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (typeof oldest === 'string') cache.delete(oldest);
  }
  return { root: project.root, name: project.name, ok: true, error: null, data: payload };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(Math.floor(limit), items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: width }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function passRateValue(pass: number, total: number): number | null {
  return total === 0 ? null : Math.round((pass / total) * 10000) / 10000;
}

function utcDateFromTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : value.slice(0, 10);
}

function addUtcDaysValue(date: string, delta: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + delta);
  return parsed.toISOString().slice(0, 10);
}

function mergeWorkbenchPayloads(
  outcomes: readonly ProjectQueryOutcome[],
  query: ParsedWorkbenchOverviewQuery,
  generatedAt: string,
): { overview: Record<string, unknown>; records: unknown[] } {
  let total = 0;
  let pass = 0;
  let failed = 0;
  let unknown = 0;
  const byStatus: Record<WorkbenchVerdict, number> = { PASS: 0, FAILED: 0, UNKNOWN: 0 };
  const byKind = Object.fromEntries(
    WORKBENCH_KINDS.map((kind) => [kind, { total: 0, pass: 0, failed: 0, unknown: 0 }]),
  ) as Record<WorkbenchRecordKind, WorkbenchKindStats>;
  const dailyMap = new Map<string, WorkbenchDailyBucket>();
  const projectMap = new Map<string, WorkbenchProjectOverview>();
  const reasonCounts = new Map<string, number>();
  let sessions = 0;
  let durationWeighted = 0;
  let durationSamples = 0;
  const records: Array<Record<string, unknown>> = [];

  for (const outcome of outcomes) {
    if (!outcome.ok || outcome.data === null) continue;
    const overview = outcome.data.overview;
    const itemTotal = safeCount(overview.total);
    const itemPass = safeCount(overview.pass);
    const itemFailed = safeCount(overview.failed);
    const itemUnknown = safeCount(overview.unknown);
    total += itemTotal;
    pass += itemPass;
    failed += itemFailed;
    unknown += itemUnknown;
    byStatus.PASS += itemPass;
    byStatus.FAILED += itemFailed;
    byStatus.UNKNOWN += itemUnknown;
    sessions += safeCount(overview.sessions);

    if (isRecord(overview.by_kind)) {
      for (const kind of WORKBENCH_KINDS) {
        const stats = overview.by_kind[kind];
        if (!isRecord(stats)) continue;
        byKind[kind].total += safeCount(stats.total);
        byKind[kind].pass += safeCount(stats.pass);
        byKind[kind].failed += safeCount(stats.failed);
        byKind[kind].unknown += safeCount(stats.unknown);
      }
    }
    if (Array.isArray(overview.daily)) {
      for (const bucket of overview.daily) {
        if (!isRecord(bucket) || typeof bucket.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(bucket.date)) {
          continue;
        }
        const current =
          dailyMap.get(bucket.date) ?? { date: bucket.date, total: 0, pass: 0, failed: 0, unknown: 0 };
        current.total += safeCount(bucket.total);
        current.pass += safeCount(bucket.pass);
        current.failed += safeCount(bucket.failed);
        current.unknown += safeCount(bucket.unknown);
        dailyMap.set(bucket.date, current);
      }
    }
    let projectEntries: unknown[] = [];
    if (Array.isArray(overview.by_project)) projectEntries = overview.by_project;
    if (projectEntries.length === 0) {
      projectEntries = [
        {
          project_root: outcome.root,
          name: outcome.name,
          total: itemTotal,
          pass: itemPass,
          failed: itemFailed,
          unknown: itemUnknown,
        },
      ];
    }
    for (const entry of projectEntries) {
      if (!isRecord(entry)) continue;
      const rawRoot =
        typeof entry.project_root === 'string' && entry.project_root.trim().length > 0
          ? entry.project_root.trim()
          : outcome.root;
      const root = path.resolve(rawRoot);
      const key = projectRootKey(root);
      const name =
        typeof entry.name === 'string' && entry.name.trim().length > 0
          ? entry.name.trim()
          : path.basename(root) || root;
      const current =
        projectMap.get(key) ??
        { project_root: root, name, total: 0, pass: 0, failed: 0, unknown: 0, pass_rate: null };
      current.total += safeCount(entry.total);
      current.pass += safeCount(entry.pass);
      current.failed += safeCount(entry.failed);
      current.unknown += safeCount(entry.unknown);
      current.pass_rate = passRateValue(current.pass, current.total);
      projectMap.set(key, current);
    }
    if (Array.isArray(overview.failure_reasons)) {
      for (const reason of overview.failure_reasons) {
        if (!isRecord(reason) || typeof reason.key !== 'string' || reason.key.length === 0) continue;
        const count = safeCount(reason.count);
        if (count === 0) continue;
        reasonCounts.set(reason.key, (reasonCounts.get(reason.key) ?? 0) + count);
      }
    }
    if (
      typeof overview.average_duration_ms === 'number' &&
      Number.isFinite(overview.average_duration_ms) &&
      overview.average_duration_ms >= 0
    ) {
      const samples = safeCount(overview.duration_samples);
      if (samples > 0) {
        durationWeighted += overview.average_duration_ms * samples;
        durationSamples += samples;
      }
    }
    for (const record of outcome.data.records) {
      if (isRecord(record)) records.push(record);
    }
  }

  const dates = [...dailyMap.keys()].sort();
  const today = utcDateFromTimestamp(generatedAt);
  let dailyStart: string | null = null;
  let dailyEnd: string | null = null;
  if (query.range === 'today') {
    dailyStart = today;
    dailyEnd = today;
  } else if (query.range === '7d') {
    dailyStart = addUtcDaysValue(today, -6);
    dailyEnd = today;
  } else if (query.range === '30d') {
    dailyStart = addUtcDaysValue(today, -29);
    dailyEnd = today;
  } else if (dates.length > 0) {
    dailyStart = dates[0] ?? null;
    dailyEnd = dates[dates.length - 1] ?? null;
  }
  const daily: WorkbenchDailyBucket[] = [];
  if (dailyStart !== null && dailyEnd !== null) {
    let cursor = dailyStart;
    let guard = 0;
    while (cursor <= dailyEnd && guard < 3660) {
      daily.push(dailyMap.get(cursor) ?? { date: cursor, total: 0, pass: 0, failed: 0, unknown: 0 });
      cursor = addUtcDaysValue(cursor, 1);
      guard += 1;
    }
  }

  const byProject = [...projectMap.values()].sort(
    (left, right) => right.total - left.total || left.name.localeCompare(right.name),
  );
  const failureReasons = [...reasonCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 10)
    .map(([key, count]) => ({ key, count }));

  const sortedRecords = records.slice().sort((left, right) => {
    const leftCreated = typeof left.created_at === 'string' ? left.created_at : '';
    const rightCreated = typeof right.created_at === 'string' ? right.created_at : '';
    const leftTime = Date.parse(leftCreated);
    const rightTime = Date.parse(rightCreated);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    const lexical = rightCreated.localeCompare(leftCreated);
    if (lexical !== 0) return lexical;
    const leftId = typeof left.record_id === 'string' ? left.record_id : '';
    const rightId = typeof right.record_id === 'string' ? right.record_id : '';
    return rightId.localeCompare(leftId);
  });

  return {
    overview: {
      total,
      pass,
      failed,
      unknown,
      pass_rate: passRateValue(pass, total),
      by_status: byStatus,
      by_kind: byKind,
      daily,
      by_project: byProject,
      failure_reasons: failureReasons,
      average_duration_ms: durationSamples === 0 ? null : Math.round(durationWeighted / durationSamples),
      duration_samples: durationSamples,
      sessions,
    },
    records: sortedRecords.slice(0, query.limit),
  };
}

export function createWorkbenchOverviewHandler(
  options: WorkbenchOverviewHandlerOptions,
): (request: WorkbenchHttpRequest) => Promise<Response> {
  const cache = new Map<string, WorkbenchProjectCacheEntry>();
  const maxConcurrency = options.maxConcurrency ?? WORKBENCH_MAX_CONCURRENCY;
  return async (request: WorkbenchHttpRequest): Promise<Response> => {
    if (typeof request?.method === 'string' && request.method.toUpperCase() !== 'POST') {
      return workbenchErrorResponse(405, 'assay-workbench/method-not-allowed', 'only POST is supported');
    }
    if (typeof request?.json !== 'function') {
      return workbenchErrorResponse(400, 'assay-workbench/bad-request', 'request body is not readable');
    }
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return workbenchErrorResponse(400, 'assay-workbench/bad-request', 'body is not valid JSON');
    }
    const parsed = parseWorkbenchOverviewRequest(rawBody);
    if (!parsed.ok) {
      return workbenchErrorResponse(400, 'assay-workbench/bad-request', parsed.message);
    }
    const query = parsed.value;
    const discovered = await discoverWorkbenchProjects(options);
    const selected = selectWorkbenchProjects(discovered, query.project);
    if (query.project !== null && selected.length === 0) {
      return workbenchErrorResponse(
        400,
        'assay-workbench/invalid-project',
        `project is not in the discovered project list: ${query.project}`,
      );
    }
    const outcomes = await mapWithConcurrency(selected, maxConcurrency, (project) =>
      queryWorkbenchProject(project, query, options, cache),
    );
    const generatedAt = options.now ? options.now() : options.runtime.now();
    const merged = mergeWorkbenchPayloads(outcomes, query, generatedAt);
    const projects = outcomes.map((outcome) => {
      if (!outcome.ok || outcome.data === null) {
        return {
          id: outcome.root,
          root: outcome.root,
          name: outcome.name,
          ok: false,
          error: outcome.error,
          summary: null,
        };
      }
      const overview = outcome.data.overview;
      const itemTotal = safeCount(overview.total);
      const itemPass = safeCount(overview.pass);
      return {
        id: outcome.root,
        root: outcome.root,
        name: outcome.name,
        ok: true,
        error: null,
        summary: {
          total: itemTotal,
          pass: itemPass,
          failed: safeCount(overview.failed),
          unknown: safeCount(overview.unknown),
          pass_rate: passRateValue(itemPass, itemTotal),
        } satisfies WorkbenchProjectSummary,
      };
    });
    return workbenchJsonResponse(200, {
      ok: true,
      value: {
        spec_version: '0.1.0',
        generated_at: generatedAt,
        range: query.range,
        filters: {
          status: query.status,
          project: query.project,
          search: query.search,
          limit: query.limit,
        },
        projects,
        overview: merged.overview,
        records: merged.records,
      },
    });
  };
}

function registerHostPostRoute(
  ctx: CordisContextLike,
  routePath: string,
  handler: (request: WorkbenchHttpRequest) => Promise<Response>,
  runtime: DshRuntime | undefined,
  label: string,
): boolean {
  if (typeof ctx.inject !== 'function' || typeof ctx.effect !== 'function') return false;
  try {
    ctx.inject(['connection'], (scoped) => {
      try {
        const connection = scoped.get?.('connection');
        if (!isRecord(connection) || !isRecord(connection.fetch)) return;
        const fetchService = connection.fetch;
        if (typeof fetchService.register !== 'function') return;
        if (typeof scoped.effect !== 'function') return;
        const register = (fetchService.register as (options: Record<string, unknown>) => unknown).bind(fetchService);
        scoped.effect(
          () =>
            register({
              path: routePath,
              methods: ['POST'],
              requestBody: 'buffered',
              fetch: handler,
            }),
          label,
        );
      } catch (error) {
        runtime?.logger.warn(`${label} registration failed: ${describeError(error)}`);
      }
    });
    return true;
  } catch (error) {
    runtime?.logger.warn(`${label} registration failed: ${describeError(error)}`);
    return false;
  }
}

export function registerWorkbenchHostRoute(
  ctx: CordisContextLike,
  handler: (request: WorkbenchHttpRequest) => Promise<Response>,
  runtime?: DshRuntime,
): boolean {
  return registerHostPostRoute(ctx, WORKBENCH_ROUTE_PATH, handler, runtime, 'assay: workbench overview route');
}

export function registerAssaySettingsHostRoute(
  ctx: CordisContextLike,
  handler: (request: WorkbenchHttpRequest) => Promise<Response>,
  runtime?: DshRuntime,
): boolean {
  return registerHostPostRoute(ctx, ASSAY_SETTINGS_ROUTE_PATH, handler, runtime, 'assay: settings route');
}

function resolveApplyFallbackConfig(explicitConfigPath: string | undefined, runtime: DshRuntime): DshConfig | null {
  if (!explicitConfigPath) return null;
  const absolute = path.resolve(explicitConfigPath);
  const parent = path.dirname(absolute);
  const cwd = path.basename(parent) === '.assay' ? path.dirname(parent) : parent;
  return loadDshConfig(cwd, absolute, runtime.logger);
}

export function apply(ctx: CordisContextLike, config: DshPluginConfig = {}): void {
  if (!ctx || typeof ctx.on !== 'function') return;
  const explicitConfigPath = config.config_path ?? config.configPath;
  const workbenchDir = resolveWorkbenchDir({
    ...(config.workbench_dir === undefined ? {} : { workbenchDir: config.workbench_dir }),
    ...(config.dsh_home === undefined ? {} : { dshHome: config.dsh_home }),
  });
  const getHostService = (serviceName: string): unknown => {
    try {
      if (typeof ctx.get === 'function') {
        const service = ctx.get(serviceName);
        if (service !== undefined && service !== null) return service;
      }
      return (ctx as unknown as Record<string, unknown>)[serviceName];
    } catch {
      return safeInvoke(() => (ctx as unknown as Record<string, unknown>)[serviceName], undefined);
    }
  };
  const runtime = createNodeRuntime({
    ...(explicitConfigPath === undefined ? {} : { explicitConfigPath }),
    workbenchDir,
    getLlm: () => getHostService('llm'),
    getModelController: () => getHostService('modelController'),
    getModelSelection: () => {
      const service = getHostService('agentDefaultModel');
      return isRecord(service) && typeof service.currentSelection === 'function'
        ? (service.currentSelection as () => unknown)()
        : null;
    },
    ...(config.judge_timeout_ms === undefined ? {} : { judgeTimeoutMs: config.judge_timeout_ms }),
  });
  const fallbackConfig = resolveApplyFallbackConfig(explicitConfigPath, runtime);
  const projectRoot = config.project_root ?? fallbackConfig?.project_root ?? null;
  const workbenchHandler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    ...(projectRoot === null ? {} : { projectRoot }),
    ...(fallbackConfig === null ? {} : { fallbackConfig }),
    workspaceRegistry: () => {
      try {
        const registry = ctx.get?.('workspaceRegistry');
        if (isRecord(registry) && typeof registry.list === 'function') {
          return (registry.list as () => unknown).call(registry);
        }
      } catch (error) {
        runtime.logger.warn(`Assay: workspaceRegistry lookup failed: ${describeError(error)}`);
      }
      return [];
    },
  });
  registerWorkbenchHostRoute(ctx, workbenchHandler, runtime);
  const settingsHandler = createAssaySettingsHandler({ runtime, workbenchDir });
  registerAssaySettingsHostRoute(ctx, settingsHandler, runtime);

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
