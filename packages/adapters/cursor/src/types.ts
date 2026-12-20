import type { AdapterDescriptor, AssayEventKind } from '@assay/core';

export const CURSOR_ADAPTER_NAME = '@assay/adapter-cursor';
export const CURSOR_ADAPTER_VERSION = '0.1.0';

export const CURSOR_ADAPTER_CONFIG_RELATIVE_PATH = '.assay/cursor.json';

export const CURSOR_DESCRIPTOR: AdapterDescriptor = {
  adapter: CURSOR_ADAPTER_NAME,
  adapter_version: CURSOR_ADAPTER_VERSION,
  host: 'cursor',
  level: 'L2',
  host_version_range: { min: '1.7.0', max_exclusive: '10.0.0' },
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
 * Cursor hook events are camelCase. The stop hook continues the same
 * conversation by returning `{ followup_message }`; it does not use Claude's
 * `decision: block` protocol.
 */
export const CURSOR_EVENT_MAP: Record<string, AssayEventKind> = {
  beforeSubmitPrompt: 'task.started',
  postToolUse: 'tool.completed',
  stop: 'agent.completion_requested',
  sessionEnd: 'session.ended',
};
