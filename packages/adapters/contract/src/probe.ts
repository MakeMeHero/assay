import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostCatalogEntry, HostProbe } from './catalog.js';

export interface HostProbeResult {
  host: string;
  installed: boolean;
  version: string | null;
  command: string | null;
  error: string | null;
}

function parseVersion(text: string): string | null {
  const match = text.match(/\b(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?\b/);
  return match ? match[0] : null;
}

function expandHome(template: string): string {
  if (template === '~') return os.homedir();
  if (template.startsWith('~/') || template.startsWith('~\\')) return path.join(os.homedir(), template.slice(2));
  return template;
}

/**
 * Run a host version probe without letting user input reach a shell. Catalog
 * commands and arguments are static constants. On Windows npm installs expose
 * `*.cmd` shims, so the static line is run through cmd.exe; everywhere else
 * the command is spawned directly with an argument array.
 */
function runProbe(command: string, args: string[]): { status: number | null; stdout: string; stderr: string; error: string | null } {
  const options = { encoding: 'utf8' as const, timeout: 5000, windowsHide: true };
  if (process.platform === 'win32') {
    const line = [command, ...args].join(' ');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], options);
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error ? result.error.message : null,
    };
  }
  const result = spawnSync(command, args, options);
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? result.error.message : null,
  };
}

function readJsonField(file: string, field: string): { ok: boolean; version: string | null; error: string | null } {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const value = field
      .split('.')
      .reduce<unknown>(
        (current, key) =>
          current && typeof current === 'object' && !Array.isArray(current)
            ? (current as Record<string, unknown>)[key]
            : undefined,
        parsed,
      );
    if (typeof value === 'string' && value.length > 0) {
      return { ok: true, version: parseVersion(value) ?? value, error: null };
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return { ok: true, version: String(value), error: null };
    }
    return { ok: true, version: null, error: 'version field not found in probe output' };
  } catch (error) {
    return { ok: false, version: null, error: (error as Error).message };
  }
}

function probeHostWith(entry: HostCatalogEntry, probe: HostProbe): HostProbeResult {
  if (probe.kind === 'builtin') {
    return { host: entry.host, installed: true, version: 'builtin', command: null, error: null };
  }
  if (probe.kind === 'path') {
    const expanded = expandHome(probe.path);
    const installed = existsSync(expanded);
    return {
      host: entry.host,
      installed,
      version: null,
      command: expanded,
      error: installed ? null : `path not found: ${expanded}`,
    };
  }
  if (probe.kind === 'path-json') {
    const expanded = expandHome(probe.path);
    if (!existsSync(expanded)) {
      return { host: entry.host, installed: false, version: null, command: expanded, error: `path not found: ${expanded}` };
    }
    const parsed = readJsonField(expanded, probe.field);
    if (!parsed.ok) {
      return { host: entry.host, installed: true, version: null, command: expanded, error: parsed.error };
    }
    return {
      host: entry.host,
      installed: true,
      version: parsed.version,
      command: expanded,
      error: parsed.error,
    };
  }
  if (probe.kind === 'any') {
    let lastError = 'no probe candidates defined';
    for (const candidate of probe.probes) {
      const result = probeHostWith(entry, candidate);
      if (result.installed) return result;
      lastError = result.error ?? lastError;
    }
    return { host: entry.host, installed: false, version: null, command: null, error: lastError };
  }
  if (probe.kind === 'none') {
    return { host: entry.host, installed: false, version: null, command: null, error: 'no probe command defined' };
  }
  const { command, args } = probe;
  const result = runProbe(command, args);
  if (result.error) {
    return { host: entry.host, installed: false, version: null, command, error: result.error };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/)[0] ?? '';
    return {
      host: entry.host,
      installed: false,
      version: null,
      command,
      error: detail.length > 0 ? detail : `probe exited with ${String(result.status)}`,
    };
  }
  const version = parseVersion(`${result.stdout}\n${result.stderr}`);
  return {
    host: entry.host,
    installed: true,
    version,
    command,
    error: version ? null : 'version string not found in probe output',
  };
}

export function probeHost(entry: HostCatalogEntry): HostProbeResult {
  return probeHostWith(entry, entry.probe);
}
