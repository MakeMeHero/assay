export type Verdict = 'PASS' | 'FAILED' | 'UNKNOWN';
export type WorkbenchRange = 'today' | '7d' | '30d' | 'all';
export type WorkbenchKind = 'pack' | 'answer' | 'gate_fault' | 'conflict' | 'refused';

export const VERDICTS: readonly Verdict[] = ['PASS', 'FAILED', 'UNKNOWN'];
export const WORKBENCH_RANGES: readonly WorkbenchRange[] = ['today', '7d', '30d', 'all'];
export const WORKBENCH_KINDS: readonly WorkbenchKind[] = ['pack', 'answer', 'gate_fault', 'conflict', 'refused'];
export const WORKBENCH_ENDPOINT = 'api/assay-workbench/overview';
export const INITIAL_LIMIT = 100;
export const LOAD_MORE_STEP = 100;
export const MAX_LIMIT = 500;
export const MAX_SEARCH_LENGTH = 200;

export interface MissingCondition {
  check_id?: string;
  criterion_id?: string;
  expected?: string;
  actual?: string;
  execution_status?: string;
  reason?: string;
  evidence_refs?: string[];
}

export interface WorkbenchRecord {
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
  kind: WorkbenchKind;
  read_only: boolean;
  mode: 'audit' | 'enforce';
  completion_request_id: string | null;
  run_id: string | null;
  answer_verdict: Verdict | null;
  answer_status: string | null;
  answer_run_id: string | null;
  verdict: Verdict;
  action: string | null;
  enforced: boolean;
  completion_status: string | null;
  summary: string | null;
  missing_conditions: MissingCondition[];
  duration_ms: number | null;
  task_id: string | null;
  pack_id: string | null;
  created_at: string;
}

export interface KindStats {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
}

export interface DailyBucket extends KindStats {
  date: string;
}

export interface ProjectOverview extends KindStats {
  project_root: string;
  name: string;
  pass_rate: number | null;
}

export interface FailureReason {
  key: string;
  count: number;
}

export interface WorkbenchOverview {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  pass_rate: number | null;
  by_status: Record<Verdict, number>;
  by_kind: Record<WorkbenchKind, KindStats>;
  daily: DailyBucket[];
  by_project: ProjectOverview[];
  failure_reasons: FailureReason[];
  average_duration_ms: number | null;
  duration_samples: number;
  sessions: number;
}

export interface WorkbenchProjectSummary {
  total: number;
  pass: number;
  failed: number;
  unknown: number;
  pass_rate: number | null;
}

export interface WorkbenchProjectStatus {
  id: string;
  root: string;
  name: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  summary: WorkbenchProjectSummary | null;
}

export interface WorkbenchFilters {
  status: Verdict | null;
  project: string | null;
  search: string | null;
  limit: number;
}

export interface WorkbenchResponse {
  spec_version: string;
  generated_at: string;
  range: WorkbenchRange;
  filters: WorkbenchFilters;
  projects: WorkbenchProjectStatus[];
  overview: WorkbenchOverview;
  records: WorkbenchRecord[];
}

export interface ProjectOption {
  root: string;
  name: string;
  ok: boolean;
}

export interface ChartBucket extends KindStats {
  date: string;
  fullLabel: string;
  label: string;
  days: number;
}

export interface HeatCell extends KindStats {
  date: string;
  level: 0 | 1 | 2 | 3 | 4;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function asCount(value: unknown): number {
  const parsed = asNumber(value);
  return parsed !== null && parsed >= 0 ? Math.floor(parsed) : 0;
}

function asRate(value: unknown): number | null {
  const parsed = asNumber(value);
  if (parsed === null || parsed < 0) return null;
  return parsed > 1 ? 1 : parsed;
}

function asVerdict(value: unknown): Verdict | null {
  return value === 'PASS' || value === 'FAILED' || value === 'UNKNOWN' ? value : null;
}

function asKind(value: unknown): WorkbenchKind {
  return WORKBENCH_KINDS.includes(value as WorkbenchKind) ? (value as WorkbenchKind) : 'pack';
}

function asRange(value: unknown): WorkbenchRange {
  return WORKBENCH_RANGES.includes(value as WorkbenchRange) ? (value as WorkbenchRange) : '30d';
}

function sanitizeMissingConditions(value: unknown): MissingCondition[] {
  if (!Array.isArray(value)) return [];
  const result: MissingCondition[] = [];
  for (const entry of value.slice(0, 50)) {
    if (!isRecord(entry)) continue;
    const condition: MissingCondition = {};
    for (const key of ['check_id', 'criterion_id', 'expected', 'actual', 'execution_status', 'reason'] as const) {
      const field = asString(entry[key]);
      if (field !== null) condition[key] = field.slice(0, 1000);
    }
    if (Array.isArray(entry.evidence_refs)) {
      const refs = entry.evidence_refs
        .filter((ref): ref is string => typeof ref === 'string' && ref.trim().length > 0)
        .map((ref) => ref.trim().slice(0, 300))
        .slice(0, 10);
      if (refs.length > 0) condition.evidence_refs = refs;
    }
    result.push(condition);
  }
  return result;
}

function normalizeRecord(raw: unknown): WorkbenchRecord | null {
  if (!isRecord(raw)) return null;
  const recordId = asString(raw.record_id);
  if (recordId === null) return null;
  const created = asString(raw.created_at) ?? new Date(0).toISOString();
  const kind = asKind(raw.kind);
  const mode = raw.mode === 'enforce' ? 'enforce' : 'audit';
  const source = raw.source === 'legacy' ? 'legacy' : 'ledger';
  const turn = asInteger(raw.turn);
  const attempt = asInteger(raw.attempt);
  const duration = asNumber(raw.duration_ms);
  return {
    record_id: recordId,
    source,
    host: asString(raw.host) ?? 'unknown',
    project_root: asString(raw.project_root) ?? '',
    project_name: asString(raw.project_name) ?? fileNameOf(asString(raw.project_root) ?? ''),
    workspace: asString(raw.workspace),
    session_id: asString(raw.session_id),
    turn,
    attempt,
    turn_start_seq: asInteger(raw.turn_start_seq),
    question: asString(raw.question),
    question_digest: asString(raw.question_digest),
    kind,
    read_only: raw.read_only === true,
    mode,
    completion_request_id: asString(raw.completion_request_id),
    run_id: asString(raw.run_id),
    answer_verdict: asVerdict(raw.answer_verdict),
    answer_status: asString(raw.answer_status),
    answer_run_id: asString(raw.answer_run_id),
    verdict: asVerdict(raw.verdict) ?? 'UNKNOWN',
    action: asString(raw.action),
    enforced: raw.enforced === true,
    completion_status: asString(raw.completion_status),
    summary: asString(raw.summary),
    missing_conditions: sanitizeMissingConditions(raw.missing_conditions),
    duration_ms: duration !== null && duration >= 0 ? Math.round(duration) : null,
    task_id: asString(raw.task_id),
    pack_id: asString(raw.pack_id),
    created_at: created,
  };
}

function normalizeKindStats(raw: unknown): KindStats {
  const record = isRecord(raw) ? raw : {};
  return {
    total: asCount(record.total),
    pass: asCount(record.pass),
    failed: asCount(record.failed),
    unknown: asCount(record.unknown),
  };
}

function normalizeOverview(raw: Record<string, unknown>): WorkbenchOverview {
  const byStatusRaw = isRecord(raw.by_status) ? raw.by_status : {};
  const byKindRaw = isRecord(raw.by_kind) ? raw.by_kind : {};
  const byKind = Object.fromEntries(
    WORKBENCH_KINDS.map((kind) => [kind, normalizeKindStats(byKindRaw[kind])]),
  ) as Record<WorkbenchKind, KindStats>;
  const daily: DailyBucket[] = [];
  if (Array.isArray(raw.daily)) {
    for (const entry of raw.daily) {
      if (!isRecord(entry) || typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) continue;
      daily.push({ date: entry.date, ...normalizeKindStats(entry) });
    }
  }
  daily.sort((left, right) => left.date.localeCompare(right.date));
  const byProject: ProjectOverview[] = [];
  if (Array.isArray(raw.by_project)) {
    for (const entry of raw.by_project) {
      if (!isRecord(entry)) continue;
      const root = asString(entry.project_root);
      if (root === null) continue;
      const stats = normalizeKindStats(entry);
      byProject.push({
        project_root: root,
        name: asString(entry.name) ?? fileNameOf(root),
        ...stats,
        pass_rate: stats.total === 0 ? null : Math.round((stats.pass / stats.total) * 10000) / 10000,
      });
    }
  }
  const failureReasons: FailureReason[] = [];
  if (Array.isArray(raw.failure_reasons)) {
    for (const entry of raw.failure_reasons) {
      if (!isRecord(entry) || typeof entry.key !== 'string' || entry.key.length === 0) continue;
      const count = asCount(entry.count);
      if (count > 0) failureReasons.push({ key: entry.key, count });
    }
  }
  const total = asCount(raw.total);
  const pass = asCount(raw.pass);
  const failed = asCount(raw.failed);
  const unknown = asCount(raw.unknown);
  const averageDuration = asNumber(raw.average_duration_ms);
  return {
    total,
    pass,
    failed,
    unknown,
    pass_rate: asRate(raw.pass_rate) ?? (total === 0 ? null : Math.round((pass / total) * 10000) / 10000),
    by_status: {
      PASS: asCount(byStatusRaw.PASS),
      FAILED: asCount(byStatusRaw.FAILED),
      UNKNOWN: asCount(byStatusRaw.UNKNOWN),
    },
    by_kind: byKind,
    daily,
    by_project: byProject,
    failure_reasons: failureReasons,
    average_duration_ms: averageDuration !== null && averageDuration >= 0 ? Math.round(averageDuration) : null,
    duration_samples: asCount(raw.duration_samples),
    sessions: asCount(raw.sessions),
  };
}

function normalizeProjects(raw: unknown): WorkbenchProjectStatus[] {
  if (!Array.isArray(raw)) return [];
  const projects: WorkbenchProjectStatus[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const root = asString(entry.root) ?? asString(entry.id);
    if (root === null) continue;
    const name = asString(entry.name) ?? fileNameOf(root);
    const ok = entry.ok === true;
    const errorRaw = isRecord(entry.error) ? entry.error : null;
    const summaryRaw = isRecord(entry.summary) ? entry.summary : null;
    projects.push({
      id: asString(entry.id) ?? root,
      root,
      name,
      ok,
      error:
        ok || errorRaw === null
          ? null
          : {
              code: asString(errorRaw.code) ?? 'PROJECT_QUERY_FAILED',
              message: asString(errorRaw.message) ?? 'unknown error',
            },
      summary:
        summaryRaw === null
          ? null
          : {
              total: asCount(summaryRaw.total),
              pass: asCount(summaryRaw.pass),
              failed: asCount(summaryRaw.failed),
              unknown: asCount(summaryRaw.unknown),
              pass_rate: asRate(summaryRaw.pass_rate),
            },
    });
  }
  return projects;
}

export function parseWorkbenchResponse(raw: unknown): WorkbenchResponse {
  if (!isRecord(raw) || !isRecord(raw.overview) || !Array.isArray(raw.records)) {
    throw new Error('invalid workbench response');
  }
  const overview = normalizeOverview(raw.overview);
  const records: WorkbenchRecord[] = [];
  for (const entry of raw.records) {
    const record = normalizeRecord(entry);
    if (record !== null) records.push(record);
  }
  const filtersRaw = isRecord(raw.filters) ? raw.filters : {};
  return {
    spec_version: asString(raw.spec_version) ?? '0.1.0',
    generated_at: asString(raw.generated_at) ?? new Date().toISOString(),
    range: asRange(raw.range),
    filters: {
      status: asVerdict(filtersRaw.status),
      project: asString(filtersRaw.project),
      search: asString(filtersRaw.search),
      limit: asInteger(filtersRaw.limit) ?? records.length,
    },
    projects: normalizeProjects(raw.projects),
    overview,
    records,
  };
}

export function extractWorkbenchError(raw: unknown, fallback: string): string {
  if (isRecord(raw) && isRecord(raw.error)) {
    const message = asString(raw.error.message);
    if (message !== null) return message;
  }
  return fallback;
}

export function fileNameOf(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || value;
}

export function normalizeProjectRootKey(root: string): string {
  const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
}

export function mergeProjectOptions(
  existing: readonly ProjectOption[],
  response: WorkbenchResponse,
): ProjectOption[] {
  const byKey = new Map<string, ProjectOption>();
  for (const entry of existing) byKey.set(normalizeProjectRootKey(entry.root), entry);
  for (const entry of response.projects) {
    byKey.set(normalizeProjectRootKey(entry.root), { root: entry.root, name: entry.name, ok: entry.ok });
  }
  for (const entry of response.overview.by_project) {
    const key = normalizeProjectRootKey(entry.project_root);
    const current = byKey.get(key);
    byKey.set(key, {
      root: current?.root ?? entry.project_root,
      name: current?.name ?? entry.name,
      ok: current?.ok ?? true,
    });
  }
  return [...byKey.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.root.localeCompare(right.root),
  );
}

export function resolveProjectFilterValue(
  projects: readonly ProjectOption[],
  root: string,
  name?: string,
): string {
  const key = normalizeProjectRootKey(root);
  const byRoot = projects.find((entry) => normalizeProjectRootKey(entry.root) === key);
  if (byRoot !== undefined) return byRoot.root;
  if (name !== undefined) {
    const byName = projects.find((entry) => entry.name === name);
    if (byName !== undefined) return byName.root;
  }
  return root;
}

export function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const percent = Math.max(0, Math.min(100, rate * 100));
  const rounded = Math.round(percent * 10) / 10;
  return Number.isInteger(rounded) ? `${String(rounded)}%` : `${rounded.toFixed(1)}%`;
}

export function formatCountRate(count: number, total: number): string {
  if (!(total > 0)) return '—';
  return formatPercent(count / total);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 60_000) {
    const seconds = ms / 1000;
    return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)} s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  if (seconds === 60) return `${String(minutes + 1)} 分 0 秒`;
  return `${String(minutes)} 分 ${String(seconds)} 秒`;
}

function pad2(value: number): string {
  return value < 10 ? `0${String(value)}` : String(value);
}

export function formatClock(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  const date = new Date(time);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatFullDateTime(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  const date = new Date(time);
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatTimeOfDay(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatRelativeTime(iso: string, nowMs: number): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  const delta = nowMs - time;
  if (delta < 0) return formatClock(iso);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 60) return '刚刚';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${String(days)} 天前`;
  return formatClock(iso);
}

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function truncateText(value: string, maxLength: number): string {
  const collapsed = collapseWhitespace(value);
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function shortId(value: string, length = 8): string {
  if (value.length <= length) return value;
  return `${value.slice(0, length)}…`;
}

export function formatDayLabel(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(5) : date;
}

export function compressDailySeries(daily: readonly DailyBucket[], maxBuckets = 30): ChartBucket[] {
  const sorted = daily
    .filter((bucket) => /^\d{4}-\d{2}-\d{2}$/.test(bucket.date))
    .slice()
    .sort((left, right) => left.date.localeCompare(right.date));
  if (sorted.length === 0) return [];
  if (sorted.length <= maxBuckets) {
    return sorted.map((bucket) => ({
      date: bucket.date,
      label: formatDayLabel(bucket.date),
      fullLabel: bucket.date,
      days: 1,
      total: bucket.total,
      pass: bucket.pass,
      failed: bucket.failed,
      unknown: bucket.unknown,
    }));
  }
  const chunkSize = Math.ceil(sorted.length / maxBuckets);
  const buckets: ChartBucket[] = [];
  for (let index = 0; index < sorted.length; index += chunkSize) {
    const chunk = sorted.slice(index, index + chunkSize);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    if (first === undefined || last === undefined) continue;
    let total = 0;
    let pass = 0;
    let failed = 0;
    let unknown = 0;
    for (const item of chunk) {
      total += item.total;
      pass += item.pass;
      failed += item.failed;
      unknown += item.unknown;
    }
    buckets.push({
      date: first.date,
      label: formatDayLabel(first.date),
      fullLabel: first.date === last.date ? first.date : `${first.date} ~ ${last.date}`,
      days: chunk.length,
      total,
      pass,
      failed,
      unknown,
    });
  }
  return buckets;
}

export function niceAxisMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  if (value <= 5) return Math.ceil(value);
  const exponent = Math.pow(10, Math.floor(Math.log10(value)));
  const fraction = value / exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return Math.max(1, Math.round(nice * exponent));
}

export function heatLevel(total: number, maxTotal: number): 0 | 1 | 2 | 3 | 4 {
  if (!(total > 0) || !(maxTotal > 0)) return 0;
  const ratio = total / maxTotal;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function utcWeekdayMondayFirst(date: string): number {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return 0;
  return (parsed.getUTCDay() + 6) % 7;
}

export const HEATMAP_WEEKS = 52;

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function addUtcDays(date: string, delta: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + delta);
  return parsed.toISOString().slice(0, 10);
}

export function buildHeatmapCells(
  daily: readonly DailyBucket[],
  options: { weeks?: number; endDate?: string | null } = {},
): { cells: HeatCell[]; startDate: string | null; endDate: string | null } {
  const sorted = daily
    .filter((bucket) => isIsoDate(bucket.date))
    .slice()
    .sort((left, right) => left.date.localeCompare(right.date));
  const requestedEnd =
    typeof options.endDate === 'string' && isIsoDate(options.endDate) ? options.endDate : null;
  const lastBucket = sorted[sorted.length - 1];
  const endDate = requestedEnd ?? lastBucket?.date ?? null;
  if (endDate === null) return { cells: [], startDate: null, endDate: null };
  const weeks = Math.max(1, Math.floor(options.weeks ?? HEATMAP_WEEKS));
  const weekdayIndex = utcWeekdayMondayFirst(endDate);
  const startDate = addUtcDays(endDate, -(weeks * 7 + weekdayIndex));
  const dayCount = weeks * 7 + weekdayIndex + 1;
  const byDate = new Map(sorted.map((bucket) => [bucket.date, bucket]));
  const raw: DailyBucket[] = [];
  let cursor = startDate;
  for (let index = 0; index < dayCount; index += 1) {
    raw.push(byDate.get(cursor) ?? { date: cursor, total: 0, pass: 0, failed: 0, unknown: 0 });
    cursor = addUtcDays(cursor, 1);
  }
  const maxTotal = raw.reduce((max, bucket) => Math.max(max, bucket.total), 0);
  const cells: HeatCell[] = raw.map((bucket) => ({
    date: bucket.date,
    total: bucket.total,
    pass: bucket.pass,
    failed: bucket.failed,
    unknown: bucket.unknown,
    level: heatLevel(bucket.total, maxTotal),
  }));
  return { cells, startDate, endDate };
}

export type JumpTarget =
  | { kind: 'none'; sessionId: null; turn: null; turnStartSeq: null; reason: 'no-session' }
  | { kind: 'session'; sessionId: string; turn: null; turnStartSeq: number | null; reason: null }
  | { kind: 'turn'; sessionId: string; turn: number; turnStartSeq: number | null; reason: null };

export function resolveJumpTarget(record: Pick<WorkbenchRecord, 'session_id' | 'turn' | 'turn_start_seq'>): JumpTarget {
  const sessionId = typeof record.session_id === 'string' && record.session_id.trim().length > 0
    ? record.session_id.trim()
    : null;
  if (sessionId === null) {
    return { kind: 'none', sessionId: null, turn: null, turnStartSeq: null, reason: 'no-session' };
  }
  const turn = Number.isInteger(record.turn) && (record.turn as number) >= 0 ? record.turn : null;
  const seq = Number.isInteger(record.turn_start_seq) && (record.turn_start_seq as number) >= 0
    ? record.turn_start_seq
    : null;
  if (turn === null) return { kind: 'session', sessionId, turn: null, turnStartSeq: seq, reason: null };
  return { kind: 'turn', sessionId, turn, turnStartSeq: seq, reason: null };
}

export interface TurnElementLike {
  hasAttribute?(name: string): boolean;
  getAttribute(name: string): string | null;
  closest?(selector: string): unknown;
  scrollIntoView?(options?: unknown): void;
  classList?: { add(...tokens: string[]): void; remove(...tokens: string[]): void };
}

export interface TurnQueryRootLike {
  querySelectorAll(selector: string): ArrayLike<TurnElementLike>;
}

export function isTurnElementHidden(element: TurnElementLike): boolean {
  try {
    if (typeof element.hasAttribute === 'function' && element.hasAttribute('hidden')) return true;
    if (typeof element.closest === 'function' && element.closest('[hidden]')) return true;
  } catch {
    return true;
  }
  return false;
}

export function pickVisibleTurnElement(candidates: ArrayLike<TurnElementLike>): TurnElementLike | null {
  let fallback: TurnElementLike | null = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    if (isTurnElementHidden(candidate)) continue;
    const kind = typeof candidate.getAttribute === 'function' ? candidate.getAttribute('data-chat-flow-kind') : null;
    if (kind === 'user') return candidate;
    if (fallback === null) fallback = candidate;
  }
  return fallback;
}

export function findTurnElement(root: TurnQueryRootLike, turn: number): TurnElementLike | null {
  const attr = `[data-chat-turn="${String(turn)}"]`;
  try {
    const preferred = root.querySelectorAll(`${attr}[data-chat-flow-kind="user"]`);
    const picked = pickVisibleTurnElement(preferred);
    if (picked !== null) return picked;
  } catch {
    // fall through to any node of the turn
  }
  try {
    return pickVisibleTurnElement(root.querySelectorAll(attr));
  } catch {
    return null;
  }
}

export function buildFetchRequest(
  filters: { range: WorkbenchRange; status: Verdict | null; project: string | null; search: string | null; limit: number },
): { range: WorkbenchRange; status?: Verdict; project?: string; search?: string; limit: number } {
  const body: { range: WorkbenchRange; status?: Verdict; project?: string; search?: string; limit: number } = {
    range: filters.range,
    limit: filters.limit,
  };
  if (filters.status !== null) body.status = filters.status;
  if (filters.project !== null && filters.project.length > 0) body.project = filters.project;
  if (filters.search !== null && filters.search.length > 0) body.search = filters.search.slice(0, MAX_SEARCH_LENGTH);
  return body;
}
