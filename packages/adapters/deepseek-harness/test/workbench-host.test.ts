import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  createWorkbenchOverviewHandler,
  parseWorkbenchOverviewRequest,
  registerWorkbenchHostRoute,
  writeWorkbenchProjectRegistry,
  type AssayProcessResult,
  type CordisContextLike,
  type DshConfig,
  type DshLogger,
  type DshRuntime,
  type WorkbenchHttpRequest,
} from '../src/index.js';

type KindKey = 'pack' | 'answer' | 'gate_fault' | 'conflict' | 'refused';

interface SyntheticSpec {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  by_kind?: Partial<Record<KindKey, { total: number; pass: number; failed: number; unknown: number }>>;
  daily?: Array<{ date: string; total: number; pass?: number; failed?: number; unknown?: number }>;
  by_project?: Array<{
    project_root: string;
    name: string;
    total: number;
    pass: number;
    failed: number;
    unknown: number;
  }>;
  failure_reasons?: Array<{ key: string; count: number }>;
  average_duration_ms?: number | null;
  duration_samples?: number;
  sessions?: number;
  records?: Array<Record<string, unknown>>;
}

function makeConfig(overrides: Partial<DshConfig> = {}): DshConfig {
  return {
    assay_cli: 'assay-cli.js',
    assay_command: null,
    node: 'node',
    project_root: '/project',
    task_id: 'dsh-host-task',
    pack: 'pack.yaml',
    workspace: '.',
    mode: 'audit',
    repo_id: 'default',
    timeout_seconds: 120,
    answer_verify: false,
    answer_verify_timeout_seconds: 20,
    dsh_version: '0.3.0-rc.4',
    dsh_version_range: null,
    ...overrides,
  };
}

function makeLogger(logs: string[] = []): DshLogger {
  return {
    info: (message) => logs.push(`info:${message}`),
    warn: (message) => logs.push(`warn:${message}`),
  };
}

function makeRuntime(
  runner: (config: DshConfig, args: string[], inputText?: string) => Promise<AssayProcessResult>,
  extras: { workbenchDir?: string; now?: () => string; logs?: string[] } = {},
): DshRuntime {
  const logs = extras.logs ?? [];
  return {
    now: extras.now ?? (() => '2026-12-20T12:00:00.000Z'),
    loadConfig: () => null,
    runAssay: runner,
    logger: makeLogger(logs),
    ...(extras.workbenchDir === undefined ? {} : { workbenchDir: extras.workbenchDir }),
  };
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function writeAssayProject(
  root: string,
  options: { db?: boolean; config?: boolean; timeoutSeconds?: number; harness?: boolean } = {},
): void {
  mkdirSync(path.join(root, '.assay'), { recursive: true });
  if (options.db ?? true) writeFileSync(path.join(root, '.assay', 'assay.db'), 'db', 'utf8');
  if (options.config) writeFileSync(path.join(root, 'assay.config.json'), '{"spec_version":"0.1.0"}\n', 'utf8');
  if (options.harness ?? true) {
    writeFileSync(
      path.join(root, '.assay', 'deepseek-harness.json'),
      `${JSON.stringify(
        {
          assay_command: ['node', 'assay.js'],
          project_root: root,
          task_id: 'task',
          pack: 'pack.yaml',
          workspace: '.',
          mode: 'audit',
          answer_verify: false,
          timeout_seconds: options.timeoutSeconds ?? 120,
          dsh_version: '0.3.0-rc.4',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }
}

function zeroKindStats() {
  return { total: 0, pass: 0, failed: 0, unknown: 0 };
}

function syntheticWorkbenchPayload(root: string, name: string, spec: SyntheticSpec): Record<string, unknown> {
  const byKind: Record<KindKey, { total: number; pass: number; failed: number; unknown: number }> = {
    pack: zeroKindStats(),
    answer: zeroKindStats(),
    gate_fault: zeroKindStats(),
    conflict: zeroKindStats(),
    refused: zeroKindStats(),
  };
  for (const [kind, stats] of Object.entries(spec.by_kind ?? {})) {
    byKind[kind as KindKey] = { ...zeroKindStats(), ...stats };
  }
  const daily = (spec.daily ?? []).map((bucket) => ({
    date: bucket.date,
    total: bucket.total,
    pass: bucket.pass ?? 0,
    failed: bucket.failed ?? 0,
    unknown: bucket.unknown ?? 0,
  }));
  const byProject = spec.by_project ?? [
    {
      project_root: root,
      name,
      total: spec.total,
      pass: spec.pass,
      failed: spec.failed,
      unknown: spec.unknown,
      pass_rate: spec.total === 0 ? null : Math.round((spec.pass / spec.total) * 10000) / 10000,
    },
  ];
  return {
    protocol_version: '1.0',
    spec_version: '0.1.0',
    generated_at: '2026-12-20T12:00:00.000Z',
    project: { root, name },
    range: 'all',
    filters: { status: null, project: null, search: null, limit: 500 },
    overview: {
      total: spec.total,
      pass: spec.pass,
      failed: spec.failed,
      unknown: spec.unknown,
      pass_rate: spec.total === 0 ? null : Math.round((spec.pass / spec.total) * 10000) / 10000,
      by_status: { PASS: spec.pass, FAILED: spec.failed, UNKNOWN: spec.unknown },
      by_kind: byKind,
      daily,
      by_project: byProject,
      failure_reasons: spec.failure_reasons ?? [],
      average_duration_ms: spec.average_duration_ms ?? null,
      duration_samples: spec.duration_samples ?? 0,
      sessions: spec.sessions ?? 0,
    },
    records: spec.records ?? [],
  };
}

function okPayload(payload: unknown): AssayProcessResult {
  return { code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' };
}

function makePostRequest(body: unknown): WorkbenchHttpRequest {
  return { method: 'POST', json: async () => body };
}

async function readSuccess(response: Response): Promise<{
  ok: true;
  value: {
    spec_version: string;
    generated_at: string;
    range: string;
    filters: { status: string | null; project: string | null; search: string | null; limit: number };
    projects: Array<{
      id: string;
      root: string;
      name: string;
      ok: boolean;
      error: { code: string; message: string } | null;
      summary: { total: number; pass: number; failed: number; unknown: number; pass_rate: number | null } | null;
    }>;
    overview: {
      total: number;
      pass: number;
      failed: number;
      unknown: number;
      pass_rate: number | null;
      by_status: Record<string, number>;
      by_kind: Record<KindKey, { total: number; pass: number; failed: number; unknown: number }>;
      daily: Array<{ date: string; total: number; pass: number; failed: number; unknown: number }>;
      by_project: Array<{
        project_root: string;
        name: string;
        total: number;
        pass: number;
        failed: number;
        unknown: number;
        pass_rate: number | null;
      }>;
      failure_reasons: Array<{ key: string; count: number }>;
      average_duration_ms: number | null;
      duration_samples: number;
      sessions: number;
    };
    records: Array<Record<string, unknown>>;
  };
}> {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  const body = (await response.json()) as { ok: boolean; value: unknown };
  assert.equal(body.ok, true);
  return body as never;
}

async function readError(response: Response): Promise<{ ok: false; error: { code: string; message: string } }> {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as { ok: boolean; error: { code: string; message: string } };
  assert.equal(body.ok, false);
  return body as never;
}

test('parseWorkbenchOverviewRequest validates fields strictly and normalizes values', () => {
  const defaults = parseWorkbenchOverviewRequest({});
  assert.deepEqual(defaults, {
    ok: true,
    value: { range: 'all', status: null, project: null, search: null, limit: 100 },
  });
  const normalized = parseWorkbenchOverviewRequest({
    range: '7d',
    status: ' failed ',
    project: ' my-project ',
    search: ' fix bug ',
    limit: 50,
  });
  assert.deepEqual(normalized, {
    ok: true,
    value: { range: '7d', status: 'FAILED', project: 'my-project', search: 'fix bug', limit: 50 },
  });
  const nulls = parseWorkbenchOverviewRequest({ status: null, project: null, search: null, limit: null });
  assert.equal(nulls.ok, true);
  if (nulls.ok) {
    assert.equal(nulls.value.status, null);
    assert.equal(nulls.value.project, null);
    assert.equal(nulls.value.search, null);
    assert.equal(nulls.value.limit, 100);
  }

  const invalid: Array<[unknown, RegExp]> = [
    [null, /JSON object/],
    [[], /JSON object/],
    ['x', /JSON object/],
    [{ range: 'year' }, /range must be one of/],
    [{ range: 7 }, /range must be one of/],
    [{ status: 'MAYBE' }, /status must be one of/],
    [{ status: 5 }, /status must be a string/],
    [{ project: '' }, /project must be a non-empty string/],
    [{ project: 5 }, /project must be a non-empty string/],
    [{ project: 'x'.repeat(1001) }, /project must be at most 1000/],
    [{ search: 'x'.repeat(201) }, /search must be at most 200/],
    [{ search: 5 }, /search must be a string/],
    [{ limit: 0 }, /limit must be an integer/],
    [{ limit: 501 }, /limit must be an integer/],
    [{ limit: 1.5 }, /limit must be an integer/],
    [{ limit: '10' }, /limit must be an integer/],
    [{ extra: true }, /unknown field: extra/],
  ];
  for (const [raw, pattern] of invalid) {
    const parsed = parseWorkbenchOverviewRequest(raw);
    assert.equal(parsed.ok, false, JSON.stringify(raw));
    if (!parsed.ok) assert.match(parsed.message, pattern);
  }
});

test('apply registers the workbench POST route only when the host connection supports it', (t: TestContext) => {
  const tempDir = makeTempDir(t, 'assay-dsh-route-');
  const registrations: Array<Record<string, unknown>> = [];
  const labels: string[] = [];
  let injectedDependencies: readonly string[] | null = null;
  const scoped: CordisContextLike = {
    on() {},
    get(name: string) {
      if (name === 'connection') {
        return {
          fetch: {
            register(options: Record<string, unknown>) {
              registrations.push(options);
              return () => {};
            },
          },
        };
      }
      return undefined;
    },
    effect(callback: () => unknown, label?: string) {
      labels.push(label ?? '');
      return callback();
    },
  };
  const ctx: CordisContextLike = {
    on() {},
    get() {
      return undefined;
    },
    inject(dependencies, callback) {
      injectedDependencies = dependencies;
      return callback(scoped);
    },
    effect(callback: () => unknown, label?: string) {
      labels.push(label ?? '');
      return callback();
    },
  };
  apply(ctx, { workbench_dir: tempDir });
  assert.deepEqual(injectedDependencies, ['connection']);
  assert.equal(registrations.length, 2);
  const paths = registrations.map((registration) => registration.path);
  assert.deepEqual(paths, ['/api/assay-workbench/overview', '/api/assay-settings']);
  for (const registration of registrations) {
    assert.deepEqual(registration.methods, ['POST']);
    assert.equal(registration.requestBody, 'buffered');
    assert.equal(typeof registration.fetch, 'function');
  }
  assert.ok(labels.includes('assay: workbench overview route'));
  assert.ok(labels.includes('assay: settings route'));

  const legacyCtx = { on() {} };
  assert.equal(registerWorkbenchHostRoute(legacyCtx, async () => new Response('{}')), false);

  const withoutFetch = { on() {}, inject(_deps: readonly string[], cb: (value: CordisContextLike) => unknown) { return cb(withoutFetch); }, effect(cb: () => unknown) { return cb(); }, get: () => ({ fetch: {} }) };
  assert.equal(registerWorkbenchHostRoute(withoutFetch, async () => new Response('{}')), true);
});

test('overview handler discovers projects in documented order, filters markers and validates project selection', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-discover-');
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  const projectC = path.join(base, 'project-c');
  const foreign = path.join(base, 'foreign');
  const workbenchDir = path.join(base, 'dsh-home', 'plugins', 'assay');
  writeAssayProject(projectA, { db: true });
  writeAssayProject(projectB, { db: true });
  writeAssayProject(projectC, { db: false, config: true });
  mkdirSync(foreign, { recursive: true });
  writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-18T00:00:00.000Z',
  });

  const calls: Array<{ root: string; args: string[]; config: DshConfig }> = [];
  const runtime = makeRuntime(async (config, args) => {
    calls.push({ root: config.project_root, args, config });
    const name = path.basename(config.project_root);
    return okPayload(syntheticWorkbenchPayload(config.project_root, name, { total: 1, pass: 1, failed: 0, unknown: 0 }));
  });
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [{ path: projectC }, foreign, projectA],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
    queryTimeoutSeconds: 5,
  });

  const all = await readSuccess(await handler(makePostRequest({ range: '7d' })));
  assert.deepEqual(all.value.projects.map((item) => item.root), [projectA, projectB, projectC]);
  assert.ok(all.value.projects.every((item) => item.ok && item.error === null));
  assert.deepEqual(all.value.projects.map((item) => item.name), ['project-a', 'project-b', 'project-c']);
  assert.deepEqual(calls.map((item) => item.root).sort(), [projectA, projectB, projectC].sort());
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.args, ['workbench', 'query', '--json', '--range', '7d', '--limit', '500']);
    assert.equal(call.config.timeout_seconds, 5);
    assert.equal(call.config.assay_command?.[0], 'node');
  }

  calls.length = 0;
  const byName = await readSuccess(await handler(makePostRequest({ project: 'project-b', range: 'all' })));
  assert.equal(byName.value.projects.length, 1);
  assert.equal(byName.value.projects[0]?.root, projectB);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.root, projectB);

  calls.length = 0;
  const byRoot = await readSuccess(await handler(makePostRequest({ project: projectA })));
  assert.equal(byRoot.value.projects.length, 1);
  assert.equal(byRoot.value.projects[0]?.root, projectA);
  assert.equal(calls.length, 1);

  calls.length = 0;
  const rejectedForeign = await handler(makePostRequest({ project: foreign }));
  assert.equal(rejectedForeign.status, 400);
  const rejectedBody = await readError(rejectedForeign);
  assert.equal(rejectedBody.error.code, 'assay-workbench/invalid-project');
  assert.match(rejectedBody.error.message, /not in the discovered project list/);
  assert.equal(calls.length, 0);

  const rejectedMissing = await handler(makePostRequest({ project: 'ghost' }));
  assert.equal(rejectedMissing.status, 400);
  assert.equal((await readError(rejectedMissing)).error.code, 'assay-workbench/invalid-project');
  assert.equal(calls.length, 0);
});

test('overview handler aggregates multiple projects, zero-fills daily buckets and merges records', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-agg-');
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  const workbenchDir = path.join(base, 'plugins', 'assay');
  writeAssayProject(projectA, { db: true });
  writeAssayProject(projectB, { db: true });
  writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-18T00:00:00.000Z',
  });

  const payloadByRoot = new Map<string, Record<string, unknown>>([
    [
      projectA,
      syntheticWorkbenchPayload(projectA, 'project-a', {
        total: 2,
        pass: 1,
        failed: 1,
        unknown: 0,
        by_kind: { pack: { total: 2, pass: 1, failed: 1, unknown: 0 } },
        daily: [{ date: '2026-12-20', total: 2, pass: 1, failed: 1 }],
        by_project: [{ project_root: projectA, name: 'project-a', total: 2, pass: 1, failed: 1, unknown: 0 }],
        failure_reasons: [{ key: 'check-a', count: 1 }],
        average_duration_ms: 1000,
        duration_samples: 2,
        sessions: 1,
        records: [
          { record_id: 'r1', created_at: '2026-12-20T10:00:00Z', verdict: 'PASS', question: 'first' },
          { record_id: 'r2', created_at: '2026-12-20T08:00:00Z', verdict: 'FAILED', question: 'second' },
        ],
      }),
    ],
    [
      projectB,
      syntheticWorkbenchPayload(projectB, 'project-b', {
        total: 1,
        pass: 0,
        failed: 0,
        unknown: 1,
        by_kind: { pack: { total: 1, pass: 0, failed: 0, unknown: 1 } },
        daily: [{ date: '2026-12-19', total: 1, unknown: 1 }],
        by_project: [{ project_root: projectB, name: 'project-b', total: 1, pass: 0, failed: 0, unknown: 1 }],
        failure_reasons: [{ key: 'check-b', count: 1 }],
        average_duration_ms: 3000,
        duration_samples: 1,
        sessions: 1,
        records: [{ record_id: 'r3', created_at: '2026-12-19T09:00:00Z', verdict: 'UNKNOWN' }],
      }),
    ],
  ]);
  const calls: Array<{ root: string; args: string[] }> = [];
  const runtime = makeRuntime(async (config, args) => {
    calls.push({ root: config.project_root, args });
    const payload = payloadByRoot.get(config.project_root);
    return payload ? okPayload(payload) : { code: 3, stdout: '', stderr: 'missing fixture' };
  });
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
  });

  const sevenDays = await readSuccess(await handler(makePostRequest({ range: '7d', limit: 2 })));
  assert.equal(sevenDays.value.spec_version, '0.1.0');
  assert.equal(sevenDays.value.generated_at, '2026-12-20T12:00:00.000Z');
  assert.equal(sevenDays.value.range, '7d');
  assert.deepEqual(sevenDays.value.filters, { status: null, project: null, search: null, limit: 2 });
  assert.equal(sevenDays.value.projects.length, 2);
  assert.deepEqual(sevenDays.value.projects[0]?.summary, {
    total: 2,
    pass: 1,
    failed: 1,
    unknown: 0,
    pass_rate: 0.5,
  });
  assert.deepEqual(sevenDays.value.projects[1]?.summary, {
    total: 1,
    pass: 0,
    failed: 0,
    unknown: 1,
    pass_rate: 0,
  });

  const overview = sevenDays.value.overview;
  assert.equal(overview.total, 3);
  assert.equal(overview.pass, 1);
  assert.equal(overview.failed, 1);
  assert.equal(overview.unknown, 1);
  assert.equal(overview.pass_rate, 0.3333);
  assert.deepEqual(overview.by_status, { PASS: 1, FAILED: 1, UNKNOWN: 1 });
  assert.deepEqual(overview.by_kind.pack, { total: 3, pass: 1, failed: 1, unknown: 1 });
  assert.deepEqual(overview.by_kind.answer, { total: 0, pass: 0, failed: 0, unknown: 0 });
  assert.deepEqual(overview.by_kind.gate_fault, { total: 0, pass: 0, failed: 0, unknown: 0 });
  assert.deepEqual(overview.by_kind.conflict, { total: 0, pass: 0, failed: 0, unknown: 0 });
  assert.deepEqual(overview.by_kind.refused, { total: 0, pass: 0, failed: 0, unknown: 0 });
  assert.equal(overview.daily.length, 7);
  assert.equal(overview.daily[0]?.date, '2026-12-14');
  assert.equal(overview.daily[6]?.date, '2026-12-20');
  assert.deepEqual(
    overview.daily.map((bucket) => ({
      date: bucket.date,
      total: bucket.total,
      pass: bucket.pass,
      failed: bucket.failed,
      unknown: bucket.unknown,
    })),
    [
      { date: '2026-12-14', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-15', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-16', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-17', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-18', total: 0, pass: 0, failed: 0, unknown: 0 },
      { date: '2026-12-19', total: 1, pass: 0, failed: 0, unknown: 1 },
      { date: '2026-12-20', total: 2, pass: 1, failed: 1, unknown: 0 },
    ],
  );
  assert.deepEqual(overview.by_project, [
    { project_root: projectA, name: 'project-a', total: 2, pass: 1, failed: 1, unknown: 0, pass_rate: 0.5 },
    { project_root: projectB, name: 'project-b', total: 1, pass: 0, failed: 0, unknown: 1, pass_rate: 0 },
  ]);
  assert.deepEqual(overview.failure_reasons, [
    { key: 'check-a', count: 1 },
    { key: 'check-b', count: 1 },
  ]);
  assert.equal(overview.average_duration_ms, 1667);
  assert.equal(overview.duration_samples, 3);
  assert.equal(overview.sessions, 2);
  assert.deepEqual(
    sevenDays.value.records.map((record) => record.record_id),
    ['r1', 'r2'],
  );

  calls.length = 0;
  const all = await readSuccess(await handler(makePostRequest({ range: 'all', limit: 10 })));
  assert.equal(all.value.overview.daily.length, 2);
  assert.deepEqual(all.value.overview.daily.map((bucket) => bucket.date), ['2026-12-19', '2026-12-20']);
  assert.deepEqual(
    all.value.records.map((record) => record.record_id),
    ['r1', 'r2', 'r3'],
  );

  calls.length = 0;
  const filtered = await readSuccess(
    await handler(makePostRequest({ range: 'all', status: 'FAILED', search: '  fix bug  ', limit: 5 })),
  );
  assert.deepEqual(filtered.value.filters, {
    status: 'FAILED',
    project: null,
    search: 'fix bug',
    limit: 5,
  });
  assert.equal(filtered.value.overview.total, 3);
  assert.ok(calls.length === 2);
  for (const call of calls) {
    assert.deepEqual(call.args, [
      'workbench',
      'query',
      '--json',
      '--range',
      'all',
      '--limit',
      '500',
      '--status',
      'FAILED',
      '--search',
      'fix bug',
    ]);
  }
});

test('overview handler degrades partial project failures, invalid payloads and missing configs', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-fail-');
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  const projectC = path.join(base, 'project-c');
  const workbenchDir = path.join(base, 'plugins', 'assay');
  writeAssayProject(projectA, { db: true });
  writeAssayProject(projectB, { db: true });
  mkdirSync(path.join(projectC, '.assay'), { recursive: true });
  writeFileSync(path.join(projectC, '.assay', 'assay.db'), 'db', 'utf8');
  writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-19T00:00:00.000Z',
  });

  const payloadA = syntheticWorkbenchPayload(projectA, 'project-a', {
    total: 1,
    pass: 1,
    failed: 0,
    unknown: 0,
    by_kind: { pack: { total: 1, pass: 1, failed: 0, unknown: 0 } },
    daily: [{ date: '2026-12-20', total: 1, pass: 1 }],
    records: [{ record_id: 'a1', created_at: '2026-12-20T10:00:00Z', verdict: 'PASS' }],
    sessions: 1,
  });

  let mode: 'exit' | 'invalid' = 'exit';
  const runtime = makeRuntime(async (config) => {
    if (config.project_root === projectA) return okPayload(payloadA);
    if (mode === 'invalid') return { code: 0, stdout: 'not json\n', stderr: '' };
    return { code: 3, stdout: '', stderr: 'project db locked' };
  });
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
  });
  const partial = await readSuccess(await handler(makePostRequest({ range: '7d' })));
  assert.equal(partial.value.overview.total, 1);
  assert.equal(partial.value.overview.pass, 1);
  assert.deepEqual(partial.value.records.map((record) => record.record_id), ['a1']);
  const failedProject = partial.value.projects.find((item) => item.root === projectB);
  assert.ok(failedProject);
  assert.equal(failedProject.ok, false);
  assert.equal(failedProject.summary, null);
  assert.equal(failedProject.error?.code, 'PROJECT_QUERY_FAILED');
  assert.match(failedProject.error?.message ?? '', /exit 3/);
  assert.match(failedProject.error?.message ?? '', /project db locked/);
  const okProject = partial.value.projects.find((item) => item.root === projectA);
  assert.deepEqual(okProject?.summary, { total: 1, pass: 1, failed: 0, unknown: 0, pass_rate: 1 });

  mode = 'invalid';
  const invalid = await readSuccess(await handler(makePostRequest({ range: '7d' })));
  const invalidProject = invalid.value.projects.find((item) => item.root === projectB);
  assert.equal(invalidProject?.error?.code, 'PROJECT_QUERY_INVALID');
  assert.equal(invalid.value.overview.total, 1);

  const isolatedWorkbenchDir = path.join(base, 'isolated-plugins');
  const missingConfigHandler = createWorkbenchOverviewHandler({
    runtime: makeRuntime(async (config) => okPayload(syntheticWorkbenchPayload(config.project_root, 'project-c', { total: 1, pass: 1, failed: 0, unknown: 0 }))),
    workbenchDir: isolatedWorkbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [projectC],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
  });
  const withMissing = await readSuccess(await missingConfigHandler(makePostRequest({ range: 'all' })));
  const projectCResult = withMissing.value.projects.find((item) => item.root === projectC);
  assert.equal(projectCResult?.ok, false);
  assert.equal(projectCResult?.error?.code, 'PROJECT_CONFIG_UNAVAILABLE');

  const fallbackCalls: Array<{ root: string; args: string[] }> = [];
  const fallbackHandler = createWorkbenchOverviewHandler({
    runtime: makeRuntime(async (config, args) => {
      fallbackCalls.push({ root: config.project_root, args });
      return okPayload(syntheticWorkbenchPayload(config.project_root, 'project-c', { total: 1, pass: 1, failed: 0, unknown: 0 }));
    }),
    workbenchDir: isolatedWorkbenchDir,
    projectRoot: null,
    fallbackConfig: makeConfig({ assay_command: ['node', 'fallback-assay.js'], project_root: '/fallback' }),
    workspaceRegistry: () => [projectC],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
  });
  const withFallback = await readSuccess(await fallbackHandler(makePostRequest({ range: 'all' })));
  assert.equal(withFallback.value.projects.length, 1);
  assert.equal(withFallback.value.projects[0]?.ok, true);
  assert.equal(withFallback.value.projects[0]?.root, projectC);
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0]?.root, projectC);
});

test('overview handler returns a usable empty dashboard when no projects are discovered or requests are invalid', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-empty-');
  const workbenchDir = path.join(base, 'plugins', 'assay');
  const runtime = makeRuntime(async () => ({ code: 3, stdout: '', stderr: 'should not be called' }));
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: path.join(base, 'missing-project'),
    workspaceRegistry: () => [],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
  });
  const empty = await readSuccess(await handler(makePostRequest({ range: '7d' })));
  assert.deepEqual(empty.value.projects, []);
  assert.equal(empty.value.overview.total, 0);
  assert.equal(empty.value.overview.pass, 0);
  assert.equal(empty.value.overview.pass_rate, null);
  assert.equal(empty.value.overview.average_duration_ms, null);
  assert.equal(empty.value.overview.daily.length, 7);
  assert.ok(empty.value.overview.daily.every((bucket) => bucket.total === 0));
  assert.deepEqual(empty.value.records, []);

  const badField = await handler(makePostRequest({ range: '7d', unexpected: 1 }));
  assert.equal(badField.status, 400);
  assert.equal((await readError(badField)).error.code, 'assay-workbench/bad-request');

  const badJson = await handler({
    method: 'POST',
    json: async () => {
      throw new Error('bad body');
    },
  });
  assert.equal(badJson.status, 400);
  assert.match((await readError(badJson)).error.message, /not valid JSON/);

  const wrongMethod = await handler({ method: 'GET', json: async () => ({}) });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await readError(wrongMethod)).error.code, 'assay-workbench/method-not-allowed');

  const unreadable = await handler({ method: 'POST' });
  assert.equal(unreadable.status, 400);
  assert.match((await readError(unreadable)).error.message, /not readable/);
});

test('overview handler caches project queries by query parameters, DB mtime and short TTL', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-cache-');
  const projectA = path.join(base, 'project-a');
  const workbenchDir = path.join(base, 'plugins', 'assay');
  writeAssayProject(projectA, { db: true });

  let calls = 0;
  const runtime = makeRuntime(async (config) => {
    calls += 1;
    return okPayload(
      syntheticWorkbenchPayload(config.project_root, 'project-a', {
        total: 1,
        pass: 1,
        failed: 0,
        unknown: 0,
      }),
    );
  });
  let nowMs = 1000;
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => nowMs,
    cacheTtlMs: 5000,
  });

  await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(calls, 1);
  nowMs = 2000;
  await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(calls, 1);

  await readSuccess(await handler(makePostRequest({ range: '7d' })));
  assert.equal(calls, 2);

  nowMs = 6000;
  await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(calls, 3);
  nowMs = 6100;
  await readSuccess(await handler(makePostRequest({ range: '7d' })));
  assert.equal(calls, 3);

  const dbFile = path.join(projectA, '.assay', 'assay.db');
  utimesSync(dbFile, new Date(7000), new Date(7000));
  nowMs = 6200;
  await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(calls, 4);
  nowMs = 6300;
  await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(calls, 4);
});

test('overview handler bounds project query concurrency and clamps query timeouts', async (t: TestContext) => {
  const base = makeTempDir(t, 'assay-dsh-host-concurrency-');
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  const projectC = path.join(base, 'project-c');
  const workbenchDir = path.join(base, 'plugins', 'assay');
  for (const root of [projectA, projectB, projectC]) writeAssayProject(root, { db: true, timeoutSeconds: 120 });
  writeWorkbenchProjectRegistry(workbenchDir, {
    project_root: projectB,
    config_path: path.join(projectB, '.assay', 'deepseek-harness.json'),
    last_used_at: '2026-12-19T00:00:00.000Z',
  });

  let active = 0;
  let maxActive = 0;
  const timeouts: number[] = [];
  const runtime = makeRuntime(async (config) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    timeouts.push(config.timeout_seconds);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active -= 1;
    return okPayload(
      syntheticWorkbenchPayload(config.project_root, path.basename(config.project_root), {
        total: 1,
        pass: 1,
        failed: 0,
        unknown: 0,
      }),
    );
  });
  const handler = createWorkbenchOverviewHandler({
    runtime,
    workbenchDir,
    projectRoot: projectA,
    workspaceRegistry: () => [projectC],
    now: () => '2026-12-20T12:00:00.000Z',
    nowMs: () => 0,
    cacheTtlMs: 0,
    maxConcurrency: 2,
    queryTimeoutSeconds: 3,
  });
  const result = await readSuccess(await handler(makePostRequest({ range: 'all' })));
  assert.equal(result.value.projects.length, 3);
  assert.equal(timeouts.length, 3);
  assert.ok(timeouts.every((timeout) => timeout === 3));
  assert.ok(maxActive <= 2, `expected at most 2 concurrent queries, saw ${maxActive}`);
  assert.ok(maxActive >= 2, `expected concurrency to be used, saw ${maxActive}`);
});
