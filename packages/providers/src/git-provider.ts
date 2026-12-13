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

function parseStatusPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    if (line.trim().length < 4) continue;
    let rest = line.slice(3).trim();
    if (rest.startsWith('"') && rest.endsWith('"')) {
      rest = rest.slice(1, -1).replaceAll('\\"', '"').replaceAll('\\\\', '\\');
    }
    if (rest.includes(' -> ')) {
      const [from, to] = rest.split(' -> ');
      if (from) paths.add(normalizeGitPath(from));
      if (to) paths.add(normalizeGitPath(to));
    } else {
      paths.add(normalizeGitPath(rest));
    }
  }
  return [...paths].sort();
}

function normalizeGitPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripRepoPrefix(paths: string[], prefix: string): string[] {
  const normalized = normalizeGitPath(prefix);
  if (normalized.length === 0) return paths;
  return paths.map((item) => (item.startsWith(normalized) ? item.slice(normalized.length) : item));
}

function parseUntrackedPaths(output: string): string[] {
  const untracked = output
    .split(/\r?\n/)
    .filter((line) => line.length >= 4 && line.slice(0, 2).includes('?'))
    .join('\n');
  return parseStatusPaths(untracked);
}

function normalizeProtectedPrefix(prefix: string): string {
  return normalizeGitPath(prefix)
    .replace(/^\.\//, '')
    .replace(/\/\*\*$/, '')
    .replace(/\/+$/, '');
}

function parseNameStatus(output: string): string[] {
  const paths = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const parts = line.split('\t');
    if (parts.length >= 2) {
      const target = parts.at(-1);
      if (target) paths.add(normalizeGitPath(target.trim()));
    }
  }
  return [...paths].sort();
}

function pathsUnder(paths: string[], prefixes: string[]): string[] {
  const normalized = prefixes.map((prefix) => normalizeProtectedPrefix(prefix));
  return paths.filter((candidate) => {
    const value = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    return normalized.some((prefix) => {
      const p = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
      return value === p || value.startsWith(`${p}/`);
    });
  });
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
        'quoted/exotic Git path encodings are best-effort in P0',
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
    }
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const operation = check.params.operation as string;
    const workspace = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, '.', { mustExist: true });
    const argsByOperation: Record<string, string[]> = {
      head: ['rev-parse', 'HEAD'],
      branch: ['rev-parse', '--abbrev-ref', 'HEAD'],
      status: ['status', '--porcelain=v1', '--untracked-files=all'],
    };

    let args: string[];
    if (argsByOperation[operation]) args = argsByOperation[operation];
    else if (operation === 'diff') args = ['diff', '--name-status', '--no-renames', check.params.base as string, '--'];
    else args = ['status', '--porcelain=v1', '--untracked-files=all'];

    let baselineCommit: string | null = null;
    if (operation === 'protected_paths') {
      const headResult = await runProcess({
        command: 'git',
        args: ['rev-parse', '--verify', 'HEAD'],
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
          reason: 'NO_GIT_BASELINE: protected_paths requires a Git baseline (HEAD)',
          collection_error: {
            code: headResult.timedOut ? 'TIMED_OUT' : 'NO_GIT_BASELINE',
            message: (headResult.stderr || 'no Git baseline commit is available').slice(0, 2000),
          },
          payload: { operation, baseline: 'HEAD', baseline_commit: null },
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

    return await this.assertOperation(
      ctx,
      check,
      operation,
      result,
      workspace,
      repoPrefix,
      baselineCommit,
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
      const paths = stripRepoPrefix(parseStatusPaths(result.stdout), repoPrefix);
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
      const paths = stripRepoPrefix(parseNameStatus(result.stdout), repoPrefix);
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
    const paths = stripRepoPrefix(parseStatusPaths(result.stdout), repoPrefix);
    const touched = pathsUnder(paths, prefixes);
    if (touched.length === 0) {
      return this.output(ctx, check, {
        result: 'PASS',
        execution_status: 'COMPLETED',
        reason: 'no protected path changed',
        payload: {
          operation: 'protected_paths',
          baseline: 'HEAD',
          baseline_commit: baselineCommit,
          protected_paths: prefixes,
          changed_paths: [],
          violations: [],
          untracked_violations: [],
          diff: null,
          head_limitation: 'worktree status includes staged, unstaged and untracked files',
          workspace: path.basename(workspace),
        },
      });
    }

    const untracked = stripRepoPrefix(parseUntrackedPaths(result.stdout), repoPrefix).filter(
      (item) => pathsUnder([item], prefixes).length > 0,
    );
    const diffResult = await runProcess({
      command: 'git',
      args: [
        'diff',
        '--relative',
        '--no-color',
        '--no-ext-diff',
        '--unified=3',
        'HEAD',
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
          baseline: 'HEAD',
          baseline_commit: baselineCommit,
          protected_paths: prefixes,
          changed_paths: paths.slice(0, 500),
          violations: touched,
          untracked_violations: untracked,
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
        baseline: 'HEAD',
        baseline_commit: baselineCommit,
        protected_paths: prefixes,
        changed_paths: paths.slice(0, 500),
        violations: touched,
        untracked_violations: untracked,
        diff: diffText.text.slice(0, 65536),
        diff_truncated: truncated,
        head_limitation: 'worktree status includes staged, unstaged and untracked files',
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
