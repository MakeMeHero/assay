import { createHash } from 'node:crypto';
import type { VerificationPack, Verdict } from '@assay/core';
import type { ReportCheck, RunRow, Store } from '@assay/storage';

export interface ExportRunInput {
  run: RunRow;
  pack: VerificationPack;
  verdict: Verdict;
  checks: ReportCheck[];
  overrides: Array<{ human: string; reason: string; original_verdict: string; created_at: string }>;
}

export interface ExportSummary {
  verdict: string;
  coverage: string;
  failed_conditions: string[];
  failed_checks: number;
  unknown_checks: number;
}

export interface ExportPayload {
  target: string;
  content_type: 'application/json';
  body: unknown;
  summary: ExportSummary;
}

export interface Exporter {
  name: string;
  build(input: ExportRunInput, options?: { sessionName?: string }): ExportPayload;
}

function uuidFromRunId(runId: string): string {
  const hex = createHash('sha256').update(runId).digest('hex');
  const variant = (8 + (Number.parseInt(hex[16] as string, 16) % 4)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function coverageText(verdict: Verdict): string {
  return `${verdict.coverage.passed}/${verdict.coverage.total_checks} passed, ` +
    `${verdict.coverage.failed} failed, ${verdict.coverage.unknown} unknown`;
}

/**
 * LangSmith-compatible exporter.
 *
 * Assay exports only the task completion verdict and its evidence scope. It
 * does not create datasets, experiments or scores; version-over-version
 * quality remains the evaluation platform's responsibility.
 */
export const langSmithExporter: Exporter = {
  name: 'langsmith',
  build(input, options = {}) {
    const { run, pack, verdict, checks, overrides } = input;
    const failedConditions = checks
      .filter((check) => check.result === 'FAIL')
      .map((check) => check.check_id)
      .sort();
    const summary: ExportSummary = {
      verdict: verdict.verdict,
      coverage: coverageText(verdict),
      failed_conditions: failedConditions,
      failed_checks: verdict.coverage.failed,
      unknown_checks: verdict.coverage.unknown,
    };
    const body = {
      post: [
        {
          id: uuidFromRunId(run.id),
          name: `assay/${pack.pack_id}@${pack.revision}`,
          run_type: 'chain',
          inputs: {
            run_id: run.id,
            task_id: run.task_id,
            goal: pack.task_goal,
            goal_revision: run.goal_revision,
            pack_id: pack.pack_id,
            pack_revision: pack.revision,
            pack_digest: pack.digest,
            mode: run.mode,
          },
          outputs: {
            verdict: verdict.verdict,
            coverage: verdict.coverage,
            failed_conditions: failedConditions,
            evidence_scope: {
              evidence_ids: verdict.evidence_scope.evidence_ids,
              providers: verdict.evidence_scope.providers,
              freshness: verdict.evidence_scope.freshness,
              workspace_fingerprint: verdict.evidence_scope.workspace_fingerprint,
            },
          },
          extra: {
            metadata: {
              assay: {
                pack: { id: pack.pack_id, revision: pack.revision, digest: pack.digest },
                verdict: verdict.verdict,
                coverage: verdict.coverage,
                failed_conditions: failedConditions,
                overrides,
                spec_version: verdict.spec_version,
              },
            },
          },
          start_time: run.started_at,
          end_time: run.finished_at,
          tags: [
            'assay',
            `assay:verdict:${verdict.verdict}`,
            `assay:coverage:${verdict.coverage.passed}-${verdict.coverage.failed}-${verdict.coverage.unknown}-of-${verdict.coverage.total_checks}`,
            `assay:pack:${pack.pack_id}@${pack.revision}`,
          ],
          session_name: options.sessionName ?? 'assay',
        },
      ],
      patch: [],
    };
    return { target: 'langsmith', content_type: 'application/json', body, summary };
  },
};

export const EXPORTERS = new Map<string, Exporter>([[langSmithExporter.name, langSmithExporter]]);

export function getExporter(name: string): Exporter {
  const exporter = EXPORTERS.get(name);
  if (!exporter) {
    throw new Error(`unknown exporter: ${name}; available: ${[...EXPORTERS.keys()].join(', ')}`);
  }
  return exporter;
}

export function buildExportPayload(
  store: Store,
  runId: string,
  target: string,
  options: { sessionName?: string } = {},
): ExportPayload {
  const report = store.getReport(runId);
  if (!report) throw new Error(`no run: ${runId}`);
  if (!report.pack || !report.verdict) throw new Error(`run ${runId} has no pack snapshot or verdict`);
  const exporter = getExporter(target);
  return exporter.build(
    {
      run: report.run,
      pack: report.pack,
      verdict: report.verdict,
      checks: report.checks,
      overrides: store.listOverrides(runId),
    },
    options,
  );
}

export function receiverDisplay(payload: ExportPayload): ExportSummary & { received: boolean } {
  const body = payload.body as { post?: Array<{ outputs?: { verdict?: unknown; coverage?: unknown } }> } | null;
  const outputs = body?.post?.[0]?.outputs;
  const coverage = outputs?.coverage as Verdict['coverage'] | undefined;
  return {
    received: true,
    verdict: typeof outputs?.verdict === 'string' ? outputs.verdict : 'UNKNOWN',
    coverage: coverage
      ? `${coverage.passed}/${coverage.total_checks} passed, ${coverage.failed} failed, ${coverage.unknown} unknown`
      : '<missing>',
    failed_conditions: payload.summary.failed_conditions,
    failed_checks: payload.summary.failed_checks,
    unknown_checks: payload.summary.unknown_checks,
  };
}

export interface ExportPostOptions {
  endpoint: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ExportReceipt {
  target: string;
  accepted: boolean;
  http_status: number;
  endpoint: string;
  response_digest: string;
  response: unknown;
}

export async function postExportPayload(
  payload: ExportPayload,
  options: ExportPostOptions,
): Promise<ExportReceipt> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const headers: Record<string, string> = {
      'content-type': payload.content_type,
      ...(options.headers ?? {}),
    };
    if (options.apiKey) headers['x-api-key'] = options.apiKey;
    const response = await fetchImpl(options.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload.body),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // Keep raw text for non-JSON receivers.
    }
    return {
      target: payload.target,
      accepted: response.ok,
      http_status: response.status,
      endpoint: options.endpoint,
      response_digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
      response: parsed,
    };
  } finally {
    clearTimeout(timer);
  }
}