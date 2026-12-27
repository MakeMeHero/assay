import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { VerificationPack, WorkspaceFingerprint } from '@assay/core';

export const FINGERPRINT_VERSION = 'whf-1' as const;

// Directories that never describe the verified artifact and can be regenerated.
// Anything else that may affect results must be included or recorded as a coverage gap.
export const BUILTIN_FINGERPRINT_EXCLUDES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/.next/**',
  '**/coverage/**',
  '**/.git/**',
  '**/.assay/**',
  '**/tmp/**',
  '**/.tmp/**',
  // Language toolchains rewrite these on every run (bytecode, test caches, virtualenvs,
  // incremental build state). A test run that creates them is not a workspace change.
  '**/__pycache__/**',
  '**/.pytest_cache/**',
  '**/.mypy_cache/**',
  '**/.ruff_cache/**',
  '**/.tox/**',
  '**/.nox/**',
  '**/.hypothesis/**',
  '**/.venv/**',
  '**/venv/**',
  '**/.eggs/**',
  '**/*.egg-info/**',
  '**/*.tsbuildinfo',
  '**/*.pyc',
  '**/*.pyo',
  // Build output trees at the workspace root only: a nested "src/out/" may be source.
  'build/**',
  'out/**',
  'target/**',
  '.gradle/**',
  '.turbo/**',
  '.parcel-cache/**',
  '.nyc_output/**',
  '.yarn/cache/**',
  '.yarn/unplugged/**',
  '**/.eslintcache',
  '**/.stylelintcache',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/*.tmp',
];

const BUILTIN_IGNORED_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.next',
  'coverage',
  '.git',
  '.assay',
  'tmp',
  '.tmp',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.hypothesis',
  '.venv',
  'venv',
  '.eggs',
  '.nyc_output',
  '.parcel-cache',
  '.turbo',
]);
// Build output directories are ignored only when they sit directly under the workspace root.
const BUILTIN_ROOT_IGNORED_DIR_NAMES = new Set(['build', 'out', 'target', '.gradle']);
const BUILTIN_IGNORED_FILE_SUFFIXES = ['.tsbuildinfo', '.pyc', '.pyo'];
const BUILTIN_IGNORED_FILE_NAMES = (name: string): boolean => name.endsWith('.egg-info');

export class FingerprintError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FingerprintError';
    this.code = code;
  }
}

export interface FingerprintOptions {
  workspace: string;
  allowedRoots: string[];
  include: string[];
  exclude?: string[];
  environmentDigest: string;
  signal?: AbortSignal;
}

interface Entry {
  relative: string;
  type: 'file' | 'symlink';
  digest: string;
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function normalizePattern(value: string): string {
  const trimmed = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return trimmed.normalize('NFC');
}

function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(normalizeForCompare(root), normalizeForCompare(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function realpathOrResolve(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch {
    return path.resolve(value);
  }
}

function packEnvironmentInput(pack: VerificationPack): unknown {
  const test = pack.providers.test;
  const profiles = Object.keys(test?.profiles ?? {})
    .sort(utf8Compare)
    .map((name) => {
      const profile = (test?.profiles ?? {})[name];
      if (!profile) return null;
      return {
        name,
        command: profile.command,
        args: profile.args,
        env: Object.entries(profile.env)
          .sort(([left], [right]) => utf8Compare(left, right))
          .map(([key, value]) => [key, value]),
        timeout_seconds: profile.timeout_seconds,
        allow_network: profile.allow_network,
        min_tests: profile.min_tests ?? null,
        report: profile.report,
      };
    })
    .filter((item) => item !== null);
  return {
    test_profiles: profiles,
  };
}

export function computePackEnvironmentDigest(pack: VerificationPack): string {
  return `sha256:${sha256Text(JSON.stringify(packEnvironmentInput(pack)))}`;
}

export function packFingerprintScope(pack: VerificationPack): { include: string[]; exclude: string[] } | null {
  if (!pack.fingerprint) return null;
  const reportPaths = Object.values(pack.providers.test?.profiles ?? {})
    .map((profile) => profile.report?.path)
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  return {
    include: [...pack.fingerprint.include],
    exclude: [...pack.fingerprint.exclude, ...reportPaths],
  };
}

/**
 * Predicate telling whether a workspace-relative path belongs to the pack's fingerprint scope
 * (include patterns minus pack and builtin excludes). Null when the pack has no fingerprint.
 * Providers that observe the worktree (git status, git diff) use it so that files outside the
 * verified artifact — test artifacts, sibling packages, build output — are not task changes.
 */
export function fingerprintScopeMatcher(pack: VerificationPack): ((relativePath: string) => boolean) | null {
  const scope = packFingerprintScope(pack);
  if (!scope) return null;
  const includeMatchers = scope.include.map((pattern) => globToRegExp(normalizePattern(pattern)));
  const excludeMatchers = [...BUILTIN_FINGERPRINT_EXCLUDES, ...scope.exclude]
    .map((pattern) => globToRegExp(normalizePattern(pattern)));
  return (relativePath) =>
    includeMatchers.some((matcher) => matcher.test(relativePath)) &&
    !excludeMatchers.some((matcher) => matcher.test(relativePath) || matcher.test(`${relativePath}/x`));
}

export async function computeWorkspaceFingerprint(options: FingerprintOptions): Promise<WorkspaceFingerprint> {
  const workspace = await realpathOrResolve(options.workspace);
  const roots = await Promise.all(options.allowedRoots.map(realpathOrResolve));
  if (!roots.some((root) => isInside(root, workspace))) {
    throw new FingerprintError('WORKSPACE_OUTSIDE_ALLOWED_ROOTS', `Workspace ${options.workspace} is outside allowed_roots`);
  }

  const include = [...new Set(options.include.map(normalizePattern))].filter(Boolean).sort(utf8Compare);
  if (include.length === 0) {
    throw new FingerprintError('EMPTY_INCLUDE', 'fingerprint.include must contain at least one pattern');
  }
  const exclude = [
    ...new Set([...BUILTIN_FINGERPRINT_EXCLUDES, ...(options.exclude ?? [])].map(normalizePattern)),
  ]
    .filter(Boolean)
    .sort(utf8Compare);

  const includeMatchers = include.map(globToRegExp);
  const excludeMatchers = exclude.map(globToRegExp);
  const shouldInclude = (relative: string): boolean =>
    includeMatchers.some((matcher) => matcher.test(relative));
  const isExcluded = (relative: string): boolean =>
    excludeMatchers.some((matcher) => matcher.test(relative) || matcher.test(`${relative}/x`));

  const entries: Entry[] = [];
  const coverageGaps = new Set<string>();
  const seen = new Map<string, string>();

  const addEntry = (relative: string, entry: Entry): void => {
    const key = relative.toLowerCase();
    const existing = seen.get(key);
    if (existing && existing !== relative) {
      throw new FingerprintError(
        'CASE_COLLISION',
        `Paths differ only by case and cannot be fingerprinted safely: ${existing} vs ${relative}`,
      );
    }
    seen.set(key, relative);
    entries.push(entry);
  };

  const hashFile = async (absolute: string, relative: string, before: Awaited<ReturnType<typeof lstat>>): Promise<string> => {
    const hash = createHash('sha256');
    const stream = createReadStream(absolute);
    try {
      for await (const chunk of stream) {
        if (options.signal?.aborted) {
          throw new FingerprintError('ABORTED', 'fingerprint computation was cancelled');
        }
        hash.update(chunk as Buffer);
      }
    } finally {
      stream.destroy();
    }
    const after = await lstat(absolute).catch(() => null);
    if (!after || !after.isFile()) {
      throw new FingerprintError('FILE_CHANGED_DURING_READ', `file disappeared or changed type while hashing: ${relative}`);
    }
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new FingerprintError('FILE_CHANGED_DURING_READ', `file changed while hashing: ${relative}`);
    }
    return `sha256:${hash.digest('hex')}`;
  };

  const isIgnoredDir = (name: string, relativeDir: string): boolean =>
    BUILTIN_IGNORED_DIR_NAMES.has(name) ||
    BUILTIN_IGNORED_FILE_NAMES(name) ||
    (relativeDir === '' && BUILTIN_ROOT_IGNORED_DIR_NAMES.has(name));

  const walk = async (directory: string, relativeDir: string): Promise<void> => {
    if (options.signal?.aborted) {
      throw new FingerprintError('ABORTED', 'fingerprint computation was cancelled');
    }
    const dirents = await readdir(directory, { withFileTypes: true });
    for (const dirent of dirents) {
      if (options.signal?.aborted) {
        throw new FingerprintError('ABORTED', 'fingerprint computation was cancelled');
      }
      const relative = (relativeDir ? `${relativeDir}/${dirent.name}` : dirent.name).normalize('NFC');
      const absolute = path.join(directory, dirent.name);
      if (dirent.isSymbolicLink()) {
        // Directory symlinks/junctions have dirent.isDirectory() === false and their link node itself
        // does not match child globs like "dir/**". Record them and their coverage gap whenever they
        // sit on the path of an include pattern so the scope blind spot is never silent.
        const linkInScope =
          shouldInclude(relative) || include.some((pattern) => pattern.startsWith(`${relative}/`));
        if (!linkInScope || isExcluded(relative)) continue;
        const target = await readlink(absolute);
        coverageGaps.add(`SYMLINK_NOT_FOLLOWED:${relative}`);
        addEntry(relative, {
          relative,
          type: 'symlink',
          digest: `sha256:${sha256Text(target)}`,
        });
        continue;
      }
      if (dirent.isDirectory()) {
        if (isIgnoredDir(dirent.name, relativeDir) || isExcluded(relative)) continue;
        await walk(absolute, relative);
        continue;
      }
      if (!shouldInclude(relative) || isExcluded(relative)) continue;
      if (dirent.isFile()) {
        const before = await lstat(absolute);
        if (!before.isFile()) {
          coverageGaps.add(`NON_REGULAR_FILE_SKIPPED:${relative}`);
          continue;
        }
        addEntry(relative, {
          relative,
          type: 'file',
          digest: await hashFile(absolute, relative, before),
        });
        continue;
      }
      coverageGaps.add(`NON_REGULAR_FILE_SKIPPED:${relative}`);
    }
  };

  await walk(workspace, '');

  entries.sort((left, right) => utf8Compare(left.relative, right.relative));
  if (entries.length === 0) coverageGaps.add('NO_FILES_MATCHED');

  const scopeDescription = {
    algorithm: FINGERPRINT_VERSION,
    include,
    exclude,
    include_executable: false,
    environment_digest: options.environmentDigest,
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
  };
  const scopeDigest = `sha256:${sha256Text(JSON.stringify(scopeDescription))}`;

  const aggregate = createHash('sha256');
  // Runtime platform/version stays in scope_digest, not in the fingerprint:
  // the same fixture must produce the same content fingerprint on every OS.
  aggregate.update(`${FINGERPRINT_VERSION}\0${options.environmentDigest}\n`);
  for (const entry of entries) {
    aggregate.update(`${entry.relative}\0${entry.type}\0${entry.digest}\n`);
  }

  return {
    fingerprint: `${FINGERPRINT_VERSION}:${aggregate.digest('hex')}`,
    version: FINGERPRINT_VERSION,
    scope_digest: scopeDigest,
    file_count: entries.length,
    coverage_gaps: [...coverageGaps].sort(utf8Compare),
  };
}