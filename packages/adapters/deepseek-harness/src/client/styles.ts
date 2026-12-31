export const WORKBENCH_STYLE_ID = 'assay-workbench-style';

export interface StyleHeadLike {
  appendChild(node: unknown): void;
  removeChild?(node: unknown): void;
}

export interface StyleDocumentLike {
  head?: StyleHeadLike | null;
  createElement(tag: string): {
    id: string;
    textContent: string;
    parentNode?: unknown;
    remove?: () => void;
  };
  getElementById?(id: string): { parentNode?: unknown; remove?: () => void } | null;
}

export const WORKBENCH_CSS = `
.assay-wb-root {
  --assay-pass: var(--dsw-alias-state-success-primary, #22a06b);
  --assay-pass-bg: var(--dsw-alias-state-success-tertiary, rgba(34, 160, 107, 0.14));
  --assay-fail: var(--dsw-alias-state-error-primary, #d64545);
  --assay-fail-bg: rgba(214, 69, 69, 0.12);
  --assay-fail-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d64545) 14%, transparent);
  --assay-unknown: var(--dsw-alias-state-warn-label, #b7791f);
  --assay-unknown-dot: var(--dsw-alias-state-warn-primary, #d99a2b);
  --assay-unknown-bg: var(--dsw-alias-state-warn-tertiary, rgba(217, 154, 43, 0.18));
  --assay-accent: var(--dsw-alias-state-business-primary, #4176e6);
  --assay-accent-bg: var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.12));
  --assay-text: var(--dsw-alias-label-primary, #1f2329);
  --assay-text-2: var(--dsw-alias-label-secondary, #4e5969);
  --assay-text-3: var(--dsw-alias-label-tertiary, #86909c);
  --assay-card: var(--dsw-alias-card-fill, #f7f8fa);
  --assay-card-hover: var(--dsw-alias-card-fill-hover, #f0f2f5);
  --assay-layer: var(--dsw-alias-bg-layer-2, #ffffff);
  --assay-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  --assay-border-soft: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.05));
  --assay-border-strong: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  --assay-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --assay-active: var(--dsw-alias-interactive-bg-active, rgba(38, 49, 72, 0.1));
  --assay-skeleton: var(--dsw-alias-bg-skeleton, rgba(127, 127, 127, 0.12));
  --assay-radius: var(--dsw-radius-md, 12px);
  --assay-radius-sm: var(--dsw-radius-sm, 8px);
  --assay-radius-lg: var(--dsw-radius-lg, 16px);
  --assay-shadow: var(--dsw-shadow-lv1, 0 2px 4px rgba(0, 0, 0, 0.05));
  --assay-shadow-lg: var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, 0.16));
  --assay-mono: var(--dsw-font-family-mono, 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, monospace);
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  color: var(--assay-text);
  background: var(--dsw-alias-bg-base, #ffffff);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif);
  font-size: 14px;
  line-height: 1.6;
  box-sizing: border-box;
}
.assay-wb-root *,
.assay-wb-root *::before,
.assay-wb-root *::after { box-sizing: border-box; }

.assay-wb-progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  z-index: 6;
  pointer-events: none;
}
.assay-wb-progress::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 38%;
  border-radius: 2px;
  background: var(--assay-accent);
  animation: assay-wb-indeterminate 1.15s ease-in-out infinite;
}
@keyframes assay-wb-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(290%); }
}

.assay-wb-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
}
.assay-wb-content {
  max-width: 1240px;
  margin: 0 auto;
  padding: 0 clamp(20px, 3.2vw, 40px) 56px;
  min-height: 100%;
}

.assay-wb-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding-top: 28px;
  margin-bottom: 18px;
}
.assay-wb-title-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.assay-wb-logo {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--assay-accent);
  background: var(--assay-accent-bg);
}
.assay-wb-title-block { min-width: 0; }
.assay-wb-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 500;
  letter-spacing: 0;
  color: var(--assay-text);
}
.assay-wb-subtitle {
  margin: 2px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--assay-text-3);
}
.assay-wb-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 4px;
}
.assay-wb-updated {
  font-size: 12px;
  color: var(--assay-text-3);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.assay-wb-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border-radius: var(--assay-radius-sm);
  border: 1px solid var(--assay-border);
  background: var(--assay-card);
  color: var(--assay-text);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease;
}
.assay-wb-btn:hover:not(:disabled) {
  background: var(--assay-card-hover);
  border-color: var(--assay-border-strong);
}
.assay-wb-btn:active:not(:disabled) { background: var(--assay-active); }
.assay-wb-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--assay-accent));
  outline-offset: 2px;
}
.assay-wb-btn:disabled { opacity: 0.55; cursor: default; }
.assay-wb-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--assay-text));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  border-color: transparent;
}
.assay-wb-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--assay-text));
  border-color: transparent;
}
.assay-wb-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--assay-text-2);
}
.assay-wb-btn-ghost:hover:not(:disabled) {
  background: var(--assay-hover);
  border-color: transparent;
  color: var(--assay-text);
}
.assay-wb-btn-sm { height: 28px; padding: 0 9px; font-size: 12px; border-radius: 7px; }
.is-spinning { animation: assay-wb-spin 0.9s linear infinite; }
@keyframes assay-wb-spin { to { transform: rotate(360deg); } }

.assay-wb-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin-bottom: 16px;
  border: 1px solid var(--assay-border);
  border-radius: var(--assay-radius);
  background: var(--dsw-alias-card-tile-fill, rgba(127, 127, 127, 0.04));
}
.assay-wb-segment {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 9px;
  background: var(--assay-hover);
}
.assay-wb-segment button {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--assay-text-3);
  height: 28px;
  padding: 0 11px;
  border-radius: 7px;
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}
.assay-wb-segment button:hover { color: var(--assay-text); }
.assay-wb-segment button:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--assay-accent));
  outline-offset: 1px;
}
.assay-wb-segment button[aria-pressed='true'] {
  background: var(--dsw-alias-bg-layer-3, var(--assay-layer));
  color: var(--assay-text);
  font-weight: 500;
  box-shadow: var(--assay-shadow);
}
.assay-wb-segment .assay-wb-seg-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-right: 5px;
  vertical-align: 1px;
}
.assay-wb-seg-dot.is-pass { background: var(--assay-pass); }
.assay-wb-seg-dot.is-failed { background: var(--assay-fail); }
.assay-wb-seg-dot.is-unknown { background: var(--assay-unknown-dot); }

.assay-wb-select,
.assay-wb-input {
  height: 34px;
  border-radius: var(--assay-radius-sm);
  border: 1px solid var(--assay-border);
  background: var(--dsw-alias-bg-layer-1, var(--assay-layer));
  color: var(--assay-text);
  font: inherit;
  font-size: 13px;
  padding: 0 10px;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.assay-wb-select { min-width: 136px; max-width: 220px; cursor: pointer; }
.assay-wb-select:focus-visible,
.assay-wb-input:focus-visible {
  border-color: var(--assay-accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--assay-accent) 22%, transparent);
}
.assay-wb-search {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 190px;
  min-width: 170px;
  max-width: 320px;
  margin-left: auto;
}
.assay-wb-search > svg {
  position: absolute;
  left: 10px;
  color: var(--assay-text-3);
  pointer-events: none;
}
.assay-wb-search .assay-wb-input {
  width: 100%;
  padding-left: 31px;
  padding-right: 28px;
}
.assay-wb-search-clear {
  appearance: none;
  position: absolute;
  right: 5px;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--assay-text-3);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.assay-wb-search-clear:hover { background: var(--assay-hover); color: var(--assay-text); }

.assay-wb-banner {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  margin-bottom: 12px;
  border-radius: 10px;
  border: 1px solid var(--assay-border);
  font-size: 13px;
  line-height: 1.55;
}
.assay-wb-banner-warn {
  background: var(--assay-unknown-bg);
  border-color: color-mix(in srgb, var(--assay-unknown-dot) 35%, transparent);
}
.assay-wb-banner-error {
  background: var(--assay-fail-bg);
  border-color: color-mix(in srgb, var(--assay-fail) 32%, transparent);
}
.assay-wb-banner-info {
  background: var(--assay-accent-bg);
  border-color: color-mix(in srgb, var(--assay-accent) 30%, transparent);
}
.assay-wb-banner-icon { flex: none; margin-top: 1px; display: inline-flex; }
.assay-wb-banner-warn .assay-wb-banner-icon { color: var(--assay-unknown); }
.assay-wb-banner-error .assay-wb-banner-icon { color: var(--assay-fail); }
.assay-wb-banner-info .assay-wb-banner-icon { color: var(--assay-accent); }
.assay-wb-banner-body { min-width: 0; flex: 1; }
.assay-wb-banner-title { font-weight: 500; color: var(--assay-text); }
.assay-wb-banner-list {
  margin: 4px 0 0;
  padding-left: 16px;
  font-size: 12px;
  color: var(--assay-text-2);
  word-break: break-word;
}
.assay-wb-banner-text { font-size: 12.5px; color: var(--assay-text-2); word-break: break-word; }
.assay-wb-banner-actions { flex: none; display: flex; align-items: center; gap: 6px; }

.assay-wb-kpis {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}
.assay-wb-kpi {
  position: relative;
  display: block;
  width: 100%;
  min-width: 0;
  padding: 14px 16px;
  border-radius: var(--assay-radius);
  border: 1px solid var(--assay-border);
  background: var(--assay-card);
  color: inherit;
  font: inherit;
  text-align: left;
  overflow: hidden;
}
.assay-wb-kpi.is-clickable {
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.assay-wb-kpi.is-clickable:hover {
  border-color: var(--assay-border-strong);
  background: var(--assay-card-hover);
}
.assay-wb-kpi.is-clickable:focus-visible {
  outline: 2px solid var(--assay-accent);
  outline-offset: 2px;
}
.assay-wb-kpi.is-failed.is-active {
  border-color: var(--assay-fail);
  background: var(--assay-fail-bg);
  box-shadow: 0 0 0 1px var(--assay-fail) inset;
}
.assay-wb-kpi.is-unknown.is-active {
  border-color: var(--assay-unknown-dot);
  background: var(--assay-unknown-bg);
  box-shadow: 0 0 0 1px var(--assay-unknown-dot) inset;
}
.assay-wb-kpi-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  min-width: 0;
}
.assay-wb-kpi-label {
  font-size: 12px;
  color: var(--assay-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.assay-wb-kpi-icon {
  flex: none;
  margin-left: auto;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--assay-accent);
  background: var(--assay-accent-bg);
}
.assay-wb-kpi.is-pass .assay-wb-kpi-icon { color: var(--assay-pass); background: var(--assay-pass-bg); }
.assay-wb-kpi.is-failed .assay-wb-kpi-icon { color: var(--assay-fail); background: var(--assay-fail-bg); }
.assay-wb-kpi.is-unknown .assay-wb-kpi-icon { color: var(--assay-unknown); background: var(--assay-unknown-bg); }
.assay-wb-kpi-value {
  display: flex;
  align-items: baseline;
  gap: 5px;
  font-size: 26px;
  line-height: 32px;
  font-weight: 600;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  color: var(--assay-text);
  white-space: nowrap;
}
.assay-wb-kpi-value.is-pass { color: var(--assay-pass); }
.assay-wb-kpi-value.is-failed { color: var(--assay-fail); }
.assay-wb-kpi-value.is-unknown { color: var(--assay-unknown); }
.assay-wb-kpi-unit {
  font-size: 12px;
  line-height: 16px;
  font-weight: 400;
  letter-spacing: 0;
  color: var(--assay-text-3);
}
.assay-wb-kpi-sub {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--assay-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.assay-wb-charts {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
  gap: 12px;
  margin-bottom: 18px;
}
.assay-wb-span-2 { grid-column: 1 / -1; }
.assay-wb-card {
  min-width: 0;
  padding: 16px;
  border-radius: var(--assay-radius);
  border: 1px solid var(--assay-border);
  background: var(--assay-card);
}
.assay-wb-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 22px;
  margin-bottom: 12px;
}
.assay-wb-card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--assay-text);
  white-space: nowrap;
}
.assay-wb-card-title svg { color: var(--assay-text-3); flex: none; }
.assay-wb-card-meta {
  min-width: 0;
  max-width: 68%;
  font-size: 12px;
  color: var(--assay-text-3);
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}
.assay-wb-chart-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 132px;
  padding: 12px;
  color: var(--assay-text-3);
  font-size: 12.5px;
  text-align: center;
}
.assay-wb-chart-empty svg { opacity: 0.6; }

.assay-wb-donut-wrap {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-wrap: wrap;
  min-height: 148px;
}
.assay-wb-donut {
  position: relative;
  flex: none;
  width: 138px;
  height: 138px;
  margin: 0 auto;
}
.assay-wb-donut svg { display: block; width: 100%; height: 100%; }
.assay-wb-donut-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  pointer-events: none;
  text-align: center;
}
.assay-wb-donut-value {
  font-size: 22px;
  line-height: 26px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--assay-text);
  font-variant-numeric: tabular-nums;
}
.assay-wb-donut-label {
  font-size: 11px;
  color: var(--assay-text-3);
}
.assay-wb-legend {
  display: flex;
  flex-direction: column;
  gap: 9px;
  flex: 1 1 148px;
  min-width: 140px;
}
.assay-wb-legend-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
}
.assay-wb-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.assay-wb-dot.is-pass { background: var(--assay-pass); }
.assay-wb-dot.is-failed { background: var(--assay-fail); }
.assay-wb-dot.is-unknown { background: var(--assay-unknown-dot); }
.assay-wb-legend-label { color: var(--assay-text-2); white-space: nowrap; }
.assay-wb-legend-value {
  margin-left: auto;
  color: var(--assay-text);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.assay-wb-legend-pct {
  width: 48px;
  text-align: right;
  font-size: 12px;
  color: var(--assay-text-3);
  font-variant-numeric: tabular-nums;
}

.assay-wb-trend { width: 100%; min-height: 200px; }
.assay-wb-trend svg { display: block; width: 100%; height: auto; overflow: visible; }
.assay-wb-axis-text {
  fill: var(--dsw-alias-label-tertiary, #86909c);
  font-size: 11px;
  font-family: inherit;
  font-variant-numeric: tabular-nums;
}
.assay-wb-grid-line {
  stroke: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  stroke-width: 1;
  shape-rendering: crispEdges;
}
.assay-wb-trend-hit { fill: transparent; }
.assay-wb-trend-col:hover .assay-wb-trend-hit { fill: var(--assay-hover); }
.assay-wb-trend-bar-pass { fill: var(--assay-pass); }
.assay-wb-trend-bar-failed { fill: var(--assay-fail); }
.assay-wb-trend-bar-unknown { fill: var(--assay-unknown-dot); }

.assay-wb-projects { display: flex; flex-direction: column; gap: 4px; }
.assay-wb-project-row {
  appearance: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  margin: 0;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: var(--assay-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.assay-wb-project-row:hover { background: var(--assay-hover); }
.assay-wb-project-row.is-active {
  background: var(--assay-accent-bg);
  border-color: color-mix(in srgb, var(--assay-accent) 35%, transparent);
}
.assay-wb-project-row:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--assay-accent));
  outline-offset: 1px;
}
.assay-wb-project-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  line-height: 19px;
}
.assay-wb-project-name {
  min-width: 0;
  font-weight: 500;
  color: var(--assay-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.assay-wb-project-meta {
  margin-left: auto;
  flex: none;
  font-size: 12px;
  color: var(--assay-text-3);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.assay-wb-project-meta strong {
  font-weight: 500;
  color: var(--assay-text-2);
}
.assay-wb-bar {
  display: flex;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--assay-skeleton);
  overflow: hidden;
}
.assay-wb-bar > span { display: block; height: 100%; }
.assay-wb-bar-pass { background: var(--assay-pass); }
.assay-wb-bar-failed { background: var(--assay-fail); }
.assay-wb-bar-unknown { background: var(--assay-unknown-dot); }

.assay-wb-reasons { display: flex; flex-direction: column; gap: 9px; }
.assay-wb-reason-row {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(48px, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-height: 38px;
  padding: 2px 0;
  font-size: 12.5px;
}
.assay-wb-reason-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.assay-wb-reason-label {
  min-width: 0;
  color: var(--assay-text);
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.assay-wb-reason-desc {
  min-width: 0;
  color: var(--assay-text-2);
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.assay-wb-reason-track {
  height: 8px;
  border-radius: 999px;
  background: var(--assay-skeleton);
  overflow: hidden;
}
.assay-wb-reason-fill {
  display: block;
  height: 100%;
  min-width: 4px;
  border-radius: 999px;
  background: var(--assay-fail);
  opacity: 0.85;
}
.assay-wb-reason-count {
  min-width: 26px;
  text-align: right;
  font-weight: 500;
  color: var(--assay-text);
  font-variant-numeric: tabular-nums;
}

.assay-wb-heatmap-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}
.assay-wb-heatmap {
  display: flex;
  align-items: stretch;
  gap: 6px;
  width: 100%;
  overflow-x: auto;
  padding: 2px 0;
}
.assay-wb-heatmap-days {
  display: grid;
  grid-template-rows: repeat(7, 1fr);
  gap: 3px;
  flex: none;
  width: 16px;
  font-size: 10px;
  line-height: 1;
  color: var(--assay-text-3);
  text-align: left;
}
.assay-wb-heatmap-days span {
  display: flex;
  align-items: center;
}
.assay-wb-heatmap-grid {
  display: grid;
  grid-template-rows: repeat(7, auto);
  grid-template-columns: repeat(var(--assay-wb-hm-cols, 53), minmax(12px, 1fr));
  grid-auto-flow: column;
  gap: 3px;
  flex: 1;
}
.assay-wb-hm-cell {
  width: 100%;
  min-width: 12px;
  aspect-ratio: 1 / 1;
  height: auto;
  border-radius: 3px;
  background: var(--assay-skeleton);
  transition: outline-color 0.12s ease;
}
.assay-wb-hm-0 { background: var(--assay-skeleton); }
.assay-wb-hm-1 {
  background: rgba(65, 118, 230, 0.22);
  background: color-mix(in srgb, var(--assay-accent) 22%, transparent);
}
.assay-wb-hm-2 {
  background: rgba(65, 118, 230, 0.42);
  background: color-mix(in srgb, var(--assay-accent) 42%, transparent);
}
.assay-wb-hm-3 {
  background: rgba(65, 118, 230, 0.66);
  background: color-mix(in srgb, var(--assay-accent) 66%, transparent);
}
.assay-wb-hm-4 {
  background: rgba(65, 118, 230, 0.9);
  background: color-mix(in srgb, var(--assay-accent) 90%, transparent);
}
.assay-wb-heatmap-legend {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--assay-text-3);
  white-space: nowrap;
  padding-top: 2px;
}
.assay-wb-heatmap-wrap > .assay-wb-heatmap-legend {
  justify-content: flex-end;
  padding-top: 0;
}
.assay-wb-heatmap-scale { display: inline-flex; gap: 3px; }
.assay-wb-heatmap-scale .assay-wb-hm-cell {
  width: 11px;
  min-width: 0;
  height: 11px;
  aspect-ratio: auto;
  border-radius: 2px;
}
.assay-wb-heatmap-range { color: var(--assay-text-3); font-size: 12px; }

.assay-wb-records-section { scroll-margin-top: 16px; }
.assay-wb-records-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 20px 0 10px;
}
.assay-wb-records-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--assay-text);
}
.assay-wb-records-count {
  font-size: 12px;
  font-weight: 400;
  color: var(--assay-text-3);
  font-variant-numeric: tabular-nums;
}
.assay-wb-records-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
}
.assay-wb-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 4px 0 10px;
  border-radius: 999px;
  border: 1px solid var(--assay-border);
  background: var(--assay-card);
  color: var(--assay-text-2);
  font-size: 12px;
  line-height: 1;
}
.assay-wb-filter-chip.is-failed {
  border-color: var(--assay-fail);
  background: var(--assay-fail-bg);
  color: var(--assay-fail);
}
.assay-wb-filter-chip.is-unknown {
  border-color: var(--assay-unknown-dot);
  background: var(--assay-unknown-bg);
  color: var(--assay-unknown);
}
.assay-wb-filter-chip-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.assay-wb-filter-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.72;
}
.assay-wb-filter-chip-remove:hover {
  opacity: 1;
  background: var(--assay-hover);
}
.assay-wb-filter-chip-remove:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 1px;
}
.assay-wb-records-note {
  margin: -4px 0 10px;
  font-size: 12px;
  color: var(--assay-text-3);
  line-height: 1.5;
}
.assay-wb-records { display: flex; flex-direction: column; gap: 8px; }
.assay-wb-record {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--assay-border);
  border-radius: var(--assay-radius);
  background: var(--assay-card);
  transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
  outline: none;
}
.assay-wb-record.is-clickable { cursor: pointer; }
.assay-wb-record.is-clickable:hover {
  background: var(--assay-card-hover);
  border-color: var(--assay-border-strong);
  box-shadow: var(--assay-shadow);
}
.assay-wb-record.is-clickable:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--assay-accent));
  outline-offset: 2px;
}
.assay-wb-record.is-legacy { border-style: dashed; }
.assay-wb-status {
  flex: none;
  width: 34px;
  height: 34px;
  margin-top: 1px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.assay-wb-status-pass { color: var(--assay-pass); background: var(--assay-pass-bg); }
.assay-wb-status-failed { color: var(--assay-fail); background: var(--assay-fail-bg); }
.assay-wb-status-unknown { color: var(--assay-unknown); background: var(--assay-unknown-bg); }
.assay-wb-record-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.assay-wb-record-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.assay-wb-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 22px;
  white-space: nowrap;
  border: 1px solid transparent;
  color: var(--assay-text-2);
  background: var(--assay-hover);
}
.assay-wb-badge-pass { color: var(--assay-pass); background: var(--assay-pass-bg); }
.assay-wb-badge-failed { color: var(--assay-fail); background: var(--assay-fail-bg); }
.assay-wb-badge-unknown,
.assay-wb-badge-warn { color: var(--assay-unknown); background: var(--assay-unknown-bg); }
.assay-wb-badge-info { color: var(--assay-accent); background: var(--assay-accent-bg); }
.assay-wb-badge-outline {
  background: transparent;
  border-color: var(--assay-border);
  color: var(--assay-text-3);
}
.assay-wb-record-question {
  font-size: 14px;
  line-height: 1.5;
  font-weight: 500;
  color: var(--assay-text);
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.assay-wb-record-question.is-empty {
  font-weight: 400;
  color: var(--assay-text-3);
}
.assay-wb-record-summary {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--assay-text-2);
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.assay-wb-record-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--assay-text-3);
}
.assay-wb-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}
.assay-wb-meta-item > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assay-wb-meta-item svg { flex: none; opacity: 0.8; }
.assay-wb-record-side {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  align-self: stretch;
  padding-top: 1px;
}
.assay-wb-jump-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--assay-accent);
  white-space: nowrap;
  opacity: 0.72;
  transition: opacity 0.15s ease;
}
.assay-wb-record.is-clickable:hover .assay-wb-jump-hint,
.assay-wb-record.is-clickable:focus-visible .assay-wb-jump-hint { opacity: 1; }
.assay-wb-jump-disabled {
  font-size: 12px;
  line-height: 18px;
  color: var(--assay-text-3);
  white-space: nowrap;
}
.assay-wb-details-toggle { color: var(--assay-text-2); }
.assay-wb-details-toggle svg { transition: transform 0.15s ease; }
.assay-wb-details-toggle[aria-expanded='true'] svg { transform: rotate(180deg); }
.assay-wb-details {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
  padding: 12px;
  border-radius: var(--assay-radius-sm);
  border: 1px solid var(--assay-border-soft);
  background: var(--dsw-alias-bg-layer-2, var(--assay-layer));
  font-size: 12.5px;
  line-height: 1.55;
  cursor: default;
}
.assay-wb-details-section { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.assay-wb-details-section-title {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--assay-text-3);
}
.assay-wb-details-text {
  color: var(--assay-text-2);
  word-break: break-word;
  white-space: pre-wrap;
}
.assay-wb-missing-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.assay-wb-missing-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--assay-border-soft);
  background: var(--assay-card);
  word-break: break-word;
}
.assay-wb-missing-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.assay-wb-missing-title {
  color: var(--assay-text);
  font-size: 12.5px;
  font-weight: 600;
}
.assay-wb-missing-code {
  color: var(--assay-text-3);
  font-size: 11px;
  font-weight: 400;
}
.assay-wb-mono {
  font-family: var(--assay-mono);
  font-size: 11.5px;
  color: var(--assay-text);
  word-break: break-all;
}
.assay-wb-details-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 5px 16px;
}
.assay-wb-detail-row { min-width: 0; display: flex; gap: 6px; align-items: baseline; }
.assay-wb-detail-k {
  flex: none;
  color: var(--assay-text-3);
  font-size: 12px;
  white-space: nowrap;
}
.assay-wb-detail-v {
  min-width: 0;
  color: var(--assay-text-2);
  font-family: var(--assay-mono);
  font-size: 11.5px;
  word-break: break-all;
}
.assay-wb-evidence {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.assay-wb-evidence span {
  display: inline-block;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--assay-hover);
  color: var(--assay-text-2);
  font-family: var(--assay-mono);
  font-size: 11px;
  word-break: break-all;
}
.assay-wb-records-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 6px;
  padding: 18px 0 4px;
}
.assay-wb-limit-note {
  font-size: 12px;
  color: var(--assay-text-3);
  text-align: center;
}

.assay-wb-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 52px 20px;
  text-align: center;
  border: 1px dashed var(--assay-border-strong);
  border-radius: var(--assay-radius-lg);
  background: var(--dsw-alias-card-tile-fill, rgba(127, 127, 127, 0.03));
}
.assay-wb-state-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  color: var(--assay-accent);
  background: var(--assay-accent-bg);
  margin-bottom: 2px;
}
.assay-wb-state.is-error .assay-wb-state-icon { color: var(--assay-fail); background: var(--assay-fail-bg); }
.assay-wb-state.is-warn .assay-wb-state-icon { color: var(--assay-unknown); background: var(--assay-unknown-bg); }
.assay-wb-state-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--assay-text);
}
.assay-wb-state-desc {
  margin: 0;
  max-width: 520px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--assay-text-3);
}
.assay-wb-state-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}
.assay-wb-state-code {
  display: inline-block;
  padding: 4px 8px;
  margin-top: 4px;
  border-radius: 6px;
  background: var(--assay-hover);
  color: var(--assay-text-2);
  font-family: var(--assay-mono);
  font-size: 11.5px;
  word-break: break-all;
  max-width: 100%;
}

.assay-wb-skeleton {
  background: var(--assay-skeleton);
  border-radius: var(--assay-radius);
  animation: assay-wb-pulse 1.4s ease-in-out infinite;
}
.assay-wb-skeleton-kpis {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}
.assay-wb-skeleton-kpis .assay-wb-skeleton { height: 104px; }
.assay-wb-skeleton-charts {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
  gap: 12px;
  margin-bottom: 18px;
}
.assay-wb-skeleton-charts .assay-wb-skeleton { height: 214px; }
.assay-wb-skeleton-row {
  height: 92px;
  margin-bottom: 8px;
  border-radius: var(--assay-radius);
}
@keyframes assay-wb-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

.assay-wb-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  z-index: 1400;
  display: flex;
  align-items: center;
  gap: 9px;
  max-width: min(580px, calc(100vw - 32px));
  padding: 10px 12px 10px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  background: var(--dsw-alias-toast-bg, var(--dsw-alias-bg-layer-3, #ffffff));
  color: var(--dsw-alias-toast-label, var(--dsw-alias-label-primary, #1f2329));
  box-shadow: var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, 0.18));
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif);
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
  animation: assay-wb-toast-in 0.18s ease-out;
}
.assay-wb-toast * { box-sizing: border-box; }
.assay-wb-toast-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-state-business-primary, #4176e6);
}
.assay-wb-toast-success .assay-wb-toast-icon { color: var(--dsw-alias-state-success-primary, #22a06b); }
.assay-wb-toast-warning .assay-wb-toast-icon { color: var(--dsw-alias-state-warn-primary, #d99a2b); }
.assay-wb-toast-error .assay-wb-toast-icon { color: var(--dsw-alias-state-error-primary, #d64545); }
.assay-wb-toast-text { min-width: 0; word-break: break-word; }
.assay-wb-toast-action {
  appearance: none;
  flex: none;
  height: 26px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
}
.assay-wb-toast-action:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
.assay-wb-toast-close {
  appearance: none;
  flex: none;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  opacity: 0.65;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.assay-wb-toast-close:hover { opacity: 1; background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
@keyframes assay-wb-toast-in {
  from { opacity: 0; transform: translate(-50%, 8px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}

[data-chat-turn].assay-wb-jump-highlight {
  outline: 2px solid var(--dsw-alias-state-business-primary, #4176e6);
  outline-offset: 3px;
  border-radius: 10px;
  background-color: rgba(65, 118, 230, 0.1) !important;
  background-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 11%, transparent) !important;
  animation: assay-wb-highlight-pulse 0.9s ease-out 2;
}
@keyframes assay-wb-highlight-pulse {
  0% { outline-color: var(--dsw-alias-state-business-primary, #4176e6); outline-offset: 3px; }
  50% { outline-color: var(--dsw-alias-state-business-secondary, var(--dsw-alias-state-business-primary, #4176e6)); outline-offset: 6px; }
  100% { outline-color: var(--dsw-alias-state-business-primary, #4176e6); outline-offset: 3px; }
}

@media (max-width: 1120px) {
  .assay-wb-kpis,
  .assay-wb-skeleton-kpis { grid-template-columns: repeat(auto-fit, minmax(168px, 1fr)); }
}
@media (max-width: 960px) {
  .assay-wb-charts,
  .assay-wb-skeleton-charts { grid-template-columns: minmax(0, 1fr); }
  .assay-wb-search { margin-left: 0; max-width: none; flex-basis: 100%; }
}
@media (max-width: 720px) {
  .assay-wb-header { padding-top: 20px; }
  .assay-wb-record { padding: 12px; gap: 10px; }
  .assay-wb-record-side { align-items: flex-end; }
  .assay-wb-jump-hint { opacity: 1; }
  .assay-wb-reason-row { grid-template-columns: minmax(0, 1.35fr) minmax(40px, 1fr) auto; gap: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .assay-wb-root *,
  .assay-wb-toast { animation-duration: 0.001ms !important; animation-iteration-count: 1 !important; transition-duration: 0.001ms !important; }
  [data-chat-turn].assay-wb-jump-highlight { animation: none; }
  .assay-settings-root * { transition-duration: 0.001ms !important; }
}

.assay-settings-root {
  --assay-accent: var(--dsw-alias-state-business-primary, #4176e6);
  --assay-accent-bg: var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.12));
  --assay-pass: var(--dsw-alias-state-success-primary, #22a06b);
  --assay-pass-bg: var(--dsw-alias-state-success-tertiary, rgba(34, 160, 107, 0.14));
  --assay-fail: var(--dsw-alias-state-error-primary, #d64545);
  --assay-fail-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d64545) 12%, transparent);
  --assay-warn: var(--dsw-alias-state-warn-label, #b7791f);
  --assay-text: var(--dsw-alias-label-primary, #1f2329);
  --assay-text-2: var(--dsw-alias-label-secondary, #4e5969);
  --assay-text-3: var(--dsw-alias-label-tertiary, #86909c);
  --assay-card: var(--dsw-alias-card-fill, #f7f8fa);
  --assay-layer: var(--dsw-alias-bg-layer-2, #ffffff);
  --assay-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  --assay-border-soft: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.05));
  --assay-border-strong: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  max-width: 680px;
  min-width: 0;
  color: var(--assay-text);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif);
  font-size: 13px;
  line-height: 1.6;
  box-sizing: border-box;
}
.assay-settings-root *,
.assay-settings-root *::before,
.assay-settings-root *::after { box-sizing: border-box; }
.assay-settings-header { display: flex; flex-direction: column; gap: 4px; }
.assay-settings-title {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--assay-text);
}
.assay-settings-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 19px;
  color: var(--assay-text-2);
}
.assay-settings-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 14px;
  border: 1px solid var(--assay-border);
  border-radius: 10px;
  background: var(--assay-card);
}
.assay-settings-toggle-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.assay-settings-toggle-label { font-size: 13px; font-weight: 500; line-height: 20px; color: var(--assay-text); }
.assay-settings-toggle-hint { font-size: 12px; line-height: 18px; color: var(--assay-text-3); }
.assay-settings-switch {
  position: relative;
  flex: none;
  width: 40px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: var(--assay-border-strong);
  cursor: pointer;
  transition: background 0.16s ease, box-shadow 0.16s ease;
}
.assay-settings-switch.is-on { background: var(--assay-accent); }
.assay-settings-switch:disabled { opacity: 0.6; cursor: default; }
.assay-settings-switch:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--assay-accent-bg);
}
.assay-settings-switch-thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.24);
  transition: transform 0.16s ease;
}
.assay-settings-switch.is-on .assay-settings-switch-thumb { transform: translateX(18px); }
.assay-settings-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--assay-border-soft);
  border-radius: 10px;
  background: var(--assay-layer);
}
.assay-settings-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.assay-settings-label { font-size: 12.5px; line-height: 18px; font-weight: 500; color: var(--assay-text); }
.assay-settings-input {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--assay-border);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--assay-text);
  font: inherit;
  font-size: 13px;
  line-height: 36px;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.assay-settings-input::placeholder { color: var(--assay-text-3); }
.assay-settings-input:focus {
  outline: none;
  border-color: var(--assay-accent);
  box-shadow: 0 0 0 3px var(--assay-accent-bg);
}
.assay-settings-input:disabled { opacity: 0.65; cursor: default; }
.assay-settings-select { cursor: pointer; padding-right: 28px; }
.assay-settings-model-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.assay-settings-refresh {
  appearance: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--assay-border);
  border-radius: 7px;
  background: var(--assay-card);
  color: var(--assay-text-2);
  font-size: 12px;
  line-height: 26px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}
.assay-settings-refresh:hover:not(:disabled) { border-color: var(--assay-border-strong); color: var(--assay-text); }
.assay-settings-refresh:disabled { opacity: 0.6; cursor: default; }
.assay-settings-refresh:focus-visible { outline: 2px solid var(--assay-accent); outline-offset: 1px; }
.assay-settings-effective { font-size: 12px; line-height: 18px; color: var(--assay-text-2); overflow-wrap: anywhere; }
.assay-settings-warn { font-size: 12px; line-height: 18px; color: var(--assay-warn); overflow-wrap: anywhere; }
.assay-settings-hint { font-size: 11.5px; line-height: 17px; color: var(--assay-text-3); }
.assay-settings-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.assay-settings-save,
.assay-settings-secondary {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 34px;
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid transparent;
  font: inherit;
  font-size: 13px;
  line-height: 1;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}
.assay-settings-save { background: var(--assay-accent); color: #ffffff; }
.assay-settings-save:hover:not(:disabled) { background: color-mix(in srgb, var(--assay-accent) 88%, black); }
.assay-settings-save:disabled { opacity: 0.6; cursor: default; }
.assay-settings-secondary {
  border-color: var(--assay-border);
  background: var(--assay-card);
  color: var(--assay-text);
}
.assay-settings-secondary:hover { border-color: var(--assay-border-strong); }
.assay-settings-save:focus-visible,
.assay-settings-secondary:focus-visible { outline: 2px solid var(--assay-accent); outline-offset: 2px; }
.assay-settings-feedback {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.assay-settings-feedback.is-success { color: var(--assay-pass); background: var(--assay-pass-bg); }
.assay-settings-feedback.is-error { color: var(--assay-fail); background: var(--assay-fail-bg); }
.assay-settings-state {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--assay-border-soft);
  border-radius: 10px;
  background: var(--assay-card);
  color: var(--assay-text-2);
  font-size: 13px;
}
.assay-settings-state.is-error { color: var(--assay-fail); }
@media (max-width: 520px) {
  .assay-settings-toggle-row { align-items: flex-start; }
}
`;

export function installWorkbenchStyles(doc?: StyleDocumentLike | null): () => void {
  const target =
    doc ?? (typeof document !== 'undefined' ? (document as unknown as StyleDocumentLike) : null);
  if (!target || typeof target.createElement !== 'function') return () => {};
  const head = target.head;
  if (!head) return () => {};
  try {
    const existing = typeof target.getElementById === 'function' ? target.getElementById(WORKBENCH_STYLE_ID) : null;
    if (existing && typeof existing.remove === 'function') existing.remove();
  } catch {
    // ignore stale style cleanup failures
  }
  const style = target.createElement('style');
  style.id = WORKBENCH_STYLE_ID;
  style.textContent = WORKBENCH_CSS;
  head.appendChild(style);
  return () => {
    try {
      if (style.parentNode === head) head.removeChild?.(style);
    } catch {
      // ignore cleanup failures during unload
    }
  };
}
