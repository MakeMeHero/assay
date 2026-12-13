import { statSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from '@assay/core';
import type { GateDecision, GateRunInput, GateRunResult, GateServiceConfig } from '@assay/gate';
import { runGate } from '@assay/gate';
import { loadPackFile } from '@assay/schemas';
import type { Store } from '@assay/storage';
import {
  CLAUDE_ADAPTER_HOST,
  CLAUDE_EVENT_MAP,
  adapterBudget,
  type AssayEventKind,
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
}

export interface ClaudeHookResult {
  output: Record<string, unknown>;
  action: 'allow' | 'block';
  decision?: GateDecision;
  run_id?: string;
  error: string | null;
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

function ensureTask(runtime: AdapterRuntime, kind: AssayEventKind, event: ClaudeHookEvent): string | null {
  const taskId = runtime.config.task_id;
  const existing = runtime.store.getTask(taskId);
  if (existing) return taskId;
  let goal =
    kind === 'task.started' && typeof event.prompt === 'string' && event.prompt.trim().length > 0
      ? event.prompt.trim()
      : `Claude Code task ${taskId}`;
  let goalRevision = 1;
  try {
    const pack = loadPackFile(path.resolve(runtime.projectRoot, runtime.config.pack));
    goal = pack.task_goal;
    goalRevision = pack.goal_revision;
  } catch {
    // The Pack may not exist yet; the gate will report the binding mismatch.
  }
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

function eventPayload(kind: AssayEventKind, event: ClaudeHookEvent, extra: Record<string, unknown> = {}): Record<string, unknown> {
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
  return { ...base, ...extra };
}

function dedupeKey(kind: AssayEventKind, event: ClaudeHookEvent, payload: Record<string, unknown>): string {
  return sha256({
    version: 1,
    session_id: event.session_id ?? null,
    kind,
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
  const started = runtime.store.listHostEvents(sessionId).find((event) => event.kind === 'task.started');
  if (!started) return undefined;
  const startMs = Date.parse(started.at);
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

export async function handleClaudeHook(event: ClaudeHookEvent, runtime: AdapterRuntime): Promise<ClaudeHookResult> {
  const now = runtime.now ?? (() => new Date().toISOString());
  const hookName = event.hook_event_name ?? '';
  const kind = CLAUDE_EVENT_MAP[hookName];
  if (!kind) return { output: {}, action: 'allow', error: null };

  const taskId = ensureTask(runtime, kind, event);
  const sessionId = typeof event.session_id === 'string' && event.session_id.length > 0 ? event.session_id : null;

  if (kind !== 'agent.completion_requested') {
    const payload = eventPayload(kind, event);
    runtime.store.recordHostEvent({
      task_id: taskId,
      session_id: sessionId,
      kind,
      source: 'claude-code',
      dedupe_key: dedupeKey(kind, event, payload),
      payload,
      at: now(),
    });
    return { output: {}, action: 'allow', error: null };
  }

  const priorStops = sessionId ? runtime.store.countHostEvents(sessionId, kind) : 0;
  const candidateRequestId = `crq_${sha256({ session_id: sessionId, sequence: priorStops + 1 }).slice('sha256:'.length)}`;
  const stablePayload = eventPayload(kind, event);
  const payload = { ...stablePayload, completion_request_id: candidateRequestId, sequence: priorStops + 1 };
  const recorded = runtime.store.recordHostEvent({
    task_id: taskId,
    session_id: sessionId,
    kind,
    source: 'claude-code',
    dedupe_key: dedupeKey(kind, event, stablePayload),
    payload,
    at: now(),
  });
  const completionRequestId =
    recorded.duplicate && typeof recorded.event.payload === 'object' && recorded.event.payload
      ? String((recorded.event.payload as Record<string, unknown>).completion_request_id ?? candidateRequestId)
      : candidateRequestId;

  const gateRunner = runtime.gateRunner ?? runGate;
  const usage = usageFromEvent(event);
  const elapsed = sessionElapsedMs(runtime, sessionId, now);
  if (elapsed !== undefined) usage.elapsed_ms = Math.max(usage.elapsed_ms ?? 0, elapsed);
  try {
    const result = await gateRunner({
      config: runtime.projectConfig,
      packPath: path.resolve(runtime.projectRoot, runtime.config.pack),
      workspace: path.resolve(runtime.projectRoot, runtime.config.workspace),
      mode: runtime.config.mode,
      completionRequestId,
      expectedTaskId: runtime.config.task_id,
      repoId: runtime.config.repo_id ?? 'default',
      host: { ...CLAUDE_ADAPTER_HOST, host_version: runtime.hostVersion ?? CLAUDE_ADAPTER_HOST.host_version },
      budget: adapterBudget(runtime.config),
      usage,
      now,
      store: runtime.store,
      actor: 'assay-claude-adapter',
    });
    const base: ClaudeHookResult = {
      output: {},
      action: 'allow',
      decision: result.decision,
      run_id: result.run_id,
      error: null,
    };
    if (result.decision.action === 'deny_continue') {
      return { ...base, output: { decision: 'block', reason: renderBlockReason(result.decision) }, action: 'block' };
    }
    return { ...base, output: systemMessageFor(base) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      runtime.store.audit('assay-claude-adapter', 'GATE_HOOK_ERROR', taskId ?? 'unknown', { message });
    } catch {
      // Hook degradation must not fail because audit logging failed.
    }
    const result: ClaudeHookResult = { output: {}, action: 'allow', error: message };
    return { ...result, output: systemMessageFor(result) };
  }
}