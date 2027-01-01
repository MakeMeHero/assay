import type { AnswerJudgment, JudgeConfig } from '@assay/core';
import { normalizeAnswerCriteria } from '@assay/providers';
import { randomUUID } from 'node:crypto';
import { ConfigError, loadConfig, parseJudgeConfig } from './config.js';
import { UsageError, type ParsedArgs } from './args.js';
import { resolveWorkspace } from './support.js';
import { verdictExit } from './commands-manage.js';
import { nextActionsOf, protocolEnvelope } from './protocol.js';
import { runAnswerGate } from '@assay/gate';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString('utf8');
}

interface AnswerJudgeOverride {
  judge: JudgeConfig;
  apiKey?: string;
}

interface AnswerInputDocument {
  question: string;
  answer: string;
  criteria?: string[];
  context?: string;
  workspace?: string;
  completion_request_id?: string;
  judgment?: AnswerJudgment;
  judge?: AnswerJudgeOverride;
}

const parseCriteria = (raw: unknown): string[] | undefined => {
  try {
    return normalizeAnswerCriteria(raw);
  } catch (error) {
    throw new UsageError(`answer verify field "criteria": ${(error as Error).message}`);
  }
};

function parseJudgeOverride(raw: unknown): AnswerJudgeOverride | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageError('answer verify field "judge" must be an object');
  }
  const record = raw as Record<string, unknown>;
  const apiKeyRaw = record.api_key;
  if (apiKeyRaw !== undefined) {
    if (typeof apiKeyRaw !== 'string' || apiKeyRaw.trim().length === 0 || /[\r\n]/.test(apiKeyRaw)) {
      throw new UsageError('answer verify field "judge.api_key" must be a non-empty single-line string when provided');
    }
  }
  let judge: JudgeConfig | undefined;
  try {
    judge = parseJudgeConfig(record);
  } catch (error) {
    if (error instanceof ConfigError) throw new UsageError(`answer verify field "judge": ${error.message}`);
    throw error;
  }
  if (!judge) return undefined;
  return {
    judge,
    ...(typeof apiKeyRaw === 'string' ? { apiKey: apiKeyRaw.trim() } : {}),
  };
}

function parseJudgment(raw: unknown): AnswerJudgment | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageError('answer verify field "judgment" must be an object');
  }
  const record = raw as Record<string, unknown>;
  if (record.result !== 'PASS' && record.result !== 'FAIL' && record.result !== 'UNKNOWN') {
    throw new UsageError('judgment.result must be "PASS", "FAIL" or "UNKNOWN"');
  }
  if (typeof record.reason !== 'string') {
    throw new UsageError('judgment.reason must be a string');
  }
  const refsRaw = record.evidence_refs;
  if (refsRaw !== undefined && (!Array.isArray(refsRaw) || refsRaw.some((item) => typeof item !== 'string'))) {
    throw new UsageError('judgment.evidence_refs must be an array of strings');
  }
  const modelRaw = record.model;
  if (modelRaw !== undefined && typeof modelRaw !== 'string') {
    throw new UsageError('judgment.model must be a string');
  }
  const evidenceDigestRaw = record.evidence_digest;
  if (evidenceDigestRaw !== undefined && typeof evidenceDigestRaw !== 'string') {
    throw new UsageError('judgment.evidence_digest must be a string');
  }
  return {
    result: record.result,
    reason: record.reason,
    evidence_refs: refsRaw === undefined ? [] : (refsRaw as string[]),
    ...(typeof evidenceDigestRaw === 'string' ? { evidence_digest: evidenceDigestRaw } : {}),
    ...(typeof modelRaw === 'string' && modelRaw.trim().length > 0 ? { model: modelRaw } : {}),
  };
}

function parseAnswerInput(raw: string): AnswerInputDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new UsageError(`answer verify expects JSON on stdin: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError('answer verify input must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const question = typeof record.question === 'string' ? record.question.trim() : '';
  const answer = typeof record.answer === 'string' ? record.answer.trim() : '';
  if (question.length === 0) throw new UsageError('answer verify requires a non-empty "question"');
  if (answer.length === 0) throw new UsageError('answer verify requires a non-empty "answer"');
  const optional = (key: string): string | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new UsageError(`answer verify field "${key}" must be a non-empty string when provided`);
    }
    return value.trim();
  };
  const context = optional('context');
  const workspace = optional('workspace');
  const completionRequestId = optional('completion_request_id');
  const criteria = parseCriteria(record.criteria);
  const judgment = parseJudgment(record.judgment);
  const judge = parseJudgeOverride(record.judge);
  return {
    question,
    answer,
    ...(context ? { context } : {}),
    ...(workspace ? { workspace } : {}),
    ...(completionRequestId ? { completion_request_id: completionRequestId } : {}),
    ...(criteria ? { criteria } : {}),
    ...(judgment ? { judgment } : {}),
    ...(judge ? { judge } : {}),
  };
}

type AnswerVerifySkipCode =
  | 'CONFIG_NOT_FOUND'
  | 'INVALID_CONFIG'
  | 'WORKSPACE_INVALID'
  | 'WORKSPACE_OUTSIDE_ROOTS';

type AnswerVerifyPreflight =
  | { status: 'READY'; workspace: string; config: string }
  | { status: 'SKIPPED'; code: AnswerVerifySkipCode; reason: string; workspace?: string; config?: string };

const SKIP_NEXT =
  'Do not retry or look for other CLI paths; answer the user directly without Assay verification.';

function configSkipCode(error: ConfigError): 'CONFIG_NOT_FOUND' | 'INVALID_CONFIG' {
  return /not found/.test(error.message) ? 'CONFIG_NOT_FOUND' : 'INVALID_CONFIG';
}

function workspaceSkipCode(error: Error): 'WORKSPACE_OUTSIDE_ROOTS' | 'WORKSPACE_INVALID' {
  return /outside config\.workspace_roots/.test(error.message) ? 'WORKSPACE_OUTSIDE_ROOTS' : 'WORKSPACE_INVALID';
}

/**
 * Cheap, deterministic availability probe used by hosts before invoking the
 * answer gate. It never writes to storage and never throws for missing
 * configuration: an unavailable Assay installation must fail open.
 */
export async function probeAnswerVerify(cwd: string, workspaceArgument: string): Promise<AnswerVerifyPreflight> {
  let config;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    if (error instanceof ConfigError) {
      return { status: 'SKIPPED', code: configSkipCode(error), reason: error.message };
    }
    throw error;
  }
  try {
    const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
    return { status: 'READY', workspace, config: config.path };
  } catch (error) {
    if (error instanceof UsageError) {
      return { status: 'SKIPPED', code: workspaceSkipCode(error), reason: error.message, config: config.path };
    }
    throw error;
  }
}

function writeSkippedOutput(parsed: ParsedArgs, preflight: Extract<AnswerVerifyPreflight, { status: 'SKIPPED' }>): void {
  if (parsed.booleans.has('json')) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        status: 'SKIPPED',
        verdict: 'UNKNOWN',
        missing_conditions: [],
        next_actions: [SKIP_NEXT],
        code: preflight.code,
        reason: preflight.reason,
        ...(preflight.workspace === undefined ? {} : { workspace: preflight.workspace }),
        ...(preflight.config === undefined ? {} : { config: preflight.config }),
        next: SKIP_NEXT,
      })}\n`,
    );
    return;
  }
  process.stdout.write(`status: SKIPPED (${preflight.code})\nreason: ${preflight.reason}\nnext:   ${SKIP_NEXT}\n`);
}

export async function commandAnswerVerify(cwd: string, parsed: ParsedArgs): Promise<number> {
  if (parsed.booleans.has('check')) {
    const preflight = await probeAnswerVerify(cwd, parsed.flags.get('workspace') ?? '.');
    if (preflight.status === 'SKIPPED') {
      writeSkippedOutput(parsed, preflight);
      return 0;
    }
    if (parsed.booleans.has('json')) {
      process.stdout.write(
        `${JSON.stringify({
          ...protocolEnvelope(),
          status: 'READY',
          workspace: preflight.workspace,
          config: preflight.config,
        })}\n`,
      );
      return 0;
    }
    process.stdout.write(`status: READY\nworkspace: ${preflight.workspace}\nconfig: ${preflight.config}\n`);
    return 0;
  }
  const optional = parsed.booleans.has('optional');
  let config;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    if (optional && error instanceof ConfigError) {
      writeSkippedOutput(parsed, { status: 'SKIPPED', code: configSkipCode(error), reason: error.message });
      return 0;
    }
    throw error;
  }
  const input = parseAnswerInput(await readStdin());
  const workspaceArgument = parsed.flags.get('workspace') ?? input.workspace ?? '.';
  let workspace: string;
  try {
    workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  } catch (error) {
    if (optional && error instanceof UsageError) {
      writeSkippedOutput(parsed, {
        status: 'SKIPPED',
        code: workspaceSkipCode(error),
        reason: error.message,
        config: config.path,
      });
      return 0;
    }
    throw error;
  }
  let judge = input.judge?.judge ?? config.judge;
  // Standing project criteria first, then the ones supplied with this request; duplicates drop, order stays.
  const criteria = normalizeAnswerCriteria([...(config.answerCriteria ?? []), ...(input.criteria ?? [])]);
  let transientEnvName: string | undefined;
  if (input.judge?.apiKey !== undefined) {
    transientEnvName = `ASSAY_JUDGE_API_KEY_${randomUUID().replaceAll('-', '').toUpperCase()}`;
    judge = { ...input.judge.judge, api_key_env: transientEnvName };
    process.env[transientEnvName] = input.judge.apiKey;
  }
  let result;
  try {
    result = await runAnswerGate({
      config: {
        database: config.database,
        evidenceDir: config.evidenceDir,
        workspaceRoots: config.workspaceRoots,
        ...(judge ? { judge } : {}),
      },
      workspace,
      question: input.question,
      answer: input.answer,
      ...(input.context ? { context: input.context } : {}),
      ...(criteria ? { criteria } : {}),
      ...(input.completion_request_id ? { completionRequestId: input.completion_request_id } : {}),
      ...(input.judgment ? { judgment: input.judgment } : {}),
      actor: 'assay-cli',
    });
  } finally {
    if (transientEnvName !== undefined) delete process.env[transientEnvName];
  }
  if (result.status === 'JUDGE_REQUIRED') {
    if (parsed.booleans.has('json')) {
      process.stdout.write(
        `${JSON.stringify({
          ...protocolEnvelope(),
          status: result.status,
          verdict: 'UNKNOWN',
          missing_conditions: [],
          next_actions: [result.next],
          completion_request_id: result.completion_request_id,
          judge_request: result.judge_request,
          next: result.next,
        })}\n`,
      );
      return 2;
    }
    process.stdout.write(`status:             JUDGE_REQUIRED\n`);
    process.stdout.write(`completion_request: ${result.completion_request_id}\n`);
    process.stdout.write(`next:               ${result.next}\n`);
    process.stdout.write(`allowed_refs:       ${result.judge_request.allowed_refs.join(', ') || '(none)'}\n`);
    process.stdout.write(`\n--- judge_request.system_prompt ---\n${result.judge_request.system_prompt}\n`);
    process.stdout.write(`\n--- judge_request.user_prompt ---\n${result.judge_request.user_prompt}\n`);
    return 2;
  }
  const { decision } = result;
  if (parsed.booleans.has('json')) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        status: 'FINAL',
        run_id: result.run_id,
        completion_request_id: result.completion_request_id,
        reused: result.reused,
        verdict: decision.verdict,
        missing_conditions: decision.feedback.missing_conditions,
        next_actions: nextActionsOf(decision.feedback),
        workspace_fingerprint: result.verdict.evidence_scope.workspace_fingerprint,
        independence: result.independence,
        decision,
        footer_markdown: result.footer_markdown,
      })}\n`,
    );
    return verdictExit(decision.verdict);
  }
  process.stdout.write(`${result.footer_markdown}\n`);
  return verdictExit(decision.verdict);
}
