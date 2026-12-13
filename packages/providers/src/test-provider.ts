import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
  type TestProfile,
} from '@assay/core';
import { ProviderConfigError } from '@assay/runtime';
import { resolveWorkspacePath } from './path-safety.js';
import { runProcess } from './process-runner.js';
import { redactText } from './redact.js';

interface ReportSummary {
  format: string;
  tests: number | null;
  failures: number | null;
  errors: number | null;
  skipped: number | null;
  message: string | null;
}

function parseJsonReport(text: string): ReportSummary {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const numeric = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === 'number') return value;
    }
    const stats = parsed.stats;
    if (stats && typeof stats === 'object') {
      const nested = stats as Record<string, unknown>;
      for (const key of keys) {
        const value = nested[key];
        if (typeof value === 'number') return value;
      }
    }
    return null;
  };
  return {
    format: 'json',
    tests: numeric('tests', 'total', 'passes', 'testCount'),
    failures: numeric('failures', 'failed', 'fail'),
    errors: numeric('errors', 'errorCount'),
    skipped: numeric('skipped', 'pending'),
    message: null,
  };
}

function parseJunit(text: string): ReportSummary {
  const tests = Number(/(?:tests|testcase)\s*=\s*"(\d+)"/i.exec(text)?.[1] ?? NaN);
  const failures = Number(/(?:failures)\s*=\s*"(\d+)"/i.exec(text)?.[1] ?? NaN);
  const errors = Number(/(?:errors)\s*=\s*"(\d+)"/i.exec(text)?.[1] ?? NaN);
  const skippedAttribute = /skipped\s*=\s*"(\d+)"/i.exec(text)?.[1];
  const skipped = Number(skippedAttribute ?? NaN);
  const message = /<(?:failure|error)[^>]*message="([^"]*)"/i.exec(text)?.[1] ?? null;
  if (!Number.isFinite(tests)) throw new Error('JUnit report has no tests attribute');
  return {
    format: 'junit-xml',
    tests,
    failures: Number.isFinite(failures) ? failures : 0,
    errors: Number.isFinite(errors) ? errors : 0,
    skipped: Number.isFinite(skipped) ? skipped : (text.match(/<skipped[\s/>]/gi) ?? []).length,
    message,
  };
}

function parseTap(text: string): ReportSummary {
  const lines = text.split(/\r?\n/);
  const notOk = lines.filter((line) => /^not ok\b/i.test(line.trim())).length;
  const failSummary = /^#\s*fail\s+(\d+)/im.exec(text)?.[1];
  const tests = /^1\.\.(\d+)/m.exec(text)?.[1];
  const skippedSummary = /^#\s*skipped\s+(\d+)/im.exec(text)?.[1];
  const skippedDirective = lines.filter((line) => /^\s*ok\b.*#\s*(?:SKIP|TODO)\b/i.test(line)).length;
  return {
    format: 'tap',
    tests: tests ? Number(tests) : null,
    failures: failSummary ? Number(failSummary) : notOk,
    errors: 0,
    skipped: skippedSummary ? Number(skippedSummary) : skippedDirective,
    message: notOk > 0 ? lines.find((line) => /^not ok\b/i.test(line.trim())) ?? null : null,
  };
}

function parseReport(format: TestProfile['report']['format'], text: string): ReportSummary {
  if (format === 'junit-xml') return parseJunit(text);
  if (format === 'tap') return parseTap(text);
  return parseJsonReport(text);
}

// A report that proves no test actually ran cannot support PASS or FAIL.
// Node counts an empty test file itself as one passing test, so a Pack should declare min_tests.
function vacuousReportReason(summary: ReportSummary | null, minTests: number | null): string | null {
  if (!summary || summary.tests === null) {
    return minTests === null ? null : 'test report does not expose the test count that min_tests requires';
  }
  if (summary.tests === 0) return 'test report records 0 tests';
  const skipped = summary.skipped ?? 0;
  const executed = summary.tests - skipped;
  if (executed <= 0) return `test report records ${summary.tests} tests, all skipped`;
  if (minTests !== null && executed < minTests) {
    return `only ${executed} tests executed, min_tests is ${minTests} (${summary.tests} total, ${skipped} skipped)`;
  }
  return null;
}

function sanitizedEnv(profile: TestProfile, ctx: ProviderContext): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === 'win32') {
    for (const key of ['SYSTEMROOT', 'TEMP', 'TMP']) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(profile.env)) {
    env[key] = value.replaceAll('${pack_dir}', ctx.pack_dir).replaceAll('${workspace}', ctx.workspace);
  }
  env.ASSAY_WORKSPACE = ctx.workspace;
  env.ASSAY_TASK = ctx.task_id;
  return env;
}

function expandArg(value: string, ctx: ProviderContext): string {
  return value.replaceAll('${pack_dir}', ctx.pack_dir).replaceAll('${workspace}', ctx.workspace);
}

function testCommandProblem(command: string): string | null {
  if (command === 'node') return null;
  if (command.includes('\u0000')) return 'command contains a NUL byte';
  if (!path.isAbsolute(command)) return `command must be "node" or an absolute path: ${command}`;
  if (/\.(cmd|bat|ps1|sh)$/i.test(command)) return `shell script commands are not allowed: ${command}`;
  if (!existsSync(command)) return `command does not exist: ${command}`;
  return null;
}

function reportState(profile: TestProfile, workspace: string, allowedRoots: string[]): Promise<{
  path: string;
  before: { mtimeMs: number; size: number } | null;
}> {
  return resolveWorkspacePath(workspace, allowedRoots, profile.report.path, { mustExist: false }).then((reportPath) => {
    try {
      const info = statSync(reportPath);
      return { path: reportPath, before: { mtimeMs: info.mtimeMs, size: info.size } };
    } catch {
      return { path: reportPath, before: null };
    }
  });
}

export class TestProvider implements EvidenceProvider {
  readonly name = 'test' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: ['process exit code', 'stdout/stderr', 'test report (junit-xml/json/tap)', 'run timestamps'],
      operations: ['approved_profile_execution'],
      required_permissions: ['execute approved profile command', 'read/write workspace test report path'],
      read_only: false,
      network_access: true,
      side_effects: ['TEST_SIDE_EFFECTS'],
      timeout_and_retry: 'per-check timeout; Windows uses a Job Object, POSIX uses a process group; no retry',
      evidence_provenance: ['HOST_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'only approved profiles; no shell string execution',
        'environment is cleared except profile whitelist plus ASSAY_WORKSPACE/ASSAY_TASK',
        'Windows child processes also receive SYSTEMROOT/TEMP/TMP for OS runtime support',
        'workspace_fingerprint is reserved and null in P0',
        'report mtime is a coarse P0 demo check, not strict freshness',
        'a report-required profile must declare min_tests; lint rejects Packs that omit it',
        'a required report with 0 tests or all tests skipped yields UNKNOWN + NOT_RUN (VACUOUS_TEST_REPORT); pass requires at least one executed test',
        'when the report is not required, PASS rests on the exit code alone and no test-count check is possible',
      ],
    };
  }

  async validate(check: Check, ctx: Pick<ProviderContext, 'workspace' | 'allowed_roots' | 'pack'>): Promise<void> {
    const profileName = check.params.profile;
    if (typeof profileName !== 'string') throw new ProviderConfigError('test check requires params.profile');
    const profile = ctx.pack.providers.test?.profiles[profileName];
    if (!profile) throw new ProviderConfigError(`unknown test profile: ${profileName}`);
    const problem = testCommandProblem(profile.command);
    if (problem) throw new ProviderConfigError(problem);
    if (!Array.isArray(profile.args) || profile.args.some((arg) => typeof arg !== 'string' || arg.includes('\u0000'))) {
      throw new ProviderConfigError('test profile args must be strings without NUL bytes');
    }
    for (const [key, value] of Object.entries(profile.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ProviderConfigError(`invalid env key: ${key}`);
      if (value.includes('\u0000')) throw new ProviderConfigError(`env value contains NUL: ${key}`);
    }
    if (profile.timeout_seconds > check.timeout_seconds) {
      throw new ProviderConfigError('profile timeout exceeds check timeout');
    }
    if (profile.report.required && profile.report.path.trim().length === 0) {
      throw new ProviderConfigError('required report needs a path');
    }
    if (profile.min_tests !== undefined && !Number.isInteger(profile.min_tests)) {
      throw new ProviderConfigError('min_tests must be a positive integer');
    }
    await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, profile.report.path, { mustExist: false });
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const profileName = check.params.profile as string;
    const profile = ctx.pack.providers.test?.profiles[profileName];
    if (!profile) throw new ProviderConfigError(`unknown test profile: ${profileName}`);
    const expectedExit = typeof check.params.expected_exit_code === 'number'
      ? check.params.expected_exit_code
      : 0;
    const report = await reportState(profile, ctx.workspace, ctx.allowed_roots);
    const args = profile.args.map((arg) => expandArg(arg, ctx));
    const result = await runProcess({
      command: profile.command,
      args,
      cwd: ctx.workspace,
      env: sanitizedEnv(profile, ctx),
      timeoutMs: Math.min(profile.timeout_seconds, check.timeout_seconds) * 1000,
      signal: ctx.signal,
      maxOutputBytes: 131072,
      useJobObject: true,
    });

    const stdout = redactText(result.stdout);
    const stderr = redactText(result.stderr);
    let reportSummary: ReportSummary | null = null;
    let reportFound = false;
    let reportMtime: string | null = null;
    let collectionError: { code: string; message: string } | null = null;
    let resultValue: CheckOutput['result'] = 'UNKNOWN';
    let executionStatus: CheckOutput['execution_status'] = 'COMPLETED';
    let reason = 'test completed';

    if (result.timedOut) {
      executionStatus = 'TIMED_OUT';
      resultValue = 'UNKNOWN';
      reason = `test profile ${profileName} timed out`;
      collectionError = { code: 'TIMED_OUT', message: reason };
    } else if (result.aborted) {
      executionStatus = 'TIMED_OUT';
      resultValue = 'UNKNOWN';
      reason = `test profile ${profileName} was cancelled`;
      collectionError = { code: 'RUN_CANCELLED', message: reason };
    } else if (result.spawnError) {
      const permission = result.spawnError.code === 'EACCES' || result.spawnError.code === 'EPERM';
      executionStatus = permission ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR';
      resultValue = 'UNKNOWN';
      reason = `test profile failed to start: ${result.spawnError.message}`;
      collectionError = { code: result.spawnError.code, message: result.spawnError.message };
    } else {
      if (profile.report.required) {
        let reportText: string | null = null;
        try {
          const info = statSync(report.path);
          reportFound = true;
          reportMtime = new Date(info.mtimeMs).toISOString();
          const startedMs = Date.parse(result.startedAt);
          if (info.mtimeMs < startedMs) {
            executionStatus = 'NOT_RUN';
            resultValue = 'UNKNOWN';
            reason = `test report predates this run (stale): ${profile.report.path}`;
            collectionError = { code: 'STALE_REPORT', message: reason };
          } else {
            reportText = readFileSync(report.path, 'utf8').slice(0, 1048576);
          }
        } catch (error) {
          executionStatus = 'NOT_RUN';
          resultValue = 'UNKNOWN';
          reason = `required test report is missing: ${profile.report.path}`;
          collectionError = {
            code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'REPORT_MISSING' : 'REPORT_UNREADABLE',
            message: reason,
          };
        }
        if (reportText !== null) {
          try {
            reportSummary = parseReport(profile.report.format, reportText);
          } catch (error) {
            executionStatus = 'PROVIDER_ERROR';
            resultValue = 'UNKNOWN';
            reason = `test report could not be parsed: ${(error as Error).message}`;
            collectionError = { code: 'REPORT_PARSE_ERROR', message: reason };
          }
        }
        if (reportSummary && reportSummary.format === 'json' && reportSummary.failures === null) {
          executionStatus = 'PROVIDER_ERROR';
          resultValue = 'UNKNOWN';
          reason = 'JSON report does not expose a failure count';
          collectionError = { code: 'REPORT_UNRECOGNIZED', message: reason };
        }
      }

      if (resultValue === 'UNKNOWN' && !collectionError) {
        const vacuous = profile.report.required
          ? vacuousReportReason(reportSummary, profile.min_tests ?? null)
          : null;
        if (reportSummary && ((reportSummary.failures ?? 0) > 0 || (reportSummary.errors ?? 0) > 0)) {
          resultValue = 'FAIL';
          reason = `test report records ${reportSummary.failures ?? 0} failures and ${reportSummary.errors ?? 0} errors`;
        } else if (vacuous) {
          executionStatus = 'NOT_RUN';
          resultValue = 'UNKNOWN';
          reason = `VACUOUS_TEST_REPORT: ${profile.report.path} ${vacuous}`;
          collectionError = { code: 'VACUOUS_TEST_REPORT', message: reason };
        } else if (result.exitCode === expectedExit) {
          resultValue = 'PASS';
          reason = `test exited with expected code ${expectedExit}`;
        } else {
          resultValue = 'FAIL';
          reason = `test exited ${String(result.exitCode)} (expected ${expectedExit})`;
        }
      }
    }

    const payload = {
      profile: profileName,
      command: result.spawnError ? profile.command : path.basename(profile.command),
      args: args.map((arg) => redactText(arg).text),
      env_keys: Object.keys(sanitizedEnv(profile, ctx)).sort(),
      cwd: ctx.workspace,
      expected_exit_code: expectedExit,
      exit_code: result.exitCode,
      exit_signal: result.exitSignal,
      timed_out: result.timedOut,
      aborted: result.aborted,
      spawn_error: result.spawnError,
      started_at: result.startedAt,
      finished_at: result.finishedAt,
      duration_ms: result.durationMs,
      output_truncated: result.outputTruncated,
      stdout: stdout.text,
      stderr: stderr.text,
      report: {
        required: profile.report.required,
        path: profile.report.path,
        format: profile.report.format,
        found: reportFound,
        mtime: reportMtime,
        summary: reportSummary,
        min_tests: profile.min_tests ?? null,
      },
      network_allowed: profile.allow_network,
    };

    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-test-provider',
      subject: `workspace:${ctx.workspace}`,
      observed_at: result.finishedAt,
      collection_method: 'host_process_execution',
      provenance: 'HOST_OBSERVED',
      workspace_fingerprint: null,
      payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: stdout.redacted || stderr.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: collectionError,
    };

    return {
      result: resultValue,
      execution_status: executionStatus,
      reason,
      observations: [observation],
    };
  }

  async health(): Promise<ProviderHealth> {
    return {
      available: Boolean(process.version),
      details: `node ${process.version}; approved profiles only`,
    };
  }
}
