import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RunMode, VerdictState } from '@assay/core';
import {
  Store,
  TURN_VERIFICATION_KINDS,
  type RunRow,
  type TurnVerificationKind,
  type TurnVerificationMissingCondition,
  type TurnVerificationRecord,
} from '@assay/storage';
import { loadConfig } from './config.js';
import { UsageError, type ParsedArgs } from './args.js';
import { protocolEnvelope } from './protocol.js';

const WORKBENCH_SPEC_VERSION = '0.1.0';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const ANSWER_TASK_ID = 'assay-answer';
const ANSWER_PACK_ID = 'assay-answer-verify';

const RANGES = ['today', '7d', '30d', 'all'] as const;
export type WorkbenchRange = (typeof RANGES)[number];
const VERDICTS: readonly VerdictState[] = ['PASS', 'FAILED', 'UNKNOWN'];

const STATUS_KEYS: Record<VerdictState, 'pass' | 'failed' | 'unknown'> = {
  PASS: 'pass',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Workbench ranges follow the user's local calendar day: a run at 00:30 local
// belongs to today, not to yesterday (which UTC grouping would report in UTC+8).
function isoDateOf(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? formatLocalDate(new Date(parsed)) : value.slice(0, 10);
}

function addLocalDays(date: string, delta: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return formatLocalDate(new Date(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + delta));
}

function localDayStartIso(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1).toISOString();
}

function parseRange(raw: string | undefined): WorkbenchRange {
  const value = raw ?? 'all';
  if (!(RANGES as readonly string[]).includes(value)) {
    throw new UsageError(`--range must be one of ${RANGES.join(', ')}, got: ${value}`);
  }
  return value as WorkbenchRange;
}

function parseStatus(raw: string | undefined): VerdictState | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toUpperCase();
  if (!(VERDICTS as readonly string[]).includes(value)) {
    throw new UsageError(`--status must be one of ${VERDICTS.join(', ')}, got: ${raw}`);
  }
  return value as VerdictState;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new UsageError(`--limit must be an integer between 1 and ${MAX_LIMIT}, got: ${raw}`);
  }
  return value;
}

function parseNow(raw: string | undefined): string {
  if (raw === undefined) return new Date().toISOString();
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new UsageError(`--now must be an ISO-8601 timestamp, got: ${raw}`);
  return new Date(parsed).toISOString();
}

function sanitizeMissingConditions(raw: unknown): TurnVerificationMissingCondition[] {
  if (!Array.isArray(raw)) return [];
  const result: TurnVerificationMissingCondition[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!isRecord(item)) continue;
    const entry: TurnVerificationMissingCondition = {};
    const textFields: Array<
      [keyof Pick<TurnVerificationMissingCondition, 'check_id' | 'criterion_id' | 'expected' | 'actual' | 'execution_status' | 'reason'>, number]
    > = [
      ['check_id', 200],
      ['criterion_id', 200],
      ['expected', 100],
      ['actual', 100],
      ['execution_status', 100],
      ['reason', 500],
    ];
    for (const [field, maxLength] of textFields) {
      const value = item[field];
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed.length > 0) entry[field] = trimmed.slice(0, maxLength);
    }
    if (Array.isArray(item.evidence_refs)) {
      entry.evidence_refs = item.evidence_refs
        .filter((ref): ref is string => typeof ref === 'string')
        .map((ref) => ref.trim().slice(0, 300))
        .filter((ref) => ref.length > 0)
        .slice(0, 10);
    }
    result.push(entry);
  }
  return result;
}

export interface WorkbenchTaskRecord {
  record_id: string;
  source: 'ledger' | 'legacy';
  host: string;
  project_root: string;
  project_name: string;
  workspace: string | null;
  session_id: string | null;
  turn: number | null;
  attempt: number | null;
  turn_start_seq: number | null;
  question: string | null;
  question_digest: string | null;
  kind: TurnVerificationKind;
  read_only: boolean;
  mode: RunMode;
  completion_request_id: string | null;
  run_id: string | null;
  answer_verdict: VerdictState | null;
  answer_status: string | null;
  answer_run_id: string | null;
  verdict: VerdictState;
  action: string | null;
  enforced: boolean;
  completion_status: string | null;
  summary: string | null;
  missing_conditions: TurnVerificationMissingCondition[];
  duration_ms: number | null;
  task_id: string | null;
  pack_id: string | null;
  created_at: string;
}

export interface WorkbenchKindStats {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
}

export interface WorkbenchDailyBucket extends WorkbenchKindStats {
  date: string;
}

export interface WorkbenchProjectSummary {
  project_root: string;
  name: string;
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  pass_rate: number | null;
}

export interface WorkbenchOverview {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  pass_rate: number | null;
  by_status: Record<VerdictState, number>;
  by_kind: Record<TurnVerificationKind, WorkbenchKindStats>;
  daily: WorkbenchDailyBucket[];
  by_project: WorkbenchProjectSummary[];
  failure_reasons: Array<{ key: string; count: number }>;
  average_duration_ms: number | null;
  duration_samples: number;
  sessions: number;
}

export interface WorkbenchQueryResult {
  spec_version: string;
  generated_at: string;
  project: { root: string; name: string };
  range: WorkbenchRange;
  filters: {
    status: VerdictState | null;
    project: string | null;
    search: string | null;
    limit: number;
  };
  overview: WorkbenchOverview;
  records: WorkbenchTaskRecord[];
}

export interface BuildWorkbenchOptions {
  projectRoot: string;
  cwd: string;
  range: WorkbenchRange;
  status?: VerdictState;
  project?: string;
  search?: string;
  limit: number;
  now: string;
}

interface ProtocolSessionLink {
  session_id: string | null;
  turn: number | null;
  attempt: number | null;
}

function emptyKindStats(): WorkbenchKindStats {
  return { total: 0, pass: 0, failed: 0, unknown: 0 };
}

function passRate(pass: number, total: number): number | null {
  return total === 0 ? null : Math.round((pass / total) * 10000) / 10000;
}

function compareTaskRecords(left: WorkbenchTaskRecord, right: WorkbenchTaskRecord): number {
  const leftTime = Date.parse(left.created_at);
  const rightTime = Date.parse(right.created_at);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  const lexical = right.created_at.localeCompare(left.created_at);
  if (lexical !== 0) return lexical;
  return right.record_id.localeCompare(left.record_id);
}

function ledgerToTaskRecord(record: TurnVerificationRecord, runsById: Map<string, RunRow>): WorkbenchTaskRecord {
  const run = record.run_id === null ? undefined : runsById.get(record.run_id);
  return {
    record_id: record.record_id,
    source: 'ledger',
    host: record.host,
    project_root: record.project_root,
    project_name: path.basename(record.project_root) || record.project_root,
    workspace: record.workspace,
    session_id: record.session_id,
    turn: record.turn,
    attempt: record.attempt,
    turn_start_seq: record.turn_start_seq,
    question: record.question,
    question_digest: record.question_digest,
    kind: record.kind,
    read_only: record.read_only,
    mode: record.mode,
    completion_request_id: record.completion_request_id,
    run_id: record.run_id,
    answer_verdict: record.answer_verdict,
    answer_status: record.answer_status,
    answer_run_id: record.answer_run_id,
    verdict: record.verdict,
    action: record.action,
    enforced: record.enforced,
    completion_status: record.completion_status,
    summary: record.summary,
    missing_conditions: record.missing_conditions,
    duration_ms: record.duration_ms,
    task_id: run?.task_id ?? null,
    pack_id: run?.pack_id ?? null,
    created_at: record.created_at,
  };
}

function buildProtocolSessionIndex(store: Store): Map<string, ProtocolSessionLink> {
  const index = new Map<string, ProtocolSessionLink>();
  for (const event of store.listProtocolEvents()) {
    if (event.kind !== 'agent.completion_requested') continue;
    const payload = isRecord(event.payload) ? event.payload : {};
    const completionRequestId =
      typeof payload.completion_request_id === 'string' && payload.completion_request_id.trim().length > 0
        ? payload.completion_request_id
        : null;
    if (completionRequestId === null) continue;
    const link: ProtocolSessionLink = {
      session_id: event.session_id,
      turn: integerOrNull(payload.turn),
      attempt: integerOrNull(payload.attempt),
    };
    index.set(`${event.host}:${completionRequestId}`, link);
    if (!index.has(completionRequestId)) index.set(completionRequestId, link);
  }
  return index;
}

function legacyRecordsForRuns(
  store: Store,
  runs: readonly RunRow[],
  projectRoot: string,
  ledgerRecords: readonly TurnVerificationRecord[],
): WorkbenchTaskRecord[] {
  const ledgerRunIds = new Set<string>();
  const ledgerCompletionIds = new Set<string>();
  for (const record of ledgerRecords) {
    if (record.run_id !== null) ledgerRunIds.add(record.run_id);
    if (record.answer_run_id !== null) ledgerRunIds.add(record.answer_run_id);
    if (record.completion_request_id !== null) {
      ledgerCompletionIds.add(`${record.host}:${record.completion_request_id}`);
      ledgerCompletionIds.add(record.completion_request_id);
    }
  }
  const protocolIndex = buildProtocolSessionIndex(store);
  const verdictsByRun = store.listVerdicts();
  const completionsByRun = store.listCompletionRequestsByRun();
  const records: WorkbenchTaskRecord[] = [];
  for (const run of runs) {
    if (ledgerRunIds.has(run.id)) continue;
    const verdict = verdictsByRun.get(run.id);
    if (!verdict) continue;
    const completion = completionsByRun.get(run.id) ?? null;
    if (
      completion &&
      (ledgerCompletionIds.has(`${completion.host}:${completion.completion_request_id}`) ||
        ledgerCompletionIds.has(completion.completion_request_id))
    ) {
      continue;
    }
    const kind: TurnVerificationKind = run.task_id === ANSWER_TASK_ID || run.pack_id === ANSWER_PACK_ID ? 'answer' : 'pack';
    const host = completion?.host ?? (kind === 'answer' ? 'mcp-only' : 'cli');
    const decision = completion && isRecord(completion.decision) ? completion.decision : null;
    const feedback = decision && isRecord(decision.feedback) ? decision.feedback : null;
    const link =
      host === 'deepseek-harness' && completion
        ? (protocolIndex.get(`${host}:${completion.completion_request_id}`) ??
          protocolIndex.get(completion.completion_request_id))
        : undefined;
    const durationMs =
      run.finished_at === null
        ? null
        : (() => {
            const finished = Date.parse(run.finished_at);
            const started = Date.parse(run.started_at);
            return Number.isFinite(finished) && Number.isFinite(started)
              ? Math.max(0, finished - started)
              : null;
          })();
    const rawSummary =
      typeof feedback?.summary === 'string' && feedback.summary.trim().length > 0
        ? feedback.summary.trim()
        : typeof feedback?.display_label === 'string' && feedback.display_label.trim().length > 0
          ? feedback.display_label.trim()
          : null;
    const createdTime = Date.parse(verdict.created_at);
    const createdAt = Number.isFinite(createdTime) ? new Date(createdTime).toISOString() : verdict.created_at;
    records.push({
      record_id: `legacy_${run.id}`,
      source: 'legacy',
      host,
      project_root: projectRoot,
      project_name: path.basename(projectRoot) || projectRoot,
      workspace: null,
      session_id: link?.session_id ?? null,
      turn: link?.turn ?? null,
      attempt: link?.attempt ?? null,
      turn_start_seq: null,
      question: null,
      question_digest: null,
      kind,
      read_only: kind === 'answer',
      mode: completion?.mode ?? run.mode,
      completion_request_id: completion?.completion_request_id ?? null,
      run_id: run.id,
      answer_verdict: null,
      answer_status: null,
      answer_run_id: null,
      verdict: verdict.verdict,
      action: completion?.action ?? null,
      enforced: completion ? Boolean(completion.enforced) : false,
      completion_status:
        decision !== null && typeof decision.completion_status === 'string' ? decision.completion_status : null,
      summary: rawSummary === null ? null : rawSummary.slice(0, 500),
      missing_conditions: feedback ? sanitizeMissingConditions(feedback.missing_conditions) : [],
      duration_ms: durationMs,
      task_id: run.task_id,
      pack_id: run.pack_id,
      created_at: createdAt,
    });
  }
  return records;
}

function matchesProjectFilter(record: WorkbenchTaskRecord, project: string, cwd: string): boolean {
  const raw = project.trim();
  if (raw.length === 0) return true;
  const recordRoot = path.resolve(record.project_root);
  const resolved = path.resolve(cwd, raw);
  return (
    recordRoot === resolved ||
    record.project_root === raw ||
    record.project_name === raw ||
    path.basename(recordRoot) === raw
  );
}

function recordSearchText(record: WorkbenchTaskRecord): string {
  const parts: Array<string | null> = [
    record.question,
    record.summary,
    record.session_id,
    record.run_id,
    record.answer_run_id,
    record.task_id,
    record.pack_id,
    record.completion_request_id,
    record.project_name,
    record.project_root,
    record.host,
    record.kind,
    record.action,
  ];
  for (const condition of record.missing_conditions) {
    parts.push(condition.check_id ?? null, condition.criterion_id ?? null, condition.reason ?? null);
  }
  return parts.filter((part): part is string => part !== null && part.length > 0).join('\n').toLowerCase();
}

function failureReasonKey(record: WorkbenchTaskRecord): string {
  for (const condition of record.missing_conditions) {
    const key = condition.check_id ?? condition.criterion_id;
    if (key !== undefined && key.length > 0) return key;
  }
  if (record.summary !== null && record.summary.length > 0) return record.summary.slice(0, 80);
  return record.verdict;
}

function summarizeOverview(
  records: readonly WorkbenchTaskRecord[],
  rangeWindow: { dailyStart: string | null; dailyEnd: string | null },
): WorkbenchOverview {
  const byStatus: Record<VerdictState, number> = { PASS: 0, FAILED: 0, UNKNOWN: 0 };
  const byKind = Object.fromEntries(TURN_VERIFICATION_KINDS.map((kind) => [kind, emptyKindStats()])) as Record<
    TurnVerificationKind,
    WorkbenchKindStats
  >;
  const projectMap = new Map<string, WorkbenchProjectSummary>();
  const reasonCounts = new Map<string, number>();
  const sessionIds = new Set<string>();
  let durationSum = 0;
  let durationCount = 0;
  const recordDates: string[] = [];

  for (const record of records) {
    byStatus[record.verdict] += 1;
    const kindStats = byKind[record.kind];
    kindStats.total += 1;
    kindStats[STATUS_KEYS[record.verdict]] += 1;
    const projectRoot = path.resolve(record.project_root);
    const project =
      projectMap.get(projectRoot) ??
      ({
        project_root: projectRoot,
        name: path.basename(projectRoot) || projectRoot,
        total: 0,
        pass: 0,
        failed: 0,
        unknown: 0,
        pass_rate: null,
      } satisfies WorkbenchProjectSummary);
    project.total += 1;
    project[STATUS_KEYS[record.verdict]] += 1;
    project.pass_rate = passRate(project.pass, project.total);
    projectMap.set(projectRoot, project);
    if (record.session_id !== null) sessionIds.add(record.session_id);
    if (record.duration_ms !== null) {
      durationSum += record.duration_ms;
      durationCount += 1;
    }
    if (record.verdict !== 'PASS') {
      const key = failureReasonKey(record);
      reasonCounts.set(key, (reasonCounts.get(key) ?? 0) + 1);
    }
    recordDates.push(isoDateOf(record.created_at));
  }

  let dailyStart = rangeWindow.dailyStart;
  let dailyEnd = rangeWindow.dailyEnd;
  if (dailyStart === null || dailyEnd === null) {
    const sortedDates = [...recordDates].sort();
    const first = sortedDates[0];
    const last = sortedDates[sortedDates.length - 1];
    dailyStart = first ?? null;
    dailyEnd = last ?? null;
  }
  const daily: WorkbenchDailyBucket[] = [];
  if (dailyStart !== null && dailyEnd !== null) {
    const dateCounts = new Map<string, VerdictState[]>();
    for (let index = 0; index < records.length; index += 1) {
      const date = recordDates[index];
      if (date === undefined) continue;
      const list = dateCounts.get(date);
      if (list === undefined) dateCounts.set(date, [records[index]!.verdict]);
      else list.push(records[index]!.verdict);
    }
    let cursor = dailyStart;
    let guard = 0;
    while (cursor <= dailyEnd && guard < 3660) {
      const bucket: WorkbenchDailyBucket = { date: cursor, ...emptyKindStats() };
      for (const verdict of dateCounts.get(cursor) ?? []) {
        bucket.total += 1;
        bucket[STATUS_KEYS[verdict]] += 1;
      }
      daily.push(bucket);
      cursor = addLocalDays(cursor, 1);
      guard += 1;
    }
  }

  return {
    total: records.length,
    pass: byStatus.PASS,
    failed: byStatus.FAILED,
    unknown: byStatus.UNKNOWN,
    pass_rate: passRate(byStatus.PASS, records.length),
    by_status: byStatus,
    by_kind: byKind,
    daily,
    by_project: [...projectMap.values()].sort(
      (left, right) => right.total - left.total || left.name.localeCompare(right.name),
    ),
    failure_reasons: [...reasonCounts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, 10)
      .map(([key, count]) => ({ key, count })),
    average_duration_ms: durationCount === 0 ? null : Math.round(durationSum / durationCount),
    duration_samples: durationCount,
    sessions: sessionIds.size,
  };
}

export function buildWorkbenchResult(store: Store, options: BuildWorkbenchOptions): WorkbenchQueryResult {
  const projectRoot = path.resolve(options.projectRoot);
  const now = parseNow(options.now);
  const today = formatLocalDate(new Date(now));
  let fromIso: string | null = null;
  let dailyStart: string | null = null;
  let dailyEnd: string | null = null;
  if (options.range === 'today') {
    dailyStart = today;
    dailyEnd = today;
    fromIso = localDayStartIso(today);
  } else if (options.range === '7d') {
    dailyStart = addLocalDays(today, -6);
    dailyEnd = today;
    fromIso = localDayStartIso(dailyStart);
  } else if (options.range === '30d') {
    dailyStart = addLocalDays(today, -29);
    dailyEnd = today;
    fromIso = localDayStartIso(dailyStart);
  }

  const runs = store.listRuns();
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const ledgerRecords = store.listTurnVerifications(fromIso === null ? {} : { from: fromIso });
  const records: WorkbenchTaskRecord[] = ledgerRecords.map((record) => ledgerToTaskRecord(record, runsById));
  records.push(...legacyRecordsForRuns(store, runs, projectRoot, ledgerRecords));
  records.sort(compareTaskRecords);

  const fromTime = fromIso === null ? null : Date.parse(fromIso);
  let baseRecords = records.filter((record) => {
    if (fromTime === null) return true;
    const created = Date.parse(record.created_at);
    return Number.isFinite(created) && created >= fromTime;
  });
  if (options.project !== undefined && options.project.trim().length > 0) {
    const project = options.project;
    baseRecords = baseRecords.filter((record) => matchesProjectFilter(record, project, options.cwd));
  }

  let filtered = baseRecords;
  if (options.status !== undefined) {
    filtered = filtered.filter((record) => record.verdict === options.status);
  }
  if (options.search !== undefined && options.search.trim().length > 0) {
    const needle = options.search.trim().toLowerCase();
    filtered = filtered.filter((record) => recordSearchText(record).includes(needle));
  }

  const overview = summarizeOverview(baseRecords, { dailyStart, dailyEnd });
  return {
    spec_version: WORKBENCH_SPEC_VERSION,
    generated_at: now,
    project: { root: projectRoot, name: path.basename(projectRoot) || projectRoot },
    range: options.range,
    filters: {
      status: options.status ?? null,
      project: options.project ?? null,
      search: options.search ?? null,
      limit: options.limit,
    },
    overview,
    records: filtered.slice(0, options.limit),
  };
}

function formatPercent(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

function renderHumanResult(result: WorkbenchQueryResult): string {
  const lines: string[] = [];
  lines.push(`Workbench: ${result.project.name} (${result.project.root})`);
  lines.push(`Range:     ${result.range}`);
  lines.push(
    `Overview:  ${result.overview.total} total, ${result.overview.pass} PASS, ` +
      `${result.overview.failed} FAILED, ${result.overview.unknown} UNKNOWN, ` +
      `pass rate ${formatPercent(result.overview.pass_rate)}`,
  );
  const kinds = Object.entries(result.overview.by_kind)
    .filter(([, stats]) => stats.total > 0)
    .map(([kind, stats]) => `${kind}=${stats.total}`);
  if (kinds.length > 0) lines.push(`Kinds:     ${kinds.join(', ')}`);
  if (result.overview.by_project.length > 0) {
    lines.push(
      `Projects:  ${result.overview.by_project
        .map((item) => `${item.name}(${item.total}, ${formatPercent(item.pass_rate)})`)
        .join(', ')}`,
    );
  }
  lines.push(`Records:   ${result.records.length} shown (limit ${result.filters.limit})`);
  for (const record of result.records) {
    const location =
      record.session_id === null
        ? ''
        : ` session=${record.session_id}${record.turn === null ? '' : `#turn${record.turn}`}`;
    const title = record.question ?? record.summary ?? record.task_id ?? record.pack_id ?? '(no question captured)';
    lines.push(
      `  [${record.verdict}] ${record.created_at} ${record.kind} ${record.host}${location} ${title.replace(/\s+/g, ' ').slice(0, 120)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function commandWorkbenchRecord(cwd: string, parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals.length > 0) throw new UsageError('assay workbench record takes options only');
  const file = parsed.flags.get('file');
  const text = file
    ? readFileSync(path.resolve(cwd, file), 'utf8')
    : await readStdin();
  let document: unknown;
  try {
    document = JSON.parse(text) as unknown;
  } catch (error) {
    throw new UsageError(`workbench record JSON is invalid: ${(error as Error).message}`);
  }
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const result = store.upsertTurnVerification(document, { defaultProjectRoot: config.directory });
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        status: result.status,
        record_id: result.record.record_id,
        verdict: result.record.verdict,
        kind: result.record.kind,
        missing_conditions: result.record.missing_conditions,
        next_actions: [],
      })}\n`,
    );
    return 0;
  } finally {
    store.close();
  }
}

export async function commandWorkbenchQuery(cwd: string, parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals.length > 0) throw new UsageError('assay workbench query takes options only');
  const range = parseRange(parsed.flags.get('range'));
  const status = parseStatus(parsed.flags.get('status'));
  const project = parsed.flags.get('project')?.trim();
  const search = parsed.flags.get('search')?.trim();
  if (search !== undefined && search.length > 200) {
    throw new UsageError('--search must be at most 200 characters');
  }
  const limit = parseLimit(parsed.flags.get('limit'));
  const now = parseNow(parsed.flags.get('now'));
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const result = buildWorkbenchResult(store, {
      projectRoot: config.directory,
      cwd,
      range,
      ...(status === undefined ? {} : { status }),
      ...(project === undefined || project.length === 0 ? {} : { project }),
      ...(search === undefined || search.length === 0 ? {} : { search }),
      limit,
      now,
    });
    if (parsed.booleans.has('json')) {
      process.stdout.write(`${JSON.stringify({ ...protocolEnvelope(), ...result })}\n`);
    } else {
      process.stdout.write(renderHumanResult(result));
    }
    return 0;
  } finally {
    store.close();
  }
}
