import type { AdapterDescriptor, AssayEventKind } from '@assay/core';

export const WORKBUDDY_ADAPTER_NAME = '@assay/adapter-workbuddy';
export const WORKBUDDY_ADAPTER_VERSION = '0.1.0';

export const WORKBUDDY_ADAPTER_CONFIG_RELATIVE_PATH = '.assay/workbuddy.json';

export const WORKBUDDY_DESCRIPTOR: AdapterDescriptor = {
  adapter: WORKBUDDY_ADAPTER_NAME,
  adapter_version: WORKBUDDY_ADAPTER_VERSION,
  host: 'workbuddy',
  level: 'L2',
  host_version_range: { min: '5.0.0', max_exclusive: '6.0.0' },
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

export const WORKBUDDY_EVENT_MAP: Record<string, AssayEventKind> = {
  UserPromptSubmit: 'task.started',
  PostToolUse: 'tool.completed',
  PostToolUseFailure: 'tool.failed',
  Stop: 'agent.completion_requested',
  SessionEnd: 'session.ended',
};
