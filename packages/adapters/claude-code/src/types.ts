import type { RunMode } from '@assay/core';
import type { GateHost, RemediationBudget } from '@assay/gate';

export interface ClaudeAdapterConfig {
  spec_version: '0.1.0';
  task_id: string;
  pack: string;
  workspace: string;
  mode: RunMode;
  repo_id?: string;
  max_rounds?: number;
  max_elapsed_ms?: number;
  max_tokens?: number;
}

export const ADAPTER_CONFIG_RELATIVE_PATH = '.assay/claude-code.json';
export const ADAPTER_SETTINGS_RELATIVE_PATH = '.claude/settings.json';

export const CLAUDE_ADAPTER_HOST: GateHost = {
  host: 'claude-code',
  host_version: '>=2.1.0',
  hook_enabled: true,
  can_block_stop: true,
  can_resume_same_context: true,
};

export function adapterBudget(config: ClaudeAdapterConfig): Partial<RemediationBudget> {
  return {
    ...(config.max_rounds === undefined ? {} : { max_rounds: config.max_rounds }),
    ...(config.max_elapsed_ms === undefined ? {} : { max_elapsed_ms: config.max_elapsed_ms }),
    ...(config.max_tokens === undefined ? {} : { max_tokens: config.max_tokens }),
  };
}

export interface ClaudeHookEvent {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_use_id?: string;
  stop_hook_active?: boolean;
  source?: string;
  reason?: string;
  [key: string]: unknown;
}

export type AssayEventKind =
  | 'task.started'
  | 'tool.completed'
  | 'tool.failed'
  | 'agent.completion_requested'
  | 'session.ended';

export const CLAUDE_EVENT_MAP: Record<string, AssayEventKind> = {
  UserPromptSubmit: 'task.started',
  PostToolUse: 'tool.completed',
  PostToolUseFailure: 'tool.failed',
  Stop: 'agent.completion_requested',
  SessionEnd: 'session.ended',
};