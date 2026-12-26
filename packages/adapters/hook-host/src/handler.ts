import { statSync } from 'node:fs';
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
import {
  ingestProtocolEvent,
  runAnswerGate,
  runGate,
  type AnswerGateResult,
  type AnswerVerifyResult,
  type GateDecision,
  type GateHostKind,
} from '@assay/gate';
import { loadPackFile } from '@assay/schemas';
import {
  asRecord,
  extractTranscriptTurn,
} from './transcript.js';
import type {
  HookAdapterResult,
  HookAdapterRuntime,
  HookHostProfile,
  NormalizedHookEvent,
  TranscriptTurn,
} from './types.js';

function isJudgeRequired(result: AnswerVerifyResult): result is Exclude<AnswerVerifyResult, AnswerGateResult> {
  return 'status' in result && result.status === 'JUDGE_REQUIRED';
}

function digestOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return sha256(value);
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Default normalizer for Claude-Code-shaped hook payloads (Claude Code, Qoder
 * CN, WorkBuddy, Codex). Hosts with different shapes (Cursor) override it.
 */
export function normalizeClaudeStyleEvent(
  raw: Record<string, unknown>,
  eventOverride?: string,
): NormalizedHookEvent {
  return {
    eventName: eventOverride ?? pickString(raw.hook_event_name) ?? '',
    sessionId: pickString(raw.session_id) ?? pickString(raw.conversation_id) ?? null,
    ...(pickString(raw.transcript_path) === undefined ? {} : { transcriptPath: pickString(raw.transcript_path) }),
    ...(pickString(raw.cwd) === undefined ? {} : { cwd: pickString(raw.cwd) }),
    ...(pickString(raw.prompt) === undefined ? {} : { prompt: pickString(raw.prompt) }),
    ...(pickString(raw.tool_name) === undefined ? {} : { toolName: pickString(raw.tool_name) }),
    ...(pickString(raw.tool_use_id) === undefined ? {} : { toolUseId: pickString(raw.tool_use_id) }),
    ...(raw.tool_input === undefined ? {} : { toolInput: raw.tool_input }),
    ...(raw.tool_response === undefined ? {} : { toolResponse: raw.tool_response }),
    ...(raw.error === undefined ? {} : { error: raw.error }),
    ...(raw.stop_hook_active === true ? { stopHookActive: true } : {}),
    ...(pickString(raw.source) === undefined ? {} : { source: pickString(raw.source) }),
    ...(pickString(raw.reason) === undefined ? {} : { reason: pickString(raw.reason) }),
    ...(typeof raw.loop_count === 'number' && Number.isFinite(raw.loop_count) ? { loopCount: raw.loop_count } : {}),
    ...(pickString(raw.status) === undefined ? {} : { status: pickString(raw.status) }),
    raw,
  };
}

export function defaultTranscriptExtractor(transcriptPath: string | undefined): TranscriptTurn | null {
  return extractTranscriptTurn(transcriptPath);
}

export function defineHookProfile(profile: HookHostProfile): HookHostProfile {
  return profile;
}

function transcriptSize(event: NormalizedHookEvent): number | null {
  if (typeof event.transcriptPath !== 'string' || event.transcriptPath.length === 0) return null;
  try {
    return statSync(event.transcriptPath).size;
  } catch {
    return null;
  }
}

interface PackMeta {
  task_goal: string | null;
  goal_revision: number | null;
  pack_id: string | null;
  pack_revision: number | null;
  pack_digest: string | null;
}

function descriptorFor(runtime: HookAdapterRuntime, profile: HookHostProfile): AdapterDescriptor {
  return runtime.adapterDescriptor ?? profile.descriptor;
}

function capabilitiesFor(runtime: HookAdapterRuntime, profile: HookHostProfile): HostCapabilities {
  return runtime.hostCapabilities ?? descriptorFor(runtime, profile).capabilities;
}

function currentHostVersion(runtime: HookAdapterRuntime): string | null {
  const version = runtime.hostVersion ?? runtime.config.host_version;
  return version && version.trim().length > 0 ? version.trim() : null;
}

function versionRefusal(runtime: HookAdapterRuntime, profile: HookHostProfile): string | null {
  const descriptor = descriptorFor(runtime, profile);
  const version = currentHostVersion(runtime);
  if (!version) return null;
  if (isHostVersionSupported(version, descriptor.host_version_range)) return null;
  return (
    `Assay: ${profile.hostLabel} ${version} 不在适配器支持范围 ` +
    `>=${descriptor.host_version_range.min} <${descriptor.host_version_range.max_exclusive}；` +
    `适配器拒绝加载（未验证）。请升级 Assay 适配器或宿主；核心 CLI/MCP 不受影响。`
  );
}

function readPackMeta(runtime: HookAdapterRuntime): PackMeta | null {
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

function ensureTask(
  runtime: HookAdapterRuntime,
  profile: HookHostProfile,
  kind: AssayEventKind,
  event: NormalizedHookEvent,
  meta: PackMeta | null,
): string | null {
  const taskId = runtime.config.task_id;
  const existing = runtime.store.getTask(taskId);
  if (existing) return taskId;
  const goal =
    kind === 'task.started' && typeof event.prompt === 'string' && event.prompt.trim().length > 0
      ? event.prompt.trim()
      : meta?.task_goal ?? `${profile.defaultTaskGoalPrefix ?? profile.hostLabel} task ${taskId}`;
  const goalRevision = meta?.goal_revision ?? 1;
  try {
    runtime.store.createTask({
      task_id: taskId,
      goal,
      goal_revision: goalRevision,
      workspace_roots: runtime.projectConfig.workspaceRoots,
      actor: profile.auditActor,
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
function eventPayload(
  kind: AssayEventKind,
  event: NormalizedHookEvent,
  profile: HookHostProfile,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    hook_event_name: event.eventName.length > 0 ? event.eventName : null,
    transcript_path: event.transcriptPath ?? null,
  };
  if (kind === 'task.started') {
    base.prompt_digest = digestOf(event.prompt);
    base.prompt_length = typeof event.prompt === 'string' ? event.prompt.length : 0;
  } else if (kind === 'tool.completed' || kind === 'tool.failed') {
    base.tool_name = event.toolName ?? null;
    base.tool_use_id = event.toolUseId ?? null;
    base.input_digest = digestOf(event.toolInput);
    base.output_digest = digestOf(event.toolResponse);
    if (kind === 'tool.failed') base.error_digest = digestOf(event.error);
  } else if (kind === 'agent.completion_requested') {
    base.stop_hook_active = event.stopHookActive === true;
    base.transcript_size = transcriptSize(event);
    const extra = profile.completionPayload?.(event);
    if (extra) Object.assign(base, extra);
  } else if (kind === 'session.ended') {
    base.source = event.source ?? null;
    base.reason = event.reason ?? null;
  }
  return base;
}

function completionRequestIdFor(profile: HookHostProfile, sessionId: string | null, payloadDigest: string): string {
  return `crq_${sha256({ version: 1, host: profile.host, session_id: sessionId, payload_digest: payloadDigest }).slice(
    'sha256:'.length,
  )}`;
}

function buildEvent(
  runtime: HookAdapterRuntime,
  profile: HookHostProfile,
  kind: AssayEventKind,
  event: NormalizedHookEvent,
  meta: PackMeta | null,
  sessionId: string | null,
  taskId: string | null,
  completionRequestId?: string,
): AssayEvent {
  const base = eventPayload(kind, event, profile);
  const payload = completionRequestId === undefined ? base : { ...base, completion_request_id: completionRequestId };
  const payloadDigest = eventPayloadDigest(payload);
  const eventId = eventIdFor({
    host: profile.host,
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
  const descriptor = descriptorFor(runtime, profile);
  return createAssayEvent({
    event_id: eventId,
    idempotency_key: idempotencyKey,
    host: profile.host,
    host_version: currentHostVersion(runtime) ?? descriptor.verified_host_versions[0] ?? 'unknown',
    adapter_version: descriptor.adapter_version,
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

function usageFromEvent(event: NormalizedHookEvent): { elapsed_ms?: number; tokens?: number } {
  const usage = asRecord(event.raw.usage);
  const input = Number(usage.input_tokens ?? 0);
  const output = Number(usage.output_tokens ?? 0);
  const elapsed = Number(usage.elapsed_ms ?? event.raw.elapsed_ms ?? 0);
  return {
    ...(Number.isFinite(elapsed) && elapsed > 0 ? { elapsed_ms: elapsed } : {}),
    ...(Number.isFinite(input) && Number.isFinite(output) && input + output > 0 ? { tokens: input + output } : {}),
  };
}

function sessionElapsedMs(
  runtime: HookAdapterRuntime,
  sessionId: string | null,
  now: () => string,
): number | undefined {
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

function encodeDegraded(profile: HookHostProfile, message: string): Record<string, unknown> {
  return (profile.encodeDegradedMessage ?? profile.encodeSystemMessage)(message);
}

function systemMessageFor(profile: HookHostProfile, result: HookAdapterResult): Record<string, unknown> {
  if (result.refused) return profile.encodeSystemMessage(result.error ?? 'Assay: 适配器拒绝加载（未验证）');
  if (result.conflict) {
    return profile.encodeSystemMessage('Assay: 协议冲突，同一事件键的负载摘要不一致；拒绝处理（未验证）。');
  }
  if (result.decision) {
    const suffix = result.run_id ? `（run ${result.run_id}）` : '';
    return profile.encodeSystemMessage(
      `Assay: ${result.decision.feedback.display_label}${suffix}。${result.decision.feedback.summary}`,
    );
  }
  if (result.error) return encodeDegraded(profile, `Assay: 门禁故障，未强制/未验证：${truncate(result.error, 500)}`);
  return {};
}

function withSystemNote(
  profile: HookHostProfile,
  baseOutput: Record<string, unknown>,
  note: string,
): Record<string, unknown> {
  if (note.length === 0) return baseOutput;
  const encoded = profile.encodeSystemMessage(note);
  if (typeof encoded.systemMessage !== 'string') return baseOutput;
  const existing = typeof baseOutput.systemMessage === 'string' ? baseOutput.systemMessage : '';
  return {
    ...baseOutput,
    ...encoded,
    systemMessage: existing.length > 0 ? `${existing}\n${encoded.systemMessage}` : encoded.systemMessage,
  };
}

function gateHostFor(runtime: HookAdapterRuntime, profile: HookHostProfile) {
  const capabilities = capabilitiesFor(runtime, profile);
  const descriptor = descriptorFor(runtime, profile);
  return {
    host: profile.host as GateHostKind,
    host_version: currentHostVersion(runtime) ?? descriptor.verified_host_versions[0] ?? 'unknown',
    hook_enabled: capabilities.hook_enabled,
    can_block_stop: capabilities.can_block_stop,
    can_resume_same_context: capabilities.can_resume_same_context,
  };
}

/**
 * Compute the protocol event a completion hook would ingest without touching
 * the store. Used to derive exact event identities (for conflict tests and
 * diagnostics) from the same public code path as the handler.
 */
export function previewHostCompletionEvent(
  rawEvent: Record<string, unknown>,
  profile: HookHostProfile,
  runtime: HookAdapterRuntime,
  options: { eventOverride?: string } = {},
): AssayEvent | null {
  const event = profile.normalize(rawEvent, options.eventOverride);
  const kind = profile.eventMap[event.eventName];
  if (kind !== 'agent.completion_requested') return null;
  const meta = readPackMeta(runtime);
  const sessionId = event.sessionId;
  const stablePayload = eventPayload(kind, event, profile);
  const completionRequestId = completionRequestIdFor(profile, sessionId, eventPayloadDigest(stablePayload));
  return buildEvent(runtime, profile, kind, event, meta, sessionId, runtime.config.task_id, completionRequestId);
}

export async function handleHostHook(
  rawEvent: Record<string, unknown>,
  profile: HookHostProfile,
  runtime: HookAdapterRuntime,
  options: { eventOverride?: string } = {},
): Promise<HookAdapterResult> {
  const now = runtime.now ?? (() => new Date().toISOString());
  const event = profile.normalize(rawEvent, options.eventOverride);
  const kind = profile.eventMap[event.eventName];
  if (!kind) return { output: {}, action: 'allow', error: null };
  if (kind === 'agent.completion_requested' && profile.shouldGate && !profile.shouldGate(event)) {
    return { output: {}, action: 'allow', error: null };
  }

  const refusal = versionRefusal(runtime, profile);
  if (refusal) {
    try {
      runtime.store.audit(profile.auditActor, 'ADAPTER_REFUSED_HOST_VERSION', runtime.config.task_id, {
        host_version: currentHostVersion(runtime),
        range: descriptorFor(runtime, profile).host_version_range,
      });
    } catch {
      // Refusal must not be blocked by audit logging.
    }
    return { output: profile.encodeSystemMessage(refusal), action: 'allow', error: refusal, refused: true };
  }

  const meta = readPackMeta(runtime);
  const taskId = ensureTask(runtime, profile, kind, event, meta);
  const sessionId = event.sessionId;

  if (kind !== 'agent.completion_requested') {
    const record = buildEvent(runtime, profile, kind, event, meta, sessionId, taskId);
    const ingested = ingestProtocolEvent(runtime.store, record);
    if (ingested.status === 'conflict') {
      return {
        output: profile.encodeSystemMessage('Assay: 协议冲突，同一事件键的负载摘要不一致；拒绝处理（未验证）。'),
        action: 'allow',
        error: null,
        conflict: true,
        event_id: record.event_id,
      };
    }
    return { output: {}, action: 'allow', error: null, event_id: record.event_id };
  }

  const stablePayload = eventPayload(kind, event, profile);
  const completionRequestId = completionRequestIdFor(profile, sessionId, eventPayloadDigest(stablePayload));
  const record = buildEvent(runtime, profile, kind, event, meta, sessionId, taskId, completionRequestId);
  const ingested = ingestProtocolEvent(runtime.store, record);
  if (ingested.status === 'conflict') {
    return {
      output: profile.encodeSystemMessage('Assay: 协议冲突，同一事件键的负载摘要不一致；拒绝处理（未验证）。'),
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
  const host = gateHostFor(runtime, profile);
  const transcriptTurn = profile.answerLane === false ? null : profile.extractTranscriptTurn(event.transcriptPath);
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
        actor: profile.auditActor,
      });
      return { result, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        runtime.store.audit(profile.auditActor, 'ANSWER_GATE_HOOK_ERROR', taskId ?? 'unknown', {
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
    const base: HookAdapterResult = {
      output: {},
      action: 'allow',
      error: answerError,
      duplicate: ingested.status === 'duplicate',
      event_id: record.event_id,
      ...(answerResult && !isJudgeRequired(answerResult)
        ? { answer_decision: answerResult.decision, answer_run_id: answerResult.run_id }
        : {}),
      ...(answerError ? { degraded: true } : {}),
    };
    if (
      answerResult &&
      !isJudgeRequired(answerResult) &&
      answerResult.verdict.verdict === 'FAILED' &&
      runtime.config.mode === 'enforce' &&
      host.can_block_stop &&
      host.can_resume_same_context
    ) {
      const blockText = truncate(note || 'Assay 回复验证未通过（FAILED），请修正回复后再结束。', 6000);
      return {
        ...base,
        action: 'block',
        degraded: false,
        output: profile.encodeStopBlock(blockText),
      };
    }
    return { ...base, output: note.length > 0 ? profile.encodeSystemMessage(note) : {} };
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
      budget: {
        ...(runtime.config.max_rounds === undefined ? {} : { max_rounds: runtime.config.max_rounds }),
        ...(runtime.config.max_elapsed_ms === undefined ? {} : { max_elapsed_ms: runtime.config.max_elapsed_ms }),
        ...(runtime.config.max_tokens === undefined ? {} : { max_tokens: runtime.config.max_tokens }),
      },
      usage,
      now,
      store: runtime.store,
      actor: profile.auditActor,
    });
    const { result: answerResult, error: answerError } = await runAnswerLane();
    const base: HookAdapterResult = {
      output: {},
      action: 'allow',
      decision: result.decision,
      run_id: result.run_id,
      error: null,
      duplicate: ingested.status === 'duplicate',
      event_id: record.event_id,
      ...(result.reused ? { reused: true } : {}),
      ...(host.hook_enabled && host.can_block_stop && host.can_resume_same_context ? {} : { degraded: true }),
      ...(answerResult && !isJudgeRequired(answerResult)
        ? { answer_decision: answerResult.decision, answer_run_id: answerResult.run_id }
        : {}),
    };
    const answerNote = answerNoteFor(answerResult, answerError);
    const appendNote = (text: string): string => (answerNote ? `${text}\n${answerNote}` : text);
    if (result.decision.action === 'deny_continue' && host.can_block_stop && host.can_resume_same_context) {
      return {
        ...base,
        output: profile.encodeStopBlock(truncate(appendNote(renderBlockReason(result.decision)), 6000)),
        action: 'block',
      };
    }
    if (result.decision.action === 'deny_continue') {
      return {
        ...base,
        degraded: true,
        output: encodeDegraded(
          profile,
          appendNote(
            'Assay: 宿主能力降级，未强制/未验证（无法阻止结束并恢复同一上下文）。' +
              result.decision.feedback.summary,
          ),
        ),
      };
    }
    const baseOutput = systemMessageFor(profile, base);
    const output = withSystemNote(profile, baseOutput, answerNote);
    return { ...base, output };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      runtime.store.audit(profile.auditActor, 'GATE_HOOK_ERROR', taskId ?? 'unknown', { message });
    } catch {
      // Hook degradation must not fail because audit logging failed.
    }
    const errorCode = (error as { code?: unknown } | null)?.code;
    const isGoalOrStateConflict =
      errorCode === 'TASK_GOAL_MISMATCH' ||
      errorCode === 'TASK_NOT_RUNNABLE' ||
      message.includes('create and approve a new Pack revision') ||
      message.includes('requires a new goal revision and Pack');
    if (isGoalOrStateConflict && runtime.config.mode === 'enforce' && host.can_block_stop && host.can_resume_same_context) {
      return {
        output: profile.encodeStopBlock(
          truncate(`Assay 门禁目标/任务状态冲突，enforce 模式拒绝静默放行：${message}（请确认任务目标并生成/批准对应新 Pack 修订）。`, 6000),
        ),
        action: 'block',
        error: message,
        degraded: true,
      };
    }
    const result: HookAdapterResult = { output: {}, action: 'allow', error: message };
    return { ...result, output: systemMessageFor(profile, result), degraded: true };
  }
}
