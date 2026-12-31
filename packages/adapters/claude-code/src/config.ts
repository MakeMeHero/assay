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

export interface HookSettingsOptions {
  /** Also register lifecycle audit events (prompt/tool/session); default is Stop only. */
  allEvents?: boolean;
  stopTimeoutSeconds?: number;
}

const DEFAULT_STOP_TIMEOUT_SECONDS = 120;
const AUDIT_EVENT_TIMEOUT_SECONDS = 15;
const ASSAY_HOOK_COMMAND = /(?:^|\s)hook\s+claude(?:\s|$)/;

export function hookSettingsSnippetForCommand(
  cliCommand: string,
  options: HookSettingsOptions = {},
): Record<string, unknown> {
  const stopTimeout = Math.max(
    AUDIT_EVENT_TIMEOUT_SECONDS,
    Math.trunc(options.stopTimeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS),
  );
  const entry = [{ hooks: [{ type: 'command', command: cliCommand, timeout: stopTimeout }] }];
  const fastEntry = [{ hooks: [{ type: 'command', command: cliCommand, timeout: AUDIT_EVENT_TIMEOUT_SECONDS }] }];
  const hooks: Record<string, unknown> = { Stop: entry };
  if (options.allEvents) {
    hooks.UserPromptSubmit = fastEntry;
    hooks.PostToolUse = fastEntry;
    hooks.PostToolUseFailure = fastEntry;
    hooks.SessionEnd = fastEntry;
  }
  return { hooks };
}

export function hookSettingsSnippet(cliPath: string, options: HookSettingsOptions = {}): Record<string, unknown> {
  return hookSettingsSnippetForCommand(hookCommand(cliPath), options);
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

function isAssayHookCommand(command: unknown): boolean {
  return typeof command === 'string' && ASSAY_HOOK_COMMAND.test(command);
}

/**
 * Remove Assay hook commands (including stale ones pointing at an older CLI
 * path) from a hook event list, keeping every foreign hook untouched.
 */
function pruneAssayHooks(entries: unknown): { entries: unknown[]; removed: boolean } {
  if (!Array.isArray(entries)) return { entries: [], removed: false };
  let removed = false;
  const kept: unknown[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      kept.push(entry);
      continue;
    }
    const hooks = (entry as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks)) {
      kept.push(entry);
      continue;
    }
    const remaining = hooks.filter((hook) => {
      const isAssay = hook && typeof hook === 'object' && isAssayHookCommand((hook as { command?: unknown }).command);
      if (isAssay) removed = true;
      return !isAssay;
    });
    if (remaining.length === hooks.length) {
      kept.push(entry);
    } else if (remaining.length > 0) {
      kept.push({ ...(entry as Record<string, unknown>), hooks: remaining });
    }
  }
  return { entries: kept, removed };
}

/**
 * Merge Assay hook entries into the project-level .claude/settings.json without
 * removing or rewriting foreign hooks. User-level settings are never touched.
 * Existing Assay entries (for example from an older CLI path) are replaced so
 * hooks never accumulate or run twice.
 */
export function writeHookSettingsCommand(
  projectRoot: string,
  cliCommand: string,
  options: HookSettingsOptions = {},
): string {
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
  const snippet = hookSettingsSnippetForCommand(cliCommand, options) as {
    hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>;
  };
  if (document.hooks !== undefined && (typeof document.hooks !== 'object' || Array.isArray(document.hooks))) {
    throw new AdapterConfigError(`${file}: hooks must be an object`);
  }
  const hooks = (document.hooks ??= {});
  // Drop every existing Assay entry first, on all events, so switching back to
  // Stop-only also removes audit hooks installed by older versions.
  for (const event of Object.keys(hooks)) {
    const current = hooks[event];
    const pruned = pruneAssayHooks(current);
    if (!pruned.removed) continue;
    if (pruned.entries.length === 0 && !(event in snippet.hooks)) {
      delete hooks[event];
    } else {
      hooks[event] = pruned.entries as NonNullable<HookSettings['hooks']>[string];
    }
  }
  for (const [event, entries] of Object.entries(snippet.hooks)) {
    const existing = Array.isArray(hooks[event]) ? hooks[event] : [];
    if (!containsHook(existing, entries[0]?.hooks[0]?.command ?? '')) existing.push(...entries);
    hooks[event] = existing;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return file;
}

export function writeHookSettings(projectRoot: string, cliPath: string, options: HookSettingsOptions = {}): string {
  return writeHookSettingsCommand(projectRoot, hookCommand(cliPath), options);
}