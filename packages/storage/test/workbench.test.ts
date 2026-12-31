import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { sha256 } from '@assay/core';
import { StorageError, Store, normalizeTurnVerificationInput } from '../src/index.js';

function expectStorageError(action: () => unknown, code: string): void {
  assert.throws(
    action,
    (error) => error instanceof StorageError && error.code === code,
    `expected StorageError ${code}`,
  );
}

test('migration 8 creates the turn_verifications ledger table', () => {
  const store = new Store(':memory:');
  try {
    const migration = store.db
      .prepare('SELECT MAX(version) AS version FROM schema_migrations')
      .get() as { version: number };
    assert.equal(migration.version, 10);
    const table = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_verifications'")
      .get() as { name: string } | undefined;
    assert.equal(table?.name, 'turn_verifications');
    const runIndexes = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs'")
      .all() as Array<{ name: string }>;
    assert.ok(runIndexes.map((row) => row.name).includes('idx_runs_started_at'));
    const indexes = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'turn_verifications'")
      .all() as Array<{ name: string }>;
    const names = indexes.map((row) => row.name);
    assert.ok(names.includes('idx_turn_verifications_created'));
    assert.ok(names.includes('idx_turn_verifications_verdict'));
    assert.ok(names.includes('idx_turn_verifications_session'));
    assert.ok(names.includes('idx_turn_verifications_project'));
  } finally {
    store.close();
  }
});

test('turn verification normalization applies defaults, bounds text and derives stable ids', () => {
  const projectRoot = path.resolve('workbench-fixture-project');
  const raw = {
    host: 'deepseek-harness',
    kind: 'answer',
    verdict: 'UNKNOWN',
    question: '  How do I verify the build?  ',
    session_id: '  session-1  ',
    turn: 3,
    attempt: 0,
    turn_start_seq: 12,
    answer_verdict: 'FAILED',
    answer_status: 'JUDGE_REQUIRED',
    missing_conditions: [
      {
        check_id: '  check-maintainer-test  ',
        reason: `  ${'r'.repeat(600)}  `,
        evidence_refs: ['  ev_1  ', '', 'ev_2'],
      },
    ],
    summary: 's'.repeat(600),
    duration_ms: 1500,
    occurred_at: '2026-12-20T10:00:00+08:00',
  };
  const first = normalizeTurnVerificationInput(raw, {
    defaultProjectRoot: projectRoot,
    now: '2026-12-20T00:00:00.000Z',
  });
  assert.equal(first.project_root, projectRoot);
  assert.equal(first.workspace, null);
  assert.equal(first.mode, 'audit');
  assert.equal(first.read_only, false);
  assert.equal(first.enforced, false);
  assert.equal(first.action, null);
  assert.equal(first.completion_request_id, null);
  assert.equal(first.run_id, null);
  assert.equal(first.answer_run_id, null);
  assert.equal(first.question, 'How do I verify the build?');
  assert.equal(first.question_digest, sha256('How do I verify the build?'));
  assert.equal(first.session_id, 'session-1');
  assert.equal(first.created_at, '2026-12-20T02:00:00.000Z');
  assert.equal(first.summary?.length, 500);
  assert.equal(first.missing_conditions.length, 1);
  assert.equal(first.missing_conditions[0]?.check_id, 'check-maintainer-test');
  assert.equal(first.missing_conditions[0]?.reason?.length, 500);
  assert.deepEqual(first.missing_conditions[0]?.evidence_refs, ['ev_1', 'ev_2']);
  assert.match(first.record_id, /^wv_[0-9a-f]{32}$/);

  const second = normalizeTurnVerificationInput(raw, {
    defaultProjectRoot: projectRoot,
    now: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(second.record_id, first.record_id);
  const laterOccurrence = normalizeTurnVerificationInput(
    { ...raw, occurred_at: '2026-12-20T12:00:00Z' },
    { defaultProjectRoot: projectRoot, now: '2026-12-20T00:00:00.000Z' },
  );
  assert.equal(laterOccurrence.record_id, first.record_id);

  const differentSession = normalizeTurnVerificationInput({ ...raw, session_id: 'session-2' }, {
    defaultProjectRoot: projectRoot,
    now: '2026-12-20T00:00:00.000Z',
  });
  assert.notEqual(differentSession.record_id, first.record_id);

  const defaults = normalizeTurnVerificationInput(
    {
      host: 'deepseek-harness',
      project_root: 'relative-project',
      kind: 'pack',
      verdict: 'PASS',
    },
    { defaultProjectRoot: projectRoot, now: '2026-12-20T03:00:00.000Z' },
  );
  assert.equal(defaults.project_root, path.resolve(projectRoot, 'relative-project'));
  assert.equal(defaults.question, null);
  assert.equal(defaults.question_digest, null);
  assert.equal(defaults.created_at, '2026-12-20T03:00:00.000Z');
  assert.deepEqual(defaults.missing_conditions, []);
  assert.equal(defaults.mode, 'audit');
  assert.equal(defaults.verdict, 'PASS');
});

test('turn verification normalization rejects invalid payloads with TURN_VERIFICATION_INVALID', () => {
  const base = { host: 'deepseek-harness', kind: 'pack', verdict: 'PASS' };
  expectStorageError(() => normalizeTurnVerificationInput(null), 'TURN_VERIFICATION_INVALID');
  expectStorageError(() => normalizeTurnVerificationInput([]), 'TURN_VERIFICATION_INVALID');
  expectStorageError(
    () => normalizeTurnVerificationInput({ kind: 'pack', verdict: 'PASS' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(() => normalizeTurnVerificationInput(base), 'TURN_VERIFICATION_INVALID');
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, kind: 'weird' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, verdict: 'MAYBE' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, answer_verdict: 'MAYBE' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, turn: -1 }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, duration_ms: 1.5 }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, read_only: 'yes' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () => normalizeTurnVerificationInput({ ...base, occurred_at: 'not-a-date' }, { defaultProjectRoot: '/tmp' }),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () =>
      normalizeTurnVerificationInput(
        { ...base, missing_conditions: [{ check_id: 42 }] },
        { defaultProjectRoot: '/tmp' },
      ),
    'TURN_VERIFICATION_INVALID',
  );
  expectStorageError(
    () =>
      normalizeTurnVerificationInput(
        { ...base, missing_conditions: 'nope' },
        { defaultProjectRoot: '/tmp' },
      ),
    'TURN_VERIFICATION_INVALID',
  );
});

test('upsertTurnVerification records, dedupes unchanged payloads and updates in place', () => {
  const store = new Store(':memory:');
  try {
    const projectRoot = path.resolve('workbench-store-project');
    const base = {
      host: 'deepseek-harness',
      project_root: projectRoot,
      session_id: 'session-1',
      turn: 1,
      attempt: 0,
      turn_start_seq: 4,
      question: 'Do the thing?',
      completion_request_id: 'crq-1',
      run_id: 'run-1',
      kind: 'pack',
      read_only: false,
      mode: 'enforce',
      verdict: 'FAILED',
      action: 'deny_continue',
      enforced: true,
      completion_status: 'REQUESTED',
      summary: '1 check failed',
      missing_conditions: [{ check_id: 'check-maintainer-test', reason: 'tests failed' }],
      duration_ms: 1200,
      occurred_at: '2026-12-20T10:00:00Z',
    };
    const first = store.upsertTurnVerification(base, { now: '2026-12-20T10:00:01.000Z' });
    assert.equal(first.status, 'recorded');
    assert.equal(first.record.created_at, '2026-12-20T10:00:00.000Z');
    assert.equal(first.record.updated_at, '2026-12-20T10:00:01.000Z');
    assert.equal(first.record.verdict, 'FAILED');
    assert.equal(first.record.enforced, true);
    assert.equal(first.record.missing_conditions.length, 1);
    assert.match(first.record.record_id, /^wv_[0-9a-f]{32}$/);

    const unchanged = store.upsertTurnVerification(
      { ...base, question: '  Do the thing?  ', missing_conditions: [{ check_id: 'check-maintainer-test', reason: ' tests failed ' }] },
      { now: '2026-12-20T10:00:02.000Z' },
    );
    assert.equal(unchanged.status, 'unchanged');
    assert.equal(unchanged.record.updated_at, '2026-12-20T10:00:01.000Z');
    assert.equal(store.listTurnVerifications().length, 1);

    const updated = store.upsertTurnVerification(
      { ...base, verdict: 'PASS', action: 'allow', missing_conditions: [], summary: 'all checks passed', duration_ms: 900 },
      { now: '2026-12-20T10:00:05.000Z' },
    );
    assert.equal(updated.status, 'updated');
    assert.equal(updated.record.record_id, first.record.record_id);
    assert.equal(updated.record.created_at, '2026-12-20T10:00:00.000Z');
    assert.equal(updated.record.updated_at, '2026-12-20T10:00:05.000Z');
    assert.equal(updated.record.verdict, 'PASS');
    assert.equal(updated.record.action, 'allow');
    assert.deepEqual(updated.record.missing_conditions, []);
    assert.equal(updated.record.duration_ms, 900);
    assert.equal(store.listTurnVerifications().length, 1);

    const defaulted = store.upsertTurnVerification(
      { host: 'deepseek-harness', project_root: 'nested-project', kind: 'answer', verdict: 'UNKNOWN' },
      { now: '2026-12-20T11:00:00.000Z', defaultProjectRoot: projectRoot },
    );
    assert.equal(defaulted.status, 'recorded');
    assert.equal(defaulted.record.project_root, path.resolve(projectRoot, 'nested-project'));
    assert.equal(defaulted.record.mode, 'audit');
    assert.equal(defaulted.record.read_only, false);
  } finally {
    store.close();
  }
});

test('listTurnVerifications filters, orders and paginates ledger rows', () => {
  const store = new Store(':memory:');
  try {
    const projectA = path.resolve('workbench-project-a');
    const projectB = path.resolve('workbench-project-b');
    const seed = [
      { at: '2026-12-18T09:00:00Z', verdict: 'PASS', kind: 'pack', project_root: projectA, session_id: 's-a' },
      { at: '2026-12-19T09:00:00Z', verdict: 'FAILED', kind: 'answer', project_root: projectA, session_id: 's-a' },
      { at: '2026-12-20T09:00:00Z', verdict: 'FAILED', kind: 'pack', project_root: projectB, session_id: 's-b' },
      { at: '2026-12-20T10:00:00Z', verdict: 'UNKNOWN', kind: 'pack', project_root: projectA, session_id: null },
    ];
    for (const [index, item] of seed.entries()) {
      store.upsertTurnVerification(
        {
          host: 'deepseek-harness',
          project_root: item.project_root,
          session_id: item.session_id,
          turn: index,
          kind: item.kind,
          verdict: item.verdict,
          question: `Question ${index}`,
          occurred_at: item.at,
        },
        { now: '2026-12-20T12:00:00.000Z' },
      );
    }
    const all = store.listTurnVerifications();
    assert.equal(all.length, 4);
    assert.deepEqual(
      all.map((record) => record.created_at),
      [
        '2026-12-20T10:00:00.000Z',
        '2026-12-20T09:00:00.000Z',
        '2026-12-19T09:00:00.000Z',
        '2026-12-18T09:00:00.000Z',
      ],
    );
    assert.equal(store.listTurnVerifications({ verdict: 'FAILED' }).length, 2);
    assert.equal(store.listTurnVerifications({ kind: 'answer' }).length, 1);
    assert.equal(store.listTurnVerifications({ projectRoot: projectA }).length, 3);
    assert.equal(store.listTurnVerifications({ sessionId: 's-b' }).length, 1);
    assert.equal(store.listTurnVerifications({ from: '2026-12-20T00:00:00.000Z' }).length, 2);
    assert.equal(store.listTurnVerifications({ to: '2026-12-19T23:59:59.000Z' }).length, 2);
    const page = store.listTurnVerifications({ limit: 2, offset: 1 });
    assert.deepEqual(
      page.map((record) => record.created_at),
      ['2026-12-20T09:00:00.000Z', '2026-12-19T09:00:00.000Z'],
    );
    const offsetOnly = store.listTurnVerifications({ offset: 2 });
    assert.equal(offsetOnly.length, 2);
    expectStorageError(() => store.listTurnVerifications({ limit: -1 }), 'TURN_VERIFICATION_QUERY_INVALID');
    expectStorageError(() => store.listTurnVerifications({ offset: 1.5 }), 'TURN_VERIFICATION_QUERY_INVALID');
  } finally {
    store.close();
  }
});
