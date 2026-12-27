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

/**
 * Compare files whose changes git status and git diff hide (ignored, skip-worktree,
 * assume-unchanged) against their task-start snapshot. A file outside the snapshot is new or was
 * hidden after task start; a different fingerprint is a modification; a vanished entry a deletion.
 */
export function classifyHiddenProtected(
  workspace: string,
  currentHidden: string[],
  hiddenBaseline: BaselineDirtyMap,
): { violations: string[]; preserved: string[] } {
  const violations: string[] = [];
  const preserved: string[] = [];
  const current = new Set(currentHidden);
  const candidates = [...new Set([...Object.keys(hiddenBaseline), ...currentHidden])];
  for (const item of candidates) {
    const snapshotHash = lookupSnapshotHash(hiddenBaseline, item);
    if (snapshotHash === undefined || !current.has(item) || hashProtectedPath(workspace, item) !== snapshotHash) {
      violations.push(item);
    } else {
      preserved.push(item);
    }
  }
  return { violations: violations.sort(), preserved: preserved.sort() };
}

/**
 * Parse `git ls-files -v -z`: one "TAG path" entry per NUL. Tag S marks skip-worktree and a
 * lowercase tag marks assume-unchanged; git status and git diff never report changes to either.
 */
export function parseLsFilesTags(output: string): { path: string; hidden: boolean }[] {
  const entries: { path: string; hidden: boolean }[] = [];
  for (const entry of output.split('\0')) {
    if (entry.length < 4 || entry[1] !== ' ') continue;
    entries.push({ path: entry.slice(2), hidden: entry[0] === 'S' || /^[a-z]$/.test(entry[0] as string) });
  }
  return entries;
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

/** Task-start Git baseline for protected paths. */
export interface ProtectedBaseline {
  /** Task-start commit; null when the repository exists but has no commit yet. */
  base: string | null;
  /** Content snapshot of protected files that were already dirty (or, without a commit, every protected file). */
  baselineDirty: BaselineDirtyMap;
  /**
   * Content snapshot of protected files whose changes git status and git diff never report:
   * Git-ignored files and files flagged skip-worktree or assume-unchanged. Null when the
   * snapshot could not be completed.
   */
  hiddenBaseline: BaselineDirtyMap | null;
}

// Snapshotting a huge hidden tree (a protected prefix that covers a virtualenv, say) would
// stall onboarding; an incomplete snapshot must never look complete.
const MAX_HIDDEN_SNAPSHOT_FILES = 5000;

/**
 * Capture task-start Git baseline for protected paths. Returns null when the workspace
 * is not inside a Git repository (caller falls back to legacy behavior).
 */
export function captureProtectedBaseline(
  workspace: string,
  prefixes: string[],
  timeoutMs = 10000,
): ProtectedBaseline | null {
  if (runGitSync(workspace, ['rev-parse', '--git-dir'], timeoutMs) === null) return null;
  const head = runGitSync(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'], timeoutMs);
  const commit = head?.trim() ?? '';
  const hasCommit = /^[0-9a-f]{40,64}$/i.test(commit);
  // Without a commit there is nothing to diff against and nothing is "clean": every protected file
  // joins the snapshot, so a later first commit cannot hide a change from the baseline.
  const trackedOut = hasCommit
    ? runGitSync(workspace, ['diff', '--name-only', '--no-renames', '-z', '--relative', commit, '--'], timeoutMs)
    : runGitSync(workspace, ['ls-files', '--cached', '-z'], timeoutMs);
  const untrackedOut = runGitSync(
    workspace,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
    timeoutMs,
  );
  if (trackedOut === null || untrackedOut === null) return null;

  const candidates = [...new Set([...trackedOut.split('\0'), ...untrackedOut.split('\0')].filter(Boolean))];
  const dirtyUnderProtected = [...new Set(pathsUnder(candidates, prefixes))].sort();
  const baselineDirty: BaselineDirtyMap = {};
  for (const rel of dirtyUnderProtected) {
    baselineDirty[rel] = hashProtectedPath(workspace, rel);
  }

  // Case-insensitive pathspecs keep a prefix like Maintainer-Tests/** working on Windows, where
  // the filesystem itself does not distinguish case.
  const pathspecs = prefixes.map((prefix) => `:(icase)${normalizeProtectedPrefix(prefix)}`);
  const ignoredOut = runGitSync(
    workspace,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...pathspecs],
    timeoutMs,
  );
  const tagsOut = runGitSync(workspace, ['ls-files', '-v', '-z', '--', ...pathspecs], timeoutMs);
  let hiddenBaseline: BaselineDirtyMap | null = {};
  if (ignoredOut === null || tagsOut === null) {
    hiddenBaseline = null;
  } else {
    const hidden = [
      ...ignoredOut.split('\0').filter(Boolean),
      ...parseLsFilesTags(tagsOut)
        .filter((entry) => entry.hidden)
        .map((entry) => entry.path),
    ];
    const hiddenUnderProtected = [...new Set(pathsUnder(hidden, prefixes))].sort();
    if (hiddenUnderProtected.length > MAX_HIDDEN_SNAPSHOT_FILES) {
      hiddenBaseline = null;
    } else {
      for (const rel of hiddenUnderProtected) {
        hiddenBaseline[rel] = hashProtectedPath(workspace, rel);
      }
    }
  }
  return { base: hasCommit ? commit : null, baselineDirty, hiddenBaseline };
}
