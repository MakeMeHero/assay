import type { EnterpriseJob } from './types.js';

export interface WorkerHandlerResult {
  verdict: 'PASS' | 'FAILED' | 'UNKNOWN';
  detail?: unknown;
}

export type WorkerHandler = (job: EnterpriseJob) => Promise<WorkerHandlerResult> | WorkerHandlerResult;

export interface ControlPlaneWorkerOptions {
  baseUrl: string;
  token: string;
  runnerId: string;
  handler: WorkerHandler;
  logger?: (line: string) => void;
}

export interface WorkerRunResult {
  claimed: boolean;
  job_id?: string;
  verdict?: string;
  error?: string;
}

async function postJson(
  url: string,
  token: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'assay-enterprise-runner/0.1.0',
    },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = { raw: '<non-json response>' };
    }
  }
  return { status: response.status, body: parsed };
}

/**
 * Project-side read-only runner. It only claims jobs, executes the injected
 * handler and posts the result. It never receives tenant administration or
 * audit-export scopes.
 */
export class ControlPlaneWorker {
  private readonly logger: (line: string) => void;

  constructor(private readonly options: ControlPlaneWorkerOptions) {
    this.logger = options.logger ?? (() => undefined);
  }

  private async heartbeat(): Promise<void> {
    const result = await postJson(
      `${this.options.baseUrl}/v1/runners/${encodeURIComponent(this.options.runnerId)}/heartbeat`,
      this.options.token,
      {},
    );
    if (result.status !== 200) {
      throw new Error(`runner heartbeat failed with HTTP ${result.status}`);
    }
  }

  async runOnce(signal?: AbortSignal): Promise<WorkerRunResult> {
    await this.heartbeat();
    const claim = await postJson(`${this.options.baseUrl}/v1/jobs/claim`, this.options.token, {}, signal);
    if (claim.status === 204) return { claimed: false };
    if (claim.status !== 200) {
      throw new Error(`job claim failed with HTTP ${claim.status}`);
    }
    const job = (claim.body as { job?: EnterpriseJob } | null)?.job;
    if (!job) throw new Error('job claim response did not contain a job');
    this.logger(`claimed job ${job.job_id} kind=${job.kind}`);
    let outcome: WorkerHandlerResult;
    try {
      outcome = await this.options.handler(job);
    } catch (error) {
      outcome = {
        verdict: 'UNKNOWN',
        detail: { error: 'HANDLER_ERROR', message: (error as Error).message.slice(0, 500) },
      };
    }
    const complete = await postJson(
      `${this.options.baseUrl}/v1/jobs/${encodeURIComponent(job.job_id)}/result`,
      this.options.token,
      { result: outcome, status: outcome.verdict === 'UNKNOWN' ? 'failed' : 'completed' },
      signal,
    );
    if (complete.status !== 200) {
      throw new Error(`job completion failed with HTTP ${complete.status}`);
    }
    return { claimed: true, job_id: job.job_id, verdict: outcome.verdict };
  }

  async run(options: { maxJobs?: number; signal?: AbortSignal; intervalMs?: number } = {}): Promise<WorkerRunResult[]> {
    const results: WorkerRunResult[] = [];
    const maxJobs = options.maxJobs ?? 1;
    for (let index = 0; index < maxJobs; index += 1) {
      if (options.signal?.aborted) break;
      const result = await this.runOnce(options.signal);
      results.push(result);
      if (!result.claimed) break;
      if (options.intervalMs) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.intervalMs);
          const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
          };
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
    return results;
  }
}