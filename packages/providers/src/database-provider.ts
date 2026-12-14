import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import {
  canonicalJson,
  sha256,
  type Check,
  type CheckOutput,
  type DatabaseProfileConfig,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { assertReadOnlySql } from './database-safety.js';
import { relativeSubject, resolveWorkspacePath } from './path-safety.js';

const requireFromHere = createRequire(import.meta.url);

const DATABASE_QUERY_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.betterSqlitePath);
(function () {
  const input = workerData;
  const started = Date.now();
  let result = null;
  let database = null;
  try {
    database = new Database(input.dbPath, { readonly: true, fileMustExist: true });
    database.pragma('query_only = ON');
    database.pragma('busy_timeout = 2000');
    if (database.pragma('query_only', { simple: true }) !== 1) {
      throw new Error('query_only could not be enabled');
    }
    let writeBlocked = false;
    try {
      database.exec('CREATE TABLE assay_readonly_probe (x INTEGER)');
    } catch (_error) {
      writeBlocked = true;
    }
    if (writeBlocked) {
      try { database.exec('DROP TABLE IF EXISTS assay_readonly_probe'); } catch (_error) { /* read-only */ }
    }
    const statement = database.prepare(input.sql);
    if (!statement.readonly) {
      result = {
        ok: false, code: 'SQL_NOT_READONLY', message: 'prepared statement is not read-only',
        columns: [], rows: [], row_count: 0, truncated: false, write_blocked: writeBlocked,
        sql_readonly: false, elapsed_ms: Date.now() - started,
      };
    } else {
      const columns = statement.columns().map((column) => column.name);
      if (columns.length > input.maxColumns) {
        throw Object.assign(new Error('result has ' + columns.length + ' columns, limit ' + input.maxColumns), {
          code: 'COLUMN_LIMIT_EXCEEDED',
        });
      }
      const sensitivePattern = /(password|passwd|secret|token|api[_-]?key|authorization|private[_-]?key)/i;
      const undeclared = columns.find(
        (column) => sensitivePattern.test(column) && !input.redactColumns.includes(column),
      );
      if (undeclared) {
        result = {
          ok: false, code: 'UNDECLARED_SENSITIVE_COLUMN',
          message: 'sensitive column ' + undeclared + ' is not listed in redact_columns',
          columns: [], rows: [], row_count: 0, truncated: false, write_blocked: writeBlocked,
          sql_readonly: true, elapsed_ms: Date.now() - started,
        };
      } else {
        const rows = [];
        let truncated = false;
        let timedOut = false;
        for (const row of statement.iterate(...input.params)) {
          if (Date.now() - started > input.timeoutMs) {
            timedOut = true;
            break;
          }
          if (rows.length >= input.maxRows) {
            truncated = true;
            break;
          }
          rows.push(columns.map((column) => row[column]));
        }
        result = {
          ok: !timedOut, code: timedOut ? 'TIMED_OUT' : null,
          message: timedOut ? 'statement exceeded ' + input.timeoutMs + 'ms' : null,
          columns, rows, row_count: rows.length, truncated, write_blocked: writeBlocked,
          sql_readonly: true, elapsed_ms: Date.now() - started,
        };
      }
    }
  } catch (error) {
    result = {
      ok: false, code: error && error.code ? String(error.code) : 'SQLITE_ERROR',
      message: String(error && error.message ? error.message : error).slice(0, 2000),
      columns: [], rows: [], row_count: 0, truncated: false, write_blocked: true,
      sql_readonly: null, elapsed_ms: Date.now() - started,
    };
  } finally {
    if (database) database.close();
  }
  parentPort.postMessage(result);
})();
`;

interface DatabaseQuerySpec {
  id?: string;
  sql: string;
  params?: unknown[];
  expected?: {
    row_count?: number;
    rows_min?: number;
    rows_max?: number;
    columns?: string[];
    equals?: unknown[][];
  };
}

interface DatabaseCheckParams {
  profile: string;
  queries: DatabaseQuerySpec[];
  state_compare?: Array<{ before: string; after: string; relation: 'equal' | 'different' }>;
}

interface QueryResult {
  id: string;
  sql_sha256: string;
  ok: boolean;
  code: string | null;
  message: string | null;
  columns: string[];
  rows: unknown[][];
  row_count: number;
  truncated: boolean;
  write_blocked: boolean;
  sql_readonly: boolean | null;
  elapsed_ms: number;
}

interface WorkerMessage extends Omit<QueryResult, 'id' | 'sql_sha256'> {}

function redactRows(rows: unknown[][], columns: string[], redactColumns: string[]): unknown[][] {
  const indexes = columns
    .map((column, index) => (redactColumns.includes(column) ? index : -1))
    .filter((index) => index >= 0);
  if (indexes.length === 0) return rows;
  return rows.map((row) => row.map((value, index) => (indexes.includes(index) ? '[REDACTED]' : value)));
}

export class DatabaseProvider implements EvidenceProvider {
  readonly name = 'database' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: [
        'read-only query rows and columns',
        'row counts and result digests',
        'before/after query comparison',
        'read-only connection enforcement',
      ],
      operations: ['SELECT', 'WITH'],
      required_permissions: ['read-only database file', 'query_only connection', 'workspace-relative database path'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'each statement runs in a worker bounded by statement_timeout_ms; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'SQLite is the only implemented engine; server database role verification is a separate gap',
        'multi-statement SQL, write keywords and side-effect functions are rejected before execution',
        'connection-level read-only is enforced independently of the SQL text guard',
        'rows beyond max_rows are not read; the result degrades to UNKNOWN',
        'sensitive columns must be declared in redact_columns or the payload is not persisted',
        'there is no account/role model in embedded SQLite; read-only file access is the available control',
        'the timeout is enforced during row iteration; a single fully blocking SQLite call falls back to worker termination and may hold the file handle until process exit',
      ],
    };
  }

  validate(check: Check, ctx: Pick<ProviderContext, 'pack' | 'workspace' | 'allowed_roots'>): void {
    const config = ctx.pack.providers.database;
    if (!config) throw new ProviderConfigError('pack has no database provider configuration');
    const params = check.params as unknown as DatabaseCheckParams;
    if (typeof params.profile !== 'string') throw new ProviderConfigError('database check requires params.profile');
    const profile = config.profiles[params.profile];
    if (!profile) throw new ProviderConfigError(`unknown database profile: ${params.profile}`);
    if (profile.read_only !== true) throw new ProviderConfigError('database profile must be read_only');
    if (!Array.isArray(params.queries) || params.queries.length === 0) {
      throw new ProviderConfigError('database check requires params.queries');
    }
    for (const query of params.queries) {
      if (typeof query.sql !== 'string' || query.sql.trim().length === 0) {
        throw new ProviderConfigError('database query requires a non-empty sql string');
      }
      const guard = assertReadOnlySql(query.sql);
      if (!guard.ok) throw new ProviderConfigError(`database query rejected: ${guard.reason}`);
      if (query.params !== undefined && !Array.isArray(query.params)) {
        throw new ProviderConfigError('database query params must be an array');
      }
    }
    if (params.state_compare) {
      const ids = new Set(params.queries.map((query) => query.id).filter((id): id is string => Boolean(id)));
      for (const compare of params.state_compare) {
        if (!ids.has(compare.before) || !ids.has(compare.after)) {
          throw new ProviderConfigError('state_compare must reference declared query ids');
        }
      }
    }
  }

  private runQuery(
    dbPath: string,
    query: DatabaseQuerySpec,
    profile: DatabaseProfileConfig,
    context: ProviderContext,
  ): Promise<QueryResult> {
    const id = query.id ?? 'query';
    const sqlDigest = sha256(query.sql);
    if (context.signal.aborted) {
      return Promise.resolve({
        id,
        sql_sha256: sqlDigest,
        ok: false,
        code: 'ABORTED',
        message: 'check aborted before query start',
        columns: [],
        rows: [],
        row_count: 0,
        truncated: false,
        write_blocked: true,
        sql_readonly: null,
        elapsed_ms: 0,
      });
    }
    let betterSqlitePath: string;
    try {
      betterSqlitePath = requireFromHere.resolve('better-sqlite3');
    } catch (error) {
      return Promise.resolve({
        id,
        sql_sha256: sqlDigest,
        ok: false,
        code: 'SQLITE_DRIVER_UNAVAILABLE',
        message: (error as Error).message,
        columns: [],
        rows: [],
        row_count: 0,
        truncated: false,
        write_blocked: true,
        sql_readonly: null,
        elapsed_ms: 0,
      });
    }
    return new Promise((resolve) => {
      // Worker source is embedded so the same code runs under tsx (tests) and
      // compiled dist without extension-resolution tricks.
      const worker = new Worker(DATABASE_QUERY_WORKER, {
        eval: true,
        workerData: {
          dbPath,
          betterSqlitePath,
          sql: query.sql,
          params: query.params ?? [],
          maxRows: profile.max_rows,
          maxColumns: profile.max_columns ?? 256,
          redactColumns: profile.redact_columns,
          timeoutMs: profile.statement_timeout_ms,
        },
      });
      let settled = false;
      const finish = (result: Omit<QueryResult, 'id' | 'sql_sha256'>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        context.signal.removeEventListener('abort', onAbort);
        resolve({ id, sql_sha256: sqlDigest, ...result });
      };
      const timer = setTimeout(() => {
        void worker.terminate();
        finish({
          ok: false,
          code: 'TIMED_OUT',
          message: `statement exceeded ${profile.statement_timeout_ms}ms`,
          columns: [],
          rows: [],
          row_count: 0,
          truncated: false,
          write_blocked: true,
          sql_readonly: null,
          elapsed_ms: profile.statement_timeout_ms,
        });
      }, profile.statement_timeout_ms + 1000);
      timer.unref();
      const onAbort = (): void => {
        finish({
          ok: false,
          code: 'ABORTED',
          message: 'check aborted',
          columns: [],
          rows: [],
          row_count: 0,
          truncated: false,
          write_blocked: true,
          sql_readonly: null,
          elapsed_ms: 0,
        });
      };
      context.signal.addEventListener('abort', onAbort, { once: true });
      let pendingMessage: WorkerMessage | null = null;
      worker.once('message', (message: WorkerMessage) => {
        pendingMessage = message;
      });
      worker.once('error', (error) => {
        finish({
          ok: false,
          code: 'WORKER_ERROR',
          message: error.message,
          columns: [],
          rows: [],
          row_count: 0,
          truncated: false,
          write_blocked: true,
          sql_readonly: null,
          elapsed_ms: 0,
        });
      });
      worker.once('exit', (code) => {
        if (pendingMessage) {
          // The worker closed its SQLite handle before exiting; only now is
          // it safe for the caller to remove a temporary database file.
          finish(pendingMessage);
          return;
        }
        finish({
          ok: false,
          code: 'WORKER_EXIT',
          message: `query worker exited with code ${String(code)}`,
          columns: [],
          rows: [],
          row_count: 0,
          truncated: false,
          write_blocked: true,
          sql_readonly: null,
          elapsed_ms: 0,
        });
      });
    });
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const config = ctx.pack.providers.database;
    if (!config) throw new ProviderConfigError('pack has no database provider configuration');
    const params = check.params as unknown as DatabaseCheckParams;
    const profile = config.profiles[params.profile];
    if (!profile) throw new ProviderConfigError(`unknown database profile: ${params.profile}`);
    const started = Date.now();
    let dbPath: string;
    try {
      dbPath = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, profile.path, { mustExist: true });
    } catch (error) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: error instanceof ProviderPermissionError ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR',
        reason: `DB_PATH_REJECTED: ${(error as Error).message}`,
        payload: { profile: params.profile, path: profile.path },
        collection_error: { code: 'DB_PATH_REJECTED', message: (error as Error).message },
        redacted: false,
      });
    }

    const results: QueryResult[] = [];
    for (const query of params.queries) {
      const guard = assertReadOnlySql(query.sql);
      if (!guard.ok) {
        results.push({
          id: query.id ?? 'query',
          sql_sha256: sha256(query.sql),
          ok: false,
          code: 'SQL_REJECTED',
          message: guard.reason,
          columns: [],
          rows: [],
          row_count: 0,
          truncated: false,
          write_blocked: true,
          sql_readonly: null,
          elapsed_ms: 0,
        });
        break;
      }
      const result = await this.runQuery(dbPath, query, profile, ctx);
      results.push(result);
      if (!result.ok) break;
    }

    const failed = results.find((result) => !result.ok);
    const redactedResults = results.map((result) => ({
      ...result,
      rows: redactRows(result.rows, result.columns, profile.redact_columns),
    }));
    const anyRedaction = profile.redact_columns.some((column) =>
      results.some((result) => result.columns.includes(column)),
    );
    const assertions: Array<Record<string, unknown>> = [];
    const failures: string[] = [];
    if (!failed) {
      for (const [index, query] of params.queries.entries()) {
        const result = results[index] as QueryResult;
        const expected = query.expected;
        const item: Record<string, unknown> = { id: result.id, row_count: result.row_count, columns: result.columns };
        let pass = true;
        if (expected) {
          if (expected.row_count !== undefined) {
            const matched = result.row_count === expected.row_count;
            item.expected_row_count = expected.row_count;
            item.row_count_matches = matched;
            pass = pass && matched;
          }
          if (expected.rows_min !== undefined) {
            const matched = result.row_count >= expected.rows_min;
            item.rows_min = expected.rows_min;
            item.rows_min_ok = matched;
            pass = pass && matched;
          }
          if (expected.rows_max !== undefined) {
            const matched = result.row_count <= expected.rows_max;
            item.rows_max = expected.rows_max;
            item.rows_max_ok = matched;
            pass = pass && matched;
          }
          if (expected.columns) {
            const matched = canonicalJson(result.columns) === canonicalJson(expected.columns);
            item.expected_columns = expected.columns;
            item.columns_match = matched;
            pass = pass && matched;
          }
          if (expected.equals) {
            const matched = canonicalJson(result.rows) === canonicalJson(expected.equals);
            item.rows_match = matched;
            item.result_digest = sha256(result.rows);
            pass = pass && matched;
          }
        }
        item.pass = pass;
        assertions.push(item);
        if (!pass) failures.push(`database assertion failed for ${result.id}`);
      }

      for (const compare of params.state_compare ?? []) {
        const before = results.find((result) => result.id === compare.before);
        const after = results.find((result) => result.id === compare.after);
        if (!before || !after) {
          failures.push(`state_compare references missing query: ${compare.before}/${compare.after}`);
          continue;
        }
        const equal = canonicalJson(before.rows) === canonicalJson(after.rows);
        const matched = compare.relation === 'equal' ? equal : !equal;
        assertions.push({
          state_compare: `${compare.before}->${compare.after}`,
          relation: compare.relation,
          equal,
          pass: matched,
        });
        if (!matched) failures.push(`state comparison failed: ${compare.before}->${compare.after} expected ${compare.relation}`);
      }
    }

    const payload = {
      profile: params.profile,
      engine: profile.engine,
      path: relativeSubject(ctx.workspace, dbPath),
      read_only: {
        profile_read_only: profile.read_only,
        connection_readonly: true,
        query_only: true,
        statement_readonly: results.every((result) => result.sql_readonly !== false),
        write_probe_blocked: results.every((result) => result.write_blocked),
        statement_timeout_ms: profile.statement_timeout_ms,
        max_rows: profile.max_rows,
      },
      queries: redactedResults.map((result) => ({
        id: result.id,
        sql_sha256: result.sql_sha256,
        columns: result.columns,
        row_count: result.row_count,
        row_limit_exceeded: result.truncated,
        rows: result.rows.slice(0, 50),
        rows_omitted: Math.max(0, result.rows.length - 50),
        elapsed_ms: result.elapsed_ms,
      })),
      assertions,
      redacted_columns: profile.redact_columns,
      duration_ms: Date.now() - started,
    };

    if (failed) {
      const status =
        failed.code === 'TIMED_OUT' || failed.code === 'ABORTED'
          ? 'TIMED_OUT'
          : failed.code === 'SQL_REJECTED' || failed.code === 'SQL_NOT_READONLY' || failed.code === 'UNDECLARED_SENSITIVE_COLUMN'
            ? 'PERMISSION_DENIED'
            : 'PROVIDER_ERROR';
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: status,
        reason: `${failed.code}: ${failed.message ?? 'database query failed'}`,
        payload,
        collection_error: {
          code: failed.code ?? 'DB_QUERY_FAILED',
          message: failed.message ?? 'database query failed',
        },
        redacted: anyRedaction,
      });
    }
    if (results.some((result) => result.truncated)) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'COMPLETED',
        reason: 'ROW_LIMIT_EXCEEDED: result set exceeded max_rows; full state was not observed',
        payload,
        collection_error: { code: 'ROW_LIMIT_EXCEEDED', message: 'max_rows limit reached' },
        redacted: anyRedaction,
      });
    }

    const passed = failures.length === 0;
    return this.output(ctx, check, {
      result: passed ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: passed ? 'all read-only database assertions passed' : failures.join('; ').slice(0, 2000),
      payload,
      redacted: anyRedaction,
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
      observer: 'assay-database-provider',
      subject: `database:${String(check.params.profile ?? 'unknown')}`,
      observed_at: ctx.now(),
      collection_method: 'database_read_only',
      provenance: 'LOCAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: input.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return { result: input.result, execution_status: input.execution_status, reason: input.reason, observations: [observation] };
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'SQLite read-only provider; connection-level controls enabled per query' };
  }
}