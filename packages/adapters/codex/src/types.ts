import type { AdapterDescriptor, AssayEventKind } from '@assay/core';

export const CODEX_ADAPTER_NAME = '@assay/adapter-codex';
export const CODEX_ADAPTER_VERSION = '0.1.0';

export const CODEX_ADAPTER_CONFIG_RELATIVE_PATH = '.assay/codex.json';

export const CODEX_DESCRIPTOR: AdapterDescriptor = {
  adapter: CODEX_ADAPTER_NAME,
  adapter_version: CODEX_ADAPTER_VERSION,
  host: 'codex',
  level: 'L2',
  // Hooks became stable in Codex CLI 0.124.0 (April 2026).
  host_version_range: { min: '0.124.0', max_exclusive: '1.0.0' },
  verified_host_versions: [],
  verified_at: 'unverified',
  capabilities: {
    hook_enabled: true,
    can_block_stop: true,
    can_resume_same_context: true,
    auto_event_collection: true,
  },
  degradation: 'l1-mcp',
};

/**
 * Codex hooks use Claude-Code-shaped event names. Only Stop is registered by
 * default; the other mappings let the adapter ingest extra events when a
 * surface is verified to emit them.
 */
export const CODEX_EVENT_MAP: Record<string, AssayEventKind> = {
  UserPromptSubmit: 'task.started',
  PostToolUse: 'tool.completed',
  PostToolUseFailure: 'tool.failed',
  Stop: 'agent.completion_requested',
  SessionEnd: 'session.ended',
};

export const CODEX_SURFACES = ['cli', 'desktop'] as const;
export type CodexSurface = (typeof CODEX_SURFACES)[number];
