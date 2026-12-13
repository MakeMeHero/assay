import { EvidenceStore, EvidenceStoreError } from '@assay/runtime';
import { Store } from '@assay/storage';
import type { GateDecision } from '@assay/gate';
import { loadConfig } from './config.js';
import { onePositional, requireFlag, UsageError, type ParsedArgs } from './args.js';
import { verdictExit } from './commands-manage.js';
import { buildReportV1, renderReportV1 } from './report-v1.js';

export async function commandVerdictShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runId = onePositional(parsed, 'run_id');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const verdict = store.getVerdict(runId);
    if (!verdict) {
      process.stderr.write(`No verdict for run ${runId}\n`);
      return 3;
    }
    process.stdout.write(`run_id:     ${verdict.run_id}\n`);
    process.stdout.write(`verdict:    ${verdict.verdict}\n`);
    process.stdout.write(`task:       ${verdict.task_id} (goal revision ${verdict.goal_revision})\n`);
    process.stdout.write(`pack:       ${verdict.pack_id}@${verdict.pack_revision} (${verdict.pack_digest})\n`);
    process.stdout.write(`created_at: ${verdict.created_at}\n`);
    process.stdout.write(
      `coverage:   ${verdict.coverage.passed} passed, ${verdict.coverage.failed} failed, ` +
        `${verdict.coverage.unknown} unknown of ${verdict.coverage.total_checks} checks\n`,
    );
    process.stdout.write(
      `required:   ${verdict.coverage.required_checks}; optional: ${verdict.coverage.optional_checks}\n`,
    );
    if (verdict.coverage.uncovered_criteria.length > 0) {
      process.stdout.write(`uncovered:  ${verdict.coverage.uncovered_criteria.join(', ')}\n`);
    }
    if (verdict.coverage.optional_unknown_checks.length > 0) {
      process.stdout.write(`optional unknown: ${verdict.coverage.optional_unknown_checks.join(', ')}\n`);
    }
    process.stdout.write(`evidence:   ${verdict.evidence_scope.evidence_ids.length} item(s), freshness=${verdict.evidence_scope.freshness}\n`);
    for (const override of store.listOverrides(runId)) {
      process.stdout.write(
        `override:   HUMAN_OVERRIDDEN by ${override.human} at ${override.created_at}; ` +
          `machine verdict remains ${override.original_verdict} (${override.reason})\n`,
      );
    }
    const completion = store.getCompletionRequestForRun(runId);
    if (completion) {
      const decision = completion.decision as GateDecision | null;
      process.stdout.write(
        `gate:       action=${completion.action ?? '<none>'} mode=${completion.mode} ` +
          `enforced=${completion.enforced ? 'yes' : 'no'} ` +
          `status=${decision?.completion_status ?? '<none>'}\n`,
      );
      process.stdout.write(`gate label: ${decision?.feedback.display_label ?? '<none>'}\n`);
    }
    return verdictExit(verdict.verdict);
  } finally {
    store.close();
  }
}

export async function commandVerdictOverride(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runId = onePositional(parsed, 'run_id');
  const human = requireFlag(parsed, 'human').trim();
  const reason = requireFlag(parsed, 'reason').trim();
  if (human.length === 0) throw new UsageError('--human must not be empty');
  if (reason.length === 0) throw new UsageError('--reason must not be empty');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const verdict = store.getVerdict(runId);
    if (!verdict) {
      process.stderr.write(`No verdict for run ${runId}\n`);
      return 3;
    }
    store.addOverride(runId, human, reason);
    process.stdout.write(`run_id:          ${runId}\n`);
    process.stdout.write(`machine verdict: ${verdict.verdict} (unchanged)\n`);
    process.stdout.write(`override:        HUMAN_OVERRIDDEN by ${human}\n`);
    process.stdout.write(`reason:          ${reason}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function commandReportShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runId = onePositional(parsed, 'run_id');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const report = store.getReport(runId);
    if (!report) {
      process.stderr.write(`No run found: ${runId}\n`);
      return 3;
    }
    const model = buildReportV1({
      run: {
        run_id: report.run.id,
        task_id: report.run.task_id,
        goal_revision: report.run.goal_revision,
        pack_id: report.run.pack_id,
        pack_revision: report.run.pack_revision,
        pack_digest: report.run.pack_digest,
        mode: report.run.mode,
        started_at: report.run.started_at,
        finished_at: report.run.finished_at,
      },
      pack: report.pack,
      verdict: report.verdict,
      checks: report.checks,
      overrides: store.listOverrides(runId),
    });
    process.stdout.write(renderReportV1(model));
    const completion = store.getCompletionRequestForRun(runId);
    if (completion) {
      const decision = completion.decision as GateDecision | null;
      process.stdout.write(
        `gate: ${completion.action ?? '<none>'} / ${completion.mode} / ` +
          `enforced=${completion.enforced ? 'yes' : 'no'} / ${decision?.completion_status ?? '<none>'}\n`,
      );
      process.stdout.write(`gate label: ${decision?.feedback.display_label ?? '<none>'}\n`);
    }
    return report.verdict ? verdictExit(report.verdict.verdict) : 3;
  } finally {
    store.close();
  }
}

export async function commandEvidenceShow(cwd: string, parsed: ParsedArgs): Promise<number> {
  const evidenceId = onePositional(parsed, 'evidence_id');
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const evidence = store.getEvidence(evidenceId);
    if (!evidence) {
      process.stderr.write(`No evidence found: ${evidenceId}\n`);
      return 3;
    }
    const store2 = new EvidenceStore(config.evidenceDir, [], Number.MAX_SAFE_INTEGER);
    try {
      const { payload } = await store2.readVerified(evidence);
      process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
      process.stdout.write('payload:\n');
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.stdout.write('digest: verified\n');
      return 0;
    } catch (error) {
      if (error instanceof EvidenceStoreError) {
        store.audit('assay-cli', error.code, evidenceId, { message: error.message });
      }
      store.audit('assay-cli', 'EVIDENCE_VERIFY_FAILED', evidenceId, { message: (error as Error).message });
      process.stderr.write(`Evidence verification failed: ${(error as Error).message}\n`);
      return 3;
    }
  } finally {
    store.close();
  }
}
