import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  createAssayEvent,
  eventIdFor,
  eventPayloadDigest,
  isHostVersionSupported,
  sha256,
  type AdapterDescriptor,
  type AssayEvent,
  type AssayEventKind,
  type HostCapabilities,
} from '@assay/core';
import type {
  AnswerGateInput,
  AnswerGateResult,
  AnswerVerifyResult,
  GateDecision,
  GateRunInput,
  GateRunResult,
  GateServiceConfig,
} from '@assay/gate';
import { ingestProtocolEvent, runAnswerGate, runGate } from '@assay/gate';
import { loadPackFile } from '@assay/schemas';
import type { Store } from '@assay/storage';
import {
  CLAUDE_ADAPTER_HOST,
  CLAUDE_CODE_DESCRIPTOR,
  CLAUDE_EVENT_MAP,
  adapterBudget,
  type ClaudeAdapterConfig,
  type ClaudeHookEvent,
} from './types.js';

export interface AdapterRuntime {
  projectRoot: string;
  config: ClaudeAdapterConfig;
  projectConfig: GateServiceConfig;
  store: Store;
  now?: () => string;
  gateRunner?: (input: GateRunInput) => Promise<GateRunResult>;
  hostVersion?: string;
  /**
   * Test/contract hook: when a host loses hook capability the adapter must
   * degrade instead of claiming enforcement. Production uses the descriptor.
   */
  hostCapabilities?: HostCapabilities;
  adapterDescriptor?: AdapterDescriptor;
  answerGateRunner?: (input: AnswerGateInput) => Promise<AnswerVerifyResult>;
}

function isJudgeRequired(result: AnswerVerifyResult): result is Exclude<AnswerVerifyResult, AnswerGateResult> {
  return 'status' in result && result.status === 'JUDGE_REQUIRED';
}

export interface ClaudeHookResult {
  output: Record<string, unknown>;
  action: 'allow' | 'block';
  decision?: GateDecision;
  run_id?: string;
  error: string | null;
  refused?: boolean;
  conflict?: boolean;
  duplicate?: boolean;
  degraded?: boolean;
  reused?: boolean;
  event_id?: string;
  answer_decision?: GateDecision;
  answer_run_id?: string;
}

interface PackMeta {
  task_goal: string | null;
  goal_revision: number | null;
  pack_id: string | null;
  pack_revision: number | null;
  pack_digest: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function digestOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return sha256(value);
}

function transcriptSize(event: ClaudeHookEvent): number | null {
  if (typeof event.transcript_path !== 'string' || event.transcript_path.length === 0) return null;
  try {
    return statSync(event.transcript_path).size;
  } catch {
    return null;
  }
}

function transcriptText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .map((item) => asRecord(item))
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => (item.text as string).trim())
    .filter((text) => text.length > 0)
    .join('\n');
}

const READ_ONLY_TOOL_NAMES = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'WebSearch',
  'WebFetch',
  'TodoRead',
]);

function transcriptToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asRecord(item))
    .filter((item) => item.type === 'tool_use' && typeof item.name === 'string')
    .map((item) => item.name as string);
}

interface TranscriptTurn {
  question: string;
  answer: string;
  readOnly: boolean;
}

function extractTranscriptTurn(transcriptPath: string | undefined): TranscriptTurn | null {
  if (!transcriptPath) return null;
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  let lastUser = '';
  let lastAssistant = '';
  let turnTools: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = asRecord(JSON.parse(trimmed) as unknown);
    } catch {
      continue;
    }
    const message = asRecord(parsed.message);
    const role = typeof message.role === 'string' ? message.role : typeof parsed.type === 'string' ? parsed.type : '';
    const content = message.content ?? parsed.content;
    if (role === 'assistant') {
      turnTools.push(...transcriptToolNames(content));
    }
    const text = transcriptText(content);
    if (text.length === 0) continue;
    if (role === 'user') {
      lastUser = text;
      lastAssistant = '';
      turnTools = [];
    } else if (role === 'assistant') {
      lastAssistant = text;
    }
  }
  if (lastUser.length === 0 || lastAssistant.length === 0) return null;
  return {
    question: lastUser,
    answer: lastAssistant,
    readOnly: turnTools.every((name) => READ_ONLY_TOOL_NAMES.has(name)),
  };
}

function descriptorFor(runtime: AdapterRuntime): AdapterDescriptor {
  return runtime.adapterDescriptor ?? CLAUDE_CODE_DESCRIPTOR;
}

function capabilitiesFor(runtime: AdapterRuntime): HostCapabilities {
  return runtime.hostCapabilities ?? descriptorFor(runtime).capabilities;
}

function currentHostVersion(runtime: AdapterRuntime): string | null {
  const version = runtime.hostVersion ?? runtime.config.host_version;
  return version && version.trim().length > 0 ? version.trim() : null;
}

function versionRefusal(runtime: AdapterRuntime): string | null {
  const descriptor = descriptorFor(runtime);
  const version = currentHostVersion(runtime);
  if (!version) return null;
  if (isHostVersionSupported(version, descriptor.host_version_range)) return null;
  return (
    `Assay: Claude Code ${version} 不在适配器支持范围 ` +
    `>=${descriptor.host_version_range.min} <${descriptor.host_version_range.max_exclusive}；` +
    `适配器拒绝加载（未验证）。请升级 Assay 适配器或宿主；核心 CLI/MCP 不受影响。`
  );
}

function readPackMeta(runtime: AdapterRuntime): PackMeta | null {
  try {
    const pack = loadPackFile(path.resolve(runtime.projectRoot, runtime.config.pack));
    return {
      task_goal: pack.task_goal,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
    };
  } catch {
    // The Pack may not exist or be valid yet; the gate will report the binding mismatch.
    return null;
  }
}

function ensureTask(runtime: AdapterRuntime, kind: AssayEventKind, event: ClaudeHookEvent, meta: PackMeta | null): string | null {
  const taskId = runtime.config.task_id;
  const existing = runtime.store.getTask(taskId);
  if (existing) return taskId;
  const goal =
    kind === 'task.started' && typeof event.prompt === 'string' && event.prompt.trim().length > 0
      ? event.prompt.trim()
      : meta?.task_goal ?? `Claude Code task ${taskId}`;
  const goalRevision = meta?.goal_revision ?? 1;
  try {
    runtime.store.createTask({
      task_id: taskId,
      goal,
      goal_revision: goalRevision,
      workspace_roots: runtime.projectConfig.workspaceRoots,
      actor: 'assay-claude-adapter',
    });
    return taskId;
  } catch {
    return null;
  }
}

/**
 * Stable payload for one host event. Duplicate delivery of the same host event
 * must produce the same payload digest, so nothing sequence-dependent belongs
 * here. A genuinely new completion (transcript changed, stop hook state
 * changed) naturally produces a new digest.
 */
function eventPayload(kind: AssayEventKind, event: ClaudeHookEvent): Record<string, unknown> {
  const base: Record<string, unknown> = {
    hook_event_name: event.hook_event_name ?? null,
    transcript_path: event.transcript_path ?? null,
  };
  if (kind === 'task.started') {
    base.prompt_digest = digestOf(event.prompt);
    base.prompt_length = typeof event.prompt === 'string' ? event.prompt.length : 0;
  } else if (kind === 'tool.completed' || kind === 'tool.failed') {
    base.tool_name = event.tool_name ?? null;
    base.tool_use_id = event.tool_use_id ?? null;
    base.input_digest = digestOf(event.tool_input);
    base.output_digest = digestOf(event.tool_response);
    if (kind === 'tool.failed') base.error_digest = digestOf(event.error);
  } else if (kind === 'agent.completion_requested') {
    base.stop_hook_active = event.stop_hook_active === true;
    base.transcript_size = transcriptSize(event);
  } else if (kind === 'session.ended') {
    base.source = event.source ?? null;
    base.reason = event.reason ?? null;
  }
  return base;
}

function completionRequestIdFor(sessionId: string | null, payloadDigest: string): string {
  return `crq_${sha256({ version: 1, host: 'claude-code', session_id: sessionId, payload_digest: payloadDigest }).slice(
    'sha256:'.length,
  )}`;
}

function buildEvent(
  runtime: AdapterRuntime,
  kind: AssayEventKind,
  event: ClaudeHookEvent,
  meta: PackMeta | null,
  sessionId: string | null,
  taskId: string | null,
  completionRequestId?: string,
): AssayEvent {
  const base = eventPayload(kind, event);
  const payload = completionRequestId === undefined ? base : { ...base, completion_request_id: completionRequestId };
  const payloadDigest = eventPayloadDigest(payload);
  const eventId = eventIdFor({
    host: 'claude-code',
    session_id: sessionId,
    kind,
    payload_digest: payloadDigest,
  });
  const idempotencyKey =
    completionRequestId === undefined
      ? eventId
      : sha256({
          version: 1,
          task_id: runtime.config.task_id,
          goal_revision: meta?.goal_revision ?? 1,
          pack_id: meta?.pack_id ?? null,
          pack_revision: meta?.pack_revision ?? null,
          pack_digest: meta?.pack_digest ?? null,
          completion_request_id: completionRequestId,
        });
  return createAssayEvent({
    event_id: eventId,
    idempotency_key: idempotencyKey,
    host: 'claude-code',
    host_version: currentHostVersion(runtime) ?? descriptorFor(runtime).verified_host_versions[0] ?? 'unknown',
    adapter_version: descriptorFor(runtime).adapter_version,
    kind,
    occurred_at: (runtime.now ?? (() => new Date().toISOString()))(),
    session_id: sessionId,
    task_id: taskId ?? runtime.config.task_id,
    goal_revision: meta?.goal_revision ?? 1,
    ...(meta?.pack_id === null || meta?.pack_id === undefined ? {} : { pack_id: meta.pack_id }),
    ...(meta?.pack_revision === null || meta?.pack_revision === undefined ? {} : { pack_revision: meta.pack_revision }),
    ...(meta?.pack_digest === null || meta?.pack_digest === undefined ? {} : { pack_digest: meta.pack_digest }),
    payload,
  });
}

function usageFromEvent(event: ClaudeHookEvent): { elapsed_ms?: number; tokens?: number } {
  const usage = asRecord(event.usage);
  const input = Number(usage.input_tokens ?? 0);
  const output = Number(usage.output_tokens ?? 0);
  const elapsed = Number(usage.elapsed_ms ?? event.elapsed_ms ?? 0);
  return {
    ...(Number.isFinite(elapsed) && elapsed > 0 ? { elapsed_ms: elapsed } : {}),
    ...(Number.isFinite(input) && Number.isFinite(output) && input + output > 0
      ? { tokens: input + output }
      : {}),
  };
}

function sessionElapsedMs(runtime: AdapterRuntime, sessionId: string | null, now: () => string): number | undefined {
  if (!sessionId) return undefined;
  const started = runtime.store.listProtocolEvents(sessionId).find((event) => event.kind === 'task.started');
  if (!started) return undefined;
  const startMs = Date.parse(started.occurred_at);
  const nowMs = Date.parse(now());
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || nowMs < startMs) return undefined;
  return nowMs - startMs;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function renderBlockReason(decision: GateDecision): string {
  const lines: string[] = [];
  lines.push(`Assay 完成门禁：${decision.feedback.display_label}`);
  lines.push(decision.feedback.summary);
  if (decision.feedback.missing_conditions.length > 0) {
    lines.push('缺失条件：');
    for (const condition of decision.feedback.missing_conditions.slice(0, 10)) {
      const evidence =
        condition.evidence_refs.length > 0 ? `；证据 ${condition.evidence_refs.slice(0, 5).join(', ')}` : '';
      lines.push(
        `- ${condition.check_id}：期望 ${condition.expected}，实际 ${condition.actual}/${condition.execution_status}；` +
          `${truncate(condition.reason, 500)}${evidence}`,
      );
    }
  }
  lines.push(`下一步：${decision.feedback.next_action}`);
  return truncate(lines.join('\n'), 6000);
}

function systemMessageFor(result: ClaudeHookResult): Record<string, unknown> {
  if (result.refused) return { systemMessage: result.error ?? 'Assay: 适配器拒绝加载（未验证）' };
  if (result.conflict) {
    return { systemMessage: 'Assay: 协议冲突，同一事件键的负载摘要不一致；拒绝处理（未验证）。' };
  }
  if (result.decision) {
    const suffix = result.run_id ? `（run ${result.run_id}）` : '';
    return {
      systemMessage: `Assay: ${result.decision.feedback.display_label}${suffix}。${result.decision.feedback.summary}`,
    };
  }
  if (result.error) {
    return { systemMessage: `Assay: 门禁故障，未强制/未验证：${truncate(result.error, 500)}` };
  }
  return {};
}

function gateHostFor(runtime: AdapterRuntime) {
  const capabilities = capabilitiesFor(runtime);
  return {
    host: 'claude-code' as const,
    host_version: currentHostVersion(runtime) ?? CLAUDE_ADAPTER_HOST.host_version,
    hook_enabled: capabilities.hook_enabled,
    can_block_stop: capabilities.can_block_stop,
    can_resume_same_context: capabilities.can_resume_same_context,
  };
}

export async function handleClaudeHook(event: ClaudeHookEvent, runtime: AdapterRuntime): Promise<ClaudeHookResult> {
  const now = runtime.now ?? (() => new Date().toISOString());
  const hookName = event.hook_event_name ?? '';
  const kind = CLAUDE_EVENT_MAP[hookName];
  if (!kind) return { output: {}, action: 'allow', error: null };

  const refusal = versionRefusal(runtime);
  if (refusal) {
    try {
      runtime.store.audit('assay-claude-adapter', 'ADAPTER_REFUSED_HOST_VERSION', runtime.config.task_id, {
        host_version: currentHostVersion(runtime),
        range: descriptorFor(runtime).host_version_range,
      });
    } catch {
      // Refusal must not be blocked by audit logging.
    }
    return { output: { systemMessage: refusal }, action: 'allow', error: refusal, refused: true };
  }

  const meta = readPackMeta(runtime);
  const taskId = ensureTask(runtime, kind, event, meta);
  const sessionId = typeof event.session_id === 'string' && event.session_id.length > 0 ? event.session_id : null;

  if (kind !== 'agent.completion_requested') {
    const record = buildEvent(runtime, kind, event, meta, sessionId, taskId);
    const ingested = ingestProtocolEvent(runtime.store, record);
    if (ingested.status === 'conflict') {
      return {
        output: systemMessageFor({ output: {}, action: 'allow', error: null, conflict: true }),
        action: 'allow',
        error: null,
        conflict: true,
        event_id: record.event_id,
      };
    }
    return { output: {}, action: 'allow', error: null, event_id: record.event_id };
  }

  const stablePayload = eventPayload(kind, event);
  const completionRequestId = completionRequestIdFor(sessionId, eventPayloadDigest(stablePayload));
  const record = buildEvent(runtime, kind, event, meta, sessionId, taskId, completionRequestId);
  const ingested = ingestProtocolEvent(runtime.store, record);
  if (ingested.status === 'conflict') {
    return {
      output: systemMessageFor({ output: {}, action: 'allow', error: null, conflict: true }),
      action: 'allow',
      error: null,
      conflict: true,
      event_id: record.event_id,
    };
  }

  const gateRunner = runtime.gateRunner ?? runGate;
  const usage = usageFromEvent(event);
  const elapsed = sessionElapsedMs(runtime, sessionId, now);
  if (elapsed !== undefined) usage.elapsed_ms = Math.max(usage.elapsed_ms ?? 0, elapsed);
  const host = gateHostFor(runtime);
  const transcriptTurn = extractTranscriptTurn(event.transcript_path);
  const workspace = path.resolve(runtime.projectRoot, runtime.config.workspace);
  const runAnswerLane = async (): Promise<{ result: AnswerVerifyResult | null; error: string | null }> => {
    if (!transcriptTurn) return { result: null, error: null };
    try {
      const answerRunner = runtime.answerGateRunner ?? runAnswerGate;
      const result = await answerRunner({
        config: runtime.projectConfig,
        workspace,
        question: transcriptTurn.question,
        answer: transcriptTurn.answer,
        host,
        repoId: runtime.config.repo_id ?? 'default',
        now,
        store: runtime.store,
        actor: 'assay-claude-adapter',
      });
      return { result, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        runtime.store.audit('assay-claude-adapter', 'ANSWER_GATE_HOOK_ERROR', taskId ?? 'unknown', {
          message,
        });
      } catch {
        // Answer verification failure must not hide the project gate result.
      }
      return { result: null, error: message };
    }
  };
  const answerNoteFor = (answerResult: AnswerVerifyResult | null, answerError: string | null): string => {
    if (answerResult) {
      if (isJudgeRequired(answerResult)) {
        return 'Assay 回复验证：需要同模型新对话评审（JUDGE_REQUIRED，未自动判定）；请在会话内调用 assay_answer_verify 获取 judge_request 并在新对话评审后提交 judgment。';
      }
      return `Assay 回复验证：${answerResult.decision.feedback.display_label}（verdict ${answerResult.verdict.verdict}，run ${answerResult.run_id}）。${answerResult.decision.feedback.summary}`;
    }
    return answerError ? `Assay 回复验证故障，未验证：${truncate(answerError, 500)}` : '';
  };

  if (transcriptTurn?.readOnly) {
    const { result: answerResult, error: answerError } = await runAnswerLane();
    const note = answerNoteFor(answerResult, answerError);
    const base: ClaudeHookResult = {
      output: {},
      action: 'allow',
      error: answerError,
      duplicate: ingested.status === 'duplicate',
      event_id: record.event_id,
      ...(answerResult && !isJudgeRequired(answerResult) ? { answer_decision: answerResult.decision, answer_run_id: answerResult.run_id } : {}),
      ...(answerError ? { degraded: true } : {}),
    };
    return { ...base, output: note.length > 0 ? { systemMessage: note } : {} };
  }

  try {
    const result = await gateRunner({
      config: runtime.projectConfig,
      packPath: path.resolve(runtime.projectRoot, runtime.config.pack),
      workspace,
      mode: runtime.config.mode,
      completionRequestId,
      expectedTaskId: runtime.config.task_id,
      repoId: runtime.config.repo_id ?? 'default',
      host,
      budget: adapterBudget(runtime.config),
      usage,
      now,
      store: runtime.store,
      actor: 'assay-claude-adapter',
    });
    const { result: answerResult, error: answerError } = await runAnswerLane();
    const base: ClaudeHookResult = {
      output: {},
      action: 'allow',
      decision: result.decision,
      run_id: result.run_id,
      error: null,
      duplicate: ingested.status === 'duplicate',
      event_id: record.event_id,
      ...(result.reused ? { reused: true } : {}),
      ...(host.hook_enabled && host.can_block_stop && host.can_resume_same_context ? {} : { degraded: true }),
      ...(answerResult && !isJudgeRequired(answerResult) ? { answer_decision: answerResult.decision, answer_run_id: answerResult.run_id } : {}),
    };
    const answerNote = answerNoteFor(answerResult, answerError);
    const appendNote = (text: string): string => (answerNote ? `${text}\n${answerNote}` : text);
    if (result.decision.action === 'deny_continue' && host.can_block_stop && host.can_resume_same_context) {
      return {
        ...base,
        output: { decision: 'block', reason: truncate(appendNote(renderBlockReason(result.decision)), 6000) },
        action: 'block',
      };
    }
    if (result.decision.action === 'deny_continue') {
      return {
        ...base,
        degraded: true,
        output: {
          systemMessage: appendNote(
            'Assay: 宿主能力降级，未强制/未验证（无法阻止结束并恢复同一上下文）。' +
              result.decision.feedback.summary,
          ),
        },
      };
    }
    const baseOutput = systemMessageFor(base);
    const output =
      answerNote.length > 0
        ? {
            ...baseOutput,
            systemMessage:
              typeof baseOutput.systemMessage === 'string' && baseOutput.systemMessage.length > 0
                ? `${baseOutput.systemMessage}\n${answerNote}`
                : answerNote,
          }
        : baseOutput;
    return { ...base, output };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      runtime.store.audit('assay-claude-adapter', 'GATE_HOOK_ERROR', taskId ?? 'unknown', { message });
    } catch {
      // Hook degradation must not fail because audit logging failed.
    }
    const result: ClaudeHookResult = { output: {}, action: 'allow', error: message };
    return { ...result, output: systemMessageFor(result), degraded: true };
  }
}