import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ClaudeAdapterConfig } from './types.js';
import { ADAPTER_CONFIG_RELATIVE_PATH, ADAPTER_SETTINGS_RELATIVE_PATH } from './types.js';

export class AdapterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterConfigError';
  }
}

export function adapterConfigPath(projectRoot: string): string {
  return path.join(projectRoot, ADAPTER_CONFIG_RELATIVE_PATH);
}

export function readAdapterConfig(projectRoot: string): ClaudeAdapterConfig | null {
  const file = adapterConfigPath(projectRoot);
  if (!existsSync(file)) return null;
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AdapterConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new AdapterConfigError(`${file} must contain a JSON object`);
  }
  const record = document as Record<string, unknown>;
  if (record.spec_version !== '0.1.0') {
    throw new AdapterConfigError(`unsupported adapter spec_version: ${String(record.spec_version)}`);
  }
  for (const key of ['task_id', 'pack', 'workspace', 'mode']) {
    if (typeof record[key] !== 'string' || (record[key] as string).length === 0) {
      throw new AdapterConfigError(`${file}: ${key} must be a non-empty string`);
    }
  }
  if (record.mode !== 'audit' && record.mode !== 'enforce') {
    throw new AdapterConfigError(`${file}: mode must be audit or enforce`);
  }
  return record as unknown as ClaudeAdapterConfig;
}

export function writeAdapterConfig(projectRoot: string, config: ClaudeAdapterConfig): string {
  const file = adapterConfigPath(projectRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return file;
}

export function hookCommand(cliPath: string): string {
  return `node "${cliPath.replaceAll('"', '\\"')}" hook claude`;
}

export function hookSettingsSnippetForCommand(cliCommand: string): Record<string, unknown> {
  const entry = [{ hooks: [{ type: 'command', command: cliCommand, timeout: 120 }] }];
  const fastEntry = [{ hooks: [{ type: 'command', command: cliCommand, timeout: 15 }] }];
  return {
    hooks: {
      UserPromptSubmit: fastEntry,
      PostToolUse: fastEntry,
      PostToolUseFailure: fastEntry,
      Stop: entry,
      SessionEnd: fastEntry,
    },
  };
}

export function hookSettingsSnippet(cliPath: string): Record<string, unknown> {
  return hookSettingsSnippetForCommand(hookCommand(cliPath));
}

interface HookSettings {
  hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> }>>;
  [key: string]: unknown;
}

function containsHook(entries: unknown, command: string): boolean {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const hooks = (entry as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks)) continue;
    for (const hook of hooks) {
      if (hook && typeof hook === 'object' && (hook as { command?: unknown }).command === command) return true;
    }
  }
  return false;
}

/**
 * Merge Assay hook entries into the project-level .claude/settings.json without
 * removing or rewriting existing hooks. User-level settings are never touched.
 */
export function writeHookSettingsCommand(projectRoot: string, cliCommand: string): string {
  const file = path.join(projectRoot, ADAPTER_SETTINGS_RELATIVE_PATH);
  let document: HookSettings = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) document = parsed as HookSettings;
    } catch (error) {
      throw new AdapterConfigError(`cannot parse ${file}: ${(error as Error).message}`);
    }
  }
  const snippet = hookSettingsSnippetForCommand(cliCommand) as {
    hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>;
  };
  if (document.hooks !== undefined && (typeof document.hooks !== 'object' || Array.isArray(document.hooks))) {
    throw new AdapterConfigError(`${file}: hooks must be an object`);
  }
  const hooks = (document.hooks ??= {});
  for (const [event, entries] of Object.entries(snippet.hooks)) {
    const command = entries[0]?.hooks[0]?.command;
    if (!command) continue;
    const existing = hooks[event] ?? [];
    if (!containsHook(existing, command)) existing.push(...entries);
    hooks[event] = existing;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return file;
}

export function writeHookSettings(projectRoot: string, cliPath: string): string {
  return writeHookSettingsCommand(projectRoot, hookCommand(cliPath));
}