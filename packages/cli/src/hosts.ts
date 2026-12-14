import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface HostMcpSpec {
  configPath: string;
  format: 'json';
  verified: boolean;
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

export const HOST_SETUP_SPECS: readonly HostSetupSpec[] = [
  {
    id: 'qoder-cn',
    displayName: 'Qoder CN',
    projectSkillsDir: '.qoder/skills',
    globalSkillsDir: '~/.qoder-cn/skills',
    mcp: { configPath: '~/.qoder-cn/mcp.json', format: 'json', verified: true },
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
    mcp: { configPath: '%APPDATA%/Trae CN/User/mcp.json', format: 'json', verified: true },
    level: 'L1',
    canBlockStop: false,
    autoEvents: false,
    degradation: '仅主动验证 + git/CI 边界',
    status: 'unverified',
    note: 'skills 目录与 User/mcp.json 已在真机确认；会话内阻断与自动事件未核实',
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

function modulePackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export async function readSkillTemplate(): Promise<string> {
  const packageRoot = modulePackageRoot();
  const candidates = [
    path.join(packageRoot, 'skills', 'assay', 'SKILL.md'),
    path.resolve(packageRoot, '..', '..', 'skills', 'assay', 'SKILL.md'),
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
  const workspaceArgs = ['mcp', 'serve', '--workspace', path.resolve(projectRoot)];
  if (cliPath) {
    return { command: 'node', args: [path.resolve(cliPath), ...workspaceArgs] };
  }
  return {
    command: 'npx',
    args: ['-y', '@makemehero008/assay', ...workspaceArgs],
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
  const file = expandPathTemplate(spec.mcp.configPath);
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function cliCommandForHook(cliPath: string): string {
  if (cliPath.includes('_npx')) return 'npx -y @makemehero008/assay';
  return `node ${shellQuote(cliPath)}`;
}

export interface GitHookInstallResult {
  file: string;
  action: 'created' | 'updated' | 'unchanged';
}

export async function installGitHook(options: {
  projectRoot: string;
  cliPath: string;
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
  const command = cliCommandForHook(options.cliPath);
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