import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostCatalogEntry } from './catalog.js';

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

export function probeHost(entry: HostCatalogEntry): HostProbeResult {
  if (entry.probe.kind === 'builtin') {
    return { host: entry.host, installed: true, version: 'builtin', command: null, error: null };
  }
  if (entry.probe.kind === 'path') {
    const expanded =
      entry.probe.path === '~'
        ? os.homedir()
        : entry.probe.path.startsWith('~/')
          ? path.join(os.homedir(), entry.probe.path.slice(2))
          : entry.probe.path;
    const installed = existsSync(expanded);
    return {
      host: entry.host,
      installed,
      version: null,
      command: expanded,
      error: installed ? null : `path not found: ${expanded}`,
    };
  }
  if (entry.probe.kind === 'none') {
    return { host: entry.host, installed: false, version: null, command: null, error: 'no probe command defined' };
  }
  const { command, args } = entry.probe;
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