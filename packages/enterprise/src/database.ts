import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from '@assay/storage';
import { Pool, type PoolClient, type QueryResult } from 'pg';

/**
 * SQL adapter for the enterprise control plane.
 *
 * The store's business logic is engine-agnostic. SQLite keeps the synchronous
 * better-sqlite3 connection behind a promise interface; PostgreSQL uses a pool
 * with connection-scoped transactions. The adapter never sees or persists
 * bearer tokens or lease plaintext.
 */
export interface EnterpriseDbStatement {
  get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<{ changes: number }>;
}

export interface EnterpriseDatabase {
  readonly dialect: 'sqlite' | 'postgres';
  prepare(sql: string): EnterpriseDbStatement;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

export class SqliteEnterpriseDatabase implements EnterpriseDatabase {
  readonly dialect = 'sqlite' as const;
  private readonly transactions = new AsyncLocalStorage<number>();
  private savepointCounter = 0;
  private transactionTail: Promise<void> = Promise.resolve();

  constructor(
    readonly store: Store,
    private readonly ownsStore = false,
  ) {}

  prepare(sql: string): EnterpriseDbStatement {
    const statement = this.store.db.prepare(sql);
    return {
      get: async <T>(...params: unknown[]): Promise<T | undefined> =>
        statement.get(...params) as T | undefined,
      all: async <T>(...params: unknown[]): Promise<T[]> => statement.all(...params) as T[],
      run: async (...params: unknown[]): Promise<{ changes: number }> => ({
        changes: asNumber(statement.run(...params).changes),
      }),
    };
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const depth = this.transactions.getStore();
    if (depth !== undefined) {
      const savepoint = `assay_sp_${depth}_${(this.savepointCounter += 1)}`;
      this.store.db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = await this.transactions.run(depth + 1, fn);
        this.store.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.store.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.store.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // The outer transaction decides the final state.
        }
        throw error;
      }
    }
    // One better-sqlite3 connection cannot host two concurrent top-level
    // transactions. Queue them; nested calls use savepoints above.
    let release: () => void = () => undefined;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.transactionTail;
    this.transactionTail = previous.then(() => turn, () => turn);
    await previous.catch(() => undefined);
    try {
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.transactions.run(0, fn);
        this.store.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.store.db.exec('ROLLBACK');
        } catch {
          // Preserve the original error.
        }
        throw error;
      }
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    if (this.ownsStore) this.store.close();
  }
}

function toPostgresPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
}

/**
 * Align PostgreSQL row values with the SQLite row shape the store expects:
 * timestamps become ISO strings, jsonb becomes its JSON text and BIGSERIAL
 * ids become numbers.
 */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      normalized[key] = value.toISOString();
    } else if (key.endsWith('_json') && value !== null && typeof value !== 'string') {
      normalized[key] = JSON.stringify(value);
    } else if (key === 'id' && typeof value === 'string' && /^\d+$/.test(value)) {
      normalized[key] = Number(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}

export class PostgresEnterpriseDatabase implements EnterpriseDatabase {
  readonly dialect = 'postgres' as const;
  private readonly transactions = new AsyncLocalStorage<PoolClient>();

  private constructor(private readonly pool: Pool) {}

  static async open(
    connectionString: string,
    options: { max?: number; ssl?: boolean } = {},
  ): Promise<PostgresEnterpriseDatabase> {
    if (!connectionString.trim()) throw new Error('PostgreSQL connection string is empty');
    const pool = new Pool({
      connectionString,
      max: options.max ?? 8,
      application_name: 'assay-enterprise-control-plane',
      ssl: options.ssl === true ? { rejectUnauthorized: true } : undefined,
    });
    const database = new PostgresEnterpriseDatabase(pool);
    try {
      await database.assertSchema();
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
    return database;
  }

  private async assertSchema(): Promise<void> {
    const result = await this.pool.query<{ tenants: string | null; audit: string | null }>(
      "SELECT to_regclass('public.tenants')::text AS tenants, to_regclass('public.enterprise_audit')::text AS audit",
    );
    const row = result.rows[0];
    if (!row?.tenants || !row.audit) {
      throw new Error(
        'enterprise schema is missing; apply packages/enterprise/sql/postgres.sql before starting the control plane',
      );
    }
  }

  private async query(sql: string, params: unknown[]): Promise<QueryResult<Record<string, unknown>>> {
    const executor = this.transactions.getStore() ?? this.pool;
    return await executor.query<Record<string, unknown>>(sql, params);
  }

  prepare(sql: string): EnterpriseDbStatement {
    const text = toPostgresPlaceholders(sql);
    return {
      get: async <T>(...params: unknown[]): Promise<T | undefined> => {
        const result = await this.query(text, params);
        const row = result.rows[0];
        return row ? (normalizeRow(row) as T) : undefined;
      },
      all: async <T>(...params: unknown[]): Promise<T[]> => {
        const result = await this.query(text, params);
        return result.rows.map((row) => normalizeRow(row) as T);
      },
      run: async (...params: unknown[]): Promise<{ changes: number }> => {
        const result = await this.query(text, params);
        return { changes: result.rowCount ?? 0 };
      },
    };
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transactions.getStore()) return await fn();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.transactions.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}