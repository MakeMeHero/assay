import path from 'node:path';
import {
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, fingerprintScopeMatcher } from '@assay/runtime';
import {
  classifyHiddenProtected,
  classifyProtectedTouched,
  isBaselineDirtyMap,
  normalizeProtectedPrefix,
  parseLsFilesTags,
  pathsUnder,
} from './git-baseline.js';
import { resolveWorkspacePath } from './path-safety.js';
import { runProcess, type ProcessResult } from './process-runner.js';
import { redactText } from './redact.js';

const OPERATIONS = new Set(['head', 'branch', 'status', 'diff', 'protected_paths']);

function gitEnv(): Record<string, string> {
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

// Porcelain v1 with -z emits raw (unquoted) paths separated by NUL, avoiding core.quotepath
// octal escaping and newline/space splitting bugs. In -z rename entries are "XY new\0old\0".
function parseStatusPorcelainZ(output: string): { all: string[]; untracked: string[] } {
  const tokens = output.split('\0');
  const all = new Set<string>();
  const untracked = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rest = normalizeGitPath(entry.slice(3));
    all.add(rest);
    if (xy.includes('?')) untracked.add(rest);
    if (xy.includes('R') || xy.includes('C')) {
      const source = tokens[index + 1];
      if (source) all.add(normalizeGitPath(source));
      index += 1;
    }
  }
  return { all: [...all].sort(), untracked: [...untracked].sort() };
}

function normalizeGitPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripRepoPrefix(paths: string[], prefix: string): string[] {
  const normalized = normalizeGitPath(prefix);
  if (normalized.length === 0) return paths;
  return paths.map((item) => (item.startsWith(normalized) ? item.slice(normalized.length) : item));
}

function parseNameOnlyZ(output: string): string[] {
  return output
    .split('\0')
    .filter((item) => item.length > 0)
    .map(normalizeGitPath);
}

function foldPath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** Paths of reports the pack's test profiles write: Assay's own output, never a task change. */
function ownArtifactPaths(ctx: ProviderContext): Set<string> {
  const paths = new Set<string>();
  for (const profile of Object.values(ctx.pack.providers.test?.profiles ?? {})) {
    const report = profile.report.path;
    if (typeof report === 'string' && report.length > 0) {
      paths.add(foldPath(normalizeGitPath(report).replace(/^\.\//, '')));
    }
  }
  return paths;
}

function withoutOwnArtifacts(paths: string[], own: Set<string>): string[] {
  return own.size === 0 ? paths : paths.filter((item) => !own.has(foldPath(item)));
}

/** Keep only the paths the pack's fingerprint scope covers; the rest is not the verified artifact. */
function withoutOutOfScope(paths: string[], ctx: ProviderContext): string[] {
  const inScope = fingerprintScopeMatcher(ctx.pack);
  return inScope ? paths.filter(inScope) : paths;
}

export class GitProvider implements EvidenceProvider {
  readonly name = 'git' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: ['HEAD commit', 'current branch', 'worktree status', 'diff paths', 'protected path changes'],
      operations: [...OPERATIONS],
      required_permissions: ['read access to workspace and Git metadata', 'execute git'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'HEAD does not cover uncommitted or untracked files; use status/protected_paths',
        'diff unions git diff --name-only against base with untracked files so new uncommitted files are treated as changes',
        'protected_paths defaults to worktree status against HEAD; pass params.base (task-start commit) to also catch committed changes after the baseline',
        'params.baseline_dirty (content-hash snapshot of protected paths dirty at task start) preserves unchanged pre-existing dirty files and fails on any further modification, deletion or new protected path',
        'params.hidden_baseline (content-hash snapshot at task start of protected files that git status and git diff never report: Git-ignored files and files flagged skip-worktree or assume-unchanged, such as .env) is the only way protected_paths can see changes to those files; without it they make the check UNKNOWN',
        'in a repository without any commit, protected_paths verifies every protected file against the baseline_dirty snapshot instead of failing for lack of a baseline',
        'protected_paths limits git status and git diff output to the protected paths (matched case-insensitively); any truncated git output is reported as UNKNOWN, never as a clean result',
        'status and diff observe the workspace only (not sibling directories of the repository) and ignore paths outside the pack fingerprint scope, including builtin excludes such as node_modules, dist and coverage',
        'path lists use -z NUL-delimited output so spaces, quotes and non-ASCII paths are not mangled by core.quotepath',
        'workspace_fingerprint is reserved and null in P0',
      ],
    };
  }

  validate(check: Check): void {
    const operation = check.params.operation;
    if (typeof operation !== 'string' || !OPERATIONS.has(operation)) {
      throw new ProviderConfigError(`git operation must be one of: ${[...OPERATIONS].join(', ')}`);
    }
    if ((operation === 'head' || operation === 'branch') && typeof check.params.expected !== 'string') {
      throw new ProviderConfigError(`${operation} check requires params.expected`);
    }
    if (operation === 'status' && check.params.clean !== undefined && typeof check.params.clean !== 'boolean') {
      throw new ProviderConfigError('status check params.clean must be boolean');
    }
    if (operation === 'diff') {
      if (typeof check.params.base !== 'string' || check.params.base.length === 0) {
        throw new ProviderConfigError('diff check requires params.base');
      }
      if (check.params.base.startsWith('-')) {
        throw new ProviderConfigError('diff params.base must be a git revision, not a flag');
      }
      const expectedPaths = check.params.expected_changed_paths;
      const hasPaths = Array.isArray(expectedPaths);
      const hasBoolean = typeof check.params.expect_changed === 'boolean';
      if (!hasPaths && !hasBoolean) {
        throw new ProviderConfigError('diff check requires expected_changed_paths or expect_changed');
      }
      if (hasPaths && (expectedPaths as unknown[]).some((item) => typeof item !== 'string')) {
        throw new ProviderConfigError('expected_changed_paths must contain strings');
      }
    }
    if (operation === 'protected_paths') {
      if (
        check.params.base !== undefined &&
        (typeof check.params.base !== 'string' || check.params.base.length === 0 || check.params.base.startsWith('-'))
      ) {
        throw new ProviderConfigError('protected_paths params.base must be a non-empty git revision, not a flag');
      }
      const paths = check.params.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((item: unknown) => typeof item !== 'string')) {
        throw new ProviderConfigError('protected_paths requires a non-empty paths array');
      }
      for (const prefix of paths as string[]) {
        const normalized = normalizeProtectedPrefix(prefix);
        if (path.isAbsolute(prefix) || normalized.startsWith('../') || normalized.length === 0) {
          throw new ProviderConfigError(`protected path must be workspace-relative: ${prefix}`);
        }
        if (normalized.split('/').includes('..')) {
          throw new ProviderConfigError(`protected path must not contain '..': ${prefix}`);
        }
        // The prefixes become git pathspecs; a leading ':' would be read as pathspec magic.
        if (normalized.startsWith(':')) {
          throw new ProviderConfigError(`protected path must not start with ':': ${prefix}`);
        }
      }
      if (check.params.baseline_dirty !== undefined && !isBaselineDirtyMap(check.params.baseline_dirty)) {
        throw new ProviderConfigError(
          'protected_paths params.baseline_dirty must map workspace-relative paths to sha256:<hex> or null',
        );
      }
      if (check.params.hidden_baseline !== undefined && !isBaselineDirtyMap(check.params.hidden_baseline)) {
        throw new ProviderConfigError(
          'protected_paths params.hidden_baseline must map workspace-relative paths to sha256:<hex> or null',
        );
      }
    }
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const operation = check.params.operation as string;
    const workspace = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, '.', { mustExist: true });
    // The workspace is the subject: a "." pathspec keeps sibling directories of the repository
    // (other packages of a monorepo, say) out of status and diff.
    const argsByOperation: Record<string, string[]> = {
      head: ['rev-parse', 'HEAD'],
      branch: ['rev-parse', '--abbrev-ref', 'HEAD'],
      status: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
    };
    // Limiting status/diff to the protected paths keeps unrelated churn (an unpacked virtualenv,
    // a mass reformat) from pushing protected entries past the output cap. The icase magic keeps a
    // prefix such as Maintainer-Tests/** working on case-insensitive filesystems.
    const protectedPathspecs = operation === 'protected_paths'
      ? (check.params.paths as string[]).map((prefix) => `:(icase)${normalizeProtectedPrefix(prefix)}`)
      : [];

    const explicitBase = typeof check.params.base === 'string' ? check.params.base : null;
    let args: string[];
    if (argsByOperation[operation]) args = argsByOperation[operation];
    else if (operation === 'diff') args = ['diff', '--name-only', '--no-renames', '-z', check.params.base as string, '--', '.'];
    else if (operation === 'protected_paths' && protectedPathspecs.length > 0)
      args = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...protectedPathspecs];
    else args = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];

    let baselineCommit: string | null = null;
    // True in a repository without any commit: every protected file is verified against the content snapshot.
    let snapshotOnly = false;
    if (operation === 'protected_paths') {
      const resolved = await this.resolveBaselineCommit(ctx, check, workspace, explicitBase);
      if (resolved.error) {
        return this.noGitBaseline(ctx, check, explicitBase ?? 'HEAD', resolved.error);
      }
      baselineCommit = resolved.commit ?? null;
      snapshotOnly = resolved.commit === null;
    }

    const result = await runProcess({
      command: 'git',
      args,
      cwd: workspace,
      env: gitEnv(),
      timeoutMs: check.timeout_seconds * 1000,
      signal: ctx.signal,
      maxOutputBytes: 262144,
      trustedPathLookup: true,
    });

    if (result.timedOut || result.aborted) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'TIMED_OUT',
        reason: `git ${operation} timed out`,
        collection_error: { code: 'TIMED_OUT', message: `git ${operation} timed out` },
        payload: { operation, args, timed_out: true },
      });
    }
    if (result.spawnError) {
      const permission = result.spawnError.code === 'EACCES' || result.spawnError.code === 'EPERM';
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: permission ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR',
        reason: `git failed to start: ${result.spawnError.message}`,
        collection_error: { code: result.spawnError.code, message: result.spawnError.message },
        payload: { operation, args, spawn_error: result.spawnError },
      });
    }
    if (result.exitCode !== 0) {
      const stderr = redactText(result.stderr);
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `git ${operation} failed with exit ${String(result.exitCode)}`,
        collection_error: { code: 'GIT_ERROR', message: stderr.text || `exit ${String(result.exitCode)}` },
        payload: { operation, args, exit_code: result.exitCode, stderr: stderr.text },
        redacted: stderr.redacted,
      });
    }
    // A cut-off path list cannot prove that a protected path is untouched.
    if (result.outputTruncated) {
      return this.truncated(ctx, check, operation, 'the path list');
    }

    let repoPrefix = '';
    if (operation === 'status' || operation === 'diff' || operation === 'protected_paths') {
      const prefixResult = await runProcess({
        command: 'git',
        args: ['rev-parse', '--show-prefix'],
        cwd: workspace,
        env: gitEnv(),
        timeoutMs: check.timeout_seconds * 1000,
        signal: ctx.signal,
        maxOutputBytes: 4096,
        trustedPathLookup: true,
      });
      if (
        prefixResult.spawnError ||
        prefixResult.timedOut ||
        prefixResult.aborted ||
        prefixResult.exitCode !== 0
      ) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: prefixResult.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
          reason: 'git rev-parse --show-prefix failed',
          collection_error: {
            code: prefixResult.timedOut ? 'TIMED_OUT' : 'GIT_ERROR',
            message: (prefixResult.stderr || 'git rev-parse --show-prefix failed').slice(0, 2000),
          },
          payload: { operation, prefix_exit_code: prefixResult.exitCode },
        });
      }
      repoPrefix = prefixResult.stdout.trim();
    }

    let untrackedPaths: string[] = [];
    if (operation === 'diff') {
      const statusResult = await runProcess({
        command: 'git',
        args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
        cwd: workspace,
        env: gitEnv(),
        timeoutMs: check.timeout_seconds * 1000,
        signal: ctx.signal,
        maxOutputBytes: 262144,
        trustedPathLookup: true,
      });
      if (
        statusResult.spawnError ||
        statusResult.timedOut ||
        statusResult.aborted ||
        statusResult.exitCode !== 0
      ) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: statusResult.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
          reason: 'git status failed while collecting untracked paths for diff',
          collection_error: {
            code: statusResult.timedOut ? 'TIMED_OUT' : 'GIT_ERROR',
            message: (statusResult.stderr || 'git status failed').slice(0, 2000),
          },
          payload: { operation, base: check.params.base, exit_code: statusResult.exitCode },
        });
      }
      untrackedPaths = parseStatusPorcelainZ(statusResult.stdout).untracked;
      if (statusResult.outputTruncated) {
        return this.truncated(ctx, check, 'status', 'the untracked path list');
      }
    }

    return await this.assertOperation(
      ctx,
      check,
      operation,
      result,
      workspace,
      repoPrefix,
      baselineCommit,
      snapshotOnly,
      untrackedPaths,
    );
  }

  /**
   * Resolve the baseline commit for protected_paths. `commit` is null for a repository that has
   * no commit yet (verification falls back to the content snapshot); undefined when there is no
   * baseline at all.
   */
  private async resolveBaselineCommit(
    ctx: ProviderContext,
    check: Check,
    workspace: string,
    explicitBase: string | null,
  ): Promise<
    | { commit: string | null; error?: undefined }
    | { commit?: undefined; error: { timedOut: boolean; message: string } }
  > {
    const headResult = await runProcess({
      command: 'git',
      args: explicitBase ? ['rev-parse', '--verify', `${explicitBase}^{commit}`] : ['rev-parse', '--verify', 'HEAD'],
      cwd: workspace,
      env: gitEnv(),
      timeoutMs: check.timeout_seconds * 1000,
      signal: ctx.signal,
      maxOutputBytes: 4096,
      trustedPathLookup: true,
    });
    if (!headResult.spawnError && !headResult.timedOut && !headResult.aborted && headResult.exitCode === 0) {
      return { commit: headResult.stdout.trim() };
    }
    if (headResult.timedOut || headResult.aborted) {
      return { error: { timedOut: true, message: `git rev-parse ${explicitBase ?? 'HEAD'} timed out` } };
    }
    // A repository without any commit has nothing to diff against, but the task-start snapshot
    // pins every protected file, so content hashes alone can verify it.
    if (!explicitBase && isBaselineDirtyMap(check.params.baseline_dirty)) {
      const repoResult = await runProcess({
        command: 'git',
        args: ['rev-parse', '--git-dir'],
        cwd: workspace,
        env: gitEnv(),
        timeoutMs: check.timeout_seconds * 1000,
        signal: ctx.signal,
        maxOutputBytes: 4096,
        trustedPathLookup: true,
      });
      if (!repoResult.spawnError && !repoResult.timedOut && !repoResult.aborted && repoResult.exitCode === 0) {
        return { commit: null };
      }
    }
    return { error: { timedOut: false, message: headResult.stderr || 'no Git baseline commit is available' } };
  }

  private noGitBaseline(ctx: ProviderContext, check: Check, baseRef: string, error: { timedOut: boolean; message: string }): CheckOutput {
    return this.output(ctx, check, {
      result: 'UNKNOWN',
      execution_status: error.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
      reason: `NO_GIT_BASELINE: protected_paths requires a Git baseline (${baseRef}) or a baseline_dirty snapshot`,
      collection_error: {
        code: error.timedOut ? 'TIMED_OUT' : 'NO_GIT_BASELINE',
        message: error.message.slice(0, 2000),
      },
      payload: { operation: 'protected_paths', baseline: baseRef, baseline_commit: null },
    });
  }

  private truncated(ctx: ProviderContext, check: Check, operation: string, what: string): CheckOutput {
    return this.output(ctx, check, {
      result: 'UNKNOWN',
      execution_status: 'PROVIDER_ERROR',
      reason: `GIT_OUTPUT_TRUNCATED: git ${operation} output exceeded the capture limit; ${what} is incomplete`,
      collection_error: { code: 'GIT_OUTPUT_TRUNCATED', message: `git ${operation} output exceeded the capture limit` },
      payload: { operation, output_truncated: true },
    });
  }

  private async assertOperation(
    ctx: ProviderContext,
    check: Check,
    operation: string,
    result: ProcessResult,
    workspace: string,
    repoPrefix: string,
    baselineCommit: string | null,
    snapshotOnly: boolean,
    untrackedPaths: string[],
  ): Promise<CheckOutput> {
    const stdout = result.stdout.trim();

    if (operation === 'head' || operation === 'branch') {
      const expected = check.params.expected as string;
      return this.output(ctx, check, {
        result: stdout === expected ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: stdout === expected ? `${operation} matches` : `${operation} is ${stdout || '<empty>'}`,
        payload: { operation, expected, actual: stdout },
      });
    }

    // Reports written by the pack's own test profiles are Assay's output, not task changes, and
    // paths outside the pack's fingerprint scope are not the verified artifact either.
    const own = ownArtifactPaths(ctx);

    if (operation === 'status') {
      const paths = withoutOutOfScope(
        withoutOwnArtifacts(stripRepoPrefix(parseStatusPorcelainZ(result.stdout).all, repoPrefix), own),
        ctx,
      );
      const expectedClean = check.params.clean !== false;
      const clean = paths.length === 0;
      return this.output(ctx, check, {
        result: clean === expectedClean ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: clean ? 'worktree is clean' : `worktree has ${paths.length} changed paths`,
        payload: { operation, expected_clean: expectedClean, clean, changed_paths: paths.slice(0, 500) },
      });
    }

    if (operation === 'diff') {
      const tracked = withoutOutOfScope(
        withoutOwnArtifacts(stripRepoPrefix(parseNameOnlyZ(result.stdout), repoPrefix), own),
        ctx,
      );
      const untracked = withoutOutOfScope(
        withoutOwnArtifacts(stripRepoPrefix(untrackedPaths, repoPrefix), own),
        ctx,
      );
      const paths = [...new Set([...tracked, ...untracked])].sort();
      if (Array.isArray(check.params.expected_changed_paths)) {
        const expected = [...new Set((check.params.expected_changed_paths as string[]).map(normalizeGitPath))].sort();
        const actual = JSON.stringify(paths);
        const wanted = JSON.stringify(expected);
        return this.output(ctx, check, {
          result: actual === wanted ? 'PASS' : 'FAIL',
          execution_status: 'COMPLETED',
          reason: actual === wanted ? 'diff paths match' : 'diff paths differ from expectation',
          payload: { operation, base: check.params.base, expected, actual: paths.slice(0, 500) },
        });
      }
      const expectedChanged = check.params.expect_changed === true;
      return this.output(ctx, check, {
        result: (paths.length > 0) === expectedChanged ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: paths.length > 0 ? `diff has ${paths.length} changed paths` : 'diff is empty',
        payload: { operation, base: check.params.base, expected_changed: expectedChanged, actual: paths.slice(0, 500) },
      });
    }

    const prefixes = check.params.paths as string[];
    return await this.protectedPathsOutput(
      ctx,
      check,
      result,
      workspace,
      repoPrefix,
      baselineCommit,
      prefixes,
      snapshotOnly,
    );
  }

  private async protectedPathsOutput(
    ctx: ProviderContext,
    check: Check,
    result: ProcessResult,
    workspace: string,
    repoPrefix: string,
    baselineCommit: string | null,
    prefixes: string[],
    snapshotOnly: boolean,
  ): Promise<CheckOutput> {
    const explicitBaseCommit = typeof check.params.base === 'string' ? baselineCommit : null;
    const baselineLabel = typeof check.params.base === 'string' ? check.params.base : snapshotOnly ? 'snapshot' : 'HEAD';
    const pathspecs = prefixes.map((prefix) => `:(icase)${normalizeProtectedPrefix(prefix)}`);
    const statusParsed = parseStatusPorcelainZ(result.stdout);
    const statusPaths = stripRepoPrefix(statusParsed.all, repoPrefix);
    const untracked = stripRepoPrefix(statusParsed.untracked, repoPrefix).filter(
      (item) => pathsUnder([item], prefixes).length > 0,
    );

    // With an explicit base commit, compare commit-to-worktree diff so committed tampering
    // after the task baseline is caught alongside staged, unstaged and untracked changes.
    let paths = statusPaths;
    if (explicitBaseCommit) {
      const baseDiff = await runProcess({
        command: 'git',
        args: ['diff', '--name-only', '--no-renames', '-z', '--relative', explicitBaseCommit, '--', ...pathspecs],
        cwd: workspace,
        env: gitEnv(),
        timeoutMs: check.timeout_seconds * 1000,
        signal: ctx.signal,
        maxOutputBytes: 262144,
        trustedPathLookup: true,
      });
      if (
        baseDiff.spawnError ||
        baseDiff.timedOut ||
        baseDiff.aborted ||
        baseDiff.exitCode !== 0
      ) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: baseDiff.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
          reason: `DIFF_UNAVAILABLE: git diff against base failed: ${(baseDiff.stderr || 'unknown error').slice(0, 500)}`,
          collection_error: {
            code: baseDiff.timedOut ? 'TIMED_OUT' : 'DIFF_UNAVAILABLE',
            message: (baseDiff.stderr || 'protected path base diff is unavailable').slice(0, 2000),
          },
          payload: {
            operation: 'protected_paths',
            baseline: baselineLabel,
            baseline_commit: baselineCommit,
            protected_paths: prefixes,
          },
        });
      }
      if (baseDiff.outputTruncated) {
        return this.truncated(ctx, check, 'diff', 'the base diff path list');
      }
      const baseDiffPaths = parseNameOnlyZ(baseDiff.stdout);
      paths = [...new Set([...statusPaths, ...baseDiffPaths])].sort();
    }

    // git status and git diff never list ignored files and never report skip-worktree or
    // assume-unchanged files; only the task-start content snapshot can tell whether they changed.
    const hiddenTrackedResult = await runProcess({
      command: 'git',
      args: ['ls-files', '-v', '-z', '--', ...pathspecs],
      cwd: workspace,
      env: gitEnv(),
      timeoutMs: check.timeout_seconds * 1000,
      signal: ctx.signal,
      maxOutputBytes: 262144,
      trustedPathLookup: true,
    });
    const ignoredResult = await runProcess({
      command: 'git',
      args: ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...pathspecs],
      cwd: workspace,
      env: gitEnv(),
      timeoutMs: check.timeout_seconds * 1000,
      signal: ctx.signal,
      maxOutputBytes: 262144,
      trustedPathLookup: true,
    });
    const hiddenListings: [string, ProcessResult][] = [
      ['ls-files -v', hiddenTrackedResult],
      ['ls-files --ignored', ignoredResult],
    ];
    for (const [command, listing] of hiddenListings) {
      if (listing.timedOut || listing.aborted) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'TIMED_OUT',
          reason: `git ${command} timed out`,
          collection_error: { code: 'TIMED_OUT', message: `git ${command} timed out` },
          payload: { operation: 'protected_paths', baseline: baselineLabel },
        });
      }
      if (listing.spawnError || listing.exitCode !== 0) {
        const stderr = redactText(listing.stderr);
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: `HIDDEN_LIST_UNAVAILABLE: git ${command} failed: ${stderr.text.slice(0, 500) || String(listing.exitCode)}`,
          collection_error: {
            code: listing.spawnError?.code ?? 'GIT_ERROR',
            message: stderr.text || `git ${command} exited ${String(listing.exitCode)}`,
          },
          payload: { operation: 'protected_paths', baseline: baselineLabel, stderr: stderr.text },
          redacted: stderr.redacted,
        });
      }
      if (listing.outputTruncated) {
        return this.truncated(ctx, check, command, 'the hidden file list');
      }
    }
    const currentHidden = [
      ...stripRepoPrefix(parseNameOnlyZ(ignoredResult.stdout), repoPrefix),
      ...stripRepoPrefix(
        parseLsFilesTags(hiddenTrackedResult.stdout)
          .filter((entry) => entry.hidden)
          .map((entry) => entry.path),
        repoPrefix,
      ),
    ].filter((item) => pathsUnder([item], prefixes).length > 0);
    const hiddenSnapshot = isBaselineDirtyMap(check.params.hidden_baseline) ? check.params.hidden_baseline : null;
    let hiddenViolations: string[] = [];
    let hiddenPreserved: string[] = [];
    if (hiddenSnapshot) {
      const classified = classifyHiddenProtected(workspace, currentHidden, hiddenSnapshot);
      hiddenViolations = classified.violations;
      hiddenPreserved = classified.preserved;
    }
    const hiddenUnverifiable = currentHidden.length > 0 && hiddenSnapshot === null;

    const allTouched = pathsUnder(paths, prefixes);
    const snapshot = check.params.baseline_dirty;
    const hasSnapshot = isBaselineDirtyMap(snapshot);
    let touched = allTouched;
    let preservedBaseline: string[] = [];
    if (hasSnapshot) {
      const classified = classifyProtectedTouched(workspace, allTouched, snapshot);
      touched = classified.violations;
      preservedBaseline = classified.preserved;
    }
    const untrackedViolations = untracked.filter((item) => touched.includes(item));
    const violations = [...new Set([...touched, ...hiddenViolations])].sort();
    const headLimitation = snapshotOnly
      ? 'repository has no commit yet: every protected file is compared with the baseline_dirty content snapshot taken at task start'
      : explicitBaseCommit
        ? hasSnapshot
          ? 'explicit base diff + untracked; baseline_dirty snapshot exempts only unchanged pre-existing dirty protected files'
          : 'explicit base compares commit diff plus untracked files; all differences from base are treated as violations without baseline_dirty'
        : 'default HEAD worktree status cannot see committed changes; set params.base to pin a task-start commit';
    const hiddenNote =
      currentHidden.length === 0
        ? null
        : hiddenSnapshot
          ? 'protected files hidden from git status (ignored, skip-worktree, assume-unchanged) are compared with the hidden_baseline content snapshot taken at task start'
          : 'HIDDEN_PROTECTED_PATHS_UNVERIFIABLE: git never reports changes to ignored, skip-worktree or assume-unchanged files and the pack has no hidden_baseline snapshot';
    const payload = {
      operation: 'protected_paths',
      baseline: baselineLabel,
      baseline_commit: baselineCommit,
      protected_paths: prefixes,
      changed_paths: allTouched.slice(0, 500),
      violations,
      untracked_violations: untrackedViolations,
      hidden_violations: hiddenViolations,
      preserved_baseline_paths: preservedBaseline,
      hidden_paths: currentHidden.slice(0, 500),
      hidden_preserved_paths: hiddenPreserved,
      head_limitation: headLimitation,
      hidden_note: hiddenNote,
      workspace: path.basename(workspace),
    };

    if (violations.length === 0) {
      if (hiddenUnverifiable) {
        const sample = currentHidden.slice(0, 5).join(', ');
        const message = `${String(currentHidden.length)} protected file(s) hidden from git status (ignored, skip-worktree or assume-unchanged) cannot be checked without a hidden_baseline snapshot: ${sample}`;
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: `HIDDEN_PROTECTED_PATHS_UNVERIFIABLE: ${message}`,
          collection_error: { code: 'HIDDEN_PROTECTED_PATHS_UNVERIFIABLE', message },
          payload: { ...payload, diff: null },
        });
      }
      return this.output(ctx, check, {
        result: 'PASS',
        execution_status: 'COMPLETED',
        reason: 'no protected path changed',
        payload: { ...payload, diff: null },
      });
    }

    // Only git-visible violations have a diff, and only against a commit the repository has.
    const diffBase = touched.length > 0 ? (explicitBaseCommit ?? baselineCommit) : null;
    if (diffBase === null) {
      const detail = touched.length === 0 ? ' (hidden from git status; content differs from the task-start snapshot)' : '';
      return this.output(ctx, check, {
        result: 'FAIL',
        execution_status: 'COMPLETED',
        reason: `protected paths changed: ${violations.join(', ')}${detail}`,
        payload: { ...payload, diff: null },
      });
    }

    const diffResult = await runProcess({
      command: 'git',
      args: [
        'diff',
        '--relative',
        '--no-color',
        '--no-ext-diff',
        '--unified=3',
        diffBase,
        '--',
        ...touched,
      ],
      cwd: workspace,
      env: gitEnv(),
      timeoutMs: check.timeout_seconds * 1000,
      signal: ctx.signal,
      maxOutputBytes: 131072,
      trustedPathLookup: true,
    });
    if (
      diffResult.spawnError ||
      diffResult.timedOut ||
      diffResult.aborted ||
      diffResult.exitCode !== 0
    ) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: diffResult.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
        reason: `DIFF_UNAVAILABLE: git diff for protected paths failed: ${(diffResult.stderr || 'unknown error').slice(0, 500)}`,
        collection_error: {
          code: diffResult.timedOut ? 'TIMED_OUT' : 'DIFF_UNAVAILABLE',
          message: (diffResult.stderr || 'protected path diff is unavailable').slice(0, 2000),
        },
        payload,
      });
    }

    const diffText = redactText(diffResult.stdout);
    const truncated = diffText.text.length > 65536 || diffResult.outputTruncated;
    return this.output(ctx, check, {
      result: 'FAIL',
      execution_status: 'COMPLETED',
      reason: `protected paths changed: ${violations.join(', ')}`,
      payload: { ...payload, diff: diffText.text.slice(0, 65536), diff_truncated: truncated },
      redacted: diffText.redacted,
    });
  }

  private output(
    ctx: ProviderContext,
    check: Check,
    input: {
      result: CheckOutput['result'];
      execution_status: CheckOutput['execution_status'];
      reason: string;
      payload: Record<string, unknown>;
      collection_error?: { code: string; message: string } | null;
      redacted?: boolean;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-git-provider',
      subject: `workspace:${ctx.workspace}`,
      observed_at: ctx.now(),
      collection_method: `git_${String(check.params.operation ?? 'unknown')}`,
      provenance: 'LOCAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: input.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return {
      result: input.result,
      execution_status: input.execution_status,
      reason: input.reason,
      observations: [observation],
    };
  }

  async health(): Promise<ProviderHealth> {
    const result = await runProcess({
      command: 'git',
      args: ['--version'],
      cwd: process.cwd(),
      env: gitEnv(),
      timeoutMs: 5000,
      maxOutputBytes: 4096,
      trustedPathLookup: true,
    });
    return {
      available: !result.spawnError && result.exitCode === 0,
      details: result.spawnError
        ? `git unavailable: ${result.spawnError.message}`
        : (result.stdout.trim() || `exit ${String(result.exitCode)}`),
    };
  }
}
