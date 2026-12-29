import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Check, DatabaseProfileConfig, ProviderContext, VerificationPack } from '@assay/core';
import { ProviderConfigError } from '@assay/runtime';
import { DatabaseProvider } from '../src/index.js';

function makeWorkspace(): string {
  return mkdtempSync(path.join(tmpdir(), 'assay-db-test-'));
}

function seed(directory: string): string {
  const dbPath = path.join(directory, 'orders.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orders (id TEXT PRIMARY KEY, state TEXT NOT NULL, amount INTEGER NOT NULL, password TEXT);
    INSERT INTO orders VALUES ('ORD-1', 'paid', 120, 'hunter2');
    INSERT INTO orders VALUES ('ORD-2', 'draft', 50, 'hunter2');
    CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO customers VALUES ('C-1', 'Ada');
  `);
  db.close();
  return dbPath;
}

function makePack(profile: Partial<DatabaseProfileConfig>): VerificationPack {
  return {
    spec_version: '0.2.0',
    pack_id: 'db-test',
    revision: 1,
    task_id: 'db-test',
    task_goal: 'database provider',
    contract_id: 'db-test-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      database: {
        profiles: {
          orders: {
            engine: 'sqlite',
            path: 'orders.db',
            read_only: true,
            statement_timeout_ms: 3000,
            max_rows: 100,
            redact_columns: ['password'],
            ...profile,
          },
        },
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function check(params: Record<string, unknown>): Check {
  return {
    id: 'chk-db',
    criterion_id: 'c1',
    provider: 'database',
    params,
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function context(workspace: string): ProviderContext {
  return {
    workspace,
    allowed_roots: [workspace],
    pack_dir: workspace,
    run_id: 'run_db',
    task_id: 'db-test',
    pack: makePack({}),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

test('database provider runs read-only queries and redacts declared columns', async () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({});
    const result = await provider.collect(
      check({
        profile: 'orders',
        queries: [
          {
            id: 'orders',
            sql: 'SELECT id, state, amount, password FROM orders ORDER BY id',
            expected: {
              row_count: 2,
              columns: ['id', 'state', 'amount', 'password'],
              equals: [
                ['ORD-1', 'paid', 120, 'hunter2'],
                ['ORD-2', 'draft', 50, 'hunter2'],
              ],
            },
          },
        ],
        state_compare: [{ before: 'orders', after: 'orders', relation: 'equal' }],
      }),
      context(workspace),
    );
    assert.equal(result.result, 'PASS', result.reason);
    const payload = result.observations[0]?.payload as {
      queries: Array<{ rows: unknown[][] }>;
      read_only: Record<string, unknown>;
    };
    assert.deepEqual(payload.queries[0]?.rows, [
      ['ORD-1', 'paid', 120, '[REDACTED]'],
      ['ORD-2', 'draft', 50, '[REDACTED]'],
    ]);
    assert.equal(payload.read_only.write_probe_blocked, true);
    assert.equal(result.observations[0]?.redaction_status, 'REDACTED');
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('database provider rejects write statements and multi-statement SQL before execution', () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const ctx = context(workspace);
    for (const sql of [
      'DELETE FROM orders',
      'UPDATE orders SET state = \'paid\'',
      'SELECT 1; DROP TABLE orders',
      'WITH x AS (SELECT 1) INSERT INTO orders VALUES (\'ORD-3\', \'paid\', 1, NULL)',
      'SELECT * INTO backup FROM orders',
      'PRAGMA writable_schema = 1',
      'ATTACH DATABASE \'other.db\' AS other',
    ]) {
      assert.throws(
        () => provider.validate(check({ profile: 'orders', queries: [{ sql }] }), ctx),
        ProviderConfigError,
        sql,
      );
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('database provider refuses to persist undeclared sensitive columns', async () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({ redact_columns: [] });
    const ctx = { ...context(workspace), pack };
    const result = await provider.collect(
      check({ profile: 'orders', queries: [{ id: 'q', sql: 'SELECT password FROM orders' }] }),
      ctx,
    );
    assert.equal(result.result, 'UNKNOWN', result.reason);
    assert.match(result.reason, /UNDECLARED_SENSITIVE_COLUMN/);
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('database provider degrades to UNKNOWN on statement timeout', async () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({ statement_timeout_ms: 50 });
    const ctx = { ...context(workspace), pack };
    const result = await provider.collect(
      check({
        profile: 'orders',
        queries: [
          {
            id: 'slow',
            sql: 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT sum(x) AS total FROM cnt',
          },
        ],
      }),
      ctx,
    );
    assert.equal(result.result, 'UNKNOWN', result.reason);
    assert.match(result.reason, /TIMED_OUT/);
  } finally {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) {
      // A timed-out worker can keep the SQLite handle until process exit on
      // Windows; the temp directory is left to the OS rather than masking the
      // actual assertion.
      const code = (error as { code?: string }).code;
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    }
  }
});

test('database provider degrades to UNKNOWN when max_rows is exceeded', async () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({ max_rows: 1 });
    const ctx = { ...context(workspace), pack };
    const result = await provider.collect(
      check({ profile: 'orders', queries: [{ id: 'q', sql: 'SELECT id FROM orders ORDER BY id' }] }),
      ctx,
    );
    assert.equal(result.result, 'UNKNOWN', result.reason);
    assert.match(result.reason, /ROW_LIMIT_EXCEEDED/);
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('database provider rejects paths outside the workspace', async () => {
  const workspace = makeWorkspace();
  const outside = makeWorkspace();
  seed(outside);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({ path: path.join(outside, 'orders.db') });
    const ctx = { ...context(workspace), pack };
    const result = await provider.collect(
      check({ profile: 'orders', queries: [{ id: 'q', sql: 'SELECT 1 AS one' }] }),
      ctx,
    );
    assert.equal(result.result, 'UNKNOWN', result.reason);
    assert.match(result.reason, /DB_PATH_REJECTED/);
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('database provider compares before/after state and fails a false equality claim', async () => {
  const workspace = makeWorkspace();
  seed(workspace);
  try {
    const provider = new DatabaseProvider();
    const pack = makePack({});
    const ctx = { ...context(workspace), pack };
    const equal = await provider.collect(
      check({
        profile: 'orders',
        queries: [
          { id: 'before', sql: "SELECT state FROM orders WHERE id = 'ORD-1'" },
          { id: 'after', sql: "SELECT state FROM orders WHERE id = 'ORD-1'" },
        ],
        state_compare: [{ before: 'before', after: 'after', relation: 'equal' }],
      }),
      ctx,
    );
    assert.equal(equal.result, 'PASS', equal.reason);
    const different = await provider.collect(
      check({
        profile: 'orders',
        queries: [
          { id: 'before', sql: "SELECT state FROM orders WHERE id = 'ORD-1'" },
          { id: 'after', sql: "SELECT state FROM orders WHERE id = 'ORD-2'" },
        ],
        state_compare: [{ before: 'before', after: 'after', relation: 'equal' }],
      }),
      ctx,
    );
    assert.equal(different.result, 'FAIL', different.reason);
    assert.match(different.reason, /state comparison failed/);
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('read-only SQL guard allows non-reserved identifiers like release as column or CTE names', async () => {
  const { assertReadOnlySql } = await import('../src/database-safety.js');
  assert.equal(assertReadOnlySql('SELECT release FROM deployments').ok, true);
  assert.equal(assertReadOnlySql('WITH release AS (SELECT 1 AS v) SELECT release FROM release').ok, true);
  assert.equal(assertReadOnlySql('SELECT d.release FROM deployments d WHERE d.id = 1').ok, true);
  assert.equal(assertReadOnlySql('RELEASE SAVEPOINT sp1').ok, false);
});
