import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Assay Host Bridge.
 *
 * Host adapters (Claude Code, Codex, DeepSeek Harness, ...) translate host
 * events into the versioned Assay machine protocol and map the engine verdict
 * back to host actions. All verification decisions stay inside the Assay
 * engine; this module never computes PASS on its own and fails closed to
 * UNKNOWN / review / skip on any timeout, parse error, version mismatch or
 * missing configuration.
 */

export const HOST_PROTOCOL_VERSION = '1.0';
export const HOST_PROTOCOL_MAJOR = HOST_PROTOCOL_VERSION.split('.')[0]!;
export const ASSAY_CLI_PACKAGE_NAME = '@makemehero008/assay';

export type Verdict = 'PASS' | 'FAILED' | 'UNKNOWN';
export type HostAction = 'allow' | 'block' | 'human_review';

export interface AssayProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

export type CliSource = 'project-config' | 'bundled' | 'path';

export interface ResolvedAssayCli {
  source: CliSource;
  command: string;
  args: string[];
  version?: string | null;
  detail: string;
}

export interface ProjectCliConfig {
  assay_cli?: unknown;
  assay_command?: unknown;
  node?: unknown;
}

export interface ResolveCliOptions {
  projectRoot?: string;
  hostId?: string;
  configFile?: string;
  /** Explicit project config block; when provided the config file is not read. */
  projectConfig?: ProjectCliConfig | null;
  /** Directory containing the adapter bundle; used to resolve the bundled CLI dependency. */
  adapterDir?: string;
  /** Explicit bundled CLI entry (js file) or package directory. */
  bundledCliPath?: string;
  cliPackageName?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
  readText?: (file: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultReadText(file: string): string {
  return readFileSync(file, 'utf8');
}

function isJsEntry(file: string): boolean {
  return /\.(?:js|mjs|cjs)$/i.test(file);
}

function readProjectCliConfig(options: ResolveCliOptions): ProjectCliConfig | null {
  if (options.projectConfig !== undefined) return options.projectConfig;
  const file =
    options.configFile ??
    (options.projectRoot && options.hostId
      ? path.join(options.projectRoot, '.assay', `${options.hostId}.json`)
      : null);
  if (!file) return null;
  try {
    const parsed: unknown = JSON.parse((options.readText ?? defaultReadText)(file));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveFromProjectConfig(config: ProjectCliConfig | null): ResolvedAssayCli | null {
  if (config === null) return null;
  const rawCommand = config.assay_command;
  if (rawCommand !== undefined && rawCommand !== null) {
    if (
      Array.isArray(rawCommand) &&
      rawCommand.length > 0 &&
      rawCommand.every((part) => typeof part === 'string' && part.length > 0)
    ) {
      const parts = rawCommand.map(String);
      return {
        source: 'project-config',
        command: parts[0]!,
        args: parts.slice(1),
        detail: `project config assay_command (${parts.join(' ')})`,
      };
    }
  }
  const rawCli = config.assay_cli;
  if (typeof rawCli === 'string' && rawCli.trim().length > 0) {
    const cli = rawCli.trim();
    if (isJsEntry(cli)) {
      const node = typeof config.node === 'string' && config.node.trim().length > 0 ? config.node.trim() : process.execPath;
      return {
        source: 'project-config',
        command: node,
        args: [cli],
        detail: `project config assay_cli (${cli})`,
      };
    }
    return {
      source: 'project-config',
      command: cli,
      args: [],
      detail: `project config assay_cli (${cli})`,
    };
  }
  return null;
}

function bundledFromPackageDir(
  packageDir: string,
  exists: (file: string) => boolean,
  readText: (file: string) => string,
  cliPackageName: string,
): ResolvedAssayCli | null {
  const manifestPath = path.join(packageDir, 'package.json');
  if (!exists(manifestPath)) return null;
  try {
    const manifest: unknown = JSON.parse(readText(manifestPath));
    if (!isRecord(manifest)) return null;
    const binField = manifest.bin;
    let bin: string | null = null;
    if (typeof binField === 'string') bin = binField;
    else if (isRecord(binField) && typeof binField.assay === 'string') bin = binField.assay;
    const entry = path.resolve(packageDir, bin ?? path.join('dist', 'assay.js'));
    if (!exists(entry)) return null;
    const version = typeof manifest.version === 'string' ? manifest.version : null;
    return {
      source: 'bundled',
      command: process.execPath,
      args: [entry],
      version,
      detail: `${cliPackageName}@${version ?? 'unknown'} (${entry})`,
    };
  } catch {
    return null;
  }
}

function resolveBundled(options: ResolveCliOptions): ResolvedAssayCli | null {
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? defaultReadText;
  const cliPackageName = options.cliPackageName ?? ASSAY_CLI_PACKAGE_NAME;
  const explicit = options.bundledCliPath?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isJsEntry(resolved)) {
      if (!exists(resolved)) return null;
      return {
        source: 'bundled',
        command: process.execPath,
        args: [resolved],
        version: null,
        detail: `bundled CLI (${resolved})`,
      };
    }
    return bundledFromPackageDir(resolved, exists, readText, cliPackageName);
  }
  const adapterDir = options.adapterDir ?? path.dirname(fileURLToPath(import.meta.url));
  try {
    const requireFromAdapter = createRequire(path.join(path.resolve(adapterDir), 'index.js'));
    const manifestPath = requireFromAdapter.resolve(`${cliPackageName}/package.json`);
    return bundledFromPackageDir(path.dirname(manifestPath), exists, readText, cliPackageName);
  } catch {
    return null;
  }
}

function parseWindowsShimEntry(shimPath: string, readText: (file: string) => string): string | null {
  try {
    const content = readText(shimPath);
    const match =
      content.match(/"%~dp0\\([^"]+\.(?:js|mjs|cjs))"/i) ??
      content.match(/%dp0%\\([^"\r\n]+\.(?:js|mjs|cjs))/i);
    if (!match || !match[1]) return null;
    return path.resolve(path.dirname(shimPath), match[1].replace(/\\/g, path.sep));
  } catch {
    return null;
  }
}

function resolveFromPath(options: ResolveCliOptions): ResolvedAssayCli | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? defaultReadText;
  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath.length === 0) return null;
  const names =
    platform === 'win32'
      ? ['assay.cmd', 'assay.exe', 'assay.bat', 'assay']
      : ['assay'];
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"+|"+$/g, '');
    if (trimmed.length === 0) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (!exists(candidate)) continue;
      if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(candidate)) {
        const entry = parseWindowsShimEntry(candidate, readText);
        if (entry && exists(entry)) {
          return {
            source: 'path',
            command: process.execPath,
            args: [entry],
            detail: `PATH shim ${candidate} -> ${entry}`,
          };
        }
      } else if (isJsEntry(candidate)) {
        return {
          source: 'path',
          command: process.execPath,
          args: [candidate],
          detail: `PATH ${candidate}`,
        };
      }
      return { source: 'path', command: candidate, args: [], detail: `PATH ${candidate}` };
    }
  }
  return null;
}

/**
 * Resolve the Assay CLI in the order: project config override -> bundled fixed
 * version -> PATH. Returns null when nothing is found; callers must fail closed.
 */
export function resolveAssayCli(options: ResolveCliOptions = {}): ResolvedAssayCli | null {
  return (
    resolveFromProjectConfig(readProjectCliConfig(options)) ??
    resolveBundled(options) ??
    resolveFromPath(options)
  );
}

function quoteWindowsArg(value: string): string {
  return /[\s"]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

export interface RunCliOptions {
  inputText?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  platform?: NodeJS.Platform;
  maxOutputChars?: number;
}

export function runAssayCli(
  cli: ResolvedAssayCli,
  args: string[],
  options: RunCliOptions = {},
): Promise<AssayProcessResult> {
  return new Promise((resolve) => {
    const spawnImpl = options.spawnImpl ?? spawn;
    const platform = options.platform ?? process.platform;
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
        ? (options.timeoutMs as number)
        : 120_000;
    const maxOutputChars = options.maxOutputChars ?? 8_000_000;
    const [bin, ...prefixArgs] = [cli.command, ...cli.args];
    if (!bin) {
      resolve({ code: null, stdout: '', stderr: '', error: 'empty Assay command' });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      const needsCmdShim = platform === 'win32' && !/\.exe$/i.test(bin);
      if (needsCmdShim) {
        const line = [bin, ...prefixArgs, ...args].map(quoteWindowsArg).join(' ');
        child = spawnImpl((options.env ?? process.env).ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        child = spawnImpl(bin, [...prefixArgs, ...args], {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: AssayProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    const kill = (): void => {
      try {
        child.kill();
      } catch {
        // Best-effort kill; the settled guard keeps the first result.
      }
    };
    timer = setTimeout(() => {
      kill();
      finish({ code: null, stdout, stderr, error: `timeout after ${timeoutMs}ms`, timedOut: true });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (stdout.length + stderr.length > maxOutputChars) {
        kill();
        finish({ code: null, stdout, stderr, error: 'output limit exceeded' });
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
      if (stdout.length + stderr.length > maxOutputChars) {
        kill();
        finish({ code: null, stdout, stderr, error: 'output limit exceeded' });
      }
    });
    child.once('error', (error: Error) => {
      finish({ code: null, stdout, stderr, error: error.message });
    });
    child.once('close', (code: number | null) => {
      finish({ code, stdout, stderr });
    });
    try {
      child.stdin?.end(options.inputText ?? undefined);
    } catch {
      // A process that exits before reading stdin still settles via close/error.
    }
  });
}

export function parseLastJsonLine(stdout: string): unknown {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]!) as unknown;
    } catch {
      // keep scanning upwards for the last JSON line
    }
  }
  return null;
}

export function protocolVersionOf(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  return typeof payload.protocol_version === 'string' && payload.protocol_version.length > 0
    ? payload.protocol_version
    : null;
}

export function isProtocolCompatible(payload: unknown, expectedMajor: string = HOST_PROTOCOL_MAJOR): boolean {
  const version = protocolVersionOf(payload);
  return version !== null && version.split('.')[0] === expectedMajor;
}

export interface CliVersionCheck {
  ok: boolean;
  cli_version: string | null;
  protocol_version: string | null;
  source: CliSource | null;
  detail: string;
}

/**
 * Version check against the engine's `version --json` protocol. Older CLIs
 * that only print human text are reported as incompatible (fail closed).
 */
export async function checkAssayCliVersion(
  cli: ResolvedAssayCli,
  options: RunCliOptions & { requiredMajor?: string } = {},
): Promise<CliVersionCheck> {
  const result = await runAssayCli(cli, ['version', '--json'], {
    ...options,
    timeoutMs: options.timeoutMs ?? 5_000,
  });
  if (result.error) {
    return {
      ok: false,
      cli_version: null,
      protocol_version: null,
      source: cli.source,
      detail: result.error,
    };
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 300);
    return {
      ok: false,
      cli_version: null,
      protocol_version: null,
      source: cli.source,
      detail: detail.length > 0 ? detail : `version exited with code ${String(result.code)}`,
    };
  }
  const parsed = parseLastJsonLine(result.stdout);
  if (!isRecord(parsed)) {
    return {
      ok: false,
      cli_version: null,
      protocol_version: null,
      source: cli.source,
      detail: 'CLI did not return the version JSON protocol (upgrade Assay CLI)',
    };
  }
  const cliVersion = typeof parsed.cli_version === 'string' ? parsed.cli_version : null;
  const protocolVersion = protocolVersionOf(parsed);
  const requiredMajor = options.requiredMajor ?? HOST_PROTOCOL_MAJOR;
  const compatible =
    cliVersion !== null && protocolVersion !== null && protocolVersion.split('.')[0] === requiredMajor;
  return {
    ok: compatible,
    cli_version: cliVersion,
    protocol_version: protocolVersion,
    source: cli.source,
    detail: compatible
      ? `Assay CLI ${cliVersion} (protocol ${protocolVersion})`
      : `incompatible Assay CLI protocol ${protocolVersion ?? '<none>'} (expected ${requiredMajor}.x)`,
  };
}

export interface CliJsonResult {
  ok: boolean;
  code: number | null;
  payload: Record<string, unknown> | null;
  error?: { code: string; message: string };
  raw: AssayProcessResult;
}

/**
 * Run a CLI command that speaks the Host Bridge JSON protocol. Any transport
 * failure, unexpected exit code, non-JSON output or missing/incompatible
 * protocol_version is reported as a structured error instead of guessing.
 */
export async function runAssayJson(
  cli: ResolvedAssayCli,
  args: string[],
  options: RunCliOptions & { acceptedExitCodes?: readonly number[] } = {},
): Promise<CliJsonResult> {
  const accepted = options.acceptedExitCodes ?? [0, 1, 2];
  const raw = await runAssayCli(cli, args, options);
  if (raw.error) {
    const code = raw.timedOut || /timeout/i.test(raw.error) ? 'CLI_TIMEOUT' : 'CLI_UNAVAILABLE';
    return { ok: false, code: raw.code, payload: null, error: { code, message: raw.error }, raw };
  }
  if (raw.code === null || !accepted.includes(raw.code)) {
    const detail = (raw.stderr || raw.stdout).trim().slice(0, 300);
    return {
      ok: false,
      code: raw.code,
      payload: null,
      error: {
        code: 'CLI_UNAVAILABLE',
        message: detail.length > 0 ? detail : `Assay CLI exited with code ${String(raw.code)}`,
      },
      raw,
    };
  }
  const parsed = parseLastJsonLine(raw.stdout);
  if (!isRecord(parsed)) {
    const detail = (raw.stderr || raw.stdout).trim().slice(0, 300);
    return {
      ok: false,
      code: raw.code,
      payload: null,
      error: {
        code: 'CLI_UNAVAILABLE',
        message: detail.length > 0 ? detail : 'Assay CLI produced no JSON object',
      },
      raw,
    };
  }
  if (!isProtocolCompatible(parsed)) {
    return {
      ok: false,
      code: raw.code,
      payload: parsed,
      error: {
        code: 'PROTOCOL_INCOMPATIBLE',
        message: `Assay CLI response protocol ${protocolVersionOf(parsed) ?? '<none>'} is incompatible with ${HOST_PROTOCOL_VERSION}`,
      },
      raw,
    };
  }
  return { ok: true, code: raw.code, payload: parsed, raw };
}

export function normalizeVerdict(value: unknown): Verdict {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === 'PASS') return 'PASS';
    if (upper === 'FAILED' || upper === 'FAIL') return 'FAILED';
  }
  return 'UNKNOWN';
}

export interface GateOutcomeMapping {
  verdict: Verdict;
  action: HostAction;
  shouldBlock: boolean;
  shouldContinue: boolean;
  requiresReview: boolean;
}

/**
 * Map an engine verdict to host behavior. Only an explicit engine PASS allows
 * the turn to finish; FAILED blocks when the host can block, otherwise both
 * FAILED-without-block and UNKNOWN require human review.
 */
export function mapGateVerdict(verdict: unknown, options: { canBlock?: boolean } = {}): GateOutcomeMapping {
  const normalized = normalizeVerdict(verdict);
  if (normalized === 'PASS') {
    return {
      verdict: 'PASS',
      action: 'allow',
      shouldBlock: false,
      shouldContinue: false,
      requiresReview: false,
    };
  }
  if (normalized === 'FAILED' && options.canBlock !== false) {
    return {
      verdict: 'FAILED',
      action: 'block',
      shouldBlock: true,
      shouldContinue: true,
      requiresReview: false,
    };
  }
  return {
    verdict: normalized,
    action: 'human_review',
    shouldBlock: false,
    shouldContinue: false,
    requiresReview: true,
  };
}

export interface WorkbenchQueryBridgeOptions extends RunCliOptions {
  projectRoot: string;
  range?: 'today' | '7d' | '30d' | 'all';
  status?: Verdict;
  search?: string;
  limit?: number;
}

export async function queryWorkbench(
  cli: ResolvedAssayCli,
  options: WorkbenchQueryBridgeOptions,
): Promise<CliJsonResult> {
  const { projectRoot, range, status, search, limit, ...runOptions } = options;
  const args = [
    'workbench',
    'query',
    '--json',
    ...(range === undefined ? [] : ['--range', range]),
    ...(limit === undefined ? [] : ['--limit', String(limit)]),
    ...(status === undefined ? [] : ['--status', status]),
    ...(search === undefined || search.length === 0 ? [] : ['--search', search]),
  ];
  return runAssayJson(cli, args, { ...runOptions, cwd: runOptions.cwd ?? projectRoot });
}

export interface JudgePromptInput {
  system: string;
  user: string;
  suffix: string;
  maxTokens: number;
}

export type JudgeModelCall = (input: JudgePromptInput) => Promise<string>;

export interface JudgeVerdict {
  result: Verdict;
  reason: string;
  evidence_refs: string[];
}

export interface JudgeJudgment extends JudgeVerdict {
  evidence_digest: string;
  model: string;
}

export function parseJudgeOutput(content: string): { verdict?: JudgeVerdict; error?: string } {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }
  if (!isRecord(parsed)) return { error: '评审输出不是有效 JSON' };
  const result = typeof parsed.result === 'string' ? parsed.result.trim().toUpperCase() : '';
  if (result !== 'PASS' && result !== 'FAIL' && result !== 'UNKNOWN') {
    return { error: `评审 result 非法：${String(parsed.result)}` };
  }
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
  if (reason.length === 0) return { error: '评审缺少 reason' };
  const evidenceRefs = Array.isArray(parsed.evidence_refs)
    ? parsed.evidence_refs
        .filter((ref): ref is string => typeof ref === 'string')
        .map((ref) => ref.trim())
        .filter((ref) => ref.length > 0)
    : [];
  return {
    verdict: {
      result: result === 'FAIL' ? 'FAILED' : result,
      reason,
      evidence_refs: evidenceRefs,
    },
  };
}

export interface JudgeRoundTripOptions {
  request: unknown;
  model: string;
  callModel: JudgeModelCall;
  maxAttempts?: number;
  maxTokens?: number;
}

/**
 * Host judge round-trip: validates the engine's judge_request, calls the host
 * model, parses the strict JSON judgment and retries malformed output once.
 */
export async function runJudgeRoundTrip(options: JudgeRoundTripOptions): Promise<JudgeJudgment> {
  const request = options.request;
  if (
    !isRecord(request) ||
    typeof request.system_prompt !== 'string' ||
    typeof request.user_prompt !== 'string' ||
    typeof request.evidence_digest !== 'string'
  ) {
    throw new Error('Assay JUDGE_REQUIRED 缺少有效的 judge_request');
  }
  const maxAttempts = Number.isFinite(options.maxAttempts) && (options.maxAttempts as number) > 0 ? (options.maxAttempts as number) : 2;
  const maxTokens = options.maxTokens ?? 8192;
  let lastError = '未知错误';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const suffix =
      attempt === 0
        ? ''
        : `\n\n【上次输出未通过格式校验：${lastError}】本次必须只输出一个合法 JSON 对象，不要输出 Markdown 代码块或额外解释。`;
    const content = await options.callModel({
      system: request.system_prompt,
      user: request.user_prompt,
      suffix,
      maxTokens,
    });
    const parsed = parseJudgeOutput(content);
    if (parsed.verdict) {
      return {
        result: parsed.verdict.result,
        reason: parsed.verdict.reason,
        evidence_refs: parsed.verdict.evidence_refs,
        evidence_digest: request.evidence_digest,
        model: options.model,
      };
    }
    lastError = parsed.error ?? '输出格式无效';
  }
  throw new Error(
    `评审模型${maxAttempts === 2 ? '两次' : `${maxAttempts}次`}输出均未通过格式校验：${lastError}`,
  );
}

export interface AnswerVerifyRequest {
  question: string;
  answer: string;
  completionRequestId: string;
  /** Explicit acceptance points the reply must satisfy; relayed unchanged on both protocol steps. */
  criteria?: string[];
}

export interface AnswerJudgeProvider {
  model: string;
  callModel: JudgeModelCall;
  maxTokens?: number;
}

export type AnswerVerifyBridgeResult =
  | { status: 'final'; payload: Record<string, unknown>; runId: string | null; verdict: Verdict }
  | { status: 'judge_required'; payload: Record<string, unknown>; runId: string | null }
  | { status: 'skipped'; code: string; reason: string; cachedSkip: boolean };

export interface AnswerVerifyBridgeOptions extends RunCliOptions {
  cli: ResolvedAssayCli;
  request: AnswerVerifyRequest;
  workspace?: string;
  judge?: AnswerJudgeProvider | null;
  resolveJudge?: () =>
    | AnswerJudgeProvider
    | null
    | undefined
    | Promise<AnswerJudgeProvider | null | undefined>;
}

/**
 * `answer verify` bridge including the JUDGE_REQUIRED round-trip. The engine
 * decides the verdict; this function only relays the host judgment and maps
 * every failure to a SKIPPED/UNKNOWN outcome.
 */
export async function verifyAnswerWithBridge(
  options: AnswerVerifyBridgeOptions,
): Promise<AnswerVerifyBridgeResult> {
  const { cli, request, workspace, judge, resolveJudge, ...runOptions } = options;
  const basePayload: Record<string, unknown> = {
    question: request.question,
    answer: request.answer,
    completion_request_id: request.completionRequestId,
    ...(request.criteria && request.criteria.length > 0 ? { criteria: request.criteria } : {}),
  };
  const args = [
    'answer',
    'verify',
    '--workspace',
    workspace ?? '.',
    '--json',
    '--optional',
  ];
  const skippedFromError = (error: { code: string; message: string }): AnswerVerifyBridgeResult => ({
    status: 'skipped',
    code: error.code,
    reason: error.message,
    // A timeout or transient CLI failure must not disable answer verification
    // for the rest of the session; only deterministic skips are cachable.
    cachedSkip: false,
  });
  const first = await runAssayJson(cli, args, { ...runOptions, inputText: JSON.stringify(basePayload) });
  if (!first.ok) return skippedFromError(first.error ?? { code: 'CLI_UNAVAILABLE', message: 'answer verify failed' });
  let payload = first.payload!;
  const deterministicSkip = (code: string): boolean =>
    code === 'CONFIG_NOT_FOUND' ||
    code === 'INVALID_CONFIG' ||
    code === 'WORKSPACE_INVALID' ||
    code === 'WORKSPACE_OUTSIDE_ROOTS';
  if (typeof payload.status === 'string' && payload.status.toUpperCase() === 'SKIPPED') {
    const code = typeof payload.code === 'string' && payload.code.length > 0 ? payload.code : 'SKIPPED';
    const reason = typeof payload.reason === 'string' && payload.reason.length > 0 ? payload.reason : code;
    return { status: 'skipped', code, reason, cachedSkip: deterministicSkip(code) };
  }
  if (payload.status === 'JUDGE_REQUIRED') {
    let provider: AnswerJudgeProvider | null | undefined = judge;
    if (provider === undefined && typeof resolveJudge === 'function') {
      provider = await Promise.resolve(resolveJudge()).catch(() => null);
    }
    if (provider) {
      let judgment: JudgeJudgment;
      try {
        judgment = await runJudgeRoundTrip({
          request: payload.judge_request,
          model: provider.model,
          callModel: provider.callModel,
          ...(provider.maxTokens === undefined ? {} : { maxTokens: provider.maxTokens }),
        });
      } catch (error) {
        return {
          status: 'skipped',
          code: 'JUDGE_CALL_FAILED',
          reason: error instanceof Error ? error.message : String(error),
          cachedSkip: false,
        };
      }
      const second = await runAssayJson(cli, args, {
        ...runOptions,
        inputText: JSON.stringify({ ...basePayload, judgment }),
      });
      if (!second.ok) {
        return skippedFromError(second.error ?? { code: 'CLI_UNAVAILABLE', message: 'answer verify failed' });
      }
      payload = second.payload!;
      if (typeof payload.status === 'string' && payload.status.toUpperCase() === 'SKIPPED') {
        const code = typeof payload.code === 'string' && payload.code.length > 0 ? payload.code : 'SKIPPED';
        const reason = typeof payload.reason === 'string' && payload.reason.length > 0 ? payload.reason : code;
        return { status: 'skipped', code, reason, cachedSkip: deterministicSkip(code) };
      }
    }
  }
  const runId = typeof payload.run_id === 'string' ? payload.run_id : null;
  if (payload.status === 'JUDGE_REQUIRED') {
    return { status: 'judge_required', payload, runId };
  }
  return { status: 'final', payload, runId, verdict: normalizeVerdict(payload.verdict) };
}
