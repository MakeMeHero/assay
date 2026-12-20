import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AdapterConfigError } from './config.js';

export interface HookCommandEntry {
  type?: string;
  command?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface HookMatcherGroup {
  matcher?: string;
  hooks?: HookCommandEntry[];
  [key: string]: unknown;
}

export interface HookSettingsDocument {
  hooks?: Record<string, HookMatcherGroup[]>;
  [key: string]: unknown;
}

export function backupFileIfExists(file: string): string | null {
  if (!existsSync(file)) return null;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.assay-bak-${process.pid}-${timestamp}`;
  try {
    copyFileSync(file, backup);
    return backup;
  } catch {
    return null;
  }
}

export function writeJsonFileAtomic(file: string, document: unknown, options: { backup?: boolean } = {}): string | null {
  mkdirSync(path.dirname(file), { recursive: true });
  const backup = options.backup === false ? null : backupFileIfExists(file);
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  renameSync(temporary, file);
  return backup;
}

/**
 * Claude-Code-shaped hook settings snippet shared by Claude Code, Qoder CN and
 * WorkBuddy (event names are PascalCase and entries wrap a `hooks` array).
 */
export function hookSettingsSnippetForCommand(cliCommand: string): Record<string, HookMatcherGroup[]> {
  const entry: HookMatcherGroup[] = [{ hooks: [{ type: 'command', command: cliCommand, timeout: 120 }] }];
  const fastEntry: HookMatcherGroup[] = [{ hooks: [{ type: 'command', command: cliCommand, timeout: 15 }] }];
  return {
    UserPromptSubmit: fastEntry,
    PostToolUse: fastEntry,
    PostToolUseFailure: fastEntry,
    Stop: entry,
    SessionEnd: fastEntry,
  };
}

export function containsHookCommand(entries: unknown, command: string): boolean {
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
 * Merge hooks into a JSON settings file using the Claude-Code-shaped structure
 * (`{ hooks: { Event: [{ hooks: [{ type, command, timeout }] }] } }`). Existing
 * hooks and unrelated settings are preserved. Returns whether the file changed.
 */
export function mergeHookSettingsCommand(
  file: string,
  cliCommand: string,
  options: { backup?: boolean } = {},
): { file: string; changed: boolean; backup: string | null } {
  let document: HookSettingsDocument = {};
  const existed = existsSync(file);
  if (existed) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new AdapterConfigError(`cannot parse ${file}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterConfigError(`${file} must contain a JSON object`);
    }
    document = parsed as HookSettingsDocument;
  }
  if (document.hooks !== undefined && (typeof document.hooks !== 'object' || Array.isArray(document.hooks))) {
    throw new AdapterConfigError(`${file}: hooks must be an object`);
  }
  const hooks = (document.hooks ??= {});
  let changed = false;
  const snippet = hookSettingsSnippetForCommand(cliCommand);
  for (const [event, entries] of Object.entries(snippet)) {
    const command = entries[0]?.hooks?.[0]?.command;
    if (!command) continue;
    const existing = hooks[event] ?? [];
    if (Array.isArray(existing) && containsHookCommand(existing, command)) continue;
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) {
      throw new AdapterConfigError(`${file}: hooks.${event} must be an array`);
    }
    const next = Array.isArray(existing) ? existing : [];
    next.push(...entries);
    hooks[event] = next;
    changed = true;
  }
  if (!changed) return { file, changed: false, backup: null };
  const backup = writeJsonFileAtomic(file, document, options);
  return { file, changed: true, backup };
}

/**
 * Merge a single command into a Codex `hooks.json` file. Codex entries use the
 * same grouped shape as Claude Code; only the events listed in `events` are
 * registered.
 */
export function mergeCodexHooksCommand(
  file: string,
  cliCommand: string,
  options: { events?: Record<string, number>; backup?: boolean } = {},
): { file: string; changed: boolean; backup: string | null } {
  const events = options.events ?? { Stop: 120 };
  let document: HookSettingsDocument = {};
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new AdapterConfigError(`cannot parse ${file}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterConfigError(`${file} must contain a JSON object`);
    }
    document = parsed as HookSettingsDocument;
  }
  if (document.hooks !== undefined && (typeof document.hooks !== 'object' || Array.isArray(document.hooks))) {
    throw new AdapterConfigError(`${file}: hooks must be an object`);
  }
  const hooks = (document.hooks ??= {});
  let changed = false;
  for (const [event, timeout] of Object.entries(events)) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) {
      throw new AdapterConfigError(`${file}: hooks.${event} must be an array`);
    }
    const existing = hooks[event] ?? [];
    if (containsHookCommand(existing, cliCommand)) continue;
    existing.push({ hooks: [{ type: 'command', command: cliCommand, timeout }] });
    hooks[event] = existing;
    changed = true;
  }
  if (!changed) return { file, changed: false, backup: null };
  const backup = writeJsonFileAtomic(file, document, options);
  return { file, changed: true, backup };
}

export interface CursorHookEntry {
  command: string;
  timeout?: number;
  loop_limit?: number;
  matcher?: string;
  [key: string]: unknown;
}

export interface CursorHooksDocument {
  version?: number;
  hooks?: Record<string, CursorHookEntry[]>;
  [key: string]: unknown;
}

/**
 * Merge a stop hook into a Cursor `.cursor/hooks.json`. Cursor entries are flat
 * objects (no nested `hooks` array) and `version: 1` is required.
 */
export function mergeCursorHooksCommand(
  file: string,
  cliCommand: string,
  options: { timeout?: number; loopLimit?: number; backup?: boolean } = {},
): { file: string; changed: boolean; backup: string | null } {
  let document: CursorHooksDocument = {};
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new AdapterConfigError(`cannot parse ${file}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterConfigError(`${file} must contain a JSON object`);
    }
    document = parsed as CursorHooksDocument;
  }
  if (document.hooks !== undefined && (typeof document.hooks !== 'object' || Array.isArray(document.hooks))) {
    throw new AdapterConfigError(`${file}: hooks must be an object`);
  }
  const hooks = (document.hooks ??= {});
  const stop = hooks.stop;
  if (stop !== undefined && !Array.isArray(stop)) {
    throw new AdapterConfigError(`${file}: hooks.stop must be an array`);
  }
  const entries = Array.isArray(stop) ? stop : [];
  const already = entries.some((entry) => entry && typeof entry === 'object' && entry.command === cliCommand);
  let changed = false;
  if (!already) {
    entries.push({
      command: cliCommand,
      timeout: options.timeout ?? 120,
      loop_limit: options.loopLimit ?? 5,
    });
    hooks.stop = entries;
    changed = true;
  }
  if (document.version === undefined) {
    document.version = 1;
    changed = true;
  }
  if (!changed) return { file, changed: false, backup: null };
  const backup = writeJsonFileAtomic(file, document, options);
  return { file, changed: true, backup };
}

export function hookCommandSnippet(host: string, cliCommand: string): Record<string, unknown> {
  return { host, hooks: hookSettingsSnippetForCommand(cliCommand) };
}
