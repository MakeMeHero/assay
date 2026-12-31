import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installCodexHost } from '@assay/adapter-codex';
import { findHostCatalogEntry, probeHost } from '@assay/adapter-contract';
import { installCursorHost } from '@assay/adapter-cursor';
import { installQoderCnHost } from '@assay/adapter-qoder-cn';
import { installWorkBuddyHost } from '@assay/adapter-workbuddy';
import { loadPackFile } from '@assay/schemas';
import { UsageError } from './args.js';

export interface HostMcpSpec {
  configPath: string;
  format: 'json' | 'toml';
  verified: boolean;
  scope?: 'user' | 'project';
}

export interface HostSetupSpec {
  id: string;
  displayName: string;
  projectSkillsDir: string;
  globalSkillsDir: string;
  mcp: HostMcpSpec | null;
  level: 'L1' | 'L2';
  canBlockStop: boolean;
  autoEvents: boolean;
  degradation: string;
  status: 'released' | 'unverified';
  note: string;
}

export const HOOK_HOST_IDS = ['qoder-cn', 'workbuddy', 'cursor', 'codex'] as const;

export const ALL_HOST_IDS = [
  'claude-code',
  'hermes',
  'qoder-cn',
  'trae-cn',
  'deepseek-harness',
  'cursor',
  'codex',
  'workbuddy',
] as const;

export const HOST_SETUP_SPECS: readonly HostSetupSpec[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    projectSkillsDir: '.claude/skills',
    globalSkillsDir: '~/.claude/skills',
    mcp: { configPath: '.mcp.json', format: 'json', verified: true, scope: 'project' },
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP/CLI',
    status: 'released',
    note: 'Stop 阻断与同会话继续已在 2.1.346 headless 实测；start 同时写入项目级 hooks',
  },
  {
    id: 'qoder-cn',
    displayName: 'Qoder CN',
    projectSkillsDir: '.qoder/skills',
    globalSkillsDir: '~/.qoder-cn/skills',
    mcp: { configPath: '~/.qoder-cn/mcp.json', format: 'json', verified: true, scope: 'user' },
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP',
    status: 'unverified',
    note: 'L2 hook 适配器已实现并通过契约套件（Stop decision=block）；skills 目录与 mcp.json 已在真机确认；待 Qoder CN 实机验证；hook 默认写入项目 .qoder/settings.json（--global 写 ~/.qoder-cn/settings.json）',
  },
  {
    id: 'trae-cn',
    displayName: 'Trae CN',
    projectSkillsDir: '.trae/skills',
    globalSkillsDir: '~/.trae-cn/skills',
    mcp: { configPath: '%APPDATA%/Trae CN/User/mcp.json', format: 'json', verified: true, scope: 'user' },
    level: 'L1',
    canBlockStop: false,
    autoEvents: false,
    degradation: '仅主动验证 + git/CI 边界',
    status: 'unverified',
    note: 'skills 目录与 User/mcp.json 已在真机确认；会话内阻断与自动事件未核实',
  },
  {
    id: 'cursor',
    displayName: 'Cursor',
    projectSkillsDir: '.cursor/skills',
    globalSkillsDir: '~/.cursor/skills',
    mcp: { configPath: '.cursor/mcp.json', format: 'json', verified: true, scope: 'project' },
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP',
    status: 'unverified',
    note: 'L2 stop hook 适配器已实现并通过契约套件（followup_message 续跑，loop_limit=5）；待真实 Cursor 实机验证；hook 默认合并项目 .cursor/hooks.json（--global 写 ~/.cursor/hooks.json）',
  },
  {
    id: 'codex',
    displayName: 'Codex（CLI / Desktop）',
    projectSkillsDir: '.agents/skills',
    globalSkillsDir: '~/.codex/skills',
    mcp: { configPath: '~/.codex/config.toml', format: 'toml', verified: true, scope: 'user' },
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP',
    status: 'unverified',
    note: 'L2 Stop hook 适配器已实现并通过契约套件；CLI 与 Desktop 共用 ~/.codex/hooks.json，需在 Codex 中运行 /hooks 审核并信任；CLI 与 Desktop 须分别实机验证；MCP 写入 ~/.codex/config.toml 的 [mcp_servers.assay]',
  },
  {
    id: 'workbuddy',
    displayName: 'WorkBuddy',
    projectSkillsDir: '.workbuddy/skills',
    globalSkillsDir: '~/.workbuddy/skills',
    mcp: { configPath: '~/.workbuddy/mcp.json', format: 'json', verified: true, scope: 'user' },
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP',
    status: 'unverified',
    note: 'L2 hook 适配器（Claude Code 同构 hooks）已实现并通过契约套件；hooks 合并写入 ~/.workbuddy/settings.json；待本机 WorkBuddy 5.13.2 实机验证；MCP 条目需在 WorkBuddy 自定义连接器设置中批准后生效',
  },
  {
    id: 'hermes',
    displayName: 'Hermes',
    projectSkillsDir: '.agents/skills',
    globalSkillsDir: '~/.hermes/skills',
    mcp: null,
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP/CLI',
    status: 'released',
    note: 'pre_verify 插件已实测：PASS 放行；FAILED 返回 block 同会话继续',
  },
  {
    id: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    projectSkillsDir: '.dsh/skills',
    globalSkillsDir: '~/.dsh/skills',
    mcp: null,
    level: 'L2',
    canBlockStop: true,
    autoEvents: true,
    degradation: 'L1 MCP/CLI',
    status: 'unverified',
    note: 'L2 Cordis 插件已实现（agent/turn-stopping + agent.steer，contract 套件通过）；未在真实 DSH 实机验证；skill 写入 .dsh/.agents skills，MCP 由 .assay/deepseek-harness.patch.yml 注入 dsh-mcp-client',
  },
];

export function findHostSetupSpec(id: string): HostSetupSpec | undefined {
  return HOST_SETUP_SPECS.find((spec) => spec.id === id);
}

export function expandPathTemplate(template: string, home = os.homedir(), env = process.env): string {
  let result = template;
  if (result === '~') result = home;
  else if (result.startsWith('~/') || result.startsWith('~\\')) result = path.join(home, result.slice(2));
  result = result.replace(/%([A-Za-z_]+)%/g, (_match, name: string) => {
    const value = env[name];
    if (value === undefined) throw new Error(`environment variable ${name} is not set`);
    return value;
  });
  return result;
}

export function detectInstalledHosts(home = os.homedir(), env = process.env): string[] {
  const detected = new Set<string>();
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude');
  if (existsSync(claudeDir)) detected.add('claude-code');
  const hermesDir = env.HERMES_HOME?.trim() ? path.resolve(env.HERMES_HOME) : path.join(home, '.hermes');
  if (existsSync(hermesDir)) detected.add('hermes');
  if (existsSync(path.join(home, '.qoder-cn'))) detected.add('qoder-cn');
  const appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
  if (existsSync(path.join(appData, 'Trae CN')) || existsSync(path.join(home, '.trae-cn'))) detected.add('trae-cn');
  if (existsSync(deepseekHarnessHome(env, home))) detected.add('deepseek-harness');
  if (existsSync(path.join(home, '.cursor'))) detected.add('cursor');
  if (existsSync(path.join(home, '.codex'))) detected.add('codex');
  if (existsSync(path.join(home, '.workbuddy'))) detected.add('workbuddy');
  return ALL_HOST_IDS.filter((id) => detected.has(id));
}

export function parseHostSelection(raw: string | undefined): string[] | null {
  const text = raw?.trim();
  if (!text) return null;
  const selected = new Set<string>();
  for (const token of text.split(',').map((item) => item.trim()).filter((item) => item.length > 0)) {
    if (token === 'all') {
      for (const id of ALL_HOST_IDS) selected.add(id);
      continue;
    }
    if (token === 'auto') {
      const detected = detectInstalledHosts();
      if (detected.length === 0) {
        throw new UsageError(
          'no supported host detected (Claude Code, Hermes, Qoder CN, Trae CN, Cursor, Codex, WorkBuddy); pass --host explicitly',
        );
      }
      for (const id of detected) selected.add(id);
      continue;
    }
    if (!findHostSetupSpec(token)) throw new UsageError(`unknown host: ${token}`);
    selected.add(token);
  }
  if (selected.size === 0) return null;
  return ALL_HOST_IDS.filter((id) => selected.has(id));
}

export function hermesHomePath(env = process.env, home = os.homedir()): string {
  const explicit = env.HERMES_HOME?.trim();
  return explicit ? path.resolve(explicit) : path.join(home, '.hermes');
}

export function deepseekHarnessHome(env = process.env, home = os.homedir()): string {
  const explicit = env.DSH_HOME?.trim();
  return explicit ? path.resolve(explicit) : path.join(home, '.dsh');
}

export function cliPackageVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
    ) as { version?: unknown };
    if (typeof manifest.version === 'string' && manifest.version.length > 0) return manifest.version;
  } catch {
    // fall back below
  }
  return '0.0.0';
}

export interface CliInvocation {
  command: string;
  args: string[];
}

/**
 * Host configs must not point at an ephemeral local build by hand. A persistent
 * install (global bin or checked-out dist) is referenced directly; an npx cache
 * run resolves to the pinned published version so the config stays valid after
 * the cache entry is evicted.
 */
export function resolveCliInvocation(options: { cliPath?: string | null } = {}): CliInvocation {
  const explicit = options.cliPath?.trim();
  if (explicit) return { command: 'node', args: [path.resolve(explicit)] };
  const current = process.argv[1];
  if (current && existsSync(current) && !/_npx[\\/]/i.test(current)) {
    return { command: 'node', args: [path.resolve(current)] };
  }
  return { command: 'npx', args: ['-y', `@makemehero008/assay@${cliPackageVersion()}`] };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Command prefix for POSIX-style shell scripts (git hooks). */
export function cliShellCommand(invocation: CliInvocation = resolveCliInvocation()): string {
  if (invocation.command === 'node') return `node ${shellQuote(invocation.args[0] as string)}`;
  return [invocation.command, ...invocation.args].map(shellQuote).join(' ');
}

/** Command prefix for host hook JSON (double quotes on Windows and POSIX shells). */
export function cliQuotedCommand(invocation: CliInvocation = resolveCliInvocation()): string {
  if (invocation.command === 'node') {
    return `node "${(invocation.args[0] as string).replaceAll('"', '\\"')}"`;
  }
  return [invocation.command, ...invocation.args].join(' ');
}

function modulePackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export async function readSkillTemplate(): Promise<string> {
  const packageRoot = modulePackageRoot();
  const candidates = [
    path.resolve(packageRoot, '..', '..', 'skills', 'assay', 'SKILL.md'),
    path.join(packageRoot, 'skills', 'assay', 'SKILL.md'),
  ];
  for (const file of candidates) {
    try {
      return await readFile(file, 'utf8');
    } catch {
      // try next candidate
    }
  }
  throw new Error(`SKILL.md not found; looked in: ${candidates.join(', ')}`);
}

export async function readHermesPluginTemplate(): Promise<{ pluginYaml: string; initPy: string }> {
  const packageRoot = modulePackageRoot();
  const candidates = [
    path.resolve(packageRoot, '..', 'adapters', 'hermes'),
    path.resolve(packageRoot, '..', '..', 'packages', 'adapters', 'hermes'),
    path.join(packageRoot, 'hermes'),
  ];
  for (const dir of candidates) {
    try {
      const [pluginYaml, initPy] = await Promise.all([
        readFile(path.join(dir, 'plugin.yaml'), 'utf8'),
        readFile(path.join(dir, '__init__.py'), 'utf8'),
      ]);
      return { pluginYaml, initPy };
    } catch {
      // try next candidate
    }
  }
  throw new Error(`Hermes plugin assets not found; looked in: ${candidates.join(', ')}`);
}

async function writeFileIfChanged(file: string, content: string): Promise<boolean> {
  try {
    if ((await readFile(file, 'utf8')) === content) return false;
  } catch {
    // missing file: write below
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
  return true;
}

export interface SkillWriteResult {
  files: string[];
  changed: string[];
}

export async function writeSkillForHosts(options: {
  projectRoot: string;
  hostIds: string[];
  global: boolean;
}): Promise<SkillWriteResult> {
  const template = await readSkillTemplate();
  const targets = new Set<string>();
  targets.add(path.join(options.projectRoot, '.agents', 'skills', 'assay', 'SKILL.md'));
  for (const id of options.hostIds) {
    const spec = findHostSetupSpec(id);
    if (!spec) throw new Error(`unknown host: ${id}`);
    // DeepSeek Harness injects ~/.dsh/skills into every session, including
    // non-Assay workspaces. Keep its Assay skill project-scoped even with --global.
    const base =
      options.global && spec.id !== 'deepseek-harness'
        ? expandPathTemplate(spec.globalSkillsDir)
        : path.join(options.projectRoot, spec.projectSkillsDir);
    targets.add(path.join(base, 'assay', 'SKILL.md'));
  }
  const files = [...targets];
  const changed: string[] = [];
  for (const file of files) {
    if (await writeFileIfChanged(file, template)) changed.push(file);
  }
  return { files, changed };
}

export interface LegacySkillMigrationResult {
  file: string;
  backup: string;
}

function isAssayManagedSkillContent(text: string): boolean {
  return /^---[\s\S]*?\bname:\s*assay\b[\s\S]*?---/.test(text) || text.includes('assay_answer_verify');
}

/**
 * DeepSeek Harness desktop loads ~/.dsh/skills into every session. An Assay
 * skill installed there makes unrelated chats try to run verification (and
 * stall when the CLI is unavailable). Back it up and remove it so the skill is
 * only visible inside Assay projects.
 */
export async function migrateLegacyDeepSeekHarnessGlobalSkill(
  home = os.homedir(),
): Promise<LegacySkillMigrationResult | null> {
  const spec = findHostSetupSpec('deepseek-harness');
  if (!spec) return null;
  const file = path.join(expandPathTemplate(spec.globalSkillsDir, home), 'assay', 'SKILL.md');
  if (!existsSync(file)) return null;
  let content = '';
  try {
    content = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  if (!isAssayManagedSkillContent(content)) return null;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.assay-bak-${process.pid}-${timestamp}`;
  await copyFile(file, backup);
  await rm(file, { force: true });
  try {
    const dir = path.dirname(file);
    if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup of the empty directory
  }
  return { file, backup };
}

export function assayMcpEntry(projectRoot: string, cliPath?: string): Record<string, unknown> {
  const invocation = resolveCliInvocation({ cliPath });
  return {
    command: invocation.command,
    args: [...invocation.args, 'mcp', 'serve', '--workspace', path.resolve(projectRoot)],
  };
}

export function mcpSnippet(projectRoot: string, cliPath?: string): string {
  return JSON.stringify({ mcpServers: { assay: assayMcpEntry(projectRoot, cliPath) } }, null, 2);
}

export interface McpInstallResult {
  file: string;
  action: 'created' | 'updated' | 'unchanged' | 'skipped';
}

async function backupExistingFile(file: string): Promise<string | null> {
  if (!existsSync(file)) return null;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.assay-bak-${process.pid}-${timestamp}`;
  try {
    await copyFile(file, backup);
    return backup;
  } catch {
    return null;
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

const CODEX_MCP_HEADER = 'mcp_servers.assay';
const CODEX_MCP_MARKER = '# Assay (符验) MCP server — managed by `assay host setup --host codex`';

export function codexMcpTomlSection(projectRoot: string, cliPath?: string): string {
  const entry = assayMcpEntry(projectRoot, cliPath);
  const command = String(entry.command ?? '');
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return [
    CODEX_MCP_MARKER,
    `[${CODEX_MCP_HEADER}]`,
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
  ].join('\n');
}

export function mcpTomlSnippet(projectRoot: string, cliPath?: string): string {
  return `${codexMcpTomlSection(projectRoot, cliPath)}\n`;
}

function findTomlSection(lines: string[], header: string): { start: number; end: number } | null {
  const target = `[${header}]`;
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed === target || trimmed.startsWith(`${target} `) || trimmed.startsWith(`${target}#`)) {
      start = index;
      break;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      end = index;
      break;
    }
    if (/^\[\[?[^\]]+\]\]?\s*(#.*)?$/.test(trimmed) && !trimmed.startsWith('[[')) {
      end = index;
      break;
    }
  }
  return { start, end };
}

async function installCodexMcpToml(
  file: string,
  projectRoot: string,
  options: { force?: boolean; cliPath?: string } = {},
): Promise<McpInstallResult> {
  const desiredLines = codexMcpTomlSection(projectRoot, options.cliPath).split('\n');
  const desiredSection = desiredLines.slice(1).join('\n').trim();
  let content = '';
  let existed = false;
  if (existsSync(file)) {
    existed = true;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      throw new Error(`cannot read MCP config: ${file}`);
    }
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const section = findTomlSection(lines, CODEX_MCP_HEADER);
  if (section) {
    const currentSection = lines.slice(section.start, section.end).join('\n').trim();
    if (currentSection === desiredSection) return { file, action: 'unchanged' };
    if (!options.force) {
      throw new Error(
        `mcp_servers.assay already exists with different content in ${file}; rerun with --force to replace it`,
      );
    }
    let start = section.start;
    let end = section.end;
    if (start > 0 && (lines[start - 1] ?? '').trim() === CODEX_MCP_MARKER) start -= 1;
    if (end < lines.length && (lines[end] ?? '').trim() === '') end += 1;
    if ((lines[end - 1] ?? '').trim() === '') end -= 1;
    lines.splice(start, end - start, ...desiredLines);
  } else {
    if (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() !== '') lines.push('');
    lines.push(...desiredLines);
  }
  await mkdir(path.dirname(file), { recursive: true });
  if (existed) await backupExistingFile(file);
  const temporary = `${file}.tmp-${process.pid}`;
  const body = `${lines.join(eol).replace(/(\r?\n)+$/, '')}${eol}`;
  await writeFile(temporary, body, 'utf8');
  await rename(temporary, file);
  return { file, action: existed ? 'updated' : 'created' };
}

export async function installMcpConfig(
  spec: HostSetupSpec,
  projectRoot: string,
  options: { force?: boolean; cliPath?: string } = {},
): Promise<McpInstallResult> {
  if (!spec.mcp) return { file: '', action: 'skipped' };
  const file =
    spec.mcp.scope === 'project'
      ? path.join(projectRoot, spec.mcp.configPath)
      : expandPathTemplate(spec.mcp.configPath);
  if (!spec.mcp.verified && !options.force) return { file, action: 'skipped' };
  if (spec.mcp.format === 'toml') {
    return installCodexMcpToml(file, projectRoot, options);
  }

  let document: Record<string, unknown> = {};
  let existed = false;
  if (existsSync(file)) {
    existed = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error(`cannot parse MCP config: ${file}`);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>;
    }
  }

  const servers =
    document.mcpServers && typeof document.mcpServers === 'object' && !Array.isArray(document.mcpServers)
      ? (document.mcpServers as Record<string, unknown>)
      : {};
  const entry = assayMcpEntry(projectRoot, options.cliPath);
  const existing = servers.assay;
  if (existing !== undefined) {
    if (JSON.stringify(existing) === JSON.stringify(entry)) return { file, action: 'unchanged' };
    if (!options.force) {
      throw new Error(
        `mcpServers.assay already exists with different content in ${file}; rerun with --force to replace it`,
      );
    }
  }

  servers.assay = entry;
  document.mcpServers = servers;
  await mkdir(path.dirname(file), { recursive: true });
  if (existed) await backupExistingFile(file);
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
  return { file, action: existing === undefined ? 'created' : 'updated' };
}

export type HookHostId = (typeof HOOK_HOST_IDS)[number];

export interface HookHostInstallOutput {
  host: HookHostId;
  configFile: string;
  hookFile: string;
  configChanged: boolean;
  hooksChanged: boolean;
  backup: string | null;
}

export function isHookHostId(value: string): value is HookHostId {
  return (HOOK_HOST_IDS as readonly string[]).includes(value);
}

export function hookHostAdapterConfigPath(projectRoot: string, hostId: HookHostId): string {
  return path.join(projectRoot, '.assay', `${hostId}.json`);
}

/**
 * Install the hook adapter config and host hook entries for a hook-based host.
 * The CLI command embedded in the host config calls back into this CLI.
 */
export async function installHookHost(
  hostId: HookHostId,
  options: {
    projectRoot: string;
    packPath?: string | null;
    taskId?: string;
    workspace?: string;
    mode?: 'audit' | 'enforce';
    repoId?: string;
    cliPath?: string;
    global?: boolean;
  },
): Promise<HookHostInstallOutput> {
  const invocation = resolveCliInvocation({ cliPath: options.cliPath });
  const base = cliQuotedCommand(invocation);
  const entry = findHostCatalogEntry(hostId);
  let hostVersion: string | undefined;
  if (entry && process.env.ASSAY_SKIP_HOST_CLI !== '1') {
    try {
      const probe = probeHost(entry);
      if (probe.installed && probe.version && probe.version !== 'builtin') hostVersion = probe.version;
    } catch {
      // version probing is best-effort
    }
  }
  const common = {
    projectRoot: options.projectRoot,
    packPath: options.packPath ?? null,
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    workspace: options.workspace ?? '.',
    mode: options.mode ?? ('audit' as const),
    repoId: options.repoId ?? 'default',
    ...(hostVersion === undefined ? {} : { hostVersion }),
  };
  let result: {
    configFile: string;
    hookFile: string;
    configChanged: boolean;
    hooksChanged: boolean;
    backup: string | null;
  };
  if (hostId === 'qoder-cn') {
    result = installQoderCnHost({
      ...common,
      cliCommand: `${base} hook qoder-cn`,
      ...(options.global === undefined ? {} : { global: options.global }),
    });
  } else if (hostId === 'workbuddy') {
    result = installWorkBuddyHost({ ...common, cliCommand: `${base} hook workbuddy` });
  } else if (hostId === 'cursor') {
    result = installCursorHost({
      ...common,
      cliCommand: `${base} hook cursor stop`,
      ...(options.global === undefined ? {} : { global: options.global }),
    });
  } else {
    result = installCodexHost({ ...common, cliCommand: `${base} hook codex Stop` });
  }
  return { host: hostId, ...result };
}

function quoteWindowsArg(value: string): string {
  return /[\s"]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

export interface McpVerifyResult {
  ok: boolean;
  detail: string;
  tools: string[];
}

/**
 * Spawn the exact MCP command that was written to the host config and verify
 * initialize + tools/list. This catches stale CLI versions and missing flags
 * before the installer reports success.
 */
export function verifyMcpServerEntry(entry: unknown, timeoutMs = 45000): McpVerifyResult {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, detail: 'missing assay MCP entry', tools: [] };
  }
  const record = entry as { command?: unknown; args?: unknown };
  const command = typeof record.command === 'string' ? record.command : '';
  const args = Array.isArray(record.args) ? record.args.map(String) : [];
  if (!command) return { ok: false, detail: 'MCP entry has no command', tools: [] };
  const input = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'assay-install-check', version: '0' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    '',
  ].join('\n');
  let result;
  if (command === 'node') {
    result = spawnSync(process.execPath, args, { input, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  } else if (process.platform === 'win32') {
    const line = [command, ...args].map(quoteWindowsArg).join(' ');
    result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      input,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
  } else {
    result = spawnSync(command, args, { input, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  }
  if (result.error) return { ok: false, detail: result.error.message, tools: [] };
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const tools: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const message = JSON.parse(trimmed) as { id?: unknown; result?: { tools?: Array<{ name?: unknown }> } };
      if (message.id === 2 && message.result && Array.isArray(message.result.tools)) {
        for (const tool of message.result.tools) {
          if (typeof tool.name === 'string') tools.push(tool.name);
        }
      }
    } catch {
      // ignore non-JSON output
    }
  }
  if (!tools.includes('assay_verify')) {
    const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
    return {
      ok: false,
      detail: `handshake failed (exit ${String(result.status)}): ${detail || 'assay_verify not listed'}`,
      tools,
    };
  }
  return { ok: true, detail: `${tools.length} tools: ${tools.join(', ')}`, tools };
}

export interface HermesInstallResult {
  pluginDir: string;
  configFile: string;
  changed: boolean;
}

export async function installHermesPlugin(options: {
  projectRoot: string;
  packPath?: string | null;
  taskId?: string;
  workspace?: string;
  mode?: 'audit' | 'enforce';
  repoId?: string;
  cliPath?: string;
  runHermesCli?: boolean;
}): Promise<HermesInstallResult> {
  const projectRoot = path.resolve(options.projectRoot);
  const { pluginYaml, initPy } = await readHermesPluginTemplate();
  const pluginDir = path.join(hermesHomePath(), 'plugins', 'assay');
  const changedYaml = await writeFileIfChanged(path.join(pluginDir, 'plugin.yaml'), pluginYaml);
  const changedPy = await writeFileIfChanged(path.join(pluginDir, '__init__.py'), initPy);

  let packRelative = 'pack.yaml';
  let taskId = options.taskId ?? 'hermes-task';
  if (options.packPath && existsSync(options.packPath)) {
    try {
      const pack = loadPackFile(options.packPath);
      packRelative = path.relative(projectRoot, options.packPath).split(path.sep).join('/') || 'pack.yaml';
      taskId = options.taskId ?? pack.task_id;
    } catch {
      // keep defaults when the Pack cannot be read
    }
  }

  const invocation = resolveCliInvocation({ cliPath: options.cliPath });
  const config: Record<string, unknown> = {
    project_root: projectRoot,
    task_id: taskId,
    pack: packRelative,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    timeout_seconds: 120,
  };
  if (invocation.command === 'node') {
    config.node = 'node';
    config.assay_cli = invocation.args[0];
  } else {
    config.assay_command = [...invocation.args];
  }

  if (process.env.ASSAY_SKIP_HOST_CLI !== '1') {
    const entry = findHostCatalogEntry('hermes');
    if (entry) {
      const probe = probeHost(entry);
      if (probe.installed && probe.version && probe.version !== 'builtin') {
        config.hermes_version = probe.version;
        if (entry.host_version_range) config.hermes_version_range = { ...entry.host_version_range };
      }
    }
  }

  const configFile = path.join(projectRoot, '.assay', 'hermes.json');
  const changedConfig = await writeFileIfChanged(configFile, `${JSON.stringify(config, null, 2)}\n`);

  if (options.runHermesCli !== false && process.env.ASSAY_SKIP_HOST_CLI !== '1') {
    try {
      const entry = findHostCatalogEntry('hermes');
      if (entry && probeHost(entry).installed) {
        const cliArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'hermes plugins enable assay'] : ['plugins', 'enable', 'assay'];
        const cliBin = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : 'hermes';
        spawnSync(cliBin, cliArgs, { encoding: 'utf8', timeout: 15000, windowsHide: true });
      }
    } catch {
      // enabling is best-effort; plugin files and config are already written
    }
  }

  return { pluginDir, configFile, changed: changedYaml || changedPy || changedConfig };
}

export interface DeepSeekHarnessPluginTemplate {
  indexJs: string;
  clientJs: string;
  iconSvg: string;
  packageJson: string;
  patchYml: string;
  localeZh: string;
  localeEn: string;
}

export async function readDeepSeekHarnessPluginTemplate(): Promise<DeepSeekHarnessPluginTemplate> {
  const packageRoot = modulePackageRoot();
  const candidates = [
    {
      dir: path.join(packageRoot, 'deepseek-harness'),
      index: 'index.js',
      client: 'client.js',
      icon: 'icon.svg',
      pkg: 'package.json',
    },
    {
      dir: path.resolve(packageRoot, '..', 'adapters', 'deepseek-harness'),
      index: path.join('dist', 'index.js'),
      client: path.join('dist', 'client.js'),
      icon: 'icon.svg',
      pkg: 'dsh-plugin-package.json',
    },
  ];
  for (const candidate of candidates) {
    try {
      const [indexJs, clientJs, iconSvg, packageJson, patchYml, localeZh, localeEn] = await Promise.all([
        readFile(path.join(candidate.dir, candidate.index), 'utf8'),
        readFile(path.join(candidate.dir, candidate.client), 'utf8'),
        readFile(path.join(candidate.dir, candidate.icon), 'utf8'),
        readFile(path.join(candidate.dir, candidate.pkg), 'utf8'),
        readFile(path.join(candidate.dir, 'cordis.patch.yml'), 'utf8'),
        readFile(path.join(candidate.dir, 'locale', 'zh.json'), 'utf8'),
        readFile(path.join(candidate.dir, 'locale', 'en.json'), 'utf8'),
      ]);
      return { indexJs, clientJs, iconSvg, packageJson, patchYml, localeZh, localeEn };
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `DeepSeek Harness plugin assets not found; looked in: ${candidates.map((item) => item.dir).join(', ')} (run "npm run build" to generate client.js)`,
  );
}

function yamlSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export interface DeepSeekHarnessInstallResult {
  pluginDir: string;
  configFile: string;
  patchFile: string;
  changed: boolean;
}

/**
 * Install the Assay × DeepSeek Harness Cordis plugin and project layer:
 * - plugin bundle files under `$DSH_HOME/plugins/assay` (or `~/.dsh/plugins/assay`);
 * - per-project settings in `<project>/.assay/deepseek-harness.json`;
 * - a Cordis patch in `<project>/.assay/deepseek-harness.patch.yml` that inserts
 *   the gate plugin and an `@deepseek-ai/dsh-mcp-client` row for the 8 MCP tools.
 * Launch with `dsh --patch .assay/deepseek-harness.patch.yml` (or merge the
 * rows into a profile/home patch). No DSH profile is mutated.
 */
export async function installDeepSeekHarnessPlugin(options: {
  projectRoot: string;
  packPath?: string | null;
  taskId?: string;
  workspace?: string;
  mode?: 'audit' | 'enforce';
  repoId?: string;
  cliPath?: string;
}): Promise<DeepSeekHarnessInstallResult> {
  const projectRoot = path.resolve(options.projectRoot);
  const template = await readDeepSeekHarnessPluginTemplate();
  const pluginDir = path.join(deepseekHarnessHome(), 'plugins', 'assay');
  const changedIndex = await writeFileIfChanged(path.join(pluginDir, 'index.js'), template.indexJs);
  const changedClient = await writeFileIfChanged(path.join(pluginDir, 'client.js'), template.clientJs);
  const changedIcon = await writeFileIfChanged(path.join(pluginDir, 'icon.svg'), template.iconSvg);
  const changedPkg = await writeFileIfChanged(path.join(pluginDir, 'package.json'), template.packageJson);
  const changedBundlePatch = await writeFileIfChanged(path.join(pluginDir, 'cordis.patch.yml'), template.patchYml);
  const changedLocaleZh = await writeFileIfChanged(path.join(pluginDir, 'locale', 'zh.json'), template.localeZh);
  const changedLocaleEn = await writeFileIfChanged(path.join(pluginDir, 'locale', 'en.json'), template.localeEn);

  let packRelative = 'pack.yaml';
  let taskId = options.taskId ?? 'deepseek-harness-task';
  if (options.packPath && existsSync(options.packPath)) {
    try {
      const pack = loadPackFile(options.packPath);
      packRelative = path.relative(projectRoot, options.packPath).split(path.sep).join('/') || 'pack.yaml';
      taskId = options.taskId ?? pack.task_id;
    } catch {
      // keep defaults when the Pack cannot be read
    }
  }

  const invocation = resolveCliInvocation({ cliPath: options.cliPath });
  const config: Record<string, unknown> = {
    spec_version: '0.1.0',
    project_root: projectRoot,
    task_id: taskId,
    pack: packRelative,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    timeout_seconds: 120,
    answer_verify: true,
    answer_verify_timeout_seconds: 60,
  };
  if (invocation.command === 'node') {
    config.node = 'node';
    config.assay_cli = invocation.args[0];
  } else {
    config.assay_command = [...invocation.args];
  }
  if (process.env.ASSAY_SKIP_HOST_CLI !== '1') {
    const entry = findHostCatalogEntry('deepseek-harness');
    if (entry) {
      const probe = probeHost(entry);
      if (probe.installed && probe.version) config.dsh_version = probe.version;
    }
  }

  const configFile = path.join(projectRoot, '.assay', 'deepseek-harness.json');
  const changedConfig = await writeFileIfChanged(configFile, `${JSON.stringify(config, null, 2)}\n`);

  const pluginEntry = path.join(pluginDir, 'index.js');
  const mcpArgs =
    invocation.command === 'node'
      ? [invocation.args[0] as string, 'mcp', 'serve', '--workspace', projectRoot]
      : [...invocation.args, 'mcp', 'serve', '--workspace', projectRoot];
  const patchLines = [
    '# Assay (符验) DeepSeek Harness patch — managed by `assay host setup --host deepseek-harness`',
    '# Launch from the project root with: dsh --patch .assay/deepseek-harness.patch.yml',
    '- insert:',
    '    - id: assay-deepseek-harness',
    `      name: ${yamlSingleQuote(pluginEntry)}`,
    '      config:',
    `        config_path: ${yamlSingleQuote(configFile)}`,
    '    - id: mcp-assay',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: assay',
    '        transport: stdio',
    `        command: ${yamlSingleQuote(invocation.command)}`,
    `        args: [${mcpArgs.map(yamlSingleQuote).join(', ')}]`,
    `        cwd: ${yamlSingleQuote(projectRoot)}`,
    '',
  ];
  const patchFile = path.join(projectRoot, '.assay', 'deepseek-harness.patch.yml');
  const changedPatch = await writeFileIfChanged(patchFile, patchLines.join('\n'));
  return {
    pluginDir,
    configFile,
    patchFile,
    changed: changedIndex || changedClient || changedIcon || changedPkg || changedBundlePatch || changedLocaleZh || changedLocaleEn || changedConfig || changedPatch,
  };
}

export const HOST_ADAPTER_FILES: ReadonlyArray<{ host: string; file: string }> = [
  { host: 'claude-code', file: 'claude-code.json' },
  { host: 'hermes', file: 'hermes.json' },
  { host: 'deepseek-harness', file: 'deepseek-harness.json' },
  { host: 'qoder-cn', file: 'qoder-cn.json' },
  { host: 'cursor', file: 'cursor.json' },
  { host: 'codex', file: 'codex.json' },
  { host: 'workbuddy', file: 'workbuddy.json' },
];

export interface HostAdapterObservation {
  host: string;
  pack: string | null;
  mode: string | null;
  workspace: string | null;
  hookConfigured: boolean;
  hookFile: string | null;
}

function fileContainsText(file: string, needle: string): boolean {
  try {
    return readFileSync(file, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

/** Shared host hook detection used by `assay status` and `assay doctor --host`. */
export function hostHookState(host: string, projectRoot: string): { configured: boolean; file: string | null } {
  const home = os.homedir();
  if (host === 'claude-code') {
    const file = path.join(projectRoot, '.claude', 'settings.json');
    return { configured: fileContainsText(file, 'hook claude'), file };
  }
  if (host === 'qoder-cn') {
    const candidates = [
      path.join(projectRoot, '.qoder', 'settings.json'),
      path.join(home, '.qoder-cn', 'settings.json'),
    ];
    const found = candidates.find((file) => fileContainsText(file, 'hook qoder-cn')) ?? null;
    return { configured: found !== null, file: found ?? candidates[0] ?? null };
  }
  if (host === 'cursor') {
    const candidates = [
      path.join(projectRoot, '.cursor', 'hooks.json'),
      path.join(home, '.cursor', 'hooks.json'),
    ];
    const found = candidates.find((file) => fileContainsText(file, 'hook cursor stop')) ?? null;
    return { configured: found !== null, file: found ?? candidates[0] ?? null };
  }
  if (host === 'codex') {
    const file = path.join(home, '.codex', 'hooks.json');
    return { configured: fileContainsText(file, 'hook codex Stop'), file };
  }
  if (host === 'workbuddy') {
    const file = path.join(home, '.workbuddy', 'settings.json');
    return { configured: fileContainsText(file, 'hook workbuddy'), file };
  }
  if (host === 'hermes') {
    const file = path.join(hermesHomePath(), 'plugins', 'assay', 'plugin.yaml');
    return { configured: existsSync(file), file };
  }
  if (host === 'deepseek-harness') {
    const file = path.join(projectRoot, '.assay', 'deepseek-harness.patch.yml');
    return { configured: fileContainsText(file, 'assay-deepseek-harness'), file };
  }
  return { configured: false, file: null };
}

export function readHostAdapterObservations(projectRoot: string): HostAdapterObservation[] {
  const adapters: HostAdapterObservation[] = [];
  for (const spec of HOST_ADAPTER_FILES) {
    const file = path.join(projectRoot, '.assay', spec.file);
    if (!existsSync(file)) continue;
    let info: { pack: string | null; mode: string | null; workspace: string | null } = {
      pack: null,
      mode: null,
      workspace: null,
    };
    try {
      const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      info = {
        pack: typeof document.pack === 'string' ? document.pack : null,
        mode: typeof document.mode === 'string' ? document.mode : null,
        workspace: typeof document.workspace === 'string' ? document.workspace : null,
      };
    } catch {
      // An unreadable adapter is still reported so the user can repair it.
    }
    const hook = hostHookState(spec.host, projectRoot);
    adapters.push({ host: spec.host, ...info, hookConfigured: hook.configured, hookFile: hook.file });
  }
  return adapters;
}

/** Workspace configured by any installed host adapter, relative to the project root. */
export function readAdapterWorkspace(projectRoot: string): string | null {
  for (const adapter of readHostAdapterObservations(projectRoot)) {
    if (adapter.workspace && adapter.workspace.trim().length > 0) return adapter.workspace;
  }
  return null;
}

export function findProjectPack(projectRoot: string, preferred?: string | null): string | null {
  const candidates: string[] = [];
  if (preferred) candidates.push(preferred);
  for (const spec of HOST_ADAPTER_FILES) {
    try {
      const adapter = JSON.parse(readFileSync(path.join(projectRoot, '.assay', spec.file), 'utf8')) as {
        pack?: unknown;
      };
      if (typeof adapter.pack === 'string' && adapter.pack.length > 0) candidates.push(adapter.pack);
    } catch {
      // no adapter config
    }
  }
  candidates.push('pack.yaml', 'pack.yml');
  for (const candidate of candidates) {
    const resolved = path.resolve(projectRoot, candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

export interface GitHookInstallResult {
  file: string;
  action: 'created' | 'updated' | 'unchanged';
}

export async function installGitHook(options: {
  projectRoot: string;
  invocation: CliInvocation;
  hook: 'pre-push' | 'pre-commit';
  packRelative: string;
  force?: boolean;
}): Promise<GitHookInstallResult> {
  const hooksDir = path.join(options.projectRoot, '.git', 'hooks');
  if (!existsSync(path.join(options.projectRoot, '.git'))) {
    throw new Error(`not a git repository: ${options.projectRoot}`);
  }
  const file = path.join(hooksDir, options.hook);
  const marker = '# assay-managed';
  const command = cliShellCommand(options.invocation);
  const script = [
    '#!/bin/sh',
    marker,
    'root=$(git rev-parse --show-toplevel) || exit 1',
    'cd "$root" || exit 1',
    `if ${command} pack run --pack ${shellQuote(options.packRelative)} --workspace . --mode audit; then`,
    '  exit 0',
    'fi',
    'echo "assay: push blocked - verdict is not PASS" >&2',
    'exit 1',
    '',
  ].join('\n');

  let action: GitHookInstallResult['action'] = 'created';
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8');
    if (existing === script) return { file, action: 'unchanged' };
    if (!existing.includes(marker) && !options.force) {
      throw new Error(`existing ${options.hook} hook is not managed by Assay; rerun with --force to replace it`);
    }
    action = 'updated';
  }
  await mkdir(hooksDir, { recursive: true });
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return { file, action };
}
