import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findHostCatalogEntry, probeHost } from '@assay/adapter-contract';
import { loadPackFile } from '@assay/schemas';
import { UsageError } from './args.js';

export interface HostMcpSpec {
  configPath: string;
  format: 'json';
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

export const ALL_HOST_IDS = ['claude-code', 'hermes', 'qoder-cn', 'trae-cn', 'deepseek-harness'] as const;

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
    level: 'L1',
    canBlockStop: false,
    autoEvents: false,
    degradation: '仅主动验证 + git/CI 边界',
    status: 'unverified',
    note: 'skills 目录与 mcp.json 已在真机确认；会话内阻断与自动事件未核实',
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
          'no supported host detected (Claude Code, Hermes, Qoder CN, Trae CN); pass --host explicitly',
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
    const base = options.global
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

  let document: Record<string, unknown> = {};
  if (existsSync(file)) {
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
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
  return { file, action: existing === undefined ? 'created' : 'updated' };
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
}

export async function readDeepSeekHarnessPluginTemplate(): Promise<DeepSeekHarnessPluginTemplate> {
  const packageRoot = modulePackageRoot();
  const candidates = [
    {
      dir: path.resolve(packageRoot, '..', 'adapters', 'deepseek-harness'),
      index: path.join('dist', 'index.js'),
      client: path.join('dist', 'client.js'),
      icon: 'icon.svg',
      pkg: 'dsh-plugin-package.json',
    },
    {
      dir: path.join(packageRoot, 'deepseek-harness'),
      index: 'index.js',
      client: 'client.js',
      icon: 'icon.svg',
      pkg: 'package.json',
    },
  ];
  for (const candidate of candidates) {
    try {
      const [indexJs, clientJs, iconSvg, packageJson, patchYml] = await Promise.all([
        readFile(path.join(candidate.dir, candidate.index), 'utf8'),
        readFile(path.join(candidate.dir, candidate.client), 'utf8'),
        readFile(path.join(candidate.dir, candidate.icon), 'utf8'),
        readFile(path.join(candidate.dir, candidate.pkg), 'utf8'),
        readFile(path.join(candidate.dir, 'cordis.patch.yml'), 'utf8'),
      ]);
      return { indexJs, clientJs, iconSvg, packageJson, patchYml };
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
    changed: changedIndex || changedClient || changedIcon || changedPkg || changedBundlePatch || changedConfig || changedPatch,
  };
}

export function findProjectPack(projectRoot: string, preferred?: string | null): string | null {
  const candidates: string[] = [];
  if (preferred) candidates.push(preferred);
  try {
    const adapter = JSON.parse(readFileSync(path.join(projectRoot, '.assay', 'claude-code.json'), 'utf8')) as {
      pack?: unknown;
    };
    if (typeof adapter.pack === 'string' && adapter.pack.length > 0) candidates.push(adapter.pack);
  } catch {
    // no adapter config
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
