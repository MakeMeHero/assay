import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  buildFetchRequest,
  buildHeatmapCells,
  collapseWhitespace,
  compressDailySeries,
  extractWorkbenchError,
  fileNameOf,
  formatCountRate,
  formatDuration,
  formatFullDateTime,
  formatPercent,
  formatRelativeTime,
  formatTimeOfDay,
  INITIAL_LIMIT,
  LOAD_MORE_STEP,
  MAX_LIMIT,
  MAX_SEARCH_LENGTH,
  mergeProjectOptions,
  niceAxisMax,
  normalizeProjectRootKey,
  parseWorkbenchResponse,
  resolveJumpTarget,
  resolveProjectFilterValue,
  shortId,
  truncateText,
  WORKBENCH_ENDPOINT,
  WORKBENCH_RANGES,
  type ChartBucket,
  type DailyBucket,
  type FailureReason,
  type ProjectOption,
  type ProjectOverview,
  type Verdict,
  type WorkbenchKind,
  type WorkbenchOverview,
  type WorkbenchProjectStatus,
  type WorkbenchRange,
  type WorkbenchRecord,
  type WorkbenchResponse,
} from './helpers';
import {
  IconActivity,
  IconAlertCircle,
  IconArrowUpRight,
  IconChart,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconClock,
  IconFolder,
  IconHash,
  IconInbox,
  IconInfo,
  IconList,
  IconMessage,
  IconQuestion,
  IconRefresh,
  IconSearch,
  IconShield,
  IconTarget,
  IconWarning,
  IconX,
} from './icons';
import { createFallbackTranslate, zh, type Translate } from './locales';
import { describeFailureReason } from './failure-reasons';
import {
  actionLabelOf,
  answerStatusLabelOf,
  completionStatusLabelOf,
  conditionReasonLabelOf,
  executionStatusLabelOf,
  expectationLabelOf,
  hostLabelOf,
} from './record-labels';

export interface WorkbenchPageProps {
  t?: Translate;
  useSessions?: (selector: (state: any) => any) => any;
  useWorkspaces?: (selector: (state: any) => any) => any;
  onJumpToRecord?: (record: WorkbenchRecord, t: Translate) => void;
}

interface FilterState {
  range: WorkbenchRange;
  status: Verdict | null;
  project: string | null;
  search: string | null;
  limit: number;
}

const FALLBACK_T = createFallbackTranslate(zh);
const NAVIGABLE_RANGES = WORKBENCH_RANGES;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveEndpoint(): string {
  try {
    if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
      return new URL(WORKBENCH_ENDPOINT, document.baseURI).toString();
    }
  } catch {
    // fall back to the relative endpoint used by other DSH plugins
  }
  return WORKBENCH_ENDPOINT;
}

async function requestWorkbench(filters: FilterState, signal?: AbortSignal): Promise<WorkbenchResponse> {
  const response = await fetch(resolveEndpoint(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildFetchRequest(filters)),
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new Error(extractWorkbenchError(parsed, `HTTP ${String(response.status)}`));
  }
  if (!isRecord(parsed) || parsed.ok !== true || !('value' in parsed)) {
    throw new Error(extractWorkbenchError(parsed, 'invalid workbench response'));
  }
  return parseWorkbenchResponse(parsed.value);
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return fallback;
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'AbortError' || record.code === 'ABORT_ERR';
}

function statusClassOf(verdict: Verdict): 'pass' | 'failed' | 'unknown' {
  if (verdict === 'PASS') return 'pass';
  if (verdict === 'FAILED') return 'failed';
  return 'unknown';
}

function statusLabelOf(verdict: Verdict, t: Translate): string {
  if (verdict === 'PASS') return t('status.pass');
  if (verdict === 'FAILED') return t('status.failed');
  return t('status.unknown');
}

function StatusGlyph({ verdict, size = 18 }: { verdict: Verdict; size?: number }) {
  if (verdict === 'PASS') return <IconCheck size={size} />;
  if (verdict === 'FAILED') return <IconX size={size} />;
  return <IconQuestion size={size} />;
}

function kindLabelOf(kind: WorkbenchKind, t: Translate): string {
  switch (kind) {
    case 'answer':
      return t('kind.answer');
    case 'gate_fault':
      return t('kind.gate_fault');
    case 'conflict':
      return t('kind.conflict');
    case 'refused':
      return t('kind.refused');
    default:
      return t('kind.pack');
  }
}

interface AnswerBadge {
  text: string;
  className: string;
}

function answerBadgeOf(record: WorkbenchRecord, t: Translate): AnswerBadge | null {
  const hasAnswerField =
    record.answer_verdict !== null
    || (record.answer_status !== null && record.answer_status.length > 0)
    || record.answer_run_id !== null;
  if (!hasAnswerField) return null;
  if (record.answer_verdict !== null) {
    const verdictClass =
      record.answer_verdict === 'PASS'
        ? 'assay-wb-badge-pass'
        : record.answer_verdict === 'FAILED'
          ? 'assay-wb-badge-failed'
          : 'assay-wb-badge-unknown';
    return {
      text: `${t('record.metaAnswerVerdict')}：${statusLabelOf(record.answer_verdict, t)}`,
      className: verdictClass,
    };
  }
  if (record.answer_status === 'JUDGE_REQUIRED') {
    return {
      text: t('record.answerSideJudge'),
      className: 'assay-wb-badge-warn',
    };
  }
  if (record.answer_status !== null && record.answer_status.length > 0) {
    return {
      text: t('record.answerSideStatus', { status: answerStatusLabelOf(record.answer_status, t) }),
      className: 'assay-wb-badge-outline',
    };
  }
  return null;
}

function KpiCard(props: {
  tone: 'info' | 'pass' | 'failed' | 'unknown';
  icon: ReactNode;
  label: string;
  value: string;
  unit?: string;
  sub: string;
  valueTone?: 'pass' | 'failed' | 'unknown';
  active?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  title?: string;
}) {
  const valueClass = props.valueTone !== undefined ? ` is-${props.valueTone}` : '';
  const cardClass = `assay-wb-kpi is-${props.tone}${props.onClick !== undefined ? ' is-clickable' : ''}${props.active === true ? ' is-active' : ''}`;
  const content = (
    <>
      <span className="assay-wb-kpi-head">
        <span className="assay-wb-kpi-label">{props.label}</span>
        <span className="assay-wb-kpi-icon">{props.icon}</span>
      </span>
      <span className={`assay-wb-kpi-value${valueClass}`}>
        <span>{props.value}</span>
        {props.unit !== undefined && props.unit.length > 0 ? (
          <span className="assay-wb-kpi-unit">{props.unit}</span>
        ) : null}
      </span>
      <span className="assay-wb-kpi-sub" title={props.sub}>{props.sub}</span>
    </>
  );
  if (props.onClick !== undefined) {
    return (
      <button
        type="button"
        className={cardClass}
        aria-label={props.ariaLabel}
        aria-pressed={props.active === true}
        title={props.title}
        onClick={props.onClick}
      >
        {content}
      </button>
    );
  }
  return <div className={cardClass}>{content}</div>;
}

function KpiRow(props: {
  overview: WorkbenchOverview;
  status: Verdict | null;
  onSelectStatus: (status: Verdict | null) => void;
  onScrollToRecords: () => void;
  t: Translate;
}) {
  const { overview, status, onSelectStatus, onScrollToRecords, t } = props;
  const hasSamples = overview.total > 0;
  const passRateText = hasSamples ? formatPercent(overview.pass_rate) : '—';
  const failedRate = formatCountRate(overview.failed, overview.total);
  const unknownRate = formatCountRate(overview.unknown, overview.total);
  return (
    <div className="assay-wb-kpis">
      <KpiCard
        tone="info"
        icon={<IconList size={15} />}
        label={t('kpi.total')}
        value={String(overview.total)}
        unit={t('kpi.unitTimes')}
        sub={t('kpi.totalSub', { sessions: overview.sessions })}
        onClick={onScrollToRecords}
        ariaLabel={t('kpi.totalJumpAria')}
        title={t('kpi.totalJumpTitle')}
      />
      <KpiCard
        tone="pass"
        icon={<IconTarget size={15} />}
        label={t('kpi.passRate')}
        value={passRateText}
        sub={hasSamples ? t('kpi.passRateSub', { pass: overview.pass, total: overview.total }) : t('kpi.passRateSubEmpty')}
        valueTone={hasSamples ? 'pass' : undefined}
      />
      <KpiCard
        tone="failed"
        icon={<IconAlertCircle size={15} />}
        label={t('kpi.failed')}
        value={String(overview.failed)}
        unit={t('kpi.unitTimes')}
        sub={t('kpi.failedSub', { rate: failedRate })}
        valueTone={overview.failed > 0 ? 'failed' : undefined}
        active={status === 'FAILED'}
        onClick={() => onSelectStatus(status === 'FAILED' ? null : 'FAILED')}
        ariaLabel={t('kpi.failedFilterAria')}
        title={t('kpi.failedFilterTitle')}
      />
      <KpiCard
        tone="unknown"
        icon={<IconQuestion size={15} />}
        label={t('kpi.unknown')}
        value={String(overview.unknown)}
        unit={t('kpi.unitTimes')}
        sub={t('kpi.unknownSub', { rate: unknownRate })}
        valueTone={overview.unknown > 0 ? 'unknown' : undefined}
        active={status === 'UNKNOWN'}
        onClick={() => onSelectStatus(status === 'UNKNOWN' ? null : 'UNKNOWN')}
        ariaLabel={t('kpi.unknownFilterAria')}
        title={t('kpi.unknownFilterTitle')}
      />
      <KpiCard
        tone="info"
        icon={<IconClock size={15} />}
        label={t('kpi.avgDuration')}
        value={formatDuration(overview.average_duration_ms)}
        sub={
          overview.duration_samples > 0
            ? t('kpi.durationSub', { samples: overview.duration_samples })
            : t('kpi.durationSubEmpty')
        }
      />
    </div>
  );
}

function StatusDonut({ overview, t }: { overview: WorkbenchOverview; t: Translate }) {
  const total = overview.total;
  const entries: Array<{ verdict: Verdict; value: number; color: string; dot: string }> = [
    { verdict: 'PASS', value: overview.pass, color: 'var(--assay-pass)', dot: 'is-pass' },
    { verdict: 'FAILED', value: overview.failed, color: 'var(--assay-fail)', dot: 'is-failed' },
    { verdict: 'UNKNOWN', value: overview.unknown, color: 'var(--assay-unknown-dot)', dot: 'is-unknown' },
  ];
  let offset = 0;
  const radius = 15.9155;
  return (
    <div className="assay-wb-card">
      <div className="assay-wb-card-head">
        <div className="assay-wb-card-title">
          <IconTarget size={15} />
          <span>{t('charts.statusTitle')}</span>
        </div>
        <div className="assay-wb-card-meta">{t('charts.statusMeta', { total })}</div>
      </div>
      <div className="assay-wb-donut-wrap">
        <div className="assay-wb-donut">
          <svg viewBox="0 0 42 42" role="img" aria-label={t('charts.statusMeta', { total })}>
            <circle cx="21" cy="21" r={radius} fill="none" stroke="var(--assay-skeleton)" strokeWidth="5" />
            <g transform="rotate(-90 21 21)">
              {total > 0
                ? entries.map((entry) => {
                    if (entry.value <= 0) return null;
                    const percent = (entry.value / total) * 100;
                    const dashOffset = -offset;
                    offset += percent;
                    return (
                      <circle
                        key={entry.verdict}
                        cx="21"
                        cy="21"
                        r={radius}
                        fill="none"
                        stroke={entry.color}
                        strokeWidth="5"
                        strokeDasharray={`${percent} ${100 - percent}`}
                        strokeDashoffset={dashOffset}
                      >
                        <title>{`${statusLabelOf(entry.verdict, t)} · ${String(entry.value)}`}</title>
                      </circle>
                    );
                  })
                : null}
            </g>
          </svg>
          <div className="assay-wb-donut-center">
            <span className="assay-wb-donut-value">{total > 0 ? formatPercent(overview.pass_rate) : '—'}</span>
            <span className="assay-wb-donut-label">{total > 0 ? t('kpi.passRate') : t('charts.empty')}</span>
          </div>
        </div>
        <div className="assay-wb-legend">
          {entries.map((entry) => (
            <div className="assay-wb-legend-row" key={entry.verdict}>
              <span className={`assay-wb-dot ${entry.dot}`} />
              <span className="assay-wb-legend-label">{statusLabelOf(entry.verdict, t)}</span>
              <span className="assay-wb-legend-value">{entry.value}</span>
              <span className="assay-wb-legend-pct">{formatCountRate(entry.value, total)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function TrendChart({ daily, total, t }: { daily: readonly DailyBucket[]; total: number; t: Translate }) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const buckets = useMemo(() => compressDailySeries(daily, 30), [daily]);
  const maxRaw = useMemo(() => buckets.reduce((max, bucket) => Math.max(max, bucket.total), 0), [buckets]);
  const maxTotal = niceAxisMax(maxRaw);
  const activeDays = useMemo(
    () => buckets.reduce((sum, bucket) => sum + (bucket.total > 0 ? bucket.days : 0), 0),
    [buckets],
  );
  const hovered = hoverIndex !== null ? buckets[hoverIndex] ?? null : null;
  const meta = hovered !== null
    ? t('charts.trendHover', {
        date: hovered.fullLabel,
        total: hovered.total,
        pass: hovered.pass,
        failed: hovered.failed,
        unknown: hovered.unknown,
      })
    : t('charts.trendSummary', { days: activeDays, max: maxRaw });

  const W = 660;
  const H = 224;
  const padL = 34;
  const padR = 10;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const slot = buckets.length > 0 ? plotW / buckets.length : plotW;
  const barW = Math.max(2, Math.min(28, slot * 0.62));
  const yOf = (value: number): number => padT + plotH - (value / maxTotal) * plotH;
  const ticks = maxTotal <= 2 ? [0, maxTotal] : [0, Math.round(maxTotal / 2), maxTotal];
  const tickEvery = Math.max(1, Math.ceil(buckets.length / 7));

  return (
    <div className="assay-wb-card">
      <div className="assay-wb-card-head">
        <div className="assay-wb-card-title">
          <IconChart size={15} />
          <span>{t('charts.trendTitle')}</span>
        </div>
        <div className="assay-wb-card-meta" title={hovered === null ? t('charts.trendHint') : meta}>{meta}</div>
      </div>
      {total === 0 || buckets.length === 0 ? (
        <div className="assay-wb-chart-empty">
          <IconChart size={22} />
          <span>{t('charts.noTrend')}</span>
        </div>
      ) : (
        <div className="assay-wb-trend">
          <svg viewBox={`0 0 ${String(W)} ${String(H)}`} role="img" aria-label={t('charts.trendTitle')}>
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  className="assay-wb-grid-line"
                  x1={padL}
                  y1={yOf(tick)}
                  x2={W - padR}
                  y2={yOf(tick)}
                />
                <text className="assay-wb-axis-text" x={padL - 6} y={yOf(tick) + 3.5} textAnchor="end">
                  {tick}
                </text>
              </g>
            ))}
            {buckets.map((bucket: ChartBucket, index) => {
              const x0 = padL + slot * index;
              const barX = x0 + (slot - barW) / 2;
              let cursor = padT + plotH;
              const segments: Array<{ key: string; value: number; className: string }> = [
                { key: 'pass', value: bucket.pass, className: 'assay-wb-trend-bar-pass' },
                { key: 'failed', value: bucket.failed, className: 'assay-wb-trend-bar-failed' },
                { key: 'unknown', value: bucket.unknown, className: 'assay-wb-trend-bar-unknown' },
              ];
              return (
                <g
                  key={`${bucket.date}-${String(index)}`}
                  className="assay-wb-trend-col"
                  onMouseEnter={() => setHoverIndex(index)}
                  onMouseLeave={() => setHoverIndex((current) => (current === index ? null : current))}
                >
                  {segments.map((segment) => {
                    if (segment.value <= 0) return null;
                    const height = (segment.value / maxTotal) * plotH;
                    cursor -= height;
                    return (
                      <rect
                        key={segment.key}
                        className={segment.className}
                        x={barX}
                        y={cursor}
                        width={barW}
                        height={Math.max(height, 0.8)}
                        rx={Math.min(2.5, barW / 2)}
                      />
                    );
                  })}
                  <rect
                    className="assay-wb-trend-hit"
                    x={x0}
                    y={padT}
                    width={slot}
                    height={plotH}
                  />
                </g>
              );
            })}
            {buckets.map((bucket, index) => {
              const isLast = index === buckets.length - 1;
              const showLabel =
                buckets.length <= 8 || index === 0 || isLast || (index % tickEvery === 0 && buckets.length - 1 - index >= tickEvery);
              if (!showLabel) return null;
              const x = Math.min(W - padR - 12, Math.max(padL + 12, padL + slot * (index + 0.5)));
              return (
                <text key={`label-${bucket.date}-${String(index)}`} className="assay-wb-axis-text" x={x} y={H - 8} textAnchor="middle">
                  {bucket.label}
                </text>
              );
            })}
          </svg>
          <div className="assay-wb-heatmap-legend" style={{ marginTop: '6px', paddingTop: 0 }}>
            <span className="assay-wb-legend-row" style={{ fontSize: '11.5px', gap: '5px' }}>
              <span className="assay-wb-dot is-pass" />
              <span className="assay-wb-legend-label">{t('status.pass')}</span>
            </span>
            <span className="assay-wb-legend-row" style={{ fontSize: '11.5px', gap: '5px', marginLeft: '10px' }}>
              <span className="assay-wb-dot is-failed" />
              <span className="assay-wb-legend-label">{t('status.failed')}</span>
            </span>
            <span className="assay-wb-legend-row" style={{ fontSize: '11.5px', gap: '5px', marginLeft: '10px' }}>
              <span className="assay-wb-dot is-unknown" />
              <span className="assay-wb-legend-label">{t('status.unknown')}</span>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

function ProjectDistribution(props: {
  overview: WorkbenchOverview;
  projects: readonly ProjectOption[];
  selectedProject: string | null;
  onSelect: (value: string) => void;
  t: Translate;
}) {
  const { overview, projects, selectedProject, onSelect, t } = props;
  const entries = overview.by_project.slice(0, 6);
  const hiddenCount = Math.max(0, overview.by_project.length - entries.length);
  const maxTotal = entries.reduce((max, entry) => Math.max(max, entry.total), 0);
  return (
    <div className="assay-wb-card">
      <div className="assay-wb-card-head">
        <div className="assay-wb-card-title">
          <IconFolder size={15} />
          <span>{t('charts.projectsTitle')}</span>
        </div>
        <div className="assay-wb-card-meta">{t('charts.projectsMeta')}</div>
      </div>
      {entries.length === 0 ? (
        <div className="assay-wb-chart-empty">
          <IconFolder size={22} />
          <span>{t('charts.noProjects')}</span>
        </div>
      ) : (
        <div className="assay-wb-projects">
          {entries.map((entry: ProjectOverview) => {
            const active =
              selectedProject !== null
              && normalizeProjectRootKey(selectedProject) === normalizeProjectRootKey(entry.project_root);
            const value = resolveProjectFilterValue(projects, entry.project_root, entry.name);
            const widthPct = maxTotal > 0 ? Math.max(5, (entry.total / maxTotal) * 100) : 0;
            const rateText = entry.pass_rate !== null ? formatPercent(entry.pass_rate) : '—';
            const title = t('charts.projectsRowTitle', {
              name: entry.name,
              total: entry.total,
              pass: entry.pass,
              failed: entry.failed,
              unknown: entry.unknown,
              rate: rateText,
            });
            return (
              <button
                type="button"
                key={`${entry.project_root}-${entry.name}`}
                className={`assay-wb-project-row${active ? ' is-active' : ''}`}
                title={title}
                aria-pressed={active}
                onClick={() => onSelect(value)}
              >
                <div className="assay-wb-project-top">
                  <span className="assay-wb-project-name">{entry.name}</span>
                  <span className="assay-wb-project-meta">
                    {t('charts.projectsRowMeta', { total: entry.total, rate: rateText })}
                  </span>
                </div>
                <div className="assay-wb-bar" style={{ width: `${String(widthPct)}%` }}>
                  {entry.pass > 0 ? (
                    <span className="assay-wb-bar-pass" style={{ width: `${String((entry.pass / entry.total) * 100)}%` }} />
                  ) : null}
                  {entry.failed > 0 ? (
                    <span className="assay-wb-bar-failed" style={{ width: `${String((entry.failed / entry.total) * 100)}%` }} />
                  ) : null}
                  {entry.unknown > 0 ? (
                    <span className="assay-wb-bar-unknown" style={{ width: `${String((entry.unknown / entry.total) * 100)}%` }} />
                  ) : null}
                </div>
              </button>
            );
          })}
          {hiddenCount > 0 ? (
            <div className="assay-wb-limit-note" style={{ textAlign: 'left', marginTop: '2px' }}>
              {t('charts.projectsMore', { count: hiddenCount })}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function FailureReasons({ reasons, t }: { reasons: readonly FailureReason[]; t: Translate }) {
  const top = reasons.slice(0, 10);
  const maxCount = top.reduce((max, reason) => Math.max(max, reason.count), 0);
  return (
    <div className="assay-wb-card">
      <div className="assay-wb-card-head">
        <div className="assay-wb-card-title">
          <IconWarning size={15} />
          <span>{t('charts.reasonsTitle')}</span>
        </div>
        <div className="assay-wb-card-meta">{t('charts.reasonsMeta')}</div>
      </div>
      {top.length === 0 ? (
        <div className="assay-wb-chart-empty">
          <IconCheckCircle size={22} />
          <span>{t('charts.noReasons')}</span>
        </div>
      ) : (
        <div className="assay-wb-reasons">
          {top.map((reason) => {
            const widthPct = maxCount > 0 ? Math.max(4, (reason.count / maxCount) * 100) : 0;
            const copy = describeFailureReason(reason.key, t);
            return (
              <div
                className="assay-wb-reason-row"
                key={reason.key}
                data-reason-key={reason.key}
                title={`${copy.title}：${copy.detail}`}
              >
                <span className="assay-wb-reason-copy">
                  <span className="assay-wb-reason-label">{copy.title}</span>
                  <span className="assay-wb-reason-desc">{copy.detail}</span>
                </span>
                <span className="assay-wb-reason-track">
                  <span className="assay-wb-reason-fill" style={{ width: `${String(widthPct)}%` }} />
                </span>
                <span className="assay-wb-reason-count">{reason.count}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ActivityHeatmap({ daily, generatedAt, t }: { daily: readonly DailyBucket[]; generatedAt: string; t: Translate }) {
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(generatedAt.slice(0, 10)) ? generatedAt.slice(0, 10) : null;
  const heatmap = useMemo(() => buildHeatmapCells(daily, { endDate }), [daily, endDate]);
  const columns = Math.max(1, Math.ceil(heatmap.cells.length / 7));
  const weekdays = useMemo(() => t('charts.weekdays').split(','), [t]);
  const rangeLabel =
    heatmap.startDate !== null && heatmap.endDate !== null
      ? t('charts.heatmapMeta', {
          start: heatmap.startDate,
          end: heatmap.endDate,
        })
      : t('charts.empty');
  return (
    <div className="assay-wb-card assay-wb-span-2">
      <div className="assay-wb-card-head">
        <div className="assay-wb-card-title">
          <IconActivity size={15} />
          <span>{t('charts.heatmapTitle')}</span>
        </div>
        <div className="assay-wb-card-meta" title={rangeLabel}>{rangeLabel}</div>
      </div>
      {heatmap.cells.length === 0 ? (
        <div className="assay-wb-chart-empty">
          <IconActivity size={22} />
          <span>{t('charts.empty')}</span>
        </div>
      ) : (
        <div className="assay-wb-heatmap-wrap">
          <div className="assay-wb-heatmap">
            <div className="assay-wb-heatmap-days" aria-hidden="true">
              {weekdays.slice(0, 7).map((label, index) => (
                <span key={`${label}-${String(index)}`}>{label}</span>
              ))}
            </div>
            <div
              className="assay-wb-heatmap-grid"
              role="img"
              aria-label={t('charts.heatmapTitle')}
              style={{ '--assay-wb-hm-cols': String(columns) }}
            >
              {heatmap.cells.map((cell) => {
                const label = t('charts.heatmapCell', {
                  date: cell.date,
                  total: cell.total,
                  pass: cell.pass,
                  failed: cell.failed,
                  unknown: cell.unknown,
                });
                return (
                  <div
                    key={cell.date}
                    className={`assay-wb-hm-cell assay-wb-hm-${String(cell.level)}`}
                    title={label}
                    aria-label={label}
                  />
                );
              })}
            </div>
          </div>
          <div className="assay-wb-heatmap-legend">
            <span>{t('charts.heatmapLess')}</span>
            <span className="assay-wb-heatmap-scale" aria-hidden="true">
              {[0, 1, 2, 3, 4].map((level) => (
                <span key={level} className={`assay-wb-hm-cell assay-wb-hm-${String(level)}`} />
              ))}
            </span>
            <span>{t('charts.heatmapMore')}</span>
          </div>
        </div>
      )}
    </div>
  );
}

interface MetaRow {
  label: string;
  value: string | null;
  raw?: string;
}

function RecordDetails({ record, t }: { record: WorkbenchRecord; t: Translate }) {
  const rows: MetaRow[] = [
    { label: t('record.metaRunId'), value: record.run_id },
    { label: t('record.metaAnswerRunId'), value: record.answer_run_id },
    { label: t('record.metaRequestId'), value: record.completion_request_id },
    { label: t('record.metaSessionId'), value: record.session_id },
    { label: t('record.metaTurn'), value: record.turn !== null ? String(record.turn) : null },
    { label: t('record.metaSeq'), value: record.turn_start_seq !== null ? String(record.turn_start_seq) : null },
    {
      label: t('record.metaAnswerVerdict'),
      value: record.answer_verdict !== null ? statusLabelOf(record.answer_verdict, t) : null,
      raw: record.answer_verdict ?? undefined,
    },
    {
      label: t('record.metaAnswerStatus'),
      value: record.answer_status !== null ? answerStatusLabelOf(record.answer_status, t) : null,
      raw: record.answer_status ?? undefined,
    },
    { label: t('record.metaRecordId'), value: record.record_id },
    {
      label: t('record.metaHost'),
      value: record.host.length > 0 ? hostLabelOf(record.host, t) : null,
      raw: record.host.length > 0 ? record.host : undefined,
    },
    { label: t('record.metaProject'), value: record.project_root.length > 0 ? record.project_root : null },
    { label: t('record.metaWorkspace'), value: record.workspace },
    { label: t('record.metaTask'), value: record.task_id },
    { label: t('record.metaPack'), value: record.pack_id },
    {
      label: t('record.metaAction'),
      value: record.action !== null ? actionLabelOf(record.action, t) : null,
      raw: record.action ?? undefined,
    },
    {
      label: t('record.metaCompletion'),
      value: record.completion_status !== null ? completionStatusLabelOf(record.completion_status, t) : null,
      raw: record.completion_status ?? undefined,
    },
    {
      label: t('record.metaMode'),
      value: record.mode === 'enforce' ? t('record.modeEnforceValue') : t('record.modeAuditValue'),
    },
    {
      label: t('record.metaSource'),
      value: record.source === 'legacy' ? t('record.sourceLegacy') : t('record.sourceLedger'),
    },
    { label: t('record.metaCreated'), value: formatFullDateTime(record.created_at) },
    { label: t('record.metaQuestionDigest'), value: record.question_digest },
  ];
  const visibleRows = rows.filter((row): row is { label: string; value: string; raw?: string } =>
    row.value !== null && row.value.length > 0);
  return (
    <div className="assay-wb-details" onClick={(event: any) => event.stopPropagation()}>
      {record.summary !== null && record.summary.length > 0 ? (
        <div className="assay-wb-details-section">
          <div className="assay-wb-details-section-title">{t('record.summaryLabel')}</div>
          <div className="assay-wb-details-text">{record.summary}</div>
        </div>
      ) : null}
      {record.missing_conditions.length > 0 ? (
        <div className="assay-wb-details-section">
          <div className="assay-wb-details-section-title">
            {t('record.missingTitle', { count: record.missing_conditions.length })}
          </div>
          <ul className="assay-wb-missing-list">
            {record.missing_conditions.map((condition, index) => {
              const rawTitle = condition.check_id ?? condition.criterion_id ?? null;
              const titleKey = rawTitle ?? t('record.condition', { index: index + 1 });
              const titleLabel = rawTitle !== null ? describeFailureReason(rawTitle, t).title : titleKey;
              return (
                <li className="assay-wb-missing-item" key={`${titleKey}-${String(index)}`}>
                  <div className="assay-wb-missing-head">
                    <span className="assay-wb-missing-title">{titleLabel}</span>
                    {rawTitle !== null ? (
                      <span className="assay-wb-mono assay-wb-missing-code" title={rawTitle}>{rawTitle}</span>
                    ) : null}
                    {condition.execution_status !== undefined ? (
                      <span className="assay-wb-badge assay-wb-badge-outline" title={condition.execution_status}>
                        {executionStatusLabelOf(condition.execution_status, t)}
                      </span>
                    ) : null}
                  </div>
                  {condition.reason !== undefined ? (
                    <div>
                      <span className="assay-wb-detail-k">{t('record.reason')}</span>
                      <span className="assay-wb-details-text" title={condition.reason}>
                        {' '}{conditionReasonLabelOf(condition.reason, t)}
                      </span>
                    </div>
                  ) : null}
                  {condition.expected !== undefined ? (
                    <div>
                      <span className="assay-wb-detail-k">{t('record.expected')}</span>
                      <span className="assay-wb-details-text" title={condition.expected}>
                        {' '}{expectationLabelOf(condition.expected, t)}
                      </span>
                    </div>
                  ) : null}
                  {condition.actual !== undefined ? (
                    <div>
                      <span className="assay-wb-detail-k">{t('record.actual')}</span>
                      <span className="assay-wb-details-text" title={condition.actual}>
                        {' '}{expectationLabelOf(condition.actual, t)}
                      </span>
                    </div>
                  ) : null}
                  {condition.evidence_refs !== undefined && condition.evidence_refs.length > 0 ? (
                    <div>
                      <span className="assay-wb-detail-k">{t('record.evidence')}</span>
                      <div className="assay-wb-evidence">
                        {condition.evidence_refs.map((ref, refIndex) => (
                          <span key={`${ref}-${String(refIndex)}`} title={ref}>
                            {truncateText(ref, 120)}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      <div className="assay-wb-details-section">
        <div className="assay-wb-details-section-title">{t('record.metaTitle')}</div>
        <div className="assay-wb-details-grid">
          {visibleRows.map((row) => (
            <div className="assay-wb-detail-row" key={row.label}>
              <span className="assay-wb-detail-k">{row.label}</span>
              <span
                className="assay-wb-detail-v"
                title={row.raw !== undefined && row.raw !== row.value ? row.raw : undefined}
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RecordCard(props: {
  record: WorkbenchRecord;
  t: Translate;
  nowMs: number;
  expanded: boolean;
  sessionTitle: string | null;
  projectLabel: string;
  onToggleDetails: (recordId: string) => void;
  onJump: (record: WorkbenchRecord) => void;
}) {
  const { record, t, nowMs, expanded, sessionTitle, projectLabel, onToggleDetails, onJump } = props;
  const jumpTarget = useMemo(() => resolveJumpTarget(record), [record]);
  const jumpable = jumpTarget.kind !== 'none';
  const statusClass = statusClassOf(record.verdict);
  const question = record.question !== null ? collapseWhitespace(record.question) : '';
  const summary = record.summary !== null ? collapseWhitespace(record.summary) : '';
  const showSummary = summary.length > 0 && summary !== question;
  const answerBadge = answerBadgeOf(record, t);
  const sessionLabel = record.session_id !== null
    ? sessionTitle !== null && sessionTitle !== (projectLabel || record.project_name)
      ? sessionTitle
      : shortId(record.session_id, 16)
    : null;
  const sessionTitleAttr = record.session_id !== null
    ? sessionTitle !== null
      ? `${sessionTitle} · ${record.session_id}`
      : record.session_id
    : undefined;

  const handleClick = (event: any) => {
    const target = event?.target as { closest?: (selector: string) => unknown } | null;
    if (target !== null && target !== undefined && typeof target.closest === 'function') {
      if (target.closest('button, a, .assay-wb-details')) return;
    }
    if (jumpable) onJump(record);
  };
  const handleKeyDown = (event: any) => {
    if (event?.target !== event?.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (jumpable) onJump(record);
    }
  };
  const jumpAria = jumpable
    ? jumpTarget.kind === 'turn'
      ? t('record.jumpAria', {
          session: sessionTitle ?? shortId(jumpTarget.sessionId ?? '', 12),
          turn: jumpTarget.turn ?? 0,
        })
      : t('record.openSessionAria', { session: sessionTitle ?? shortId(jumpTarget.sessionId ?? '', 12) })
    : undefined;
  return (
    <article
      className={`assay-wb-record${jumpable ? ' is-clickable' : ''}${record.source === 'legacy' ? ' is-legacy' : ''}`}
      role={jumpable ? 'button' : undefined}
      tabIndex={jumpable ? 0 : undefined}
      aria-label={jumpAria}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      <div className={`assay-wb-status assay-wb-status-${statusClass}`} aria-hidden="true">
        <StatusGlyph verdict={record.verdict} size={18} />
      </div>
      <div className="assay-wb-record-main">
        <div className="assay-wb-record-top">
          <span className={`assay-wb-badge assay-wb-badge-${statusClass}`}>
            {statusLabelOf(record.verdict, t)}
          </span>
          <span className={`assay-wb-badge${record.kind === 'pack' ? ' assay-wb-badge-outline' : ''}`}>
            {kindLabelOf(record.kind, t)}
          </span>
          {answerBadge !== null ? (
            <span className={`assay-wb-badge ${answerBadge.className}`}>{answerBadge.text}</span>
          ) : null}
          <span className={`assay-wb-badge${record.mode === 'enforce' ? '' : ' assay-wb-badge-outline'}`}>
            {record.mode === 'enforce' ? t('record.modeEnforce') : t('record.modeAudit')}
          </span>
          {record.enforced ? <span className="assay-wb-badge">{t('record.enforced')}</span> : null}
          {record.read_only ? <span className="assay-wb-badge assay-wb-badge-outline">{t('record.readOnly')}</span> : null}
          {record.source === 'legacy' ? (
            <span className="assay-wb-badge assay-wb-badge-outline">{t('record.legacy')}</span>
          ) : null}
        </div>
        <div
          className={`assay-wb-record-question${question.length === 0 ? ' is-empty' : ''}`}
          title={question.length > 80 ? question : undefined}
        >
          {question.length > 0 ? question : t('record.questionEmpty')}
        </div>
        {showSummary ? (
          <div className="assay-wb-record-summary" title={summary.length > 140 ? summary : undefined}>
            {summary}
          </div>
        ) : null}
        <div className="assay-wb-record-meta">
          <span className="assay-wb-meta-item" title={record.project_root || record.project_name}>
            <IconFolder size={13} />
            <span>{projectLabel || record.project_name}</span>
          </span>
          {record.session_id !== null ? (
            <span className="assay-wb-meta-item" title={sessionTitleAttr}>
              <IconMessage size={13} />
              <span>{sessionLabel}</span>
            </span>
          ) : null}
          {record.turn !== null ? (
            <span className="assay-wb-meta-item">
              <IconHash size={13} />
              <span>{t('record.turn', { turn: record.turn })}</span>
            </span>
          ) : null}
          {record.attempt !== null ? (
            <span className="assay-wb-meta-item">
              <span>{t('record.attempt', { n: record.attempt })}</span>
            </span>
          ) : null}
          {record.duration_ms !== null ? (
            <span className="assay-wb-meta-item" title={t('record.durationTitle')}>
              <IconClock size={13} />
              <span>{formatDuration(record.duration_ms)}</span>
            </span>
          ) : null}
          <span className="assay-wb-meta-item" title={formatFullDateTime(record.created_at)}>
            <span>{formatRelativeTime(record.created_at, nowMs)}</span>
          </span>
        </div>
        {expanded ? <RecordDetails record={record} t={t} /> : null}
      </div>
      <div className="assay-wb-record-side">
        {jumpable ? (
          <span className="assay-wb-jump-hint">
            <IconArrowUpRight size={13} />
            <span>{jumpTarget.kind === 'turn' ? t('record.jumpTurn') : t('record.jumpSession')}</span>
          </span>
        ) : (
          <span className="assay-wb-jump-disabled" title={t('record.noJumpTitle')}>
            {t('record.noJump')}
          </span>
        )}
        <button
          type="button"
          className="assay-wb-btn assay-wb-btn-ghost assay-wb-btn-sm assay-wb-details-toggle"
          aria-expanded={expanded}
          aria-label={t('record.detailsAria')}
          onClick={(event: any) => {
            event.stopPropagation();
            onToggleDetails(record.record_id);
          }}
        >
          <span>{expanded ? t('record.hideDetails') : t('record.details')}</span>
          <IconChevronDown size={13} />
        </button>
      </div>
    </article>
  );
}

function LoadingSkeleton({ t }: { t: Translate }) {
  return (
    <div aria-busy="true" aria-label={t('records.loadingAria')}>
      <div className="assay-wb-skeleton-kpis">
        {[0, 1, 2, 3, 4].map((index) => (
          <div className="assay-wb-skeleton" key={index} />
        ))}
      </div>
      <div className="assay-wb-skeleton-charts">
        <div className="assay-wb-skeleton" />
        <div className="assay-wb-skeleton" />
      </div>
      {[0, 1, 2, 3].map((index) => (
        <div className="assay-wb-skeleton assay-wb-skeleton-row" key={index} />
      ))}
    </div>
  );
}

function Banner(props: {
  tone: 'warn' | 'error' | 'info';
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const icon =
    props.tone === 'error' ? <IconAlertCircle size={17} /> : props.tone === 'warn' ? <IconWarning size={17} /> : <IconInfo size={17} />;
  return (
    <div className={`assay-wb-banner assay-wb-banner-${props.tone}`} role={props.tone === 'error' ? 'alert' : 'status'}>
      <span className="assay-wb-banner-icon">{icon}</span>
      <div className="assay-wb-banner-body">
        <div className="assay-wb-banner-title">{props.title}</div>
        {props.children}
      </div>
      {props.action !== undefined ? <div className="assay-wb-banner-actions">{props.action}</div> : null}
    </div>
  );
}

function EmptyState(props: {
  variant: 'projects' | 'filtered' | 'empty';
  t: Translate;
  onClearFilters?: () => void;
}) {
  const { variant, t, onClearFilters } = props;
  const icon = variant === 'projects' ? <IconShield size={26} /> : <IconInbox size={26} />;
  const title =
    variant === 'projects'
      ? t('records.noProjectsTitle')
      : variant === 'filtered'
        ? t('records.emptyFilteredTitle')
        : t('records.emptyTitle');
  const desc =
    variant === 'projects'
      ? t('records.noProjectsDesc')
      : variant === 'filtered'
        ? t('records.emptyFilteredDesc')
        : t('records.emptyDesc');
  return (
    <div className="assay-wb-state">
      <span className="assay-wb-state-icon">{icon}</span>
      <h3 className="assay-wb-state-title">{title}</h3>
      <p className="assay-wb-state-desc">{desc}</p>
      {variant === 'projects' ? (
        <code className="assay-wb-state-code">{t('records.noProjectsHint')}</code>
      ) : null}
      {variant === 'filtered' && onClearFilters !== undefined ? (
        <div className="assay-wb-state-actions">
          <button type="button" className="assay-wb-btn" onClick={onClearFilters}>
            {t('filter.clearFilters')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ErrorState(props: { message: string; t: Translate; onRetry: () => void }) {
  const { message, t, onRetry } = props;
  return (
    <div className="assay-wb-state is-error" role="alert">
      <span className="assay-wb-state-icon">
        <IconAlertCircle size={26} />
      </span>
      <h3 className="assay-wb-state-title">{t('error.title')}</h3>
      <p className="assay-wb-state-desc">{t('error.desc')}</p>
      <code className="assay-wb-state-code">{message}</code>
      <div className="assay-wb-state-actions">
        <button type="button" className="assay-wb-btn assay-wb-btn-primary" onClick={onRetry}>
          <IconRefresh size={14} />
          <span>{t('error.retry')}</span>
        </button>
      </div>
    </div>
  );
}

function conciseProjectError(message: string): string {
  const collapsed = collapseWhitespace(message);
  const stackIndex = collapsed.search(/\s+at\s+(?:[A-Za-z_$][\w$]*\.|new\s|node:)/);
  const head = stackIndex > 0 ? collapsed.slice(0, stackIndex) : collapsed;
  return truncateText(head, 200);
}

function FailedProjectsBanner(props: {
  failed: readonly WorkbenchProjectStatus[];
  t: Translate;
  title: string;
}) {
  const { failed, t, title } = props;
  return (
    <Banner tone="warn" title={title}>
      <ul className="assay-wb-banner-list">
        {failed.map((project) => {
          const raw = project.error?.message ?? t('error.unknown');
          return (
            <li key={project.root} title={raw}>
              {t('error.partialItem', {
                name: project.name,
                message: conciseProjectError(raw),
                code: project.error?.code ?? 'UNKNOWN',
              })}
            </li>
          );
        })}
      </ul>
    </Banner>
  );
}

function AllProjectsFailed(props: {
  failed: readonly WorkbenchProjectStatus[];
  t: Translate;
  onRetry: () => void;
}) {
  const { failed, t, onRetry } = props;
  return (
    <>
      <FailedProjectsBanner
        failed={failed}
        t={t}
        title={t('error.failedListTitle', { count: failed.length })}
      />
      <div className="assay-wb-state is-error" role="alert">
        <span className="assay-wb-state-icon">
          <IconAlertCircle size={26} />
        </span>
        <h3 className="assay-wb-state-title">{t('error.allFailedTitle')}</h3>
        <p className="assay-wb-state-desc">{t('error.allFailedDesc')}</p>
        <div className="assay-wb-state-actions">
          <button type="button" className="assay-wb-btn assay-wb-btn-primary" onClick={onRetry}>
            <IconRefresh size={14} />
            <span>{t('error.retry')}</span>
          </button>
        </div>
      </div>
    </>
  );
}

export function WorkbenchPage(props: WorkbenchPageProps) {
  const t = typeof props.t === 'function' ? props.t : FALLBACK_T;
  const onJumpToRecord = props.onJumpToRecord;

  const sessionsSnapshot =
    typeof props.useSessions === 'function' ? props.useSessions((state: any) => state) : null;
  const workspacesSnapshot =
    typeof props.useWorkspaces === 'function' ? props.useWorkspaces((state: any) => state) : null;

  const sessionTitles = useMemo(() => {
    const map = new Map<string, string>();
    const byId = isRecord(sessionsSnapshot) ? (sessionsSnapshot as any).byId : null;
    if (isRecord(byId)) {
      for (const [id, summary] of Object.entries(byId)) {
        if (!isRecord(summary)) continue;
        const raw = (summary as any).displayTitle ?? (summary as any).title;
        if (typeof raw === 'string' && raw.trim().length > 0) map.set(id, raw.trim());
      }
    }
    return map;
  }, [sessionsSnapshot]);

  const workspaceTitles = useMemo(() => {
    const map = new Map<string, string>();
    const items = isRecord(workspacesSnapshot) ? (workspacesSnapshot as any).items : null;
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!isRecord(item)) continue;
        const pathValue = typeof (item as any).path === 'string' ? (item as any).path : null;
        const title = typeof (item as any).title === 'string' ? (item as any).title.trim() : '';
        if (pathValue !== null && title.length > 0) map.set(normalizeProjectRootKey(pathValue), title);
      }
    }
    return map;
  }, [workspacesSnapshot]);

  const [range, setRange] = useState<WorkbenchRange>('30d');
  const [status, setStatus] = useState<Verdict | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [refreshTick, setRefreshTick] = useState(0);
  const [data, setData] = useState<WorkbenchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasDataRef = useRef(false);
  const lastUpdatedRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const recordsRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      const trimmed = searchInput.trim();
      setSearch(trimmed);
      setLimit(INITIAL_LIMIT);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    if (abortRef.current !== null) {
      try {
        abortRef.current.abort();
      } catch {
        // ignore abort errors
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = controller;
    setError(null);
    if (hasDataRef.current) setRefreshing(true);
    else setLoading(true);

    const filters: FilterState = { range, status, project, search: search.length > 0 ? search : null, limit };
    requestWorkbench(filters, controller?.signal)
      .then((response) => {
        if (seq !== requestSeqRef.current) return;
        hasDataRef.current = true;
        setData(response);
        setProjects((previous) => mergeProjectOptions(previous, response));
        const now = Date.now();
        setLastUpdated(now);
        lastUpdatedRef.current = now;
        setNowMs(now);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (seq !== requestSeqRef.current) return;
        if (isAbortError(caught) || controller?.signal.aborted === true) return;
        setError(errorMessageOf(caught, t('error.unknown')));
      })
      .finally(() => {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      });

    return () => {
      try {
        controller?.abort();
      } catch {
        // ignore abort errors
      }
    };
  }, [range, status, project, search, limit, refreshTick]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const last = lastUpdatedRef.current;
      if (last !== null && Date.now() - last < 2000) return;
      setRefreshTick((value) => value + 1);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((value) => value + 1);
  }, []);
  const scrollToRecords = useCallback(() => {
    const node = recordsRef.current;
    if (!node || typeof node.scrollIntoView !== 'function') return;
    let reduceMotion = false;
    try {
      reduceMotion =
        typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      // ignore matchMedia failures and use the default scroll behavior
    }
    try {
      node.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    } catch {
      try {
        node.scrollIntoView();
      } catch {
        // ignore scroll failures when the panel is detached
      }
    }
  }, []);

  const selectRange = useCallback((next: WorkbenchRange) => {
    setRange(next);
    setLimit(INITIAL_LIMIT);
  }, []);
  const selectStatus = useCallback((next: Verdict | null) => {
    setStatus(next);
    setLimit(INITIAL_LIMIT);
  }, []);
  const selectStatusAndScroll = useCallback(
    (next: Verdict | null) => {
      selectStatus(next);
      scrollToRecords();
    },
    [scrollToRecords, selectStatus],
  );
  const selectProject = useCallback((next: string | null) => {
    setProject(next);
    setLimit(INITIAL_LIMIT);
  }, []);
  const selectProjectFromChart = useCallback(
    (value: string) => {
      setProject((current) =>
        current !== null && normalizeProjectRootKey(current) === normalizeProjectRootKey(value) ? null : value,
      );
      setLimit(INITIAL_LIMIT);
    },
    [],
  );
  const clearFilters = useCallback(() => {
    setRange('30d');
    setStatus(null);
    setProject(null);
    setSearchInput('');
    setSearch('');
    setLimit(INITIAL_LIMIT);
  }, []);
  const clearSearch = useCallback(() => {
    setSearchInput('');
    setSearch('');
    setLimit(INITIAL_LIMIT);
  }, []);
  const toggleDetails = useCallback((recordId: string) => {
    setExpanded((previous) => ({ ...previous, [recordId]: !previous[recordId] }));
  }, []);
  const handleJump = useCallback(
    (record: WorkbenchRecord) => {
      if (typeof onJumpToRecord === 'function') onJumpToRecord(record, t);
    },
    [onJumpToRecord, t],
  );

  const failedProjects = data !== null ? data.projects.filter((item) => !item.ok) : [];
  const allProjectsFailed =
    data !== null
    && data.projects.length > 0
    && failedProjects.length === data.projects.length
    && data.overview.total === 0
    && data.records.length === 0;
  const noProjects =
    data !== null
    && data.projects.length === 0
    && data.overview.total === 0
    && data.records.length === 0;
  const hasFilters = range !== '30d' || status !== null || project !== null || search.length > 0;
  const emptyResult = data !== null && data.overview.total === 0 && data.records.length === 0;

  const sortedProjects = useMemo(
    () => projects.slice().sort((left, right) => left.name.localeCompare(right.name) || left.root.localeCompare(right.root)),
    [projects],
  );
  const legacyInList = data !== null && data.records.some((record) => record.source === 'legacy');
  const canLoadMore =
    data !== null && data.records.length > 0 && data.overview.total > data.records.length && limit < MAX_LIMIT;
  const limitReached =
    data !== null && data.records.length > 0 && data.overview.total > data.records.length && limit >= MAX_LIMIT;

  const rangeLabels: Record<WorkbenchRange, string> = {
    today: t('range.today'),
    '7d': t('range.7d'),
    '30d': t('range.30d'),
    all: t('range.all'),
  };
  const statusOptions: Array<{ value: Verdict | null; label: string; dot: string | null }> = [
    { value: null, label: t('filter.statusAll'), dot: null },
    { value: 'PASS', label: t('status.pass'), dot: 'is-pass' },
    { value: 'FAILED', label: t('status.failed'), dot: 'is-failed' },
    { value: 'UNKNOWN', label: t('status.unknown'), dot: 'is-unknown' },
  ];

  return (
    <div className="assay-wb-root">
      {loading || refreshing ? <div className="assay-wb-progress" aria-hidden="true" /> : null}
      <div className="assay-wb-scroll">
        <div className="assay-wb-content">
          <header className="assay-wb-header">
            <div className="assay-wb-title-wrap">
              <span className="assay-wb-logo" aria-hidden="true">
                <IconShield size={24} />
              </span>
              <div className="assay-wb-title-block">
                <h1 className="assay-wb-title">{t('panel')}</h1>
                <p className="assay-wb-subtitle">{t('subtitle')}</p>
              </div>
            </div>
            <div className="assay-wb-header-actions">
              <span className="assay-wb-updated">
                {lastUpdated !== null ? t('updated', { time: formatTimeOfDay(lastUpdated) }) : t('updatedNever')}
              </span>
              <button
                type="button"
                className="assay-wb-btn"
                onClick={triggerRefresh}
                disabled={loading || refreshing}
                aria-label={t('refreshAria')}
                title={t('refreshAria')}
              >
                <span className={loading || refreshing ? 'is-spinning' : undefined} style={{ display: 'inline-flex' }}>
                  <IconRefresh size={14} />
                </span>
                <span>{loading || refreshing ? t('refreshing') : t('refresh')}</span>
              </button>
            </div>
          </header>

          <div className="assay-wb-filters" role="search">
            <div className="assay-wb-segment" role="group" aria-label={t('filter.rangeAria')}>
              {WORKBENCH_RANGES.map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={range === value}
                  onClick={() => selectRange(value)}
                >
                  {rangeLabels[value]}
                </button>
              ))}
            </div>
            <select
              className="assay-wb-select"
              aria-label={t('filter.projectAria')}
              value={project ?? ''}
              onChange={(event: any) => selectProject(event.target.value.length > 0 ? event.target.value : null)}
            >
              <option value="">{t('filter.projectAll', { count: sortedProjects.length })}</option>
              {sortedProjects.map((item) => (
                <option key={item.root} value={item.root}>
                  {item.ok ? item.name : `${item.name} ⚠`}
                </option>
              ))}
            </select>
            <div className="assay-wb-segment" role="group" aria-label={t('filter.statusAria')}>
              {statusOptions.map((option) => (
                <button
                  key={option.value ?? 'all'}
                  type="button"
                  aria-pressed={status === option.value}
                  onClick={() => selectStatus(option.value)}
                >
                  {option.dot !== null ? <span className={`assay-wb-seg-dot ${option.dot}`} /> : null}
                  {option.label}
                </button>
              ))}
            </div>
            <div className="assay-wb-search">
              <IconSearch size={14} />
              <input
                type="search"
                className="assay-wb-input"
                value={searchInput}
                maxLength={MAX_SEARCH_LENGTH}
                placeholder={t('filter.searchPlaceholder')}
                aria-label={t('filter.searchAria')}
                onChange={(event: any) => setSearchInput(event.target.value)}
              />
              {searchInput.length > 0 ? (
                <button
                  type="button"
                  className="assay-wb-search-clear"
                  aria-label={t('filter.clearSearch')}
                  title={t('filter.clearSearch')}
                  onClick={clearSearch}
                >
                  <IconX size={13} />
                </button>
              ) : null}
            </div>
          </div>

          {error !== null && data !== null ? (
            <Banner
              tone="error"
              title={t('error.title')}
              action={
                <button type="button" className="assay-wb-btn assay-wb-btn-sm" onClick={triggerRefresh}>
                  {t('error.retry')}
                </button>
              }
            >
              <div className="assay-wb-banner-text">{error}</div>
            </Banner>
          ) : null}

          {data !== null && failedProjects.length > 0 && !allProjectsFailed ? (
            <FailedProjectsBanner
              failed={failedProjects}
              t={t}
              title={t('error.partialTitle', { count: failedProjects.length })}
            />
          ) : null}

          {loading && data === null ? (
            <LoadingSkeleton t={t} />
          ) : error !== null && data === null ? (
            <ErrorState message={error} t={t} onRetry={triggerRefresh} />
          ) : data !== null ? (
            noProjects ? (
              <EmptyState variant="projects" t={t} />
            ) : allProjectsFailed ? (
              <AllProjectsFailed failed={failedProjects} t={t} onRetry={triggerRefresh} />
            ) : emptyResult ? (
              <EmptyState
                variant={hasFilters ? 'filtered' : 'empty'}
                t={t}
                onClearFilters={hasFilters ? clearFilters : undefined}
              />
            ) : (
              <>
                <KpiRow
                  overview={data.overview}
                  status={status}
                  onSelectStatus={selectStatusAndScroll}
                  onScrollToRecords={scrollToRecords}
                  t={t}
                />
                <div className="assay-wb-charts">
                  <TrendChart daily={data.overview.daily} total={data.overview.total} t={t} />
                  <StatusDonut overview={data.overview} t={t} />
                  <ProjectDistribution
                    overview={data.overview}
                    projects={sortedProjects}
                    selectedProject={project}
                    onSelect={selectProjectFromChart}
                    t={t}
                  />
                  <FailureReasons reasons={data.overview.failure_reasons} t={t} />
                  <ActivityHeatmap daily={data.overview.daily} generatedAt={data.generated_at} t={t} />
                </div>

                <section ref={recordsRef} className="assay-wb-records-section" aria-label={t('records.title')}>
                  <div className="assay-wb-records-head">
                    <h2 className="assay-wb-records-title">
                      <span>{t('records.title')}</span>
                      <span className="assay-wb-records-count">
                        {t('records.showing', { shown: data.records.length, total: data.overview.total })}
                      </span>
                    </h2>
                  </div>
                  {status !== null ? (
                    <div className="assay-wb-records-filters" role="group" aria-label={t('records.activeFiltersAria')}>
                      <span className={`assay-wb-filter-chip is-${statusClassOf(status)}`}>
                        <span className="assay-wb-filter-chip-dot" aria-hidden="true" />
                        <span>{t('records.statusFilter', { status: statusLabelOf(status, t) })}</span>
                        <button
                          type="button"
                          className="assay-wb-filter-chip-remove"
                          aria-label={t('records.removeStatusFilter', { status: statusLabelOf(status, t) })}
                          title={t('records.removeStatusFilter', { status: statusLabelOf(status, t) })}
                          onClick={() => selectStatus(null)}
                        >
                          <IconX size={12} />
                        </button>
                      </span>
                    </div>
                  ) : null}
                  {legacyInList ? <div className="assay-wb-records-note">{t('records.legacyNote')}</div> : null}
                  {data.records.length === 0 ? (
                    <EmptyState variant="filtered" t={t} onClearFilters={clearFilters} />
                  ) : (
                    <>
                      <div className="assay-wb-records" aria-busy={refreshing}>
                        {data.records.map((record) => {
                          const projectLabel =
                            workspaceTitles.get(normalizeProjectRootKey(record.project_root))
                            ?? record.project_name
                            ?? fileNameOf(record.project_root);
                          return (
                            <RecordCard
                              key={record.record_id}
                              record={record}
                              t={t}
                              nowMs={nowMs}
                              expanded={expanded[record.record_id] === true}
                              sessionTitle={
                                record.session_id !== null ? sessionTitles.get(record.session_id) ?? null : null
                              }
                              projectLabel={projectLabel}
                              onToggleDetails={toggleDetails}
                              onJump={handleJump}
                            />
                          );
                        })}
                      </div>
                      {canLoadMore || limitReached ? (
                        <div className="assay-wb-records-footer">
                          {canLoadMore ? (
                            <button
                              type="button"
                              className="assay-wb-btn"
                              disabled={refreshing}
                              onClick={() => setLimit((current) => Math.min(current + LOAD_MORE_STEP, MAX_LIMIT))}
                            >
                              {refreshing ? t('records.loadingMore') : t('records.loadMore')}
                            </button>
                          ) : null}
                          {limitReached ? (
                            <div className="assay-wb-limit-note">{t('records.limitNote', { max: MAX_LIMIT })}</div>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )}
                </section>
              </>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}

export type { WorkbenchResponse };
export { parseWorkbenchResponse };
