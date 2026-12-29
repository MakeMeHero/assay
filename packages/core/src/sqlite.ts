import { existsSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

/**
 * Synchronous SQLite wrapper built on Node's built-in `node:sqlite`.
 *
 * Mirrors the small `better-sqlite3` surface Assay uses (prepare/run/get/all/iterate,
 * pragma, exec, transaction with savepoint nesting, close) without any native addon,
 * so the CLI and DSH plugin run identically under system Node and Electron's Node mode.
 */
export interface SqliteDatabaseOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
}

export interface SqlitePragmaOptions {
  simple?: boolean;
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number;
}

function mapSqliteErrorCode(errcode: number): string {
  switch (errcode) {
    case 275:
      return 'SQLITE_CONSTRAINT_CHECK';
    case 787:
      return 'SQLITE_CONSTRAINT_FOREIGNKEY';
    case 1299:
      return 'SQLITE_CONSTRAINT_NOTNULL';
    case 1555:
      return 'SQLITE_CONSTRAINT_PRIMARYKEY';
    case 2067:
      return 'SQLITE_CONSTRAINT_UNIQUE';
    default:
      break;
  }
  switch (errcode & 0xff) {
    case 5:
      return 'SQLITE_BUSY';
    case 6:
      return 'SQLITE_LOCKED';
    case 8:
      return 'SQLITE_READONLY';
    case 14:
      return 'SQLITE_CANTOPEN';
    case 19:
      return 'SQLITE_CONSTRAINT';
    default:
      return 'SQLITE_ERROR';
  }
}

function toSqliteError(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode === 'number') {
    (err as Error & { code?: string }).code = mapSqliteErrorCode(errcode);
  } else {
    const code = (err as { code?: string }).code;
    if (code === undefined || code.startsWith('ERR_')) {
      (err as { code?: string }).code = 'SQLITE_ERROR';
    }
  }
  return err;
}

function sqliteCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw toSqliteError(error);
  }
}

function toSqlInput(value: unknown): SQLInputValue {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value as SQLInputValue;
}

function toSqlParams(params: unknown[]): SQLInputValue[] {
  return params.map(toSqlInput);
}

export class SqliteStatement {
  private readonly statement: StatementSync;

  constructor(statement: StatementSync) {
    this.statement = statement;
    sqliteCall(() => this.statement.setAllowBareNamedParameters(true));
  }

  run(...params: unknown[]): SqliteRunResult {
    return sqliteCall(() => {
      const result = this.statement.run(...toSqlParams(params));
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    });
  }

  get(...params: unknown[]): unknown {
    return sqliteCall(() => {
      const row = this.statement.get(...toSqlParams(params));
      return row === undefined ? undefined : { ...row };
    });
  }

  all(...params: unknown[]): unknown[] {
    return sqliteCall(() => this.statement.all(...toSqlParams(params)).map((row) => ({ ...row })));
  }

  *iterate(...params: unknown[]): IterableIterator<unknown> {
    const iterator = sqliteCall(() => this.statement.iterate(...toSqlParams(params)));
    try {
      for (const row of iterator as Iterable<Record<string, unknown>>) {
        yield { ...row };
      }
    } catch (error) {
      throw toSqliteError(error);
    }
  }
}

export class SqliteDatabase {
  private readonly inner: DatabaseSync;
  private txDepth = 0;
  readonly memory: boolean;
  readonly readonly: boolean;
  readonly name: string;

  constructor(filename: string, options: SqliteDatabaseOptions = {}) {
    this.memory = filename === ':memory:';
    this.readonly = options.readonly === true;
    this.name = filename;
    if (options.fileMustExist && !this.memory && !existsSync(filename)) {
      const error = new Error(`unable to open database file: ${filename}`) as Error & { code?: string };
      error.code = 'SQLITE_CANTOPEN';
      throw error;
    }
    this.inner = sqliteCall(() => new DatabaseSync(filename, { readOnly: this.readonly, open: true }));
  }

  prepare(source: string): SqliteStatement {
    return new SqliteStatement(sqliteCall(() => this.inner.prepare(source)));
  }

  exec(source: string): this {
    sqliteCall(() => this.inner.exec(source));
    return this;
  }

  pragma(source: string, options?: SqlitePragmaOptions): unknown {
    const rows = this.prepare(`PRAGMA ${source}`).all() as Array<Record<string, unknown>>;
    if (options?.simple) {
      const first = rows[0];
      return first === undefined ? undefined : Object.values(first)[0];
    }
    return rows;
  }

  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult {
    return (...args: TArgs): TResult => {
      const depth = this.txDepth;
      this.txDepth += 1;
      const savepoint = `assay_tx_${depth}`;
      try {
        if (depth === 0) this.exec('BEGIN');
        else this.exec(`SAVEPOINT ${savepoint}`);
        try {
          const result = fn(...args);
          if (depth === 0) this.exec('COMMIT');
          else this.exec(`RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          try {
            if (depth === 0) this.exec('ROLLBACK');
            else {
              this.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              this.exec(`RELEASE SAVEPOINT ${savepoint}`);
            }
          } catch {
            // Keep the original failure.
          }
          throw error;
        }
      } finally {
        this.txDepth -= 1;
      }
    };
  }

  close(): void {
    if (this.inner.isOpen) this.inner.close();
  }
}
