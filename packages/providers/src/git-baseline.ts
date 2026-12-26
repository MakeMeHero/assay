import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/** Map of workspace-relative path -> content fingerprint at task start (null when missing/deleted). */
export type BaselineDirtyMap = Record<string, string | null>;

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

function sha256Hex(data: Buffer | string): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function normalizeProtectedPrefix(prefix: string): string {
  return prefix
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/\*\*$/, '')
    .replace(/\/+$/, '');
}

export function pathsUnder(paths: string[], prefixes: string[]): string[] {
  const normalized = prefixes.map((prefix) => normalizeProtectedPrefix(prefix));
  return paths.filter((candidate) => {
    const value = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    return normalized.some((prefix) => {
      const p = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
      return value === p || value.startsWith(`${p}/`);
    });
  });
}

export function isBaselineDirtyMap(value: unknown): value is BaselineDirtyMap {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0 || path.isAbsolute(key) || key.split('/').includes('..') || key.includes('\\')) {
      return false;
    }
    if (entry !== null && (typeof entry !== 'string' || !HASH_PATTERN.test(entry))) {
      return false;
    }
  }
  return true;
}

/** Hash a workspace file's current bytes without following symlinks out of the workspace. */
export function hashProtectedPath(workspace: string, relativePath: string): string | null {
  const fullPath = path.join(workspace, relativePath);
  try {
    const stats = lstatSync(fullPath);
    if (stats.isSymbolicLink()) return sha256Hex(`link:${readlinkSync(fullPath)}`);
    if (stats.isFile()) return sha256Hex(readFileSync(fullPath));
    return sha256Hex('non-regular');
  } catch {
    return null;
  }
}

function lookupSnapshotHash(map: BaselineDirtyMap, relativePath: string): string | null | undefined {
  if (Object.prototype.hasOwnProperty.call(map, relativePath)) return map[relativePath];
  if (process.platform === 'win32') {
    const wanted = relativePath.toLowerCase();
    for (const key of Object.keys(map)) {
      if (key.toLowerCase() === wanted) return map[key];
    }
  }
  return undefined;
}

/**
 * A protected path is a violation if:
 * - it was dirty at task start (in snapshot) and its content fingerprint differs from the snapshot
 *   (further edit, deletion, or even reverting back to base commit content wipes the user's edit); OR
 * - it was clean at task start and currently differs from the baseline commit or HEAD worktree status.
 */
export function classifyProtectedTouched(
  workspace: string,
  allTouched: string[],
  baselineDirty: BaselineDirtyMap,
): { violations: string[]; preserved: string[] } {
  const violations: string[] = [];
  const preserved: string[] = [];
  const allTouchedSet = new Set(allTouched);
  const candidates = [...new Set([...Object.keys(baselineDirty), ...allTouched])];
  for (const item of candidates) {
    const snapshotHash = lookupSnapshotHash(baselineDirty, item);
    if (snapshotHash !== undefined) {
      if (hashProtectedPath(workspace, item) === snapshotHash) {
        preserved.push(item);
      } else {
        violations.push(item);
      }
    } else if (allTouchedSet.has(item)) {
      violations.push(item);
    }
  }
  return { violations: violations.sort(), preserved: preserved.sort() };
}

function gitSyncEnv(): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C',
  };
  for (const key of ['PATH', 'SYSTEMROOT', 'HOME', 'USERPROFILE']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function runGitSync(workspace: string, args: string[], timeoutMs: number): string | null {
  const result = spawnSync('git', args, {
    cwd: workspace,
    env: gitSyncEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  return result.stdout;
}

/**
 * Capture task-start Git baseline for protected paths. Returns null when the workspace
 * is not inside a Git repository with a HEAD commit (caller falls back to legacy behavior).
 */
export function captureProtectedBaseline(
  workspace: string,
  prefixes: string[],
  timeoutMs = 10000,
): { base: string; baselineDirty: BaselineDirtyMap } | null {
  const head = runGitSync(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'], timeoutMs);
  const commit = head?.trim() ?? '';
  if (!/^[0-9a-f]{40,64}$/i.test(commit)) return null;

  const trackedOut = runGitSync(
    workspace,
    ['diff', '--name-only', '--no-renames', '-z', '--relative', commit, '--'],
    timeoutMs,
  );
  if (trackedOut === null) return null;
  const untrackedOut = runGitSync(
    workspace,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
    timeoutMs,
  );
  if (untrackedOut === null) return null;

  const candidates = [...new Set([...trackedOut.split('\0'), ...untrackedOut.split('\0')].filter(Boolean))];
  const dirtyUnderProtected = [...new Set(pathsUnder(candidates, prefixes))].sort();
  const baselineDirty: BaselineDirtyMap = {};
  for (const rel of dirtyUnderProtected) {
    baselineDirty[rel] = hashProtectedPath(workspace, rel);
  }
  return { base: commit, baselineDirty };
}
