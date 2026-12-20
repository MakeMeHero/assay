import type { AdapterDescriptor, AssayEventKind } from '@assay/core';

export const QODER_CN_ADAPTER_NAME = '@assay/adapter-qoder-cn';
export const QODER_CN_ADAPTER_VERSION = '0.1.0';

export const QODER_CN_ADAPTER_CONFIG_RELATIVE_PATH = '.assay/qoder-cn.json';

export const QODER_CN_DESCRIPTOR: AdapterDescriptor = {
  adapter: QODER_CN_ADAPTER_NAME,
  adapter_version: QODER_CN_ADAPTER_VERSION,
  host: 'qoder-cn',
  level: 'L2',
  host_version_range: { min: '0.1.0', max_exclusive: '10.0.0' },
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

export const QODER_CN_EVENT_MAP: Record<string, AssayEventKind> = {
  UserPromptSubmit: 'task.started',
  PostToolUse: 'tool.completed',
  PostToolUseFailure: 'tool.failed',
  Stop: 'agent.completion_requested',
  SessionEnd: 'session.ended',
};
