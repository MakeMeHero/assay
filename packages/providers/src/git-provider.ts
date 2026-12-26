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
import { ProviderConfigError } from '@assay/runtime';
import {
  classifyProtectedTouched,
  isBaselineDirtyMap,
  normalizeProtectedPrefix,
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
      }
      if (check.params.baseline_dirty !== undefined && !isBaselineDirtyMap(check.params.baseline_dirty)) {
        throw new ProviderConfigError(
          'protected_paths params.baseline_dirty must map workspace-relative paths to sha256:<hex> or null',
        );
      }
    }
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const operation = check.params.operation as string;
    const workspace = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, '.', { mustExist: true });
    const argsByOperation: Record<string, string[]> = {
      head: ['rev-parse', 'HEAD'],
      branch: ['rev-parse', '--abbrev-ref', 'HEAD'],
      status: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    };

    const explicitBase = typeof check.params.base === 'string' ? check.params.base : null;
    let args: string[];
    if (argsByOperation[operation]) args = argsByOperation[operation];
    else if (operation === 'diff') args = ['diff', '--name-only', '--no-renames', '-z', check.params.base as string, '--'];
    else args = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];

    let baselineCommit: string | null = null;
    if (operation === 'protected_paths') {
      const baseRef = explicitBase ?? 'HEAD';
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
      if (
        headResult.spawnError ||
        headResult.timedOut ||
        headResult.aborted ||
        headResult.exitCode !== 0
      ) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: headResult.timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR',
          reason: `NO_GIT_BASELINE: protected_paths requires a Git baseline (${baseRef})`,
          collection_error: {
            code: headResult.timedOut ? 'TIMED_OUT' : 'NO_GIT_BASELINE',
            message: (headResult.stderr || 'no Git baseline commit is available').slice(0, 2000),
          },
          payload: { operation, baseline: baseRef, baseline_commit: null },
        });
      }
      baselineCommit = headResult.stdout.trim();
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
        args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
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
    }

    return await this.assertOperation(
      ctx,
      check,
      operation,
      result,
      workspace,
      repoPrefix,
      baselineCommit,
      untrackedPaths,
    );
  }

  private async assertOperation(
    ctx: ProviderContext,
    check: Check,
    operation: string,
    result: ProcessResult,
    workspace: string,
    repoPrefix: string,
    baselineCommit: string | null,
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

    if (operation === 'status') {
      const paths = stripRepoPrefix(parseStatusPorcelainZ(result.stdout).all, repoPrefix);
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
      const tracked = stripRepoPrefix(parseNameOnlyZ(result.stdout), repoPrefix);
      const untracked = stripRepoPrefix(untrackedPaths, repoPrefix);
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
    return await this.protectedPathsOutput(ctx, check, result, workspace, repoPrefix, baselineCommit, prefixes);
  }

  private async protectedPathsOutput(
    ctx: ProviderContext,
    check: Check,
    result: ProcessResult,
    workspace: string,
    repoPrefix: string,
    baselineCommit: string | null,
    prefixes: string[],
  ): Promise<CheckOutput> {
    const baselineLabel = typeof check.params.base === 'string' ? check.params.base : 'HEAD';
    const explicitBaseCommit = typeof check.params.base === 'string' ? baselineCommit : null;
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
        args: ['diff', '--name-only', '--no-renames', '-z', '--relative', explicitBaseCommit, '--'],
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
      const baseDiffPaths = parseNameOnlyZ(baseDiff.stdout);
      paths = [...new Set([...statusPaths, ...baseDiffPaths])].sort();
    }

    const allTouched = pathsUnder(paths, prefixes);
    const snapshot = check.params.baseline_dirty;
    let touched = allTouched;
    let preservedBaseline: string[] = [];
    if (isBaselineDirtyMap(snapshot)) {
      const classified = classifyProtectedTouched(workspace, allTouched, snapshot);
      touched = classified.violations;
      preservedBaseline = classified.preserved;
    }
    const untrackedViolations = untracked.filter((item) => touched.includes(item));

    if (touched.length === 0) {
      return this.output(ctx, check, {
        result: 'PASS',
        execution_status: 'COMPLETED',
        reason: 'no protected path changed',
        payload: {
          operation: 'protected_paths',
          baseline: baselineLabel,
          baseline_commit: baselineCommit,
          protected_paths: prefixes,
          changed_paths: allTouched.slice(0, 500),
          violations: [],
          untracked_violations: [],
          preserved_baseline_paths: preservedBaseline,
          diff: null,
          head_limitation: explicitBaseCommit
            ? isBaselineDirtyMap(snapshot)
              ? 'explicit base diff + untracked; baseline_dirty snapshot exempts only unchanged pre-existing dirty protected files'
              : 'explicit base compares commit diff plus untracked files; all differences from base are treated as violations without baseline_dirty'
            : 'default HEAD worktree status cannot see committed changes; set params.base to pin a task-start commit',
          workspace: path.basename(workspace),
        },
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
        explicitBaseCommit ?? 'HEAD',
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
        payload: {
          operation: 'protected_paths',
          baseline: baselineLabel,
          baseline_commit: baselineCommit,
          protected_paths: prefixes,
          changed_paths: allTouched.slice(0, 500),
          violations: touched,
          untracked_violations: untrackedViolations,
          preserved_baseline_paths: preservedBaseline,
        },
      });
    }

    const diffText = redactText(diffResult.stdout);
    const truncated = diffText.text.length > 65536;
    return this.output(ctx, check, {
      result: 'FAIL',
      execution_status: 'COMPLETED',
      reason: `protected paths changed: ${touched.join(', ')}`,
      payload: {
        operation: 'protected_paths',
        baseline: baselineLabel,
        baseline_commit: baselineCommit,
        protected_paths: prefixes,
        changed_paths: allTouched.slice(0, 500),
        violations: touched,
        untracked_violations: untrackedViolations,
        preserved_baseline_paths: preservedBaseline,
        diff: diffText.text.slice(0, 65536),
        diff_truncated: truncated,
        head_limitation: explicitBaseCommit
          ? isBaselineDirtyMap(snapshot)
            ? 'explicit base diff + untracked; baseline_dirty snapshot exempts only unchanged pre-existing dirty protected files'
            : 'explicit base compares commit diff plus untracked files'
          : 'default HEAD worktree status cannot see committed changes; set params.base to pin a task-start commit',
        workspace: path.basename(workspace),
      },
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
