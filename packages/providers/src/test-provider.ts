import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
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
  type WorkspaceFingerprint,
} from '@assay/core';
import {
  ProviderConfigError,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  packFingerprintScope,
} from '@assay/runtime';
import { resolveWorkspacePath } from './path-safety.js';
import { runProcess } from './process-runner.js';
import { redactText } from './redact.js';

type ReportCaseStatus = 'passed' | 'failed' | 'error' | 'skipped';

interface ReportCase {
  suite: string;
  case: string;
  status: ReportCaseStatus;
}

interface ReportSummary {
  format: string;
  tests: number | null;
  failures: number | null;
  errors: number | null;
  skipped: number | null;
  /** TAP-only: tests reported under "# todo", which Node counts separately from "# skipped". */
  todo?: number | null;
  /**
   * TAP-only: root test points that only name a test file and contain no nested test
   * (node:test reports an empty or fully filtered file as one passing test). They prove no
   * test executed, so they are excluded from the executed count.
   */
  shells?: number | null;
  /** TAP-only: the stream ended without a plan or summary line, so later tests may be missing. */
  incomplete?: boolean;
  /** TAP-only: a "Bail out!" line was seen; the run was aborted before finishing. */
  bail_out?: string | null;
  message: string | null;
  cases: ReportCase[];
}

// Never parse a silently truncated report: a failure appended past the read boundary would be missed.
const MAX_REPORT_BYTES = 32 * 1024 * 1024;
// node:test names a root test point after the test file; such a point without nested tests is a shell.
const FILE_LIKE_TEST_NAME = /^(?:file:\/\/\S+|[\w@.~+\-./\\:]+)$/;

function countsFromCases(cases: ReportCase[]): {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
} {
  return {
    tests: cases.length,
    failures: cases.filter((item) => item.status === 'failed').length,
    errors: cases.filter((item) => item.status === 'error').length,
    skipped: cases.filter((item) => item.status === 'skipped').length,
  };
}

function normalizeCaseStatus(value: string): ReportCaseStatus | null {
  const normalized = value.trim().toLowerCase();
  if (['pass', 'passed', 'ok', 'success'].includes(normalized)) return 'passed';
  if (['fail', 'failed', 'failure'].includes(normalized)) return 'failed';
  if (normalized === 'error') return 'error';
  if (['skip', 'skipped', 'pending', 'todo', 'notrun', 'disabled'].includes(normalized)) return 'skipped';
  return null;
}

function jsonCaseStatus(value: unknown): ReportCaseStatus | null {
  if (typeof value !== 'string') return null;
  return normalizeCaseStatus(value);
}

function jsonCases(parsed: Record<string, unknown>): ReportCase[] {
  const items: Array<Record<string, unknown>> = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object') items.push(item as Record<string, unknown>);
      }
    }
  };
  collect(parsed.tests);
  collect(parsed.cases);
  if (Array.isArray(parsed.testResults)) {
    for (const result of parsed.testResults) {
      if (!result || typeof result !== 'object') continue;
      const record = result as Record<string, unknown>;
      const suite = typeof record.name === 'string' ? record.name : '';
      collect(
        Array.isArray(record.assertionResults)
          ? record.assertionResults.map((item) =>
              item && typeof item === 'object' ? { ...(item as object), suite } : item,
            )
          : [],
      );
    }
  }
  const cases: ReportCase[] = [];
  for (const item of items) {
    const status = jsonCaseStatus(item.status ?? item.result ?? item.outcome);
    if (!status) continue;
    const name = item.name ?? item.test ?? item.title ?? item.fullName;
    cases.push({
      suite: typeof item.suite === 'string' ? item.suite : '',
      case: typeof name === 'string' ? name : '',
      status,
    });
  }
  return cases;
}

function parseJsonReport(text: string): ReportSummary {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  // A list value (mocha's "failures": [...], or "errors": ["boom"]) counts by length so an
  // error list can never read as zero failures.
  const asCount = (value: unknown): number | null => {
    if (typeof value === 'number') return value;
    if (Array.isArray(value)) return value.length;
    return null;
  };
  const numeric = (...keys: string[]): number | null => {
    for (const key of keys) {
      const count = asCount(parsed[key]);
      if (count !== null) return count;
    }
    const stats = parsed.stats;
    if (stats && typeof stats === 'object') {
      const nested = stats as Record<string, unknown>;
      for (const key of keys) {
        const count = asCount(nested[key]);
        if (count !== null) return count;
      }
    }
    return null;
  };
  const cases = jsonCases(parsed);
  const counts = countsFromCases(cases);
  return {
    format: 'json',
    tests: numeric('tests', 'total', 'passes', 'testCount') ?? (cases.length > 0 ? counts.tests : null),
    failures: numeric('failures', 'failed', 'fail') ?? (cases.length > 0 ? counts.failures : null),
    errors: numeric('errors', 'errorCount') ?? (cases.length > 0 ? counts.errors : null),
    skipped: numeric('skipped', 'pending') ?? (cases.length > 0 ? counts.skipped : null),
    message: null,
    cases,
  };
}

function xmlAttribute(attributes: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attributes);
  return match?.[1] ?? null;
}

// Max over every <testsuite>/<testsuites> element: some reporters sum nested suites and others
// repeat totals on a root element, so a sum double counts, while the max still exposes a failing
// suite that does not emit a <failure> child under a <testcase>.
function junitAttributeMax(text: string, name: string): number | null {
  let max: number | null = null;
  for (const match of text.matchAll(/<testsuites?\b([^>]*)>/gi)) {
    const raw = xmlAttribute(match[1] ?? '', name);
    if (raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) max = max === null ? value : Math.max(max, value);
  }
  return max;
}

function parseJunit(text: string): ReportSummary {
  const cases: ReportCase[] = [];
  const testcasePattern = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
  let match: RegExpExecArray | null;
  while ((match = testcasePattern.exec(text)) !== null) {
    const attributes = match[1] ?? '';
    const body = match[2] ?? '';
    let status: ReportCaseStatus = 'passed';
    if (/<failure\b/i.test(body)) status = 'failed';
    else if (/<error\b/i.test(body)) status = 'error';
    else if (/<skipped\b/i.test(body)) status = 'skipped';
    else {
      // Some reporters mark the outcome on the testcase itself (status="failed"/"notrun")
      // instead of adding a <failure>/<skipped> child element.
      const declared = normalizeCaseStatus(xmlAttribute(attributes, 'status') ?? '');
      if (declared === 'failed' || declared === 'error' || declared === 'skipped') status = declared;
    }
    cases.push({
      suite: xmlAttribute(attributes, 'classname') ?? xmlAttribute(attributes, 'class') ?? '',
      case: xmlAttribute(attributes, 'name') ?? '',
      status,
    });
  }
  // <testcase> elements are the executed tests regardless of how suites are nested or counted;
  // suite attributes are only a fallback for suites that record no testcase at all.
  const counts = countsFromCases(cases);
  const failureTags = (text.match(/<(?:failure|error)\b/gi) ?? []).length;
  // Failure elements outside any <testcase> (suite-level setup errors) are errors too.
  const orphanFailureTags = Math.max(0, failureTags - counts.failures - counts.errors);
  const maxOf = (name: string): number => junitAttributeMax(text, name) ?? 0;
  const tests = cases.length > 0 ? cases.length : maxOf('tests');
  const failures = Math.max(counts.failures, maxOf('failures'));
  const errors = Math.max(counts.errors + orphanFailureTags, maxOf('errors'));
  const skipped = cases.length > 0 ? counts.skipped : maxOf('skipped');
  const message = /<(?:failure|error)[^>]*message="([^"]*)"/i.exec(text)?.[1] ?? null;
  return {
    format: 'junit-xml',
    tests,
    failures,
    errors,
    skipped,
    message,
    cases,
  };
}

function parseTap(text: string): ReportSummary {
  const lines = text.split(/\r?\n/);
  // TAP is case-sensitive: "ok" / "not ok" are test points, while a log line such as
  // "OK - step 1 done" is output, not a passing test.
  const pointPattern = /^(\s*)(not\s+)?ok\b(?:\s+\d+)?\s*(?:-\s*)?(.*)$/;
  const directivePattern = /\s+#\s*(.*)$/;
  const points: Array<{ indent: number; name: string; status: ReportCaseStatus }> = [];
  for (const line of lines) {
    const match = pointPattern.exec(line);
    if (!match) continue;
    const indent = (match[1] ?? '').length;
    let name = (match[3] ?? '').trim();
    const directiveMatch = directivePattern.exec(name);
    const directiveText = directiveMatch?.[1] ?? '';
    const isSkip = /^SKIP\b/i.test(directiveText);
    const isTodo = /^TODO\b/i.test(directiveText);
    if (directiveMatch) name = name.slice(0, directiveMatch.index).trim();
    points.push({
      indent,
      name,
      // TAP contract: SKIP and TODO directives take precedence over "not ok".
      status: isSkip || isTodo ? 'skipped' : match[2] ? 'failed' : 'passed',
    });
  }
  // node:test reports each test file as a root test point and its tests as nested points. A root
  // point that only names a file and has no nested test is the file itself being counted as a
  // passing test (empty file, or every test filtered out): no test actually executed there.
  let shells = 0;
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index] as { indent: number; name: string; status: ReportCaseStatus };
    if (point.indent !== 0 || point.status !== 'passed') continue;
    const next = points[index + 1];
    const hasNested = next !== undefined && next.indent > 0;
    if (!hasNested && FILE_LIKE_TEST_NAME.test(point.name) && /\.[A-Za-z0-9]{1,6}$/.test(point.name)) shells += 1;
  }
  const cases: ReportCase[] = points.map((point) => ({ suite: '', case: point.name, status: point.status }));
  const counts = countsFromCases(cases);
  // Only read unindented root summary lines; nested subtest summaries are indented.
  const failSummary = /^#\s*fail\s+(\d+)\s*$/m.exec(text)?.[1];
  const testsSummary = /^#\s*tests\s+(\d+)\s*$/m.exec(text)?.[1];
  const passSummary = /^#\s*pass\s+(\d+)\s*$/m.exec(text)?.[1];
  // A run may print more than one plan line (node emits an inner "1..0" when a file's tests
  // are all filtered out); the last unindented plan is the one that covers the root points.
  let plan: string | undefined;
  for (const match of text.matchAll(/^1\.\.(\d+)\s*$/gm)) plan = match[1];
  const skippedSummary = /^#\s*skipped\s+(\d+)\s*$/m.exec(text)?.[1];
  const todoSummary = /^#\s*todo\s+(\d+)\s*$/m.exec(text)?.[1];
  const rootPoints = points.filter((point) => point.indent === 0).length;
  // Without a summary or a satisfied plan the stream may have been cut off before later tests.
  const hasSummary = failSummary !== undefined || testsSummary !== undefined || passSummary !== undefined;
  const incomplete = !hasSummary && (plan === undefined || rootPoints < Number(plan));
  const bailOut = /^Bail out!\s*(.*)$/m.exec(text)?.[1]?.trim();
  const tests = testsSummary !== undefined
    ? Number(testsSummary)
    : plan !== undefined
      ? Number(plan)
      : cases.length > 0 ? counts.tests : null;
  const skipped = skippedSummary !== undefined ? Number(skippedSummary) : counts.skipped;
  const firstFailureLine = lines.find((line) => {
    const trimmed = line.trim();
    if (!/^not\s+ok\b/.test(trimmed)) return false;
    const directive = /\s+#\s*(.*)$/.exec(trimmed)?.[1] ?? '';
    return !/^(SKIP|TODO)\b/i.test(directive);
  }) ?? null;
  return {
    format: 'tap',
    tests,
    failures: failSummary !== undefined ? Number(failSummary) : counts.failures,
    errors: 0,
    skipped,
    // When "# todo" is absent, fallback skipped count from cases already includes TODO directives.
    todo: todoSummary !== undefined ? Number(todoSummary) : 0,
    shells,
    incomplete,
    bail_out: bailOut === undefined ? null : bailOut || 'run aborted',
    message: firstFailureLine,
    cases,
  };
}

function parseReport(format: TestProfile['report']['format'], text: string): ReportSummary {
  // PowerShell 5.1, old Notepad and Visual Studio save UTF-8 with a BOM; strip it before parsing.
  const clean = text.replace(/^\uFEFF/, '');
  if (format === 'junit-xml') return parseJunit(clean);
  if (format === 'tap') return parseTap(clean);
  return parseJsonReport(clean);
}

// A report that proves no test actually ran cannot support PASS or FAIL.
// Node counts an empty test file itself as one passing test, so a Pack should declare min_tests.
function vacuousReportReason(summary: ReportSummary | null, minTests: number | null): string | null {
  if (!summary || summary.tests === null) {
    return minTests === null ? null : 'test report does not expose the test count that min_tests requires';
  }
  if (summary.tests === 0) return 'test report records 0 tests';
  const shells = summary.shells ?? 0;
  const skipped = (summary.skipped ?? 0) + (summary.todo ?? 0);
  const executed = summary.tests - skipped - shells;
  if (executed <= 0) {
    return skipped === 0
      ? `test report records ${summary.tests} test file(s) but no test executed (empty or fully filtered test files)`
      : `test report records ${summary.tests} tests, all skipped`;
  }
  if (minTests !== null && executed < minTests) {
    return `only ${executed} tests executed, min_tests is ${minTests} (${summary.tests} total, ${skipped} skipped${shells > 0 ? `, ${shells} test file(s) without tests` : ''})`;
  }
  return null;
}

const CODE_LEVEL_FAILURE_PATTERN =
  /(?:\bSyntaxError\b|\bTypeError\b|\bReferenceError\b|\bAssertionError\b|\bError:\s|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|Cannot find module|Module not found|error\s+TS\d{3,5}\b|Compilation failed|Build failed|Traceback \(most recent call last\)|ImportError|ModuleNotFoundError|panic:\s|# fail [1-9]\d*)/;

function hasCodeLevelFailureOutput(stderr: string, stdout: string): boolean {
  return CODE_LEVEL_FAILURE_PATTERN.test(`${stderr}\n${stdout}`.slice(0, 262144));
}

function sanitizedEnv(profile: TestProfile, ctx: ProviderContext): Record<string, string> {
  const env: Record<string, string> = {};
  // PATH (and PATHEXT on Windows) are needed so tests spawning git/python/etc. can resolve them;
  // secrets are still excluded unless explicitly declared in profile.env.
  for (const key of process.platform === 'win32' ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'TEMP', 'TMP'] : ['PATH']) {
    const value = process.env[key];
    if (value) env[key] = value;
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
        'when the Pack declares fingerprint.include/exclude, workspace content is hashed before and after the run; a change yields UNKNOWN (WORKSPACE_CHANGED_DURING_TEST)',
        'the final workspace fingerprint is compared with each test evidence fingerprint by the Verifier; a mismatch yields UNKNOWN (STALE_EVIDENCE)',
        'whf-1 hashes relative paths, file types, symlink targets and content, not executable bits; runtime platform/version is recorded in scope_digest so the same fixture has the same fingerprint on Windows/Linux/macOS',
        'pre-existing reports are removed before the run so the report must be regenerated by this process; report mtime is a secondary guard',
        `reports larger than ${MAX_REPORT_BYTES} bytes fail closed with REPORT_TOO_LARGE (UNKNOWN) and are never silently truncated`,
        'a report-required profile must declare min_tests; lint rejects Packs that omit it',
        'a required report with 0 tests or all tests skipped yields UNKNOWN + NOT_RUN (VACUOUS_TEST_REPORT); pass requires at least one executed test',
        'TAP: a root test point that only names a test file and has no nested tests (an empty or fully filtered node:test file) is not an executed test; a stream without a plan or summary line is incomplete and yields UNKNOWN (TAP_INCOMPLETE); "Bail out!" is a failure',
        'JUnit XML counts <testcase> elements and takes the worst suite-level failures/errors, so a multi-suite file cannot hide a failing suite',
        "a node:test run that prints \"Could not find '<file>'\" for a requested test file is FAIL even though node exits 0",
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
    const fingerprintScope = packFingerprintScope(ctx.pack);
    const environmentDigest = computePackEnvironmentDigest(ctx.pack);
    let beforeFingerprint: WorkspaceFingerprint | null = null;
    let afterFingerprint: WorkspaceFingerprint | null = null;
    let fingerprintError: { code: string; message: string } | null = null;

    const fingerprintFailure = (
      code: string,
      message: string,
      status: CheckOutput['execution_status'],
      knownBefore: WorkspaceFingerprint | null = null,
    ): CheckOutput => ({
      result: 'UNKNOWN',
      execution_status: status,
      reason: `${code}: ${message}`,
      observations: [
        {
          provider_version: this.version,
          observer: 'assay-test-provider',
          subject: `workspace:${ctx.workspace}`,
          observed_at: ctx.now(),
          collection_method: 'host_process_execution',
          provenance: 'HOST_OBSERVED',
          workspace_fingerprint: knownBefore?.fingerprint ?? null,
          fingerprint: knownBefore,
          payload: {
            profile: profileName,
            error: { code, message },
            fingerprint: { before: knownBefore, after: null, error: { code, message } },
          },
          independently_observed: true,
          self_reported: false,
          redaction_status: 'NOT_REQUIRED',
          collection_error: { code, message },
        },
      ],
    });

    if (fingerprintScope) {
      try {
        beforeFingerprint = await computeWorkspaceFingerprint({
          workspace: ctx.workspace,
          allowedRoots: ctx.allowed_roots,
          include: fingerprintScope.include,
          exclude: fingerprintScope.exclude,
          environmentDigest,
          signal: ctx.signal,
        });
      } catch (error) {
        return fingerprintFailure(
          'FINGERPRINT_UNAVAILABLE',
          (error as Error).message,
          'PROVIDER_ERROR',
        );
      }
      if (beforeFingerprint.file_count === 0) {
        return fingerprintFailure(
          'FINGERPRINT_EMPTY_SCOPE',
          'fingerprint.include matched no files; test evidence cannot be bound to workspace content',
          'NOT_RUN',
          beforeFingerprint,
        );
      }
    }

    const report = await reportState(profile, ctx.workspace, ctx.allowed_roots);
    if (profile.report.required) {
      try {
        // Remove any pre-existing report (or symlink at the report path) so a run that writes no
        // report can never pass on a stale file whose mtime was touched or rounded up.
        rmSync(report.path, { force: true });
      } catch (error) {
        return fingerprintFailure(
          'REPORT_PREPARE_FAILED',
          `cannot remove pre-existing report at ${profile.report.path}: ${(error as Error).message}`,
          'PROVIDER_ERROR',
          beforeFingerprint,
        );
      }
    }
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

    if (fingerprintScope && !result.aborted) {
      try {
        afterFingerprint = await computeWorkspaceFingerprint({
          workspace: ctx.workspace,
          allowedRoots: ctx.allowed_roots,
          include: fingerprintScope.include,
          exclude: fingerprintScope.exclude,
          environmentDigest,
          signal: ctx.signal,
        });
      } catch (error) {
        fingerprintError = { code: 'FINGERPRINT_UNAVAILABLE', message: (error as Error).message };
      }
    }

    const stdout = redactText(result.stdout);
    const stderr = redactText(result.stderr);
    let reportSummary: ReportSummary | null = null;
    let reportFound = false;
    let reportMtime: string | null = null;
    let reportSize: number | null = null;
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
          reportSize = info.size;
          const startedMs = Date.parse(result.startedAt);
          if (info.mtimeMs < startedMs) {
            executionStatus = 'NOT_RUN';
            resultValue = 'UNKNOWN';
            reason = `test report predates this run (stale): ${profile.report.path}`;
            collectionError = { code: 'STALE_REPORT', message: reason };
          } else if (info.size > MAX_REPORT_BYTES) {
            executionStatus = 'PROVIDER_ERROR';
            resultValue = 'UNKNOWN';
            reason = `REPORT_TOO_LARGE: test report is ${String(info.size)} bytes (limit ${String(MAX_REPORT_BYTES)}); refusing to parse a partial report`;
            collectionError = { code: 'REPORT_TOO_LARGE', message: reason };
          } else {
            reportText = readFileSync(report.path, 'utf8');
          }
        } catch (error) {
          executionStatus = 'NOT_RUN';
          resultValue = 'UNKNOWN';
          if (report.before !== null) {
            reason = `test report was not regenerated by this run (stale): ${profile.report.path}`;
            collectionError = { code: 'STALE_REPORT', message: reason };
          } else {
            reason = `required test report is missing: ${profile.report.path}`;
            collectionError = {
              code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'REPORT_MISSING' : 'REPORT_UNREADABLE',
              message: reason,
            };
          }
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

      // node:test exits 0 and only prints this line when a requested test file does not exist
      // (renamed or deleted after the Pack was frozen); the run verified nothing. Only trust it
      // when the named file is one this profile actually asked the runner to execute.
      const missingTestFile = /^Could not find '([^'\r\n]+)'\s*$/m.exec(`${result.stdout}\n${result.stderr}`);
      const requestedBasenames = new Set(
        args
          .filter((arg) => !arg.startsWith('-'))
          .map((arg) => arg.replaceAll('\\', '/').split('/').pop()?.toLowerCase()),
      );
      const missingRequestedFile =
        missingTestFile && requestedBasenames.has(missingTestFile[1]?.replaceAll('\\', '/').split('/').pop()?.toLowerCase())
          ? missingTestFile
          : null;
      if (missingRequestedFile) {
        executionStatus = 'COMPLETED';
        resultValue = 'FAIL';
        collectionError = null;
        reason = `test runner could not find test file: ${missingRequestedFile[1]}`;
      }

      const codeFailure =
        result.exitCode !== expectedExit &&
        !result.timedOut &&
        !result.aborted &&
        hasCodeLevelFailureOutput(result.stderr, result.stdout);
      if (
        resultValue === 'UNKNOWN' &&
        codeFailure &&
        (collectionError === null ||
          collectionError.code === 'REPORT_MISSING' ||
          collectionError.code === 'VACUOUS_TEST_REPORT' ||
          collectionError.code === 'TAP_INCOMPLETE')
      ) {
        executionStatus = 'COMPLETED';
        resultValue = 'FAIL';
        reason = `test exited ${String(result.exitCode)} (expected ${expectedExit}) with syntax/compile/assertion/module failure diagnostics`;
        collectionError = null;
      }

      if (resultValue === 'UNKNOWN' && !collectionError) {
        const vacuous = profile.report.required
          ? vacuousReportReason(reportSummary, profile.min_tests ?? null)
          : null;
        const failingCases =
          reportSummary?.cases.some((item) => item.status === 'failed' || item.status === 'error') ?? false;
        // "Bail out!" aborts the run before the remaining tests; it is a failure, not a short pass.
        const bailOut = Boolean(reportSummary?.bail_out);
        if (reportSummary && ((reportSummary.failures ?? 0) > 0 || (reportSummary.errors ?? 0) > 0 || failingCases || bailOut)) {
          resultValue = 'FAIL';
          reason = bailOut && !failingCases
            ? `TAP run bailed out: ${String(reportSummary.bail_out)}`
            : `test report records ${reportSummary.failures ?? 0} failures and ${reportSummary.errors ?? 0} errors`;
        } else if (reportSummary?.format === 'tap' && reportSummary.incomplete) {
          // No plan or summary line: the stream may have been cut off before later (failing) tests.
          executionStatus = 'NOT_RUN';
          resultValue = 'UNKNOWN';
          reason = `TAP_INCOMPLETE: ${profile.report.path} has no plan or summary line; the run may have ended before all tests`;
          collectionError = { code: 'TAP_INCOMPLETE', message: reason };
        } else if (vacuous) {
          executionStatus = 'NOT_RUN';
          resultValue = 'UNKNOWN';
          reason = `VACUOUS_TEST_REPORT: ${profile.report.path} ${vacuous}`;
          collectionError = { code: 'VACUOUS_TEST_REPORT', message: reason };
        } else if (result.exitCode === expectedExit) {
          resultValue = 'PASS';
          reason = `test exited with expected code ${expectedExit}`;
        } else if (check.params.exit_code_is_contract === true) {
          resultValue = 'FAIL';
          reason = `test exited ${String(result.exitCode)} (expected ${expectedExit}; exit code is a contract condition)`;
        } else {
          executionStatus = 'PROVIDER_ERROR';
          resultValue = 'UNKNOWN';
          reason = `RUNNER_EXIT_MISMATCH: test exited ${String(result.exitCode)} (expected ${expectedExit}) while the report shows no failing tests and no code-error diagnostics`;
          collectionError = { code: 'RUNNER_EXIT_MISMATCH', message: reason };
        }
      }
    }

    if (fingerprintError && collectionError === null) {
      executionStatus = 'PROVIDER_ERROR';
      resultValue = 'UNKNOWN';
      reason = `FINGERPRINT_UNAVAILABLE: ${fingerprintError.message}`;
      collectionError = fingerprintError;
    } else if (
      fingerprintError === null &&
      beforeFingerprint &&
      afterFingerprint &&
      beforeFingerprint.fingerprint !== afterFingerprint.fingerprint &&
      collectionError === null
    ) {
      executionStatus = 'PROVIDER_ERROR';
      resultValue = 'UNKNOWN';
      reason = `WORKSPACE_CHANGED_DURING_TEST: ${beforeFingerprint.fingerprint} -> ${afterFingerprint.fingerprint}`;
      collectionError = { code: 'WORKSPACE_CHANGED_DURING_TEST', message: reason };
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
        size_bytes: reportSize,
        max_bytes: MAX_REPORT_BYTES,
        summary: reportSummary,
        min_tests: profile.min_tests ?? null,
      },
      fingerprint: {
        required: fingerprintScope !== null,
        environment_digest: fingerprintScope ? environmentDigest : null,
        before: beforeFingerprint,
        after: afterFingerprint,
        error: fingerprintError,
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
      // Bind the evidence to the workspace state the test was launched against.
      // The post-run state is compared by the Verifier against the final state.
      workspace_fingerprint: beforeFingerprint?.fingerprint ?? afterFingerprint?.fingerprint ?? null,
      fingerprint: beforeFingerprint ?? afterFingerprint,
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
