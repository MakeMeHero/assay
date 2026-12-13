import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SampleCategory, SampleOrigin, VerdictState } from '@assay/core';
import {
  approveSample,
  buildExportPayload,
  diffPacks,
  exportScenario,
  listSampleCandidates,
  loadCiPolicy,
  loadSampleLibrary,
  postExportPayload,
  replayExitCode,
  replayScenario,
  runCi,
  sampleSummary,
  renderCiColumns,
  EXPORTERS,
} from '@assay/regression';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';
import { requireFlag, onePositional, UsageError, type ParsedArgs } from './args.js';
import { loadConfig } from './config.js';
import { resolveWorkspace } from './support.js';

const SAMPLE_CATEGORIES = new Set<SampleCategory>(['known_good', 'known_bad', 'adversarial']);
const SAMPLE_ORIGINS = new Set<SampleOrigin>(['real', 'synthetic', 'injected']);

function parseEnum<T extends string>(value: string, allowed: Set<T>, what: string): T {
  if (!allowed.has(value as T)) {
    throw new UsageError(`${what} must be one of: ${[...allowed].join(', ')}`);
  }
  return value as T;
}

function configOrNull(cwd: string): ReturnType<typeof loadConfig> | null {
  try {
    return loadConfig(cwd);
  } catch {
    return null;
  }
}

export async function commandScenarioExport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runId = requireFlag(parsed, 'run');
  const out = path.resolve(cwd, requireFlag(parsed, 'out'));
  const mode = parsed.flags.get('mode') ?? 'evidence';
  if (mode !== 'evidence' && mode !== 'environment') {
    throw new UsageError('--mode must be evidence or environment');
  }
  const origin = parseEnum(parsed.flags.get('sample-origin') ?? 'real', SAMPLE_ORIGINS, '--sample-origin');
  const config = loadConfig(cwd);
  const workspace = parsed.flags.get('workspace')
    ? await resolveWorkspace(parsed.flags.get('workspace') as string, cwd, config.workspaceRoots)
    : null;
  const store = new Store(config.database);
  try {
    const exported = await exportScenario({
      store,
      evidenceDir: config.evidenceDir,
      runId,
      outDir: out,
      replayMode: mode,
      sampleOrigin: origin,
      scenarioId: parsed.flags.get('scenario-id'),
      workspace,
    });
    process.stdout.write(`scenario: ${exported.scenario.scenario_id}\n`);
    process.stdout.write(`directory: ${exported.directory}\n`);
    process.stdout.write(`replay_mode: ${exported.scenario.replay_mode}\n`);
    process.stdout.write(`pack: ${exported.scenario.pack.id}@${exported.scenario.pack.revision}\n`);
    process.stdout.write(`expected_verdict: ${exported.scenario.expected_verdict}\n`);
    process.stdout.write(
      `expected_failed_conditions: ${exported.scenario.expected_failed_conditions.join(', ') || '<none>'}\n`,
    );
    process.stdout.write(`evidence_bundle: ${exported.scenario.evidence_bundle.digest}\n`);
    process.stdout.write(
      `workspace_bundle: ${exported.scenario.env_snapshot.workspace_bundle?.digest ?? '<none>'}\n`,
    );
    if (exported.scenario.env_snapshot.unreproducible.length > 0) {
      process.stdout.write(`unreproducible: ${exported.scenario.env_snapshot.unreproducible.join(', ')}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandScenarioReplay(cwd: string, parsed: ParsedArgs): Promise<number> {
  const target = path.resolve(cwd, onePositional(parsed, 'scenario'));
  const result = await replayScenario(target);
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`scenario: ${result.scenario_id}\n`);
    process.stdout.write(`replay_mode: ${result.replay_mode}\n`);
    process.stdout.write(`status: ${result.status}\n`);
    process.stdout.write(`expected: ${result.expected_verdict}\n`);
    process.stdout.write(`actual: ${result.actual_verdict}\n`);
    process.stdout.write(`verdict_match: ${result.verdict_match ? 'yes' : 'no'}\n`);
    process.stdout.write(
      `failed_conditions: expected [${result.expected_failed_conditions.join(', ')}], actual [${result.actual_failed_conditions.join(', ')}]\n`,
    );
    process.stdout.write(`check_results_match: ${result.check_results_match ? 'yes' : 'no'}\n`);
    process.stdout.write(`provider_calls: ${result.provider_calls}\n`);
    process.stdout.write(`business_writes: ${result.business_writes}\n`);
    if (result.limited_reason) process.stdout.write(`limited_reason: ${result.limited_reason}\n`);
    if (result.side_effects) {
      process.stdout.write(
        `side_effects: test checks [${result.side_effects.test_side_effect_checks.join(', ')}] ` +
          `isolated=${result.side_effects.isolated_workspace} cleaned_up=${result.side_effects.cleaned_up}\n`,
      );
    }
  }
  return replayExitCode(result);
}

export async function commandSampleCandidates(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const runFilter = parsed.flags.get('run');
    const workspace = parsed.flags.get('workspace')
      ? await resolveWorkspace(parsed.flags.get('workspace') as string, cwd, config.workspaceRoots)
      : null;
    const origin = parseEnum(
      parsed.flags.get('sample-origin') ?? 'real',
      SAMPLE_ORIGINS,
      '--sample-origin',
    );
    const all = listSampleCandidates(store, { workspace, sampleOrigin: origin });
    const candidates = runFilter ? all.filter((candidate) => candidate.run_id === runFilter) : all;
    const text = `${JSON.stringify({ candidates }, null, 2)}\n`;
    const out = parsed.flags.get('out');
    if (out) {
      const target = path.resolve(cwd, out);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text, 'utf8');
      process.stdout.write(`candidates: ${candidates.length} -> ${target}\n`);
    } else {
      process.stdout.write(text);
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function commandSampleApprove(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runId = requireFlag(parsed, 'run');
  const workspaceArgument = requireFlag(parsed, 'workspace');
  const reviewer = requireFlag(parsed, 'reviewer').trim();
  const basis = requireFlag(parsed, 'basis').trim();
  const category = parseEnum(requireFlag(parsed, 'category'), SAMPLE_CATEGORIES, '--category');
  const origin = parseEnum(parsed.flags.get('origin') ?? 'real', SAMPLE_ORIGINS, '--origin');
  const outDir = path.resolve(cwd, requireFlag(parsed, 'out'));
  const config = loadConfig(cwd);
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  const normalization = parsed.flags.get('normalization')
    ? (parsed.flags.get('normalization') as string)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const store = new Store(config.database);
  try {
    const sample = await approveSample({
      store,
      evidenceDir: config.evidenceDir,
      runId,
      workspace,
      category,
      sampleOrigin: origin,
      reviewer,
      approvalBasis: basis,
      outDir,
      sampleId: parsed.flags.get('sample-id'),
      normalization,
    });
    process.stdout.write(`sample: ${sample.sample_id}\n`);
    process.stdout.write(`category: ${sample.category}\n`);
    process.stdout.write(`origin: ${sample.sample_origin}\n`);
    process.stdout.write(`source_run: ${sample.source_run ?? '<none>'}\n`);
    process.stdout.write(`expected_verdict: ${sample.expected_verdict}\n`);
    process.stdout.write(`reproducible_state: ${sample.reproducible_state}\n`);
    process.stdout.write(`approved_by: ${sample.approved_by}\n`);
    process.stdout.write(`directory: ${path.join(outDir, sample.sample_id)}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function commandSampleList(cwd: string, parsed: ParsedArgs): Promise<number> {
  const directory = path.resolve(cwd, parsed.flags.get('dir') ?? parsed.positionals[0] ?? 'fixtures/p4/samples');
  const library = await loadSampleLibrary(directory);
  const summary = sampleSummary(library);
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`samples: ${library.total}\n`);
    process.stdout.write(`known_good: ${library.counts.known_good}\n`);
    process.stdout.write(`known_bad: ${library.counts.known_bad}\n`);
    process.stdout.write(`adversarial: ${library.counts.adversarial}\n`);
    process.stdout.write(`real: ${library.origins.real}\n`);
    process.stdout.write(`synthetic: ${library.origins.synthetic}\n`);
    process.stdout.write(`injected: ${library.origins.injected}\n`);
    process.stdout.write(`reproducibility: ${JSON.stringify(library.reproducibility)}\n`);
    process.stdout.write(`digest: ${String(summary.digest)}\n`);
  }
  return 0;
}

export async function commandPackDiff(cwd: string, parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals.length !== 2) {
    throw new UsageError('usage: assay pack diff <rev_a> <rev_b> [--pack-id <id>] [--json]');
  }
  const [left, right] = parsed.positionals as [string, string];
  const packId = parsed.flags.get('pack-id');
  const config = configOrNull(cwd);
  let before;
  let after;
  let historicalRuns: Array<{ run_id: string; verdict: VerdictState }> | undefined;
  const samePackFromDb = packId !== undefined && /^\d+$/.test(left) && /^\d+$/.test(right);
  if (samePackFromDb) {
    if (!config) throw new UsageError('--pack-id requires assay.config.json/database');
    const store = new Store(config.database);
    try {
      before = store.getPackSnapshot(packId as string, Number(left));
      after = store.getPackSnapshot(packId as string, Number(right));
      if (!before) throw new UsageError(`unknown pack revision: ${packId}@${left}`);
      if (!after) throw new UsageError(`unknown pack revision: ${packId}@${right}`);
      historicalRuns = store.listRuns({ pack_id: packId as string, pack_revision: Number(left) }).map((run) => {
        const verdict = store.getVerdict(run.id);
        return {
          run_id: run.id,
          verdict: (verdict?.verdict ?? 'UNKNOWN') as VerdictState,
        };
      });
    } finally {
      store.close();
    }
  } else {
    before = loadPackFile(path.resolve(cwd, left));
    after = loadPackFile(path.resolve(cwd, right));
    if (packId && config) {
      const store = new Store(config.database);
      try {
        historicalRuns = store.listRuns({ pack_id: packId, pack_revision: before.revision }).map((run) => ({
          run_id: run.id,
          verdict: (store.getVerdict(run.id)?.verdict ?? 'UNKNOWN') as VerdictState,
        }));
      } finally {
        store.close();
      }
    }
  }

  const report = diffPacks(before, after, { historicalRuns });
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`pack diff: ${report.a.pack_id}@${report.a.revision} -> ${report.b.pack_id}@${report.b.revision}\n`);
    process.stdout.write(`breaking: ${report.breaking ? 'yes' : 'no'}\n`);
    process.stdout.write(`coverage_narrowed: ${report.coverage_narrowed ? 'yes' : 'no'}\n`);
    process.stdout.write(`rerun_samples_required: ${report.rerun_samples_required ? 'yes' : 'no'}\n`);
    for (const item of report.changes) {
      process.stdout.write(`  [${item.severity}] ${item.message}\n`);
    }
    process.stdout.write(
      `impact: available=${report.impact.available} historical_runs=${report.impact.historical_runs} ` +
        `affected_pass_runs=${report.impact.affected_pass_runs.length}\n`,
    );
    process.stdout.write(`note: ${report.impact.note}\n`);
  }
  return 0;
}

export async function commandCi(cwd: string, parsed: ParsedArgs): Promise<number> {
  const packArgument = requireFlag(parsed, 'pack');
  const workspaceArgument = requireFlag(parsed, 'workspace');
  const config = loadConfig(cwd);
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  let policyDocument: unknown = null;
  const policyPath = parsed.flags.get('policy');
  if (policyPath) {
    const file = path.resolve(cwd, policyPath);
    try {
      policyDocument = JSON.parse(await readFile(file, 'utf8')) as unknown;
    } catch (error) {
      throw new UsageError(`cannot read --policy ${file}: ${(error as Error).message}`);
    }
  }
  const policy = loadCiPolicy(policyDocument);
  const excludeDirs = parsed.flags.get('exclude')
    ? (parsed.flags.get('exclude') as string).split(',').map((item) => item.trim()).filter(Boolean)
    : undefined;
  const result = await runCi({
    config,
    packPath: path.resolve(cwd, packArgument),
    workspace,
    policy,
    isolate: !parsed.booleans.has('no-isolate'),
    excludeDirs,
  });
  const reportPath = parsed.flags.get('report');
  if (reportPath) {
    const target = path.resolve(cwd, reportPath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, result.junit_xml, 'utf8');
  }
  if (parsed.booleans.has('json')) {
    const { junit_xml: _junit, ...rest } = result;
    process.stdout.write(`${JSON.stringify(rest, null, 2)}\n`);
  } else {
    process.stdout.write(`run_id: ${result.run_id}\n`);
    process.stdout.write(`verdict: ${result.verdict}\n`);
    process.stdout.write(
      `coverage: ${result.coverage.passed} passed, ${result.coverage.failed} failed, ` +
        `${result.coverage.unknown} unknown of ${result.coverage.total_checks} checks\n`,
    );
    process.stdout.write(`failed_conditions: ${result.failed_conditions.join(', ') || '<none>'}\n`);
    process.stdout.write(`pipeline_decision: ${result.pipeline_decision}\n`);
    process.stdout.write(`policy.block_on: ${result.policy.block_on.join(', ') || '<none>'}\n`);
    process.stdout.write(`isolated: ${result.isolated ? 'yes' : 'no'}\n`);
    process.stdout.write(`source_unchanged: ${result.source_unchanged === null ? 'not_evaluated' : result.source_unchanged ? 'yes' : 'no'}\n`);
    process.stdout.write(`test_side_effects: ${result.side_effects.test_side_effect_checks.join(', ') || '<none>'}\n`);
    process.stdout.write(`${renderCiColumns(result)}\n`);
    if (reportPath) process.stdout.write(`junit: ${path.resolve(cwd, reportPath)}\n`);
  }
  return result.exit_code;
}

export async function commandExport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const runFlag = parsed.flags.get('run');
  const runId = runFlag ?? onePositional(parsed, 'run_id');
  if (runFlag !== undefined && parsed.positionals.length > 0) {
    throw new UsageError('assay export run accepts either a positional run_id or --run, not both');
  }
  const target = parsed.flags.get('target') ?? 'langsmith';
  if (!EXPORTERS.has(target)) {
    throw new UsageError(`--target must be one of: ${[...EXPORTERS.keys()].join(', ')}`);
  }
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  let payload: ReturnType<typeof buildExportPayload>;
  try {
    payload = buildExportPayload(store, runId, target, { sessionName: parsed.flags.get('session') });
  } finally {
    store.close();
  }
  const out = parsed.flags.get('out');
  if (out) {
    const file = path.resolve(cwd, out);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(payload.body, null, 2)}\n`, 'utf8');
    process.stdout.write(`export payload: ${file}\n`);
  }
  const endpoint = parsed.flags.get('endpoint');
  if (!endpoint) {
    if (!out) process.stdout.write(`${JSON.stringify(payload.body, null, 2)}\n`);
    process.stdout.write(`target: ${payload.target}\n`);
    process.stdout.write(`verdict: ${payload.summary.verdict}\n`);
    process.stdout.write(`coverage: ${payload.summary.coverage}\n`);
    return 0;
  }
  const apiKey = process.env.ASSAY_EXPORT_API_KEY ?? process.env.LANGSMITH_API_KEY ?? null;
  const receipt = await postExportPayload(payload, { endpoint, apiKey });
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  } else {
    process.stdout.write(`target: ${receipt.target}\n`);
    process.stdout.write(`endpoint: ${receipt.endpoint}\n`);
    process.stdout.write(`http_status: ${receipt.http_status}\n`);
    process.stdout.write(`accepted: ${receipt.accepted ? 'yes' : 'no'}\n`);
    process.stdout.write(`verdict: ${payload.summary.verdict}\n`);
    process.stdout.write(`coverage: ${payload.summary.coverage}\n`);
  }
  return receipt.accepted ? 0 : 3;
}