import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildFetchRequest,
  buildHeatmapCells,
  compressDailySeries,
  extractWorkbenchError,
  findTurnElement,
  formatDuration,
  formatPercent,
  formatRelativeTime,
  mergeProjectOptions,
  niceAxisMax,
  normalizeProjectRootKey,
  parseWorkbenchResponse,
  pickVisibleTurnElement,
  resolveJumpTarget,
  resolveProjectFilterValue,
  shortId,
  truncateText,
  type DailyBucket,
  type TurnElementLike,
} from '../src/client/helpers';
import {
  createHistoryLoader,
  createJumpHandlerController,
  createToastSource,
} from '../src/client/jump';
import { en, zh, NS, createFallbackTranslate, LOCALES } from '../src/client/locales';
import { describeFailureReason } from '../src/client/failure-reasons';
import {
  actionLabelOf,
  answerStatusLabelOf,
  completionStatusLabelOf,
  conditionReasonLabelOf,
  executionStatusLabelOf,
  expectationLabelOf,
  hostLabelOf,
} from '../src/client/record-labels';
import {
  formatSettingsError,
  validateSettingsForm,
  type AssaySettingsSaveInput,
} from '../src/client/settings-helpers';
import { WORKBENCH_CSS, WORKBENCH_STYLE_ID, installWorkbenchStyles } from '../src/client/styles';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');

function day(date: string, pass: number, failed = 0, unknown = 0): DailyBucket {
  return { date, total: pass + failed + unknown, pass, failed, unknown };
}

function fakeTurnElement(attrs: Record<string, string>, options: { hiddenAttr?: boolean; hiddenAncestor?: boolean } = {}) {
  const classes = new Set<string>();
  const state = { scrolled: [] as unknown[] };
  const element = {
    state,
    hasAttribute(name: string) {
      return name === 'hidden' ? options.hiddenAttr === true : Object.prototype.hasOwnProperty.call(attrs, name);
    },
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    closest(selector: string) {
      if (selector === '[hidden]' && options.hiddenAncestor === true) return element;
      return null;
    },
    scrollIntoView(options?: unknown) {
      state.scrolled.push(options);
    },
    classList: {
      add(...tokens: string[]) {
        for (const token of tokens) classes.add(token);
      },
      remove(...tokens: string[]) {
        for (const token of tokens) classes.delete(token);
      },
      contains(token: string) {
        return classes.has(token);
      },
    },
  };
  return element;
}

test('parseWorkbenchResponse normalizes the host payload and rejects malformed responses', () => {
  const response = parseWorkbenchResponse({
    spec_version: '0.1.0',
    generated_at: '2026-12-20T10:00:00.000Z',
    range: '7d',
    filters: { status: 'FAILED', project: 'C:\\repo', search: 'fix', limit: 50 },
    projects: [
      {
        id: 'C:\\repo',
        root: 'C:\\repo',
        name: 'repo',
        ok: true,
        error: null,
        summary: { total: 2, pass: 1, failed: 1, unknown: 0, pass_rate: 0.5 },
      },
      {
        id: 'C:\\broken',
        root: 'C:\\broken',
        name: 'broken',
        ok: false,
        error: { code: 'PROJECT_QUERY_FAILED', message: 'boom' },
        summary: null,
      },
    ],
    overview: {
      total: 2,
      pass: 1,
      failed: 1,
      unknown: 0,
      pass_rate: 0.5,
      by_status: { PASS: 1, FAILED: 1, UNKNOWN: 0 },
      by_kind: { pack: { total: 2, pass: 1, failed: 1, unknown: 0 } },
      daily: [{ date: '2026-12-20', total: 2, pass: 1, failed: 1, unknown: 0 }],
      by_project: [
        { project_root: 'C:\\repo', name: 'repo', total: 2, pass: 1, failed: 1, unknown: 0, pass_rate: 0.5 },
      ],
      failure_reasons: [{ key: 'demo.check', count: 1 }, { key: '', count: 2 }],
      average_duration_ms: 1234.6,
      duration_samples: 2,
      sessions: 1,
    },
    records: [
      {
        record_id: 'rec-1',
        source: 'ledger',
        host: 'deepseek-harness',
        project_root: 'C:\\repo',
        project_name: 'repo',
        workspace: 'C:\\repo',
        session_id: 'session-abcdef',
        turn: 3,
        attempt: 1,
        turn_start_seq: 12,
        question: 'Fix the build',
        question_digest: 'sha256:abc',
        kind: 'pack',
        read_only: false,
        mode: 'enforce',
        completion_request_id: 'req-1',
        run_id: 'run-1',
        answer_verdict: null,
        answer_status: 'JUDGE_REQUIRED',
        answer_run_id: null,
        verdict: 'FAILED',
        action: 'deny_continue',
        enforced: true,
        completion_status: 'completed',
        summary: 'Check failed',
        missing_conditions: [
          {
            check_id: 'demo.check',
            expected: 'ok',
            actual: 'failed',
            evidence_refs: ['a.txt', '', 'b.txt'],
          },
          { bad: true },
        ],
        duration_ms: 1500.4,
        task_id: 'task-1',
        pack_id: 'pack-1',
        created_at: '2026-12-20T09:00:00.000Z',
      },
      { record_id: '' },
    ],
  });

  assert.equal(response.range, '7d');
  assert.equal(response.filters.status, 'FAILED');
  assert.equal(response.overview.total, 2);
  assert.equal(response.overview.daily[0]?.pass, 1);
  assert.equal(response.overview.by_kind.pack.total, 2);
  assert.equal(response.overview.by_kind.answer.total, 0);
  assert.equal(response.overview.failure_reasons.length, 1);
  assert.equal(response.overview.average_duration_ms, 1235);
  assert.equal(response.projects[1]?.ok, false);
  assert.equal(response.projects[1]?.error?.code, 'PROJECT_QUERY_FAILED');
  assert.equal(response.records.length, 1);
  const record = response.records[0]!;
  assert.equal(record.missing_conditions.length, 2);
  assert.deepEqual(record.missing_conditions[0]?.evidence_refs, ['a.txt', 'b.txt']);
  assert.equal(record.duration_ms, 1500);
  assert.equal(record.answer_status, 'JUDGE_REQUIRED');

  assert.throws(() => parseWorkbenchResponse(null), /invalid workbench response/);
  assert.throws(() => parseWorkbenchResponse({ overview: {}, records: 'nope' }), /invalid workbench response/);
  assert.equal(extractWorkbenchError({ ok: false, error: { message: 'bad input' } }, 'fallback'), 'bad input');
  assert.equal(extractWorkbenchError({}, 'fallback'), 'fallback');
});

test('formatting helpers cover percentages, durations, times, truncation, and filter request bodies', () => {
  assert.equal(formatPercent(null), '—');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(0.8333), '83.3%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatPercent(0.12345), '12.3%');
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDuration(0), '0 ms');
  assert.equal(formatDuration(950), '950 ms');
  assert.equal(formatDuration(1234), '1.23 s');
  assert.equal(formatDuration(15_200), '15.2 s');
  assert.equal(formatDuration(75_000), '1 分 15 秒');
  assert.equal(formatDuration(119_900), '2 分 0 秒');
  const now = Date.parse('2026-12-20T10:00:00.000Z');
  assert.equal(formatRelativeTime('2026-12-20T09:59:40.000Z', now), '刚刚');
  assert.equal(formatRelativeTime('2026-12-20T09:50:00.000Z', now), '10 分钟前');
  assert.equal(formatRelativeTime('2026-12-20T07:00:00.000Z', now), '3 小时前');
  assert.equal(formatRelativeTime('2026-12-18T10:00:00.000Z', now), '2 天前');
  assert.match(formatRelativeTime('2026-11-01T10:00:00.000Z', now), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(shortId('abcdefghijklmnop', 8), 'abcdefgh…');
  assert.equal(shortId('short', 8), 'short');
  assert.equal(truncateText('hello   world\nfrom assay', 11), 'hello worl…');
  assert.deepEqual(buildFetchRequest({ range: '7d', status: null, project: null, search: null, limit: 100 }), {
    range: '7d',
    limit: 100,
  });
  assert.deepEqual(
    buildFetchRequest({ range: 'today', status: 'UNKNOWN', project: 'C:\\repo', search: 'x'.repeat(250), limit: 50 }),
    { range: 'today', limit: 50, status: 'UNKNOWN', project: 'C:\\repo', search: 'x'.repeat(200) },
  );
  assert.equal(normalizeProjectRootKey('C:\\Repo\\'), 'c:/repo');
  assert.equal(normalizeProjectRootKey('/tmp/repo/'), '/tmp/repo');
  assert.equal(resolveProjectFilterValue([{ root: 'C:\\Repo', name: 'Repo', ok: true }], 'c:/repo', 'Repo'), 'C:\\Repo');
  const merged = mergeProjectOptions(
    [{ root: 'D:\\Old', name: 'Old', ok: true }],
    parseWorkbenchResponse({
      projects: [{ id: 'D:\\Old', root: 'D:\\Old', name: 'Old', ok: false, error: { code: 'X', message: 'x' } }],
      overview: {
        total: 1,
        pass: 1,
        failed: 0,
        unknown: 0,
        by_project: [{ project_root: 'D:\\New', name: 'New', total: 1, pass: 1, failed: 0, unknown: 0 }],
      },
      records: [],
    }),
  );
  assert.deepEqual(merged.map((item) => item.name), ['New', 'Old']);
  assert.equal(merged.find((item) => item.name === 'Old')?.ok, false);
});

test('daily series compression, axis scaling, and heatmap layout are deterministic', () => {
  const short = [day('2026-12-18', 2, 1), day('2026-12-19', 1, 0, 1)];
  const compressedShort = compressDailySeries(short, 30);
  assert.equal(compressedShort.length, 2);
  assert.deepEqual(compressedShort[0], {
    date: '2026-12-18',
    label: '12-18',
    fullLabel: '2026-12-18',
    days: 1,
    total: 3,
    pass: 2,
    failed: 1,
    unknown: 0,
  });

  const long = Array.from({ length: 95 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10);
    return day(date, 1, index % 2, index % 3 === 0 ? 1 : 0);
  });
  const compressedLong = compressDailySeries(long, 30);
  assert.ok(compressedLong.length <= 30);
  assert.equal(compressedLong.reduce((sum, bucket) => sum + bucket.pass, 0), 95);
  assert.equal(compressedLong.reduce((sum, bucket) => sum + bucket.days, 0), 95);
  assert.match(compressedLong[0]?.fullLabel ?? '', /^\d{4}-\d{2}-\d{2} ~ \d{4}-\d{2}-\d{2}$/);

  assert.equal(niceAxisMax(0), 1);
  assert.equal(niceAxisMax(3), 3);
  assert.equal(niceAxisMax(7), 10);
  assert.equal(niceAxisMax(18), 20);
  assert.equal(niceAxisMax(91), 100);

  // 2026-12-16 is a Wednesday, 2026-12-20 is a Sunday.
  const daily = [
    day('2026-12-16', 5),
    day('2026-12-17', 0),
    day('2026-12-18', 2),
    day('2026-12-19', 4),
    day('2026-12-20', 1),
  ];
  const sunday = buildHeatmapCells(daily, { weeks: 2, endDate: '2026-12-20' });
  assert.equal(sunday.startDate, '2026-11-30');
  assert.equal(sunday.endDate, '2026-12-20');
  assert.equal(sunday.cells.length, 21);
  assert.equal(sunday.cells[0]?.date, '2026-11-30');
  assert.equal(sunday.cells[20]?.date, '2026-12-20');
  const byDate = new Map(sunday.cells.map((cell) => [cell.date, cell]));
  assert.equal(byDate.get('2026-12-16')?.level, 4);
  assert.equal(byDate.get('2026-12-17')?.level, 0);
  assert.equal(byDate.get('2026-12-18')?.level, 2);
  assert.equal(byDate.get('2026-12-19')?.level, 4);
  assert.equal(byDate.get('2026-12-20')?.level, 1);

  // On Wednesday, the last column only contains Monday through today.
  const wednesday = buildHeatmapCells(daily, { weeks: 2, endDate: '2026-12-16' });
  assert.equal(wednesday.startDate, '2026-11-30');
  assert.equal(wednesday.endDate, '2026-12-16');
  assert.equal(wednesday.cells.length, 17);
  assert.deepEqual(wednesday.cells.slice(-3).map((cell) => cell.date), [
    '2026-12-14',
    '2026-12-15',
    '2026-12-16',
  ]);
  assert.equal(wednesday.cells.every((cell) => cell.date <= '2026-12-16'), true);
  assert.equal(Math.ceil(wednesday.cells.length / 7), 3);

  const yearSunday = buildHeatmapCells(daily, { endDate: '2026-12-20' });
  assert.equal(yearSunday.startDate, '2025-12-15');
  assert.equal(yearSunday.cells.length, 371);
  assert.equal(Math.ceil(yearSunday.cells.length / 7), 53);
  assert.equal(yearSunday.cells[yearSunday.cells.length - 1]?.date, '2026-12-20');
  const yearWednesday = buildHeatmapCells(daily, { endDate: '2026-12-16' });
  assert.equal(yearWednesday.cells.length, 367);
  assert.equal(Math.ceil(yearWednesday.cells.length / 7), 53);
  assert.equal(yearWednesday.cells[yearWednesday.cells.length - 1]?.date, '2026-12-16');

  const emptyWithEnd = buildHeatmapCells([], { weeks: 2, endDate: '2026-12-16' });
  assert.equal(emptyWithEnd.cells.length, 17);
  assert.equal(emptyWithEnd.cells.every((cell) => cell.total === 0 && cell.level === 0), true);
  assert.equal(buildHeatmapCells([]).cells.length, 0);
});

test('jump target resolution and turn element selection prefer visible user messages', () => {
  assert.deepEqual(resolveJumpTarget({ session_id: 's1', turn: 2, turn_start_seq: 9 }), {
    kind: 'turn',
    sessionId: 's1',
    turn: 2,
    turnStartSeq: 9,
    reason: null,
  });
  assert.deepEqual(resolveJumpTarget({ session_id: 's1', turn: null, turn_start_seq: 9 }), {
    kind: 'session',
    sessionId: 's1',
    turn: null,
    turnStartSeq: 9,
    reason: null,
  });
  assert.deepEqual(resolveJumpTarget({ session_id: null, turn: 2, turn_start_seq: null }), {
    kind: 'none',
    sessionId: null,
    turn: null,
    turnStartSeq: null,
    reason: 'no-session',
  });
  assert.equal(resolveJumpTarget({ session_id: ' s1 ', turn: 0, turn_start_seq: -1 }).turnStartSeq, null);

  const assistant = fakeTurnElement({ 'data-chat-flow-kind': 'assistant' });
  const userHidden = fakeTurnElement({ 'data-chat-flow-kind': 'user' }, { hiddenAttr: true });
  const userHiddenAncestor = fakeTurnElement({ 'data-chat-flow-kind': 'user' }, { hiddenAncestor: true });
  const user = fakeTurnElement({ 'data-chat-flow-kind': 'user' });
  assert.equal(pickVisibleTurnElement([assistant, userHidden, userHiddenAncestor, user]), user);
  assert.equal(pickVisibleTurnElement([userHidden, assistant]), assistant);
  assert.equal(pickVisibleTurnElement([userHidden]), null);

  const preferredQueries: string[] = [];
  const root = {
    querySelectorAll(selector: string) {
      preferredQueries.push(selector);
      if (selector === '[data-chat-turn="4"][data-chat-flow-kind="user"]') return [];
      if (selector === '[data-chat-turn="4"]') return [assistant];
      return [];
    },
  };
  assert.equal(findTurnElement(root, 4), assistant);
  assert.deepEqual(preferredQueries, ['[data-chat-turn="4"][data-chat-flow-kind="user"]', '[data-chat-turn="4"]']);
});

test('toast source, history loader, and jump controller produce state, history, and fallback notices', async () => {
  const toast = createToastSource();
  let notifications = 0;
  const unsubscribe = toast.hooks.toast.subscribe(() => {
    notifications += 1;
  });
  const first = toast.notify({ tone: 'warning', message: 'warn' });
  assert.equal(toast.hooks.toast.getSnapshot()?.seq, first);
  assert.equal(toast.hooks.toast.getSnapshot()?.durationMs, 6500);
  const second = toast.notify({ message: 'info', durationMs: 10, actionLabel: 'Retry', action: () => {} });
  assert.equal(second > first, true);
  assert.equal(toast.hooks.toast.getSnapshot()?.durationMs, 10);
  assert.equal(toast.hooks.toast.getSnapshot()?.actionLabel, 'Retry');
  toast.dismiss(first);
  assert.equal(toast.hooks.toast.getSnapshot()?.seq, second, 'stale dismiss must not clear newer toast');
  toast.dismiss(second);
  assert.equal(toast.hooks.toast.getSnapshot(), null);
  assert.equal(notifications, 3);
  unsubscribe();

  assert.equal(createHistoryLoader({}, 's1', null), null);
  const calls: unknown[] = [];
  const fakeContext = {
    get(name: string) {
      if (name !== 'sessions') return undefined;
      return {
        retain(sessionId: string, options: Record<string, unknown>) {
          calls.push(['retain', sessionId, options]);
          return {
            ready: Promise.resolve(),
            binding: {
              session: {
                async loadThrough(seq: number) {
                  calls.push(['loadThrough', seq]);
                },
              },
            },
            release() {
              calls.push(['release']);
            },
          };
        },
      };
    },
  };
  const loader = createHistoryLoader(fakeContext, 'session-1', 12);
  assert.ok(loader);
  await loader!();
  assert.deepEqual(calls, [
    ['retain', 'session-1', { source: 'assayWorkbench', connection: true }],
    ['loadThrough', 12],
    ['release'],
  ]);

  const t = createFallbackTranslate(zh);
  const toastStates: Array<{ tone?: string; message: string; action?: (() => void) | null }> = [];
  const opened: string[] = [];
  const clickContext = {
    get(name: string) {
      if (name !== 'uiWorkspace') return undefined;
      return {
        openSession(sessionId: string) {
          opened.push(sessionId);
        },
      };
    },
  };
  let mounted = false;
  const target = fakeTurnElement({ 'data-chat-turn': '1', 'data-chat-flow-kind': 'user' });
  const observedSelectors: string[] = [];
  let observerCallback: (() => void) | null = null;
  const FakeObserver = (callback: () => void) => {
    observerCallback = callback;
    return {
      observe() {},
      disconnect() {},
    };
  };
  const fakeDocument = {
    documentElement: {},
    querySelectorAll(selector: string) {
      observedSelectors.push(selector);
      if (selector === '.assay-wb-jump-highlight') return [];
      if (mounted && selector.includes('data-chat-turn="1"')) return [target];
      return [];
    },
  };
  const controller = createJumpHandlerController(
    clickContext,
    (input) => {
      toastStates.push({
        tone: input.tone,
        message: input.message,
        action: input.action ?? null,
      });
      return toastStates.length;
    },
    { document: fakeDocument, MutationObserverCtor: FakeObserver, timeoutMs: 120, highlightMs: 100 },
  );

  controller.jump({ session_id: null, turn: 1, turn_start_seq: null }, t);
  assert.equal(opened.length, 0);
  assert.match(toastStates[0]?.message ?? '', /没有关联会话/);

  controller.jump({ session_id: 'session-legacy', turn: 1, turn_start_seq: 5 }, t);
  assert.equal(opened.length, 1);
  assert.match(toastStates[toastStates.length - 1]?.message ?? '', /正在打开会话/);
  mounted = true;
  assert.ok(observerCallback);
  (observerCallback as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(target.state.scrolled.length, 1);
  assert.equal((target.state.scrolled[0] as { block?: string })?.block, 'center');
  assert.equal(target.classList.contains('assay-wb-jump-highlight'), true);
  assert.match(toastStates[toastStates.length - 1]?.message ?? '', /已定位到第 1 轮对话/);
  assert.equal(toastStates[toastStates.length - 1]?.tone, 'success');

  // Timeout path: the element never appears; the warning offers a retry action.
  const beforeTimeoutCount = toastStates.length;
  controller.jump({ session_id: 'session-timeout', turn: 9, turn_start_seq: null }, t);
  assert.equal(opened[opened.length - 1], 'session-timeout');
  await new Promise((resolve) => setTimeout(resolve, 170));
  const timeoutToast = toastStates[toastStates.length - 1];
  assert.equal(toastStates.length > beforeTimeoutCount, true);
  assert.match(timeoutToast?.message ?? '', /未能.*定位到第 9 轮/);
  assert.equal(timeoutToast?.tone, 'warning');
  assert.equal(typeof timeoutToast?.action, 'function');
  const openedBeforeRetry = opened.length;
  timeoutToast?.action?.();
  assert.equal(opened.length, openedBeforeRetry, 'retry locates without reopening the session');
  assert.match(toastStates[toastStates.length - 1]?.message ?? '', /正在打开会话并定位第 9 轮/);
  controller.dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('locale dictionaries stay in sync and fallback translation interpolates', () => {
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.equal(NS, 'assay.workbench');
  assert.equal(LOCALES.zh, zh);
  const t = createFallbackTranslate(zh);
  assert.equal(t('toast.jumpLocated', { turn: 3 }), '已定位到第 3 轮对话。');
  assert.equal(t('missing.key'), 'missing.key');
  assert.equal(t('panel'), '符验工作台');
});

test('failure reasons render concise Chinese titles and brief explanations', () => {
  const t = createFallbackTranslate(zh);
  const cases: Array<[string, string, string]> = [
    ['check-answer-satisfaction', '回答内容未达标', '没答全、没答对或证据不足'],
    ['FAILED', '验证未通过', '未记录具体失败条件'],
    ['check-answer-references', '引用校验未通过', '引用文件不存在或超出工作区'],
    ['只读轮次：未运行项目 Pack 门禁（未验证）', '只读轮次未验证', '未运行项目门禁，不计通过'],
    ['UNKNOWN', '验证结果未知', '证据不足或未跑完，不算通过'],
    ['check-maintainer-test', '项目测试未通过', '测试失败或未达预期'],
  ];
  for (const [key, title, detail] of cases) {
    const copy = describeFailureReason(key, t);
    assert.deepEqual(copy, { title, detail });
  }

  const extraKeys = [
    'JUDGE_TIMEOUT: model slow',
    'JUDGE_NOT_CONFIGURED: missing judge',
    'JUDGE_UNKNOWN: evidence insufficient',
    'ANSWER_PAYLOAD_MISSING: empty',
    'SELF_REPORT_ONLY: no independent evidence',
    'STALE_EVIDENCE: workspace changed',
    'NO_GIT_BASELINE: no HEAD',
    'TIMED_OUT: 30s',
    'MISSING_EVIDENCE: none',
    'DB_CONNECT_FAILED: refused',
    'check-custom-deploy',
    'c-custom-goal',
    '一些未归类的中文失败摘要说明',
    'some unclassified english summary',
    '<verdict>',
  ];
  for (const key of [...cases.map(([key]) => key), ...extraKeys]) {
    const zhCopy = describeFailureReason(key, t);
    assert.doesNotMatch(`${zhCopy.title}${zhCopy.detail}`, /[a-zA-Z]/, `no English left for ${key}`);
    assert.ok([...zhCopy.title].length <= 10, `short zh title for ${key}: ${zhCopy.title}`);
    assert.ok([...zhCopy.detail].length <= 18, `short zh detail for ${key}: ${zhCopy.detail}`);
    const enCopy = describeFailureReason(key, createFallbackTranslate(en));
    assert.notEqual(enCopy.title, enCopy.detail);
    assert.ok(enCopy.title.length > 0 && enCopy.detail.length > 0);
  }
});

test('record details localize execution statuses, verdicts, metadata values and condition reasons', () => {
  const t = createFallbackTranslate(zh);
  assert.equal(executionStatusLabelOf('COMPLETED', t), '已完成');
  assert.equal(executionStatusLabelOf('NOT_RUN', t), '未运行');
  assert.equal(executionStatusLabelOf('custom_state', t), 'custom_state');
  assert.equal(expectationLabelOf('PASS', t), '通过');
  assert.equal(expectationLabelOf('FAIL', t), '失败');
  assert.equal(expectationLabelOf('UNKNOWN', t), '未知');
  assert.equal(expectationLabelOf('whatever', t), 'whatever');
  assert.equal(answerStatusLabelOf('JUDGE_REQUIRED', t), '未评审');
  assert.equal(answerStatusLabelOf('FINAL', t), '已完成');
  assert.equal(actionLabelOf('allow', t), '放行');
  assert.equal(actionLabelOf('block', t), '阻断');
  assert.equal(completionStatusLabelOf('verified', t), '已验证');
  assert.equal(completionStatusLabelOf('failed_unverified', t), '失败（未验证）');
  assert.equal(completionStatusLabelOf('unknown_unverified', t), '未知（未验证）');
  assert.equal(hostLabelOf('mcp-only', t), 'MCP 模式');
  assert.equal(hostLabelOf('other-host', t), 'other-host');
  assert.equal(
    conditionReasonLabelOf('JUDGE_UNKNOWN: evidence insufficient', t),
    '评审无法确认：现有证据不足以判定对错',
  );
  assert.equal(conditionReasonLabelOf('some raw error 500', t), 'some raw error 500');
  assert.equal(t('record.answerSideJudge'), '回答未评审');
  assert.equal(t('record.modeAuditValue'), '审计（audit）');
  assert.equal(t('records.noProjectsHint').includes('--patch'), false);
  assert.equal(t('settings.toggleLabel'), '启用其他模型符验');
  assert.equal(t('charts.reasonsTitle'), '未通过原因 Top');
  assert.equal(t('error.failedListTitle', { count: 1 }), '无法查询的项目（1）');
  assert.equal(executionStatusLabelOf('COMPLETED', createFallbackTranslate(en)), 'Completed');
  assert.equal(hostLabelOf('mcp-only', createFallbackTranslate(en)), 'MCP mode');
  const pageSource = readFileSync(path.join(here, '..', 'src', 'client', 'WorkbenchPage.tsx'), 'utf8');
  assert.doesNotMatch(pageSource, /answerSideVerdict/);
  assert.match(pageSource, /error\.failedListTitle/);
  assert.match(pageSource, /conditionReasonLabelOf/);
});

test('workbench styles register theme tokens and clean up safely', () => {
  assert.match(WORKBENCH_CSS, /--dsw-alias-label-primary/);
  assert.match(WORKBENCH_CSS, /--dsw-alias-state-success-primary/);
  assert.match(WORKBENCH_CSS, /--dsw-alias-state-error-primary/);
  assert.match(WORKBENCH_CSS, /--dsw-alias-state-warn-primary/);
  assert.match(WORKBENCH_CSS, /assay-wb-jump-highlight/);
  assert.match(WORKBENCH_CSS, /--assay-wb-hm-cols/);
  assert.match(WORKBENCH_CSS, /aspect-ratio: 1 \/ 1/);
  assert.match(WORKBENCH_CSS, /assay-wb-kpi\.is-clickable/);
  assert.match(WORKBENCH_CSS, /assay-wb-filter-chip/);
  const appended: Array<{ id: string; textContent: string; parentNode?: unknown }> = [];
  const head = {
    children: [] as unknown[],
    appendChild(node: any) {
      appended.push(node);
      node.parentNode = head;
      head.children.push(node);
    },
    removeChild(node: any) {
      const index = head.children.indexOf(node);
      if (index >= 0) head.children.splice(index, 1);
      node.parentNode = null;
    },
  };
  const fakeDoc = {
    head,
    createElement() {
      return {
        id: '',
        textContent: '',
        remove() {
          const index = head.children.indexOf(this);
          if (index >= 0) head.children.splice(index, 1);
          this.parentNode = null;
        },
      };
    },
    getElementById(id: string) {
      return head.children.find((node: any) => node.id === id) ?? null;
    },
  };
  const cleanupFirst = installWorkbenchStyles(fakeDoc);
  assert.equal(head.children.length, 1);
  assert.equal((head.children[0] as any).id, WORKBENCH_STYLE_ID);
  assert.match((head.children[0] as any).textContent, /assay-wb-root/);
  const cleanupSecond = installWorkbenchStyles(fakeDoc);
  assert.equal(head.children.length, 1);
  cleanupFirst();
  assert.equal(head.children.length, 1, 'stale cleanup must not remove the replacement style');
  cleanupSecond();
  assert.equal(head.children.length, 0);
});

test('built client bundle loads through the DSH module loader and registers workbench slots', () => {
  const candidates = [
    path.join(repoRoot, 'packages', 'cli', 'deepseek-harness', 'client.js'),
    path.join(repoRoot, 'packages', 'adapters', 'deepseek-harness', 'dist', 'client.js'),
  ];
  const bundlePath = candidates.find((candidate) => existsSync(candidate));
  assert.ok(bundlePath, 'client.js must be built before running this test (run npm run build)');
  const code = readFileSync(bundlePath, 'utf8');
  let registration: { id: string; factory: (require: (id: string) => unknown) => Record<string, any> } | null = null;
  const reactStub = {
    useEffect() {},
    useMemo(fn: () => unknown) {
      return fn();
    },
    useRef(value: unknown) {
      return { current: value };
    },
    useState(value: unknown) {
      return [value, () => {}];
    },
    useCallback(fn: unknown) {
      return fn;
    },
  };
  const jsxStub = {
    jsx(type: unknown, props: unknown) {
      return { type, props };
    },
    jsxs(type: unknown, props: unknown) {
      return { type, props };
    },
    Fragment: 'Fragment',
  };
  const sandbox: Record<string, any> = {
    window: {
      __ModuleLoader__: {
        load(def: typeof registration) {
          registration = def;
        },
      },
    },
    URL,
    fetch: async () => {
      throw new Error('fetch not expected during module load');
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: bundlePath });
  assert.ok(registration, 'bundle must call window.__ModuleLoader__.load');
  assert.equal(registration!.id, 'dsh-assay-plugin');
  const loaded = registration!.factory((id) => {
    if (id === 'react') return reactStub;
    if (id === 'react/jsx-runtime') return jsxStub;
    throw new Error(`unexpected external require: ${id}`);
  });
  assert.equal(loaded.name, 'dsh-assay-plugin');
  assert.deepEqual(Array.from(loaded.inject), ['slots', 'locale']);
  assert.equal(typeof loaded.apply, 'function');

  const effectCleanups: Array<() => void> = [];
  const registrations: Array<{ slot: string; options: Record<string, any>; component: unknown }> = [];
  const localeCalls: unknown[] = [];
  const ctx: Record<string, any> = {
    effect(callback: () => unknown) {
      const cleanup = callback();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void);
      return cleanup;
    },
    locale: {
      register(ns: string, dictionaries: unknown) {
        localeCalls.push([ns, dictionaries]);
        return () => {};
      },
      bind(ns: string) {
        return (key: string) => `${ns}:${key}`;
      },
    },
    slots: {
      inject(slot: string, callback: () => unknown) {
        registrations.push({ slot, options: {}, component: callback() });
        return () => {};
      },
      register(options: Record<string, any>, component: unknown) {
        registrations.push({ slot: options.name, options, component });
        return { kind: 'slot-registration', options };
      },
    },
    get() {
      return undefined;
    },
  };
  loaded.apply(ctx);

  assert.equal(localeCalls.length, 1);
  assert.equal(localeCalls[0]?.[0], 'assay.workbench');
  assert.ok(localeCalls[0]?.[1] && typeof localeCalls[0]?.[1] === 'object');

  const sidebar = registrations.find((entry) => entry.slot === 'sidebar.panellist');
  assert.ok(sidebar, 'sidebar.panellist entry must be registered');
  assert.equal(sidebar!.options.id, 'assay-workbench');
  assert.equal(sidebar!.options.order, 30);
  assert.equal(sidebar!.options.locale, 'assay.workbench');
  assert.equal(sidebar!.options.label(), 'assay.workbench:panel');
  assert.equal(typeof sidebar!.component, 'function');

  const main = registrations.find((entry) => entry.slot === 'main');
  assert.ok(main, 'main panel entry must be registered');
  assert.equal(main!.options.key, 'assay-workbench');
  assert.equal(main!.options.locale, 'assay.workbench');
  const mainInjected = main!.options.inject();
  assert.equal(typeof mainInjected.onJumpToRecord, 'function');
  assert.equal(main!.component?.name, 'WorkbenchPage');

  const settings = registrations.find((entry) => entry.slot === 'plugins.bundle.config');
  assert.ok(settings, 'plugins.bundle.config entry must be registered for the bundle settings page');
  assert.equal(settings!.options.key, 'dsh-assay-plugin');
  assert.equal(settings!.options.locale, 'assay.workbench');
  assert.equal(settings!.component?.name, 'AssaySettingsPage');

  const overlay = registrations.find((entry) => entry.slot === 'shell.overlay');
  assert.ok(overlay, 'toast overlay must be registered on shell.overlay');
  const overlayInjected = overlay!.options.inject();
  assert.equal(typeof overlayInjected.dismiss, 'function');
  const toastSeq = (() => {
    // Drive the injected toast hook through the observable directly.
    const observable = overlayInjected.hooks.toast;
    return observable.getSnapshot();
  })();
  assert.equal(toastSeq, null);

  for (const cleanup of effectCleanups) cleanup();
});

test('client bundle source avoids host-only imports and keeps the required module format', () => {
  const bundlePath = path.join(repoRoot, 'packages', 'cli', 'deepseek-harness', 'client.js');
  if (!existsSync(bundlePath)) return;
  const code = readFileSync(bundlePath, 'utf8');
  assert.match(code, /__ModuleLoader__\.load\(/);
  assert.match(code, /id:\s*"dsh-assay-plugin"/);
  assert.match(code, /plugins\.bundle\.config/);
  assert.match(code, /api\/assay-settings/);
  assert.match(code, /assay-settings-refresh/);
  assert.match(code, /settings\.effortLabel/);
  assert.doesNotMatch(code, /@deepseek-ai\/dsh-client-ui-primitives/);
  assert.doesNotMatch(code, /require\("node:/);
});

test('settings form validation accepts DSH model selections and rejects malformed ones', () => {
  const base: AssaySettingsSaveInput = { useExternalJudge: false, selection: null };
  assert.deepEqual(validateSettingsForm(base), { ok: true });

  const enabled: AssaySettingsSaveInput = {
    useExternalJudge: true,
    selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  };
  assert.deepEqual(validateSettingsForm(enabled), { ok: true });
  assert.deepEqual(validateSettingsForm({ useExternalJudge: true, selection: null }), { ok: true });

  const invalid = validateSettingsForm({
    useExternalJudge: true,
    selection: { provider: ' ', model: 'deepseek-chat' },
  });
  assert.equal(invalid.ok, false);
  assert.equal(!invalid.ok && invalid.code, 'invalid-request');
});

test('settings errors are localized and the settings page styles the model catalog controls', () => {
  const t = createFallbackTranslate(zh);
  assert.equal(
    formatSettingsError({ code: 'connectivity-failed', message: '模型未返回有效内容' }, t),
    '模型连通性校验失败：模型未返回有效内容',
  );
  assert.equal(
    formatSettingsError({ code: 'missing-model' }, t),
    '请选择符验模型，或先在 DSH 设置中配置默认模型。',
  );
  assert.equal(
    formatSettingsError({ code: 'model-not-found' }, t),
    '所选模型不在 DSH 当前可选模型列表中，请刷新列表后重新选择。',
  );
  assert.equal(
    formatSettingsError({ code: 'catalog-unavailable', message: 'offline' }, t),
    '暂时无法读取 DSH 可选模型列表：offline',
  );
  assert.match(WORKBENCH_CSS, /\.assay-settings-root/);
  assert.match(WORKBENCH_CSS, /\.assay-settings-switch\.is-on/);
  assert.match(WORKBENCH_CSS, /\.assay-settings-input:focus/);
  assert.match(WORKBENCH_CSS, /\.assay-settings-select/);
  assert.match(WORKBENCH_CSS, /\.assay-settings-refresh/);
  assert.match(WORKBENCH_CSS, /\.assay-settings-warn/);
  assert.equal(t('settings.modelsRefresh'), '刷新模型列表');
  assert.equal(t('settings.effortLabel'), '推理强度（可选）');
});

test('settings page renders a DSH model select with refresh and reasoning effort controls', () => {
  const source = readFileSync(path.join(here, '..', 'src', 'client', 'SettingsPage.tsx'), 'utf8');
  assert.match(source, /className="assay-settings-input assay-settings-select"/);
  assert.match(source, /settings\.modelsRefresh/);
  assert.match(source, /settings\.effortLabel/);
  assert.match(source, /settings\.effectiveModel/);
  assert.match(source, /decodeModelVal/);
  assert.doesNotMatch(source, /apiKey/);
});
