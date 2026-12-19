export type HostStatus = 'released' | 'unverified' | 'not_released';

export type HostProbe =
  | { kind: 'builtin' }
  | { kind: 'command'; command: string; args: string[] }
  | { kind: 'path'; path: string }
  | { kind: 'none' };

/**
 * P3 required verification set: Claude Code + Hermes.
 * DeepSeek Harness / WorkBuddy / other agents are compatibility observations
 * only; they are not verified in P3 and never count toward the stage exit.
 */
export const P3_REQUIRED_HOSTS = ['claude-code', 'hermes'] as const;
export const P3_COMPATIBILITY_HOSTS = ['deepseek-harness', 'workbuddy'] as const;

export interface HostCatalogEntry {
  host: string;
  display_name: string;
  recommended_level: string;
  source_changes: string;
  auto_event_collection: string;
  can_block_stop: string;
  can_resume_same_context: string;
  degradation: string;
  maintenance_cost: string;
  status: HostStatus;
  verified_host_versions: string[];
  verified_at: string | null;
  host_version_range: { min: string; max_exclusive: string } | null;
  adapter: string | null;
  note: string;
  probe: HostProbe;
}

/**
 * The capability matrix is a statement about what was verified on this
 * machine, not what a vendor promises. A platform that could not be installed
 * keeps "待核实" in every unverified cell and is never marked released.
 */
export const HOST_CATALOG: readonly HostCatalogEntry[] = [
  {
    host: 'claude-code',
    display_name: 'Claude Code',
    recommended_level: 'L2',
    source_changes: '否',
    auto_event_collection: '是',
    can_block_stop: '是',
    can_resume_same_context: '是',
    degradation: 'L1 MCP',
    maintenance_cost: '中',
    status: 'released',
    verified_host_versions: ['2.1.346'],
    verified_at: '2026-12-13',
    host_version_range: { min: '2.1.0', max_exclusive: '3.0.0' },
    adapter: '@assay/adapter-claude-code',
    note: 'Stop 阻断与同会话继续已在 2.1.346 headless 实测；协议事件改由 P3 统一事件层落库',
    probe: { kind: 'command', command: 'claude', args: ['--version'] },
  },
  {
    host: 'mock-host',
    display_name: 'Mock Host',
    recommended_level: 'L2（模拟）',
    source_changes: '否',
    auto_event_collection: '是',
    can_block_stop: '是（模拟）',
    can_resume_same_context: '是（模拟）',
    degradation: 'L1',
    maintenance_cost: '低',
    status: 'released',
    verified_host_versions: ['builtin'],
    verified_at: '2026-12-13',
    host_version_range: null,
    adapter: '@assay/adapter-mock-host',
    note: 'CI 契约测试基座，用于回放生命周期、注入失败与模拟“不调用验证器”；不是生产宿主',
    probe: { kind: 'builtin' },
  },
  {
    host: 'mcp-only',
    display_name: '仅支持 MCP 的宿主',
    recommended_level: 'L1',
    source_changes: '否',
    auto_event_collection: '否/有限',
    can_block_stop: '否',
    can_resume_same_context: '否',
    degradation: '仅主动验证',
    maintenance_cost: '低',
    status: 'released',
    verified_host_versions: ['builtin'],
    verified_at: '2026-12-13',
    host_version_range: null,
    adapter: '@assay/mcp',
    note: 'Agent 主动调用 assay_verify；结果为 audit，永不显示为已强制',
    probe: { kind: 'builtin' },
  },
  {
    host: 'cli',
    display_name: 'CLI / 脚本',
    recommended_level: 'L1',
    source_changes: '否',
    auto_event_collection: '否',
    can_block_stop: '否',
    can_resume_same_context: '否',
    degradation: '仅主动验证',
    maintenance_cost: '低',
    status: 'released',
    verified_host_versions: ['builtin'],
    verified_at: '2026-12-13',
    host_version_range: null,
    adapter: 'assay gate run',
    note: '人工或脚本主动触发；不承担结束边界强制',
    probe: { kind: 'builtin' },
  },
  {
    host: 'hermes',
    display_name: 'Hermes',
    recommended_level: 'L2',
    source_changes: '否',
    auto_event_collection: '是（插件钩子）',
    can_block_stop: '是',
    can_resume_same_context: '是',
    degradation: 'L1 MCP/CLI',
    maintenance_cost: '中',
    status: 'released',
    verified_host_versions: ['2026.9.24'],
    verified_at: '2026-12-13',
    host_version_range: { min: '2026.9.24', max_exclusive: '2027.0.0' },
    adapter: 'packages/adapters/hermes（Python 插件）',
    note: 'pre_verify 在真实 Hermes CLI 上实测：PASS 放行并标记 verified；FAILED 返回 block 同一会话继续，重复失败升级人工确认。版本取安装快照的 release date（源码安装 vunknown），仅 Windows 实机验证，Linux 走跨宿主协议路径',
    probe: { kind: 'command', command: 'hermes', args: ['--version'] },
  },
  {
    host: 'deepseek-harness',
    display_name: 'DeepSeek Harness',
    recommended_level: '插件 L2（unverified）',
    source_changes: '否',
    auto_event_collection: '待核实',
    can_block_stop: '待核实',
    can_resume_same_context: '待核实',
    degradation: 'L1 MCP',
    maintenance_cost: '高（预览期）',
    status: 'unverified',
    verified_host_versions: [],
    verified_at: null,
    host_version_range: null,
    adapter: '@assay/adapter-deepseek-harness',
    note: 'L2 插件适配器已实现（agent/turn-stopping + agent.steer，contract 套件通过）；未在真实 DSH 实机验证，状态保持 unverified，不计入 P3 出口；L1 路径（skill + MCP + git 钩子）可用',
    probe: { kind: 'command', command: 'dsh', args: ['--version'] },
  },
  {
    host: 'workbuddy',
    display_name: 'WorkBuddy（公开 SDK / 内部自研）',
    recommended_level: 'L2（公开 SDK）/ L3（内部）',
    source_changes: '需接线 / 是',
    auto_event_collection: '待核实',
    can_block_stop: '待核实',
    can_resume_same_context: '待核实',
    degradation: 'L1 / 审计模式',
    maintenance_cost: '中 / 取决于内部架构',
    status: 'unverified',
    verified_host_versions: [],
    verified_at: null,
    host_version_range: null,
    adapter: null,
    note: '兼容 L1 MCP/CLI 路径；P3 不要求验证，指代对象未确认，适配器未实现、未发布，不计入 P3 出口',
    probe: { kind: 'command', command: 'workbuddy', args: ['--version'] },
  },
  {
    host: 'qoder-cn',
    display_name: 'Qoder CN',
    recommended_level: 'L1',
    source_changes: '否',
    auto_event_collection: '否',
    can_block_stop: '否',
    can_resume_same_context: '否',
    degradation: '仅主动验证 + git/CI 边界',
    maintenance_cost: '低',
    status: 'unverified',
    verified_host_versions: [],
    verified_at: null,
    host_version_range: null,
    adapter: '@assay/mcp',
    note: 'skills 目录与 mcp.json 已在真机确认；会话内阻断未核实，未实测前不计入已支持',
    probe: { kind: 'path', path: '~/.qoder-cn' },
  },
  {
    host: 'trae-cn',
    display_name: 'Trae CN',
    recommended_level: 'L1',
    source_changes: '否',
    auto_event_collection: '否',
    can_block_stop: '否',
    can_resume_same_context: '否',
    degradation: '仅主动验证 + git/CI 边界',
    maintenance_cost: '低',
    status: 'unverified',
    verified_host_versions: [],
    verified_at: null,
    host_version_range: null,
    adapter: '@assay/mcp',
    note: 'skills 目录与 User/mcp.json 已在真机确认；会话内阻断未核实，未实测前不计入已支持',
    probe: { kind: 'path', path: '~/.trae-cn' },
  },
];

export function findHostCatalogEntry(host: string): HostCatalogEntry | undefined {
  return HOST_CATALOG.find((entry) => entry.host === host);
}

export function releasedHosts(): HostCatalogEntry[] {
  return HOST_CATALOG.filter((entry) => entry.status === 'released');
}