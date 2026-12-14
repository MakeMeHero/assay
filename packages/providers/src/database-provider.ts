import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { Client } from 'pg';
import {
  canonicalJson,
  sha256,
  type Check,
  type CheckOutput,
  type DatabaseProfileConfig,
  type EvidenceProvider,
  type PostgresConnectionConfig,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { assertReadOnlySql, isSensitiveColumn } from './database-safety.js';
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

function postgresErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function postgresErrorMessage(error: unknown): string {
  return String(error instanceof Error ? error.message : error).slice(0, 2000);
}

interface PostgresRoleAudit {
  ok: boolean;
  error: string | null;
  role: string;
  attributes: Record<string, boolean>;
  databaseCreate: boolean;
  databaseTemp: boolean;
  schemaCreate: boolean;
  writableTables: number;
  writableSequences: number;
  sessionReadOnly: boolean;
  minimal: boolean;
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
        'PostgreSQL role attributes, table/sequence write grants and session read-only state',
      ],
      operations: ['SELECT', 'WITH'],
      required_permissions: [
        'read-only database file or read-only database role',
        'query_only / default_transaction_read_only session',
        'workspace-relative database path or environment-supplied connection secret',
      ],
      read_only: true,
      network_access: true,
      side_effects: ['NONE'],
      timeout_and_retry: 'each statement is bounded by statement_timeout_ms; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'SQLite and PostgreSQL are implemented engines; MySQL and other servers are not',
        'multi-statement SQL, write keywords and side-effect functions are rejected before execution',
        'connection-level read-only is enforced independently of the SQL text guard',
        'rows beyond max_rows are not read; the result degrades to UNKNOWN',
        'sensitive columns must be declared in redact_columns or the payload is not persisted',
        'embedded SQLite has no account/role model; only PostgreSQL gets real role verification',
        'PostgreSQL credentials are read from an environment variable and are never persisted',
        'the PostgreSQL write probe runs in a rolled-back transaction and is reported, not hidden',
        'SQLite timeout enforcement during row iteration may hold the file handle until process exit',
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
    if (profile.engine === 'sqlite') {
      if (typeof profile.path !== 'string' || profile.path.length === 0) {
        throw new ProviderConfigError('sqlite database profile requires path');
      }
      if (profile.connection !== undefined) {
        throw new ProviderConfigError('sqlite database profile must not declare connection');
      }
    } else if (profile.engine === 'postgres') {
      const connection = profile.connection;
      if (!connection) throw new ProviderConfigError('postgres database profile requires connection');
      if (profile.path !== undefined) {
        throw new ProviderConfigError('postgres database profile must not declare path');
      }
      for (const field of ['host', 'database', 'user', 'password_env'] as const) {
        if (typeof connection[field] !== 'string' || connection[field].length === 0) {
          throw new ProviderConfigError(`postgres connection requires ${field}`);
        }
      }
      if (!Number.isInteger(connection.port) || connection.port <= 0 || connection.port > 65535) {
        throw new ProviderConfigError('postgres connection requires a valid port');
      }
    } else {
      throw new ProviderConfigError(`unsupported database engine: ${String(profile.engine)}`);
    }
    if (!Number.isInteger(profile.statement_timeout_ms) || profile.statement_timeout_ms <= 0) {
      throw new ProviderConfigError('database profile requires a positive statement_timeout_ms');
    }
    if (!Number.isInteger(profile.max_rows) || profile.max_rows <= 0) {
      throw new ProviderConfigError('database profile requires a positive max_rows');
    }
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
    if (profile.engine === 'postgres') {
      return this.collectPostgres(check, ctx, params, profile, started);
    }
    return this.collectSqlite(check, ctx, params, profile, started);
  }

  private async collectSqlite(
    check: Check,
    ctx: ProviderContext,
    params: DatabaseCheckParams,
    profile: DatabaseProfileConfig,
    started: number,
  ): Promise<CheckOutput> {
    const profilePath = profile.path;
    if (typeof profilePath !== 'string' || profilePath.length === 0) {
      throw new ProviderConfigError('sqlite database profile requires path');
    }
    let dbPath: string;
    try {
      dbPath = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, profilePath, { mustExist: true });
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

    return this.finalize(
      ctx,
      check,
      params,
      profile,
      results,
      relativeSubject(ctx.workspace, dbPath),
      {
        engine: 'sqlite',
        profile_read_only: profile.read_only,
        connection_readonly: true,
        query_only: true,
        statement_readonly: results.every((result) => result.sql_readonly !== false),
        write_probe_blocked: results.every((result) => result.write_blocked),
        statement_timeout_ms: profile.statement_timeout_ms,
        max_rows: profile.max_rows,
      },
      started,
    );
  }

  private async collectPostgres(
    check: Check,
    ctx: ProviderContext,
    params: DatabaseCheckParams,
    profile: DatabaseProfileConfig,
    started: number,
  ): Promise<CheckOutput> {
    const connection = profile.connection as PostgresConnectionConfig;
    const target = `${connection.database}@${connection.host}:${connection.port}`;
    const basePayload: Record<string, unknown> = {
      profile: params.profile,
      engine: profile.engine,
      target,
    };
    if (ctx.signal.aborted) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'TIMED_OUT',
        reason: 'ABORTED: check aborted before database connection',
        payload: basePayload,
        collection_error: { code: 'ABORTED', message: 'check aborted before database connection' },
      });
    }
    const password = process.env[connection.password_env];
    if (!password) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `DB_CREDENTIAL_MISSING: environment variable ${connection.password_env} is not set`,
        payload: { ...basePayload, password_env: connection.password_env },
        collection_error: { code: 'DB_CREDENTIAL_MISSING', message: `environment variable ${connection.password_env} is not set` },
      });
    }

    const client = new Client({
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password,
      ssl: connection.ssl === true ? { rejectUnauthorized: true } : undefined,
      application_name: 'assay-readonly',
      connectionTimeoutMillis: Math.min(profile.statement_timeout_ms, 10_000),
    });
    try {
      await client.connect();
    } catch (error) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `DB_CONNECT_FAILED: ${postgresErrorMessage(error)}`,
        payload: basePayload,
        collection_error: { code: 'DB_CONNECT_FAILED', message: postgresErrorMessage(error) },
      });
    }

    try {
      await client.query('SET default_transaction_read_only = on');
      await client.query(`SET statement_timeout = ${Math.trunc(profile.statement_timeout_ms)}`);
      await client.query(`SET lock_timeout = ${Math.min(Math.trunc(profile.statement_timeout_ms), 2000)}`);
      await client.query(`SET idle_in_transaction_session_timeout = ${Math.trunc(profile.statement_timeout_ms)}`);

      const audit = await this.auditPostgresRole(client);
      if (!audit.ok) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: `DB_ROLE_AUDIT_FAILED: ${audit.error ?? 'role audit failed'}`,
          payload: basePayload,
          collection_error: { code: 'DB_ROLE_AUDIT_FAILED', message: audit.error ?? 'role audit failed' },
        });
      }
      const probe = await this.probePostgresWrite(client);
      if (!probe.session_restored) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: 'DB_READONLY_SESSION_NOT_RESTORED: write probe could not restore the read-only session',
          payload: { ...basePayload, write_probe: probe },
          collection_error: {
            code: 'DB_READONLY_SESSION_NOT_RESTORED',
            message: 'write probe could not restore the read-only session',
          },
        });
      }
      const readOnly: Record<string, unknown> = {
        engine: 'postgres',
        profile_read_only: profile.read_only,
        session_default_transaction_read_only: audit.sessionReadOnly,
        role: audit.role,
        role_attributes: audit.attributes,
        database_create: audit.databaseCreate,
        database_temp: audit.databaseTemp,
        schema_create: audit.schemaCreate,
        writable_tables: audit.writableTables,
        writable_sequences: audit.writableSequences,
        role_minimal: audit.minimal,
        write_probe_attempted: probe.attempted,
        write_probe_blocked: probe.blocked,
        write_probe_code: probe.code,
        write_probe_session_restored: probe.session_restored,
        statement_timeout_ms: profile.statement_timeout_ms,
        lock_timeout_ms: Math.min(profile.statement_timeout_ms, 2000),
        max_rows: profile.max_rows,
      };
      if (!audit.minimal || !probe.blocked) {
        return this.output(ctx, check, {
          result: 'FAIL',
          execution_status: 'COMPLETED',
          reason:
            'DB_READONLY_ROLE_NOT_MINIMAL: the configured role holds write-capable attributes, grants or the write probe succeeded',
          payload: { ...basePayload, read_only: readOnly, write_probe_message: probe.message },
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
        const result = await this.runPostgresQuery(client, query, profile, ctx);
        results.push(result);
        if (!result.ok) break;
      }

      return this.finalize(ctx, check, params, profile, results, target, readOnly, started);
    } catch (error) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `DB_POSTGRES_ERROR: ${postgresErrorMessage(error)}`,
        payload: basePayload,
        collection_error: { code: 'DB_POSTGRES_ERROR', message: postgresErrorMessage(error) },
      });
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async auditPostgresRole(client: Client): Promise<PostgresRoleAudit> {
    const failed = (error: string): PostgresRoleAudit => ({
      ok: false,
      error,
      role: '',
      attributes: {},
      databaseCreate: true,
      databaseTemp: true,
      schemaCreate: true,
      writableTables: -1,
      writableSequences: -1,
      sessionReadOnly: false,
      minimal: false,
    });
    try {
      const roleResult = await client.query<{
        role: string;
        rolsuper: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        rolbypassrls: boolean;
        rolreplication: boolean;
      }>({
        text: `SELECT current_user::text AS role,
                      rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication
                 FROM pg_roles
                WHERE rolname = current_user`,
      });
      const row = roleResult.rows[0];
      if (!row) return failed('current role was not found in pg_roles');
      const attributes = {
        rolsuper: row.rolsuper === true,
        rolcreaterole: row.rolcreaterole === true,
        rolcreatedb: row.rolcreatedb === true,
        rolbypassrls: row.rolbypassrls === true,
        rolreplication: row.rolreplication === true,
      };
      const privilegeResult = await client.query<{
        session_read_only: string;
        database_create: boolean;
        database_temp: boolean;
        schema_create: boolean;
      }>({
        text: `SELECT current_setting('default_transaction_read_only') AS session_read_only,
                      has_database_privilege(current_user, current_database(), 'CREATE') AS database_create,
                      has_database_privilege(current_user, current_database(), 'TEMP') AS database_temp,
                      has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create`,
      });
      const privileges = privilegeResult.rows[0];
      if (!privileges) return failed('role privilege audit returned no row');
      const tableResult = await client.query<{ writable_tables: number }>({
        text: `SELECT count(*)::int AS writable_tables
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                  AND c.relkind IN ('r', 'p')
                  AND (has_table_privilege(current_user, c.oid, 'INSERT')
                    OR has_table_privilege(current_user, c.oid, 'UPDATE')
                    OR has_table_privilege(current_user, c.oid, 'DELETE')
                    OR has_table_privilege(current_user, c.oid, 'TRUNCATE'))`,
      });
      const sequenceResult = await client.query<{ writable_sequences: number }>({
        text: `SELECT count(*)::int AS writable_sequences
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                  AND c.relkind = 'S'
                  AND has_sequence_privilege(current_user, c.oid, 'UPDATE')`,
      });
      const sessionReadOnly = privileges.session_read_only === 'on';
      const databaseCreate = privileges.database_create === true;
      const databaseTemp = privileges.database_temp === true;
      const schemaCreate = privileges.schema_create === true;
      const writableTables = Number(tableResult.rows[0]?.writable_tables ?? -1);
      const writableSequences = Number(sequenceResult.rows[0]?.writable_sequences ?? -1);
      const minimal =
        Object.values(attributes).every((value) => !value) &&
        !databaseCreate &&
        !databaseTemp &&
        !schemaCreate &&
        writableTables === 0 &&
        writableSequences === 0 &&
        sessionReadOnly;
      return {
        ok: true,
        error: null,
        role: row.role,
        attributes,
        databaseCreate,
        databaseTemp,
        schemaCreate,
        writableTables,
        writableSequences,
        sessionReadOnly,
        minimal,
      };
    } catch (error) {
      return failed(postgresErrorMessage(error));
    }
  }

  private async probePostgresWrite(client: Client): Promise<{
    attempted: boolean;
    blocked: boolean;
    code: string | null;
    message: string | null;
    session_restored: boolean;
  }> {
    let attempted = false;
    let sessionWritable = false;
    let blocked = false;
    let code: string | null = null;
    let message: string | null = null;
    try {
      // A transaction's read-only mode is fixed when it begins, so SET LOCAL
      // inside BEGIN cannot enable the probe. Open the session for the probe,
      // then restore it before any observation query runs.
      await client.query('SET default_transaction_read_only = off');
      sessionWritable = true;
      await client.query('BEGIN');
      attempted = true;
      const probeName = `assay_readonly_probe_${process.pid}_${Date.now()}`;
      try {
        await client.query(`CREATE TABLE public.${probeName} (x integer)`);
        blocked = false;
        message = 'write probe unexpectedly succeeded; the transaction will be rolled back';
      } catch (error) {
        blocked = true;
        code = postgresErrorCode(error) ?? 'UNKNOWN';
        message = postgresErrorMessage(error);
      }
    } catch (error) {
      code = postgresErrorCode(error);
      message = postgresErrorMessage(error);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      if (sessionWritable) {
        await client.query('SET default_transaction_read_only = on').catch(() => undefined);
      }
    }
    let sessionRestored = false;
    try {
      const state = await client.query<{ default_transaction_read_only: string }>({
        text: 'SHOW default_transaction_read_only',
      });
      sessionRestored = state.rows[0]?.default_transaction_read_only === 'on';
    } catch {
      sessionRestored = false;
    }
    return { attempted, blocked, code, message, session_restored: sessionRestored };
  }

  private async runPostgresQuery(
    client: Client,
    query: DatabaseQuerySpec,
    profile: DatabaseProfileConfig,
    context: ProviderContext,
  ): Promise<QueryResult> {
    const id = query.id ?? 'query';
    const sqlDigest = sha256(query.sql);
    const failed = (code: string, message: string, elapsedMs = 0): QueryResult => ({
      id,
      sql_sha256: sqlDigest,
      ok: false,
      code,
      message,
      columns: [],
      rows: [],
      row_count: 0,
      truncated: false,
      write_blocked: true,
      sql_readonly: null,
      elapsed_ms: elapsedMs,
    });
    if (context.signal.aborted) return failed('ABORTED', 'check aborted before query start');
    const stripped = query.sql.trim().replace(/;+\s*$/, '');
    const wrapped = `SELECT * FROM (${stripped}) AS assay_readonly_query LIMIT ${profile.max_rows + 1}`;
    const started = Date.now();
    try {
      const result = await client.query({
        text: wrapped,
        values: query.params ?? [],
        rowMode: 'array',
      });
      const columns = result.fields.map((field) => field.name);
      if (columns.length > (profile.max_columns ?? 256)) {
        return failed(
          'COLUMN_LIMIT_EXCEEDED',
          `result has ${columns.length} columns, limit ${profile.max_columns ?? 256}`,
          Date.now() - started,
        );
      }
      const undeclared = columns.find(
        (column) => isSensitiveColumn(column) && !profile.redact_columns.includes(column),
      );
      if (undeclared) {
        return failed(
          'UNDECLARED_SENSITIVE_COLUMN',
          `sensitive column ${undeclared} is not listed in redact_columns`,
          Date.now() - started,
        );
      }
      const allRows = result.rows as unknown[][];
      const truncated = allRows.length > profile.max_rows;
      const rows = truncated ? allRows.slice(0, profile.max_rows) : allRows;
      return {
        id,
        sql_sha256: sqlDigest,
        ok: true,
        code: null,
        message: null,
        columns,
        rows,
        row_count: rows.length,
        truncated,
        write_blocked: true,
        sql_readonly: true,
        elapsed_ms: Date.now() - started,
      };
    } catch (error) {
      const pgCode = postgresErrorCode(error);
      const code =
        pgCode === '57014'
          ? 'TIMED_OUT'
          : pgCode === '25006' || pgCode === '42501'
            ? 'DB_PERMISSION_DENIED'
            : 'SQL_ERROR';
      return failed(code, `[${pgCode ?? 'UNKNOWN'}] ${postgresErrorMessage(error)}`, Date.now() - started);
    }
  }

  private finalize(
    ctx: ProviderContext,
    check: Check,
    params: DatabaseCheckParams,
    profile: DatabaseProfileConfig,
    results: QueryResult[],
    pathLabel: string,
    readOnly: Record<string, unknown>,
    started: number,
  ): CheckOutput {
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
      path: pathLabel,
      read_only: readOnly,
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
          : failed.code === 'SQL_REJECTED' ||
              failed.code === 'SQL_NOT_READONLY' ||
              failed.code === 'UNDECLARED_SENSITIVE_COLUMN' ||
              failed.code === 'DB_PERMISSION_DENIED'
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
    return {
      available: true,
      details: 'SQLite/PostgreSQL read-only provider; connection-level controls and PostgreSQL role audit enabled per check',
    };
  }
}